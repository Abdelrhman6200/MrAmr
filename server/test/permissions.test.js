// Who may do and see what, by level and department (the access audit).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { DEMO_PASSWORD } from '../src/seed.js';
import { localDate } from '../src/time.js';
import { ownPassword, testDb } from './helpers.js';

let db;
let server;
let base;
const as = {};

async function signIn(email, password = DEMO_PASSWORD) {
  const res = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
  const session = await res.json();
  const { user } = session;
  const token = await ownPassword(base, session);
  assert.ok(token, `signed in as ${email}`);
  const call = async (method, path, body) => {
    const r = await fetch(base + path, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  return { user, call };
}

before(async () => {
  db = await testDb();
  server = createApp({ db, secret: 'test-secret' }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}/api`;
  for (const [key, email] of Object.entries({
    ceo: 'ceo@taskflow.local',
    ops: 'ops@taskflow.local',
    hoc: 'content.head@taskflow.local',
    ins1: 'instructor1@taskflow.local',
    acad: 'academic.head@taskflow.local',
    asst1: 'assistant1@taskflow.local',
    cs: 'cs.head@taskflow.local',
    po: 'product@taskflow.local',
    plat1: 'platform1@taskflow.local',
  }))
    as[key] = await signIn(email);
  // Two roles the demo team doesn't have.
  for (const [key, email, role, manager] of [
    ['halls', 'halls@taskflow.local', 'halls_head', as.acad.user.id],
    ['opsm', 'ops.member@taskflow.local', 'ops_member', as.ops.user.id],
  ]) {
    const r = await as.ceo.call('POST', '/users', { name: key, email, role, manager_id: manager, password: DEMO_PASSWORD });
    assert.equal(r.status, 201);
    as[key] = await signIn(email);
  }
});

after(async () => {
  server.close();
  await db.close();
});

test('an operations team member reads marks and platform numbers but changes neither', async () => {
  const { opsm } = as;
  assert.equal((await opsm.call('GET', '/grades/assessments')).status, 200);
  assert.equal((await opsm.call('POST', '/grades/assessments', { max_mark: 10, title: 'x' })).status, 403);
  assert.equal((await opsm.call('GET', '/grades/mistakes')).status, 200);
  assert.equal((await opsm.call('GET', '/platform/stats')).status, 200);
  assert.equal((await opsm.call('PUT', `/platform/stats/${localDate()}`, {})).status, 403);
  // Leadership still does both.
  assert.notEqual((await as.ops.call('POST', '/grades/assessments', {})).status, 403);
  assert.notEqual((await as.ops.call('PUT', `/platform/stats/${localDate()}`, {})).status, 403);
});

test("students' platform progress is for product, customer service and leadership", async () => {
  for (const who of ['acad', 'hoc', 'asst1', 'ins1']) assert.equal((await as[who].call('GET', '/platform/progress')).status, 403, who);
  for (const who of ['po', 'plat1', 'cs', 'ops', 'ceo']) assert.equal((await as[who].call('GET', '/platform/progress')).status, 200, who);
});

test('the Head of Exam Halls leads the assistants: assigns them work and reviews it', async () => {
  const { halls, asst1, acad } = as;
  const assignable = (await halls.call('GET', '/users/assignable')).body;
  assert.ok(assignable.some((u) => u.id === asst1.user.id), 'can assign an assistant');
  const reviewers = (await halls.call('GET', '/users/reviewers')).body;
  assert.ok(reviewers.some((u) => u.id === halls.user.id), 'is a reviewer');
  const made = await halls.call('POST', '/tasks', { title: 'Proctor hall B', type: 'exam_proctoring', assignee_id: asst1.user.id, reviewer_id: halls.user.id });
  assert.equal(made.status, 201);
  // …but follows the department head's procedures.
  assert.equal((await halls.call('PUT', '/sops/exam_halls', { steps: ['x'] })).status, 403);
  assert.equal((await acad.call('PUT', '/sops/exam_halls', { steps: [] })).status, 200);
});

test('pick lists carry no contact details', async () => {
  for (const path of ['/users/reviewers', '/users/assignable']) {
    const rows = (await as.ins1.call('GET', path)).body;
    assert.ok(rows.length > 0, path);
    for (const u of rows) {
      assert.equal(u.email, undefined, path);
      assert.equal(u.phone, undefined, path);
    }
  }
});

test('people see their own managers, up to the top', async () => {
  const ids = new Set((await as.ins1.call('GET', '/users')).body.map((u) => u.id));
  for (const who of ['hoc', 'ops', 'ceo']) assert.ok(ids.has(as[who].user.id), who);
  assert.ok(!ids.has(as.cs.user.id), 'not another team');
});

test('leadership sees every leave request; a member sees only their own', async () => {
  const from = localDate(30);
  assert.equal((await as.ins1.call('POST', '/leave', { kind: 'annual', starts_on: from, ends_on: from })).status, 201);
  const ops = (await as.ops.call('GET', '/leave')).body;
  const request = ops.team.find((l) => l.user_id === as.ins1.user.id);
  assert.ok(request, 'the Operations Manager sees it');
  assert.equal(request.can_decide, true);
  assert.deepEqual((await as.asst1.call('GET', '/leave')).body.team, []);
});

test("a deputy acting for a customer service manager gets the calls they run", async () => {
  const { plat1, cs, ceo } = as;
  assert.equal((await plat1.call('GET', '/calls/agents')).status, 403);
  const today = localDate();
  const d = await ceo.call('POST', '/delegations', { user_id: cs.user.id, deputy_id: plat1.user.id, starts_on: today, ends_on: today });
  assert.equal(d.status, 201);
  assert.equal((await plat1.call('GET', '/calls/agents')).status, 200);
  await ceo.call('DELETE', `/delegations/${d.body.id}`);
  assert.equal((await plat1.call('GET', '/calls/agents')).status, 403);
});

test('the Operations Manager uses calls and changes any team’s work', async () => {
  assert.equal((await as.ops.call('GET', '/calls/agents')).status, 200);
  const t = (await as.cs.call('POST', '/tasks', { title: 'CS-only task', assignee_id: as.cs.user.id })).body;
  assert.equal((await as.ops.call('PATCH', `/tasks/${t.id}`, { priority: 'urgent' })).status, 200);
});

test('anyone marked admin has leadership rights, whatever their role', async () => {
  const { po, ceo, ins1 } = as;
  assert.equal((await po.call('GET', '/admin/audit')).status, 403);
  // Only leadership marks someone admin.
  assert.equal((await ins1.call('PATCH', `/users/${po.user.id}`, { is_admin: true })).status, 403);
  const marked = await ceo.call('PATCH', `/users/${po.user.id}`, { is_admin: true });
  assert.equal(marked.status, 200);
  assert.equal(marked.body.is_admin, true);
  assert.equal((await po.call('GET', '/admin/audit')).status, 200);
  assert.equal((await po.call('GET', '/grades/assessments')).status, 200);
  assert.equal((await po.call('GET', '/calls/agents')).status, 200);
  const all = (await ceo.call('GET', '/tasks')).body.length;
  assert.equal((await po.call('GET', '/tasks')).body.length, all);
  // Nobody takes their own admin rights away.
  assert.equal((await po.call('PATCH', `/users/${po.user.id}`, { is_admin: false })).status, 400);
  assert.equal((await ceo.call('PATCH', `/users/${po.user.id}`, { is_admin: false })).status, 200);
  assert.equal((await po.call('GET', '/admin/audit')).status, 403);
});

test('new accounts start in the language of the admin who adds them; no default title is stored', async () => {
  const { ops } = as;
  await ops.call('PATCH', `/users/${ops.user.id}`, { language: 'ar' });
  const made = await ops.call('POST', '/users', { name: 'Arabic Agent', email: 'ar.agent@taskflow.local', role: 'cs_member', password: DEMO_PASSWORD });
  assert.equal(made.status, 201);
  assert.equal(made.body.language, 'ar');
  assert.equal(made.body.title, null);
  await ops.call('PATCH', `/users/${ops.user.id}`, { language: 'en' });
});

// Last: it moves the Head of Company out of the role.
test('a Head of Company hands over the role and stays an admin', async () => {
  const { ceo } = as;
  const me = `/users/${ceo.user.id}`;
  assert.equal((await ceo.call('PATCH', me, { role: 'sysops_manager' })).body.error, 'You cannot change your own role');
  assert.equal((await ceo.call('PATCH', me, { role: 'sysops_manager', is_admin: true })).body.error, 'Add another Head of Company first');
  const head = await ceo.call('POST', '/users', { name: 'New Head', email: 'new.head@taskflow.local', role: 'ceo', password: DEMO_PASSWORD });
  assert.equal(head.status, 201);
  const moved = await ceo.call('PATCH', me, { role: 'sysops_manager', is_admin: true, manager_id: head.body.id });
  assert.equal(moved.status, 200);
  assert.equal(moved.body.role, 'sysops_manager');
  assert.equal((await ceo.call('GET', '/admin/audit')).status, 200);
  assert.equal((await ceo.call('GET', '/users?all=1')).status, 200);
  // An admin may rename or retitle a Head of Company account, but its credentials, role and
  // the company's only Head are still the Head of Company's.
  const hp = `/users/${head.body.id}`;
  assert.equal((await ceo.call('PATCH', hp, { title: 'Head of Company' })).status, 200);
  assert.equal((await ceo.call('PATCH', hp, { email: 'x@taskflow.local' })).status, 403);
  assert.equal((await ceo.call('PATCH', hp, { password: 'a-new-password' })).status, 403);
  assert.equal((await ceo.call('PATCH', hp, { role: 'assistant' })).status, 403);
  assert.equal((await ceo.call('PATCH', hp, { active: false })).body.error, 'Add another Head of Company first');
});
