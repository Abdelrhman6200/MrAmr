// Weekly duties: missed weeks, who may change them, the home page and team views,
// reminders, and weekly lists for other roles.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { DEMO_PASSWORD } from '../src/seed.js';
import { localDate } from '../src/time.js';
import { assignDutyReviewers, ensureWeeklyDuties, firstWeek, markMissed, weekStart, weeklyRoles } from '../src/weekly.js';
import { sendReminders } from '../src/reminders.js';
import { roleSopFor } from '../../client/src/roleSops.js';
import { testDb } from './helpers.js';

const shift = (date, days) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 864e5).toISOString().slice(0, 10);
const week = weekStart();
const lastWeek = shift(week, -7);

let db;
let server;
let base;
let head; // the assistants' manager
let asst;
let ops;

before(async () => {
  db = await testDb();
  server = createApp({ db, secret: 'test-secret' }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}/api`;
  head = await signIn('academic.head@taskflow.local');
  asst = await signIn('assistant1@taskflow.local');
  ops = await signIn('ops@taskflow.local');
  await ops.call('GET', '/dashboard'); // the day's first request creates this week's duties
});

after(async () => {
  server.close();
  await db.close();
});

async function signIn(email) {
  const res = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password: DEMO_PASSWORD }) });
  const { token, user } = await res.json();
  const call = async (method, path, body) => {
    const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  return { user, call };
}

const dutyOf = (userId, w = week) => db.get('SELECT * FROM tasks WHERE assignee_id = ? AND weekly_key = ?', [userId, w]);
const notes = async (who, type) => (await who.call('GET', '/notifications')).body.items.filter((n) => n.type === type);

// A past week's duties for someone, with a chosen status.
async function pastDuty(userId, weekKey, status = 'todo', extra = {}) {
  const { id } = await db.get(
    `INSERT INTO tasks (title, type, status, assignee_id, reporter_id, reviewer_id, due_date, weekly_key) VALUES ('Old duties', 'weekly_duties', ?, ?, ?, ?, ?, ?) RETURNING id`,
    [status, userId, extra.reporter ?? head.user.id, extra.reviewer ?? null, shift(weekKey, 6), weekKey],
  );
  return id;
}
const status = async (id) => (await db.get('SELECT status FROM tasks WHERE id = ?', [id])).status;

test('duties left from past weeks are marked missed, once, and stop counting as late', async () => {
  const [w3, w4, w5, w6] = [21, 28, 35, 42].map((d) => shift(week, -d));
  const todo = await pastDuty(asst.user.id, w3);
  const started = await pastDuty(asst.user.id, w4, 'in_progress');
  const sent = await pastDuty(asst.user.id, w5, 'in_review', { reviewer: head.user.id });
  const stuck = await pastDuty(asst.user.id, w6, 'blocked');
  const ordinary = (await head.call('POST', '/tasks', { title: 'Ordinary late task', assignee_id: asst.user.id, due_date: localDate(-3) })).body.id;
  const before = (await asst.call('GET', '/dashboard')).body.overdue.length;

  assert.equal(await markMissed(db), 2);
  assert.equal(await status(todo), 'missed');
  assert.equal(await status(started), 'missed');
  assert.equal(await status(sent), 'in_review', 'waiting for the manager: not the assistant’s fault');
  assert.equal(await status(stuck), 'blocked');
  assert.equal(await status(ordinary), 'todo', 'only repeating work is ever marked missed');
  assert.notEqual((await dutyOf(asst.user.id)).status, 'missed', 'this week is still open');

  const after = (await asst.call('GET', '/dashboard')).body;
  assert.equal(before - after.overdue.length, 2);
  assert.equal(after.counts.missed, 2);
  const late = (await asst.call('GET', '/tasks?scope=mine&due=overdue')).body.map((t) => t.id);
  assert.ok(late.includes(ordinary) && !late.includes(todo));
  const kpi = (await head.call('GET', '/dashboard/kpis?days=30')).body.people.find((p) => p.id === asst.user.id);
  assert.equal(kpi.missed, 2);
  assert.ok(kpi.on_time_pct < 100, 'missed work lowers the on-time score');

  // Nobody can pick "missed", the assistant can't reopen it, the manager can (and it stays open).
  assert.equal((await asst.call('PATCH', `/tasks/${todo}`, { status: 'todo' })).status, 403);
  assert.equal((await head.call('PATCH', `/tasks/${ordinary}`, { status: 'missed' })).status, 400);
  assert.equal((await head.call('PATCH', `/tasks/${todo}`, { status: 'todo' })).status, 200);
  assert.equal(await markMissed(db), 0);
  assert.equal(await status(todo), 'todo');

  // Finished late: sent and approved like any other.
  await assignDutyReviewers(db);
  assert.equal((await asst.call('PATCH', `/tasks/${started}`, { status: 'in_review' })).status, 200);
  assert.equal((await head.call('POST', `/tasks/${started}/review`, { decision: 'approve' })).body.status, 'done');
});

test('a repeating task is missed once the next one exists', async () => {
  const { id } = await db.get("INSERT INTO recurring_tasks (title, frequency, assignee_id, created_by) VALUES ('Daily check', 'daily', ?, ?) RETURNING id", [asst.user.id, head.user.id]);
  const add = (day) =>
    db.get("INSERT INTO tasks (title, assignee_id, reporter_id, due_date, recurring_id, recur_key) VALUES ('Daily check', ?, ?, ?, ?, ?) RETURNING id", [asst.user.id, head.user.id, day, id, day]);
  const old = await add(localDate(-3));
  assert.equal(await markMissed(db), 0, 'the latest one stays open until it is replaced');
  await add(localDate(-1));
  assert.equal(await markMissed(db), 1);
  assert.equal(await status(old.id), 'missed');
  await db.run('DELETE FROM recurring_tasks WHERE id = ?', [id]);
});

test('duties made before someone had a manager get that manager as reviewer', async () => {
  const id = await pastDuty(asst.user.id, shift(week, -70), 'todo', { reporter: asst.user.id });
  assert.ok((await assignDutyReviewers(db)) >= 1);
  const t = await db.get('SELECT reporter_id, reviewer_id FROM tasks WHERE id = ?', [id]);
  assert.deepEqual([t.reporter_id, t.reviewer_id], [head.user.id, head.user.id]);
  assert.equal(await assignDutyReviewers(db), 0);
});

test('people tick and send their weekly duties; only managers change or delete them', async () => {
  const duty = await dutyOf(asst.user.id);
  const url = `/tasks/${duty.id}`;
  const mine = (await asst.call('GET', url)).body;
  assert.equal(mine.duty_locked, true);
  assert.equal(mine.can_delete, false);
  assert.equal((await head.call('GET', url)).body.duty_locked, false);

  assert.equal((await asst.call('DELETE', url)).status, 403);
  for (const change of [{ due_date: localDate(30) }, { title: 'Nothing to do' }, { assignee_id: head.user.id }, { reviewer_id: null }]) {
    assert.equal((await asst.call('PATCH', url, change)).status, 403, JSON.stringify(change));
  }
  const step = mine.checklist[0];
  assert.equal((await asst.call('POST', `${url}/checklist`, { text: 'Extra' })).status, 403);
  assert.equal((await asst.call('DELETE', `${url}/checklist/${step.id}`)).status, 403);
  assert.equal((await asst.call('PATCH', `${url}/checklist/${step.id}`, { text: 'Easier' })).status, 403);

  // Not before everything is ticked; then it goes to the manager.
  assert.equal((await asst.call('PATCH', url, { status: 'in_review' })).body.code, 'required_steps');
  for (const c of mine.checklist) assert.equal((await asst.call('PATCH', `${url}/checklist/${c.id}`, { done: true })).status, 200);
  assert.equal((await asst.call('PATCH', url, { status: 'in_review' })).body.status, 'in_review');

  // Personal: not handed to someone else, even by the manager, one by one or with the rest of the work.
  const other = await signIn('assistant2@taskflow.local');
  const theirs = await dutyOf(other.user.id);
  assert.equal((await head.call('PATCH', `/tasks/${theirs.id}`, { assignee_id: asst.user.id })).status, 400);
  await head.call('POST', '/delegations/handover', { from_id: other.user.id, to_id: asst.user.id });
  assert.equal((await db.get('SELECT assignee_id FROM tasks WHERE id = ?', [theirs.id])).assignee_id, other.user.id);

  // Deleted by the manager, it isn't created again tomorrow.
  assert.equal((await head.call('DELETE', `/tasks/${theirs.id}`)).status, 204);
  await ensureWeeklyDuties(db);
  assert.equal(await dutyOf(other.user.id), undefined);
});

test('the home page has this week’s checklist to tick', async () => {
  const me = await signIn('assistant3@taskflow.local');
  const { duties } = (await me.call('GET', '/dashboard')).body;
  assert.equal(duties.length, 1);
  assert.equal(duties[0].checklist.length, 6);
  assert.ok(duties[0].checklist.every((c) => c.done === false));
  assert.equal(duties[0].reviewer_name, head.user.name);
  await me.call('PATCH', `/tasks/${duties[0].id}/checklist/${duties[0].checklist[0].id}`, { done: true });
  assert.equal((await me.call('GET', '/dashboard')).body.duties[0].checklist[0].done, true);
  assert.deepEqual((await (await signIn('product@taskflow.local')).call('GET', '/dashboard')).body.duties, []);
});

test('managers see their team’s week and remind whoever hasn’t finished, once a day', async () => {
  const me = await signIn('assistant3@taskflow.local');
  const team = (await head.call('GET', '/duties/team')).body;
  assert.equal(team.week, week);
  const ids = team.people.map((p) => p.id);
  assert.ok(ids.includes(asst.user.id) && ids.includes(me.user.id));
  assert.equal(team.people.find((p) => p.id === me.user.id).done, 1);
  assert.ok(!('phone' in team.people[0]));
  assert.deepEqual((await me.call('GET', '/duties/team')).body.people, [], 'an assistant manages nobody');
  assert.equal((await me.call('POST', '/duties/remind')).status, 403);
  const outsider = await signIn('cs.head@taskflow.local');
  assert.ok(!(await outsider.call('GET', '/duties/team')).body.people.some((p) => ids.includes(p.id)));

  const waiting = team.people.filter((p) => !['done', 'in_review'].includes(p.status)).length;
  assert.equal((await head.call('POST', '/duties/remind')).body.sent, waiting);
  assert.equal((await head.call('POST', '/duties/remind')).body.sent, 0);
  const [note] = await notes(me, 'duty_reminder');
  assert.equal(note.params.actor, head.user.name);
  assert.equal(note.task_id, (await dutyOf(me.user.id)).id);
  assert.equal((await notes(asst, 'duty_reminder')).length, 0, 'already sent theirs for review');
});

test('a reviewer approves the waiting lists together, or sends one back with time to fix it', async () => {
  const [a, b] = [await signIn('assistant2@taskflow.local'), await signIn('assistant3@taskflow.local')];
  const waiting = (who, weeksAgo) => pastDuty(who.user.id, shift(week, -7 * weeksAgo), 'in_review', { reviewer: head.user.id });
  const [one, two, three] = [await waiting(a, 11), await waiting(b, 11), await waiting(a, 12)];
  const queue = async () => (await head.call('GET', '/dashboard')).body.reviewQueue.map((t) => t.id);
  const listed = await queue();
  assert.ok([one, two, three].every((id) => listed.includes(id)));

  // Only the reviewer (or someone above them), and only real choices.
  assert.equal((await b.call('POST', '/tasks/approve', { ids: [one] })).status, 403);
  assert.equal((await (await signIn('cs.head@taskflow.local')).call('POST', '/tasks/approve', { ids: [one, two] })).status, 403);
  for (const ids of [undefined, [], ['x'], [0]]) assert.equal((await head.call('POST', '/tasks/approve', { ids })).status, 400);
  assert.equal(await status(one), 'in_review');

  // Sent back long after its week: on their home page with the reason, and not missed until the time is up.
  assert.equal((await head.call('POST', `/tasks/${three}/review`, { decision: 'changes' })).status, 400, 'a reason is needed');
  assert.equal((await head.call('POST', `/tasks/${three}/review`, { decision: 'changes', comment: 'Book 2 is missing' })).status, 200);
  const back = (await a.call('GET', '/dashboard')).body.duties.find((d) => d.id === three);
  assert.deepEqual([back.sent_back, back.this_week, back.due_date], ['Book 2 is missing', false, localDate(2)]);
  await markMissed(db);
  assert.equal(await status(three), 'in_progress');

  // One already back with its owner is left out of the count.
  assert.deepEqual((await head.call('POST', '/tasks/approve', { ids: [one, two, two, three] })).body, { approved: 2 });
  assert.deepEqual([await status(one), await status(two), await status(three)], ['done', 'done', 'in_progress']);
  assert.equal((await notes(a, 'approved')).filter((n) => n.task_id === one).length, 1);
  assert.equal((await head.call('POST', '/tasks/approve', { ids: [one] })).body.approved, 0);

  // Fixed and sent again: no longer marked as sent back. Left alone instead, it is missed.
  assert.equal((await a.call('PATCH', `/tasks/${three}`, { status: 'in_review' })).status, 200);
  assert.equal((await a.call('GET', '/dashboard')).body.duties.find((d) => d.id === three).sent_back, null);
  await head.call('POST', `/tasks/${three}/review`, { decision: 'changes', comment: 'Still missing' });
  await markMissed(db, localDate(3));
  assert.equal(await status(three), 'missed');
  await db.run('DELETE FROM tasks WHERE id = ANY(?::int[])', [[one, two, three]]);
});

test('reminders: the day before, and on Tuesday for duties not started', async () => {
  const me = await signIn('support1@taskflow.local');
  const { id } = (await ops.call('POST', '/tasks', { title: 'Call the centers', assignee_id: me.user.id, due_date: localDate(1) })).body;
  await sendReminders(db);
  assert.equal((await notes(me, 'due_tomorrow')).filter((n) => n.task_id === id).length, 0, 'not on the day it was given');
  await db.run("UPDATE tasks SET created_at = '2026-01-01 08:00:00' WHERE id = ?", [id]);
  await sendReminders(db);
  await sendReminders(db);
  assert.equal((await notes(me, 'due_tomorrow')).filter((n) => n.task_id === id).length, 1);

  const next = shift(week, 7);
  await ensureWeeklyDuties(db, next);
  const [a, b] = [await signIn('assistant2@taskflow.local'), await signIn('assistant3@taskflow.local')];
  const started = await dutyOf(b.user.id, next);
  await db.run('UPDATE checklist_items SET done = 1 WHERE id = (SELECT MIN(id) FROM checklist_items WHERE task_id = ?)', [started.id]);
  await sendReminders(db, shift(next, 2)); // Monday: nothing
  assert.equal((await notes(a, 'duty_nudge')).length, 0);
  // Someone on leave that day is left alone.
  await db.run("INSERT INTO leave_requests (user_id, kind, starts_on, ends_on, status) VALUES (?, 'annual', ?, ?, 'approved')", [asst.user.id, shift(next, 3), shift(next, 3)]);
  await sendReminders(db, shift(next, 3)); // Tuesday
  await sendReminders(db, shift(next, 3));
  assert.equal((await notes(a, 'duty_nudge')).length, 1);
  assert.equal((await notes(b, 'duty_nudge')).length, 0, 'already started');
  assert.equal((await notes(asst, 'duty_nudge')).length, 0, 'on leave');
  await db.run('DELETE FROM tasks WHERE weekly_key = ?', [next]);
});

test('a role’s weekly list starts on a fresh week', () => {
  assert.equal(firstWeek('2026-12-26'), '2026-12-26'); // Saturday
  assert.equal(firstWeek('2026-12-27'), '2026-12-26'); // Sunday
  assert.equal(firstWeek('2026-12-28'), '2027-01-02'); // Monday: next Saturday
  assert.equal(firstWeek('2026-12-25'), '2026-12-26'); // Friday
});

test('managers switch on a weekly list for a role, from its SOP', async () => {
  const agent = await signIn('support1@taskflow.local');
  const lead = await signIn('cs.head@taskflow.local');
  assert.equal((await agent.call('PUT', '/duties/roles/cs_member', { on: true })).status, 403);
  assert.equal((await lead.call('PUT', '/duties/roles/assistant', { on: false })).status, 400, 'the assistants’ is built in');
  assert.equal((await lead.call('PUT', '/duties/roles/nope', { on: true })).status, 400);

  const on = await lead.call('PUT', '/duties/roles/cs_member', { on: true });
  assert.equal(on.status, 200);
  assert.equal(on.body.on.cs_member, firstWeek());
  assert.deepEqual(await weeklyRoles(db), { cs_member: firstWeek() });

  const next = firstWeek() === week ? week : shift(week, 7);
  if (next !== week) assert.equal(await dutyOf(agent.user.id), undefined, 'nothing for a week already half gone');
  await ensureWeeklyDuties(db, next);
  const duty = await dutyOf(agent.user.id, next);
  const steps = await db.all('SELECT text, required FROM checklist_items WHERE task_id = ? ORDER BY position', [duty.id]);
  assert.deepEqual(steps.map((s) => s.text), roleSopFor('cs_member', agent.user.language, {}).weekly);
  assert.ok(steps.every((s) => s.required));

  const off = await lead.call('PUT', '/duties/roles/cs_member', { on: false });
  assert.deepEqual(off.body.on, {});
  assert.equal(await ensureWeeklyDuties(db, shift(next, 7)) > 0, true, 'the assistants still get theirs');
  assert.equal(await dutyOf(agent.user.id, shift(next, 7)), undefined);
  assert.ok((await ops.call('GET', '/admin/audit')).body.some((a) => a.entity === 'weekly list' && a.action === 'switched on'));
});

test('the weekly lists the company asked for are switched on once', async () => {
  const { switchOnWeeklyLists } = await import('../src/bootstrap.js');
  // cs_member was switched off by its manager above: that stands.
  const ran = await Promise.all([switchOnWeeklyLists(db), switchOnWeeklyLists(db)]);
  assert.deepEqual(ran.sort(), [0, 6]);
  const on = await weeklyRoles(db);
  assert.deepEqual(Object.keys(on).sort(), ['content_quality', 'marketing_member', 'media_producer', 'ops_member', 'ops_qc', 'platform_member']);
  assert.ok(Object.values(on).every((from) => from === firstWeek()));

  // Everyone in those roles gets theirs, with steps, reviewed by their manager; their managers don't.
  await ensureWeeklyDuties(db, firstWeek());
  const people = await db.all("SELECT u.id, u.role, u.manager_id FROM users u WHERE u.active = 1 AND u.role IN ('marketing_member', 'platform_member', 'content_quality', 'ops_qc')");
  assert.ok(people.length >= 4);
  for (const p of people) {
    const duty = await dutyOf(p.id, firstWeek());
    assert.ok(duty, p.role);
    assert.equal(duty.reviewer_id, p.manager_id);
    assert.ok((await db.get('SELECT COUNT(*)::int AS n FROM checklist_items WHERE task_id = ?', [duty.id])).n >= 2);
  }
  assert.equal(await dutyOf((await db.get("SELECT id FROM users WHERE role = 'marketing_manager'")).id, firstWeek()), undefined);

  // A manager switching one off afterwards isn't overruled by the next start.
  assert.equal((await ops.call('PUT', '/duties/roles/ops_qc', { on: false })).status, 200);
  assert.equal(await switchOnWeeklyLists(db), 0);
  assert.ok(!('ops_qc' in (await weeklyRoles(db))));
});

test('without a cron secret the daily job still runs, at most every ten minutes', async () => {
  const id = await pastDuty(asst.user.id, lastWeek).catch(async () => (await dutyOf(asst.user.id, lastWeek)).id);
  await db.run("UPDATE tasks SET status = 'todo', missed_at = NULL WHERE id = ?", [id]);
  const run = async () => (await fetch(`${base}/cron/emails`)).json();
  assert.deepEqual(await run(), { ok: true });
  assert.equal(await status(id), 'missed');
  assert.deepEqual(await run(), { ok: true, skipped: true });
});
