import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { assignReviewers } from '../src/reviewers.js';
import { testDb } from './helpers.js';
import { DEMO_PASSWORD } from '../src/seed.js';
import { ROLES } from '../src/meta.js';

let db;
let server;
let base;
const tokens = {};

async function api(who, method, path, body) {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(who ? { authorization: `Bearer ${tokens[who]}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const EMAILS = {
  ceo: 'ceo@taskflow.local',
  ops: 'ops@taskflow.local',
  hoc: 'content.head@taskflow.local',
  ins1: 'instructor1@taskflow.local',
  ins2: 'instructor2@taskflow.local',
  cq: 'quality@taskflow.local',
  mkt1: 'marketing1@taskflow.local',
  cs: 'cs.head@taskflow.local',
  cs1: 'support1@taskflow.local',
  po: 'product@taskflow.local',
};
const ids = {};

before(async () => {
  db = await testDb();
  server = createApp({ db, secret: 'test-secret' }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  for (const [k, email] of Object.entries(EMAILS)) {
    const { body } = await api(null, 'POST', '/auth/login', { email, password: DEMO_PASSWORD });
    tokens[k] = body.token;
    ids[k] = body.user.id;
  }
});

after(async () => {
  server.close();
  await db.close();
});

test('login rejects bad credentials and unauthenticated requests', async () => {
  assert.equal((await api(null, 'POST', '/auth/login', { email: EMAILS.ceo, password: 'nope' })).status, 401);
  assert.equal((await api(null, 'GET', '/tasks')).status, 401);
});

test('CEO sees every task; an instructor only sees their own scope', async () => {
  const all = (await api('ceo', 'GET', '/tasks')).body;
  const mine = (await api('ins2', 'GET', '/tasks')).body;
  assert.ok(all.length > mine.length);
  // Instructor 2 is not in the marketing project, so cannot see marketing-only tasks.
  assert.ok(!mine.some((t) => t.title === 'Launch paid ads'));
  // ...but sees tasks in the Physics project they belong to.
  assert.ok(mine.some((t) => t.title === 'Record Lesson 2: Newton’s Laws'));
});

test('managers see their whole reporting line; leadership sees every team', async () => {
  const opsTasks = (await api('ops', 'GET', '/tasks?scope=team')).body;
  // Operations Manager -> Head of Content -> Instructors
  assert.ok(opsTasks.some((t) => t.assignee_id === ids.ins1));
  // A department head doesn't see another team's work…
  assert.ok(!(await api('hoc', 'GET', '/tasks')).body.some((t) => t.title === 'Design social media creatives'));
  // …leadership (the Operations Manager) sees and changes it.
  const marketing = (await api('ops', 'GET', '/tasks')).body.find((t) => t.title === 'Design social media creatives');
  assert.ok(marketing);
  const detail = (await api('ops', 'GET', `/tasks/${marketing.id}`)).body;
  assert.equal(detail.can_edit, true);
  assert.equal((await api('ops', 'PATCH', `/tasks/${marketing.id}`, { priority: 'low' })).status, 200);
});

test('hidden tasks return 404, not 403', async () => {
  const ads = (await api('ceo', 'GET', '/tasks')).body.find((t) => t.title === 'Launch paid ads');
  assert.equal((await api('ins2', 'GET', `/tasks/${ads.id}`)).status, 404);
});

test('assignment rules: members can assign to managers but not to unrelated peers', async () => {
  const toManager = await api('cs1', 'POST', '/tasks', { title: 'Students report broken quiz', type: 'bug', assignee_id: ids.po });
  assert.equal(toManager.status, 201);
  const toPeer = await api('cs1', 'POST', '/tasks', { title: 'Peer task', assignee_id: ids.mkt1 });
  assert.equal(toPeer.status, 403);
  const hocToInstructor = await api('hoc', 'POST', '/tasks', { title: 'Record bonus lesson', assignee_id: ids.ins2 });
  assert.equal(hocToInstructor.status, 201);
});

test('content review workflow: in_review -> changes -> approve', async () => {
  const created = await api('hoc', 'POST', '/tasks', {
    title: 'Record Lesson 9',
    type: 'content',
    assignee_id: ids.ins1,
  });
  assert.equal(created.status, 201);
  const id = created.body.id;

  // Assignee cannot skip review.
  assert.equal((await api('ins1', 'PATCH', `/tasks/${id}`, { status: 'done' })).status, 400);
  // The content SOP's required steps come first.
  const early = await api('ins1', 'PATCH', `/tasks/${id}`, { status: 'in_review' });
  assert.equal(early.status, 400);
  assert.equal(early.body.code, 'required_steps');
  assert.equal(early.body.details.steps[0], 'Write the script and get it approved by the Head of Content');
  const { checklist } = (await api('ins1', 'GET', `/tasks/${id}`)).body;
  // The assignee can't delete a required step to get past it.
  assert.equal((await api('ins1', 'DELETE', `/tasks/${id}/checklist/${checklist[0].id}`)).status, 403);
  for (const c of checklist.filter((c) => c.required)) await api('ins1', 'PATCH', `/tasks/${id}/checklist/${c.id}`, { done: true });
  assert.equal((await api('ins1', 'PATCH', `/tasks/${id}`, { status: 'in_review' })).status, 200);

  // Assignee cannot approve their own work.
  assert.equal((await api('ins1', 'POST', `/tasks/${id}/review`, { decision: 'approve' })).status, 403);

  // Reviewer requests changes (needs a comment).
  assert.equal((await api('hoc', 'POST', `/tasks/${id}/review`, { decision: 'changes' })).status, 400);
  const changes = await api('hoc', 'POST', `/tasks/${id}/review`, { decision: 'changes', comment: 'Captions are off by one slide' });
  assert.equal(changes.body.status, 'in_progress');

  const notes = (await api('ins1', 'GET', '/notifications')).body.items;
  assert.ok(notes.some((n) => n.type === 'changes_requested' && n.task_id === id));

  await api('ins1', 'PATCH', `/tasks/${id}`, { status: 'in_review' });
  const approved = await api('hoc', 'POST', `/tasks/${id}/review`, { decision: 'approve' });
  assert.equal(approved.body.status, 'done');
  assert.ok(approved.body.completed_at);
});

test('the reviewer is the assignee’s manager, whatever the request says', async () => {
  // Made by someone, for themselves or others, asking for another reviewer or for none.
  for (const [who, assignee, asked, manager] of [
    ['ins1', 'ins1', ids.ops, ids.hoc],
    ['ins1', 'ins1', null, ids.hoc],
    ['hoc', 'ins2', ids.cq, ids.hoc],
    ['ops', 'cs1', ids.ops, ids.cs],
    ['ceo', 'hoc', undefined, ids.ops],
  ]) {
    const made = await api(who, 'POST', '/tasks', { title: 'Reviewed by the manager', assignee_id: ids[assignee], reviewer_id: asked });
    assert.equal(made.status, 201);
    assert.equal(made.body.reviewer_id, manager, `${who} for ${assignee}`);
    await api(who, 'PATCH', `/tasks/${made.body.id}`, { reviewer_id: null, title: 'Still theirs' });
    assert.equal((await api(who, 'GET', `/tasks/${made.body.id}`)).body.reviewer_id, manager);
  }
  const { created } = (await api('po', 'POST', '/tasks/batch', { items: [{ title: 'One' }, { title: 'Two' }], assignee_id: ids.po, reviewer_id: ids.po, type: 'content_upload' })).body;
  const batch = await db.all("SELECT reviewer_id FROM tasks WHERE title IN ('One', 'Two')");
  assert.deepEqual(batch.map((t) => t.reviewer_id), [ids.ceo, ids.ceo], String(created));

  // Given to someone else: their manager reviews it.
  const t = (await api('ops', 'POST', '/tasks', { title: 'Moves teams', assignee_id: ids.ins1 })).body;
  assert.equal((await api('ops', 'PATCH', `/tasks/${t.id}`, { assignee_id: ids.cs1 })).body.reviewer_id, ids.cs);
  // The forms show who it will be.
  const list = (await api('hoc', 'GET', '/users/assignable')).body;
  assert.equal(list.find((u) => u.id === ids.ins1).reviewer.id, ids.hoc);
  assert.equal(list.find((u) => u.id === ids.ceo).reviewer, null);
});

test('with nobody above them, the Head of Company finishes their own work directly', async () => {
  const t = (await api('ceo', 'POST', '/tasks', { title: 'Solo task' })).body;
  assert.equal(t.reviewer_id, null);
  const sent = await api('ceo', 'PATCH', `/tasks/${t.id}`, { status: 'in_review' });
  assert.equal(sent.status, 400);
  assert.equal(sent.body.error, 'Nobody is above this person to review it. Mark it as done instead.');
  assert.equal((await api('ceo', 'PATCH', `/tasks/${t.id}`, { status: 'done' })).status, 200);
});

test('nobody approves or finishes their own work, whatever their role', async () => {
  // The Operations Manager can approve anyone’s work but theirs.
  const own = (await api('ops', 'POST', '/tasks', { title: 'Ops plan' })).body;
  assert.equal(own.reviewer_id, ids.ceo);
  assert.equal((await api('ops', 'PATCH', `/tasks/${own.id}`, { status: 'done' })).body.code, 'needs_review');
  assert.equal((await api('ops', 'PATCH', `/tasks/${own.id}`, { status: 'in_review' })).status, 200);
  assert.equal((await api('ops', 'GET', `/tasks/${own.id}`)).body.can_review, false);
  assert.equal((await api('ops', 'POST', `/tasks/${own.id}/review`, { decision: 'approve' })).status, 403);
  assert.equal((await api('ops', 'POST', '/tasks/approve', { ids: [own.id] })).status, 403);
  assert.equal((await api('ceo', 'POST', `/tasks/${own.id}/review`, { decision: 'approve' })).body.status, 'done');
  assert.equal((await api('ins1', 'POST', '/tasks', { title: 'Already did it', status: 'done' })).body.code, 'needs_review');
  // A manager can add their team’s finished work.
  assert.equal((await api('hoc', 'POST', '/tasks', { title: 'They did it', assignee_id: ids.ins1, status: 'done' })).status, 201);
});

test('only managers create projects; only admins create users', async () => {
  assert.equal((await api('ins1', 'POST', '/projects', { name: 'Nope' })).status, 403);
  const p = await api('hoc', 'POST', '/projects', { name: 'Chemistry 101', member_ids: [ids.ins2] });
  assert.equal(p.status, 201);
  assert.equal(p.body.department, 'content');
  assert.ok(p.body.members.some((m) => m.id === ids.ins2));

  assert.equal((await api('hoc', 'POST', '/users', { name: 'X', email: 'x@x.io', role: 'instructor', password: 'longenough' })).status, 403);
  const u = await api('ops', 'POST', '/users', { name: 'New Instructor', email: 'new@taskflow.local', role: 'instructor', manager_id: ids.hoc, password: 'longenough' });
  assert.equal(u.status, 201);
  assert.equal((await api('ops', 'POST', '/users', { name: 'Boss', email: 'b@taskflow.local', role: 'ceo', password: 'longenough' })).status, 403);
});

test('reporting loops are rejected', async () => {
  const res = await api('ceo', 'PATCH', `/users/${ids.ops}`, { manager_id: ids.ins1 });
  assert.equal(res.status, 400);
});

test('checklist, comments and dashboard', async () => {
  const t = (await api('ins2', 'POST', '/tasks', { title: 'Checklist task', checklist: ['one', 'two'] })).body;
  const detail = (await api('ins2', 'GET', `/tasks/${t.id}`)).body;
  assert.equal(detail.checklist.length, 2);
  await api('ins2', 'PATCH', `/tasks/${t.id}/checklist/${detail.checklist[0].id}`, { done: true });
  const c = await api('hoc', 'POST', `/tasks/${t.id}/comments`, { body: 'Looks good' });
  assert.equal(c.status, 201);
  const after = (await api('ins2', 'GET', `/tasks/${t.id}`)).body;
  assert.equal(after.checklist_done, 1);
  assert.equal(after.comments.length, 1);

  const dash = (await api('hoc', 'GET', '/dashboard')).body;
  assert.ok(Array.isArray(dash.team) && dash.team.length >= 3);
  const reports = (await api('ceo', 'GET', '/dashboard/reports')).body;
  assert.ok(reports.byDepartment.length >= 5);
});

test('review comments are written in the reviewer’s language', async () => {
  const t = (await api('ins1', 'POST', '/tasks', { title: 'Arabic review', status: 'in_review' })).body;
  assert.equal((await api('hoc', 'PATCH', `/users/${ids.hoc}`, { language: 'ar' })).status, 200);
  assert.equal((await api('hoc', 'POST', `/tasks/${t.id}/review`, { decision: 'changes', comment: 'أضف مثالًا' })).status, 200);
  const detail = (await api('ins1', 'GET', `/tasks/${t.id}`)).body;
  assert.equal(detail.comments.at(-1).body, '🔁 مطلوب تعديلات: أضف مثالًا');
  await api('hoc', 'PATCH', `/users/${ids.hoc}`, { language: 'en' });
});

test('reviewers follow the org chart', async () => {
  const reviewer = async (id) => (await db.get('SELECT reviewer_id FROM tasks WHERE id = ?', [id])).reviewer_id;
  const open = (await api('ins2', 'POST', '/tasks', { title: 'Open while the chart changes' })).body.id;
  const waiting = (await api('ins2', 'POST', '/tasks', { title: 'Waiting while the chart changes', status: 'in_review' })).body.id;
  const finished = (await api('hoc', 'POST', '/tasks', { title: 'Finished before', assignee_id: ids.ins2, status: 'done' })).body.id;
  assert.equal(await reviewer(open), ids.hoc);

  // A new manager takes over what isn’t finished.
  assert.equal((await api('ops', 'PATCH', `/users/${ids.ins2}`, { manager_id: ids.po })).status, 200);
  assert.deepEqual([await reviewer(open), await reviewer(waiting), await reviewer(finished)], [ids.po, ids.po, ids.hoc]);
  assert.equal((await api('hoc', 'POST', `/tasks/${waiting}/review`, { decision: 'approve' })).status, 404);

  // Reporting to someone who isn’t a manager: the next manager above.
  assert.equal((await api('ops', 'PATCH', `/users/${ids.ins2}`, { manager_id: ids.ins1 })).status, 200);
  assert.equal(await reviewer(open), ids.hoc);
  // The manager leaves: the next one up.
  assert.equal((await api('ops', 'PATCH', `/users/${ids.hoc}`, { active: false })).status, 200);
  assert.equal(await reviewer(waiting), ids.ops);
  assert.equal((await api('ops', 'PATCH', `/users/${ids.hoc}`, { active: true })).status, 200);
  assert.equal((await api('ops', 'PATCH', `/users/${ids.ins2}`, { manager_id: ids.hoc })).status, 200);
  assert.equal(await reviewer(waiting), ids.hoc);

  // Tasks from before this rule: open ones are put right, finished ones left as they were.
  await db.run('UPDATE tasks SET reviewer_id = NULL WHERE id = ANY(?::int[])', [[open, waiting]]);
  await db.run('UPDATE tasks SET reviewer_id = ? WHERE id = ?', [ids.cq, finished]);
  assert.ok((await assignReviewers(db)) >= 2);
  assert.equal(await assignReviewers(db), 0, 'nothing left to change');
  assert.deepEqual([await reviewer(open), await reviewer(waiting), await reviewer(finished)], [ids.hoc, ids.hoc, ids.cq]);
  // Reopened, it goes back to the manager.
  assert.equal((await api('hoc', 'PATCH', `/tasks/${finished}`, { status: 'in_progress' })).body.reviewer_id, ids.hoc);
});

test('each team sees its own team alone; leadership and the Operations Manager see everyone', async () => {
  const everyone = (await api('ceo', 'GET', '/users')).body;
  assert.ok(everyone.some((u) => u.role === 'cs_head') && everyone.some((u) => u.role === 'instructor') && everyone.some((u) => u.role === 'product_owner'));
  assert.equal((await api('ops', 'GET', '/users')).body.length, everyone.length);

  // Your own team, plus the managers you report to up to the top (not their teams).
  const dept = (people, d, above = []) => people.every((u) => u.department === d || above.includes(u.id));
  const mine = (await api('ins1', 'GET', '/users')).body;
  assert.ok(mine.length >= 4 && dept(mine, 'content', [ids.ops, ids.ceo]), 'an instructor sees the content team and their managers');
  assert.ok(mine.some((u) => u.id === ids.hoc) && mine.some((u) => u.id === ids.ins2) && mine.some((u) => u.id === ids.ops));
  const cs = (await api('cs1', 'GET', '/users')).body;
  assert.ok(cs.length >= 4 && dept(cs, 'customer_service', [ids.ceo]));
  const mkt = (await api('mkt1', 'GET', '/users')).body;
  assert.ok(dept(mkt, 'marketing', [ids.ceo]));

  // A person's page is the same: another team's member isn't found, your own team's is.
  assert.equal((await api('ins1', 'GET', `/users/${ids.cs1}`)).status, 404);
  assert.equal((await api('ins1', 'GET', `/users/${ids.ins2}`)).status, 200);
  assert.equal((await api('ins1', 'GET', `/users/${ids.ins1}`)).status, 200);
  assert.equal((await api('ceo', 'GET', `/users/${ids.cs1}`)).status, 200);
});

test('task filters: due-date presets and a custom range', async () => {
  const { localDate } = await import('../src/time.js');
  const { weekStart } = await import('../src/weekly.js');
  const add = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
  const today = localDate();
  const start = weekStart(today);
  const make = async (title, due) => (await api('ceo', 'POST', '/tasks', { title: `Filter ${title}`, due_date: due, assignee_id: ids.ceo })).body.id;
  const made = {
    tomorrow: await make('tomorrow', add(today, 1)),
    thisWeekEnd: await make('this week end', add(start, 6)),
    nextWeekStart: await make('next week start', add(start, 7)),
    nextWeekEnd: await make('next week end', add(start, 13)),
    farAway: await make('far away', add(today, 90)),
  };
  const titles = async (query) => (await api('ceo', 'GET', `/tasks?q=Filter&${query}`)).body.map((t) => t.id);

  assert.ok((await titles('due=tomorrow')).includes(made.tomorrow));
  assert.ok(!(await titles('due=tomorrow')).includes(made.farAway));
  const thisWeek = await titles('due=thisweek');
  assert.ok(thisWeek.includes(made.thisWeekEnd) && !thisWeek.includes(made.nextWeekStart));
  const nextWeek = await titles('due=nextweek');
  assert.ok(nextWeek.includes(made.nextWeekStart) && nextWeek.includes(made.nextWeekEnd) && !nextWeek.includes(made.thisWeekEnd) && !nextWeek.includes(made.farAway));

  // A custom range, with either end open.
  const range = await titles(`due=custom&from=${add(start, 7)}&to=${add(start, 13)}`);
  // (On the last day of the week, "tomorrow" is also the first day of next week, so only check what must and must not be in it.)
  assert.ok(range.includes(made.nextWeekStart) && range.includes(made.nextWeekEnd));
  assert.ok(!range.includes(made.thisWeekEnd) && !range.includes(made.farAway));
  assert.ok((await titles(`from=${add(today, 60)}`)).includes(made.farAway));
  assert.ok(!(await titles(`to=${add(today, 60)}`)).includes(made.farAway));
  assert.equal((await api('ceo', 'GET', '/tasks?from=soon')).status, 400);
  const month = await titles('due=month');
  assert.ok(!month.includes(made.farAway));
});
