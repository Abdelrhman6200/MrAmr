// The operator key: lets an assistant manage people without anyone signing in, within strict limits.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { DEMO_PASSWORD } from '../src/seed.js';
import { isOperatorKey } from '../src/operator.js';
import { ownPassword, testDb } from './helpers.js';

const KEY = 'k'.repeat(20) + 'Operator-Key-For-Tests-1234567890';
let db;
let server;
let base;
let ceo;
let ins1;

const call = async (token, method, path, body, headers = {}) => {
  const r = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const type = r.headers.get('content-type') || '';
  return { status: r.status, body: type.includes('json') ? await r.json().catch(() => null) : await r.text() };
};
const op = (method, path, body, key = KEY) => call(null, method, path, body, { 'x-operator-key': key });
const signIn = async (email) => {
  const r = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password: DEMO_PASSWORD }) });
  return ownPassword(base, await r.json());
};

before(async () => {
  db = await testDb();
  server = createApp({ db, secret: 'test-secret' }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}/api`;
  ceo = await signIn('ceo@taskflow.local');
  ins1 = await signIn('instructor1@taskflow.local');
  process.env.OPERATOR_KEY = KEY;
});

after(async () => {
  delete process.env.OPERATOR_KEY;
  server.close();
  await db.close();
});

test('the key works only when the deployment sets a long one and it matches', async () => {
  assert.equal(isOperatorKey(KEY, { OPERATOR_KEY: KEY }), true);
  assert.equal(isOperatorKey('wrong', { OPERATOR_KEY: KEY }), false);
  assert.equal(isOperatorKey(KEY, {}), false);
  assert.equal(isOperatorKey('short', { OPERATOR_KEY: 'short' }), false, 'a short key is never accepted');
  assert.equal(isOperatorKey(undefined, { OPERATOR_KEY: KEY }), false);

  assert.equal((await op('GET', '/users?all=1')).status, 200);
  assert.equal((await op('GET', '/users?all=1', null, 'wrong')).status, 401);
  assert.equal((await call(null, 'GET', '/users?all=1')).status, 401);

  delete process.env.OPERATOR_KEY;
  assert.equal((await op('GET', '/users?all=1')).status, 401, 'off when the setting is absent');
  process.env.OPERATOR_KEY = 'short';
  assert.equal((await op('GET', '/users?all=1', null, 'short')).status, 401);
  process.env.OPERATOR_KEY = KEY;
});

test('a signed-in person is unaffected by the header (sessions win)', async () => {
  const r = await call(ins1, 'GET', '/tasks', null, { 'x-operator-key': KEY });
  assert.equal(r.status, 200);
  const nope = await call(ins1, 'GET', '/users?all=1', null, { 'x-operator-key': KEY });
  assert.equal(nope.status, 200);
  assert.ok(!nope.body.some((u) => u.active === false), 'an instructor still only sees their own people');
});

test('it manages people but nothing else', async () => {
  for (const [method, path] of [['GET', '/tasks'], ['GET', '/projects'], ['POST', '/tasks'], ['GET', '/admin/backup'], ['POST', '/admin/sample'], ['GET', '/dashboard'], ['POST', '/usage/view'], ['GET', '/calls']]) {
    const r = await op(method, path, method === 'POST' ? {} : undefined);
    assert.equal(r.status, 403, `${method} ${path} should be refused`);
  }
  assert.equal((await op('GET', '/admin/usage/people')).status, 200);
  assert.equal((await op('GET', '/admin/usage/events')).status, 200);
  assert.equal((await op('GET', '/admin/audit')).status, 200);
});

test('it adds and moves people, and the audit log says who did it', async () => {
  const people = (await op('GET', '/users?all=1')).body;
  const ins = people.find((u) => u.email === 'instructor1@taskflow.local');
  const ops = people.find((u) => u.role === 'ops_manager');
  assert.ok(ins && ops);

  const created = await op('POST', '/users', { name: 'Test Person', email: 'test.person@example.com', password: 'a-long-password', role: 'assistant', manager_id: ops.id });
  assert.equal(created.status, 201);
  const moved = await op('PATCH', `/users/${created.body.id}`, { manager_id: ins.id, title: 'Chemistry Major' });
  assert.equal(moved.status, 200);
  assert.equal(moved.body.manager_id, ins.id);

  const log = (await call(ceo, 'GET', '/admin/audit')).body;
  const entry = log.find((e) => e.entity === 'user' && e.entity_id === created.body.id && e.action === 'updated');
  assert.equal(entry.user_name, 'Claude (operator key)');
  assert.equal(entry.detail.via, 'operator key');
  assert.equal(entry.user_id, null);

  const feed = (await call(ceo, 'GET', '/admin/usage/events?kind=action')).body;
  const row = feed.find((e) => e.label === 'PATCH /users/:id' && e.entity_id === created.body.id);
  assert.equal(row.user_name, 'Claude (operator key)');
  assert.equal(row.device, 'Operator key');
});

test('it can remove a duplicate Head of Company but not touch its credentials', async () => {
  const dup = await call(ceo, 'POST', '/users', { name: 'Duplicate Head', email: 'dup.head@example.com', password: 'a-long-password', role: 'ceo' });
  assert.equal(dup.status, 201);
  const id = dup.body.id;

  for (const field of [{ password: 'another-long-password' }, { email: 'x@example.com' }, { role: 'assistant' }, { is_admin: true }]) {
    const r = await op('PATCH', `/users/${id}`, field);
    assert.equal(r.status, 403, `changing ${Object.keys(field)[0]} must be refused`);
  }
  assert.equal((await op('POST', `/users/${id}/reset-link`)).status, 403, 'no reset link for a Head of Company');
  assert.equal((await op('POST', '/users', { name: 'New Head', email: 'new.head@example.com', password: 'a-long-password', role: 'ceo' })).status, 403, 'cannot create a Head of Company');

  const renamed = await op('PATCH', `/users/${id}`, { name: 'Duplicate (old)' });
  assert.equal(renamed.status, 200);
  const off = await op('PATCH', `/users/${id}`, { active: false });
  assert.equal(off.status, 200);
  assert.equal(off.body.active, false);

  // The one that remains can't be switched off: a company always keeps a Head.
  const original = (await op('GET', '/users?all=1')).body.find((u) => u.email === 'ceo@taskflow.local');
  const last = await op('PATCH', `/users/${original.id}`, { active: false });
  assert.equal(last.status, 400);
  assert.match(last.body.error, /another Head of Company/);
  assert.equal((await call(ceo, 'GET', '/auth/me')).status, 200, 'the real Head of Company is still active');
});

test('without the key, nothing about Head-of-Company accounts changed for admins', async () => {
  const admin = await signIn('ops@taskflow.local');
  const people = (await call(ceo, 'GET', '/users?all=1')).body;
  const head = people.find((u) => u.email === 'ceo@taskflow.local');
  const r = await call(admin, 'PATCH', `/users/${head.id}`, { active: false });
  assert.equal(r.status, 403);
});

test('an admin account can remove a spare Head of Company, within the same limits', async () => {
  const make = async (name, email, role, extra = {}) => (await call(ceo, 'POST', '/users', { name, email, password: DEMO_PASSWORD, role, ...extra })).body;
  const adminUser = await make('Admin Person', 'admin.person@example.com', 'sysops_manager');
  assert.equal((await call(ceo, 'PATCH', `/users/${adminUser.id}`, { is_admin: true })).status, 200);
  const admin = await signIn('admin.person@example.com');
  const headId = (await call(ceo, 'GET', '/auth/me')).body.user.id;

  const spare = await make('Spare Head', 'spare.head@example.com', 'ceo');
  const staff = await make('Under Spare', 'under.spare@example.com', 'assistant', { manager_id: spare.id });
  const path = `/users/${spare.id}`;

  for (const field of [{ email: 'x@example.com' }, { password: 'another-long-password' }, { role: 'assistant' }, { is_admin: true }, { manager_id: headId }]) {
    assert.equal((await call(admin, 'PATCH', path, field)).status, 403, `${Object.keys(field)[0]} stays with the Head of Company`);
  }
  assert.equal((await call(admin, 'PATCH', path, { language: 'ar', title: 'Spare' })).status, 200);
  const blocked = await call(admin, 'PATCH', path, { active: false });
  assert.equal(blocked.status, 400);
  assert.match(blocked.body.error, /Move the people who report/);

  assert.equal((await call(admin, 'PATCH', `/users/${staff.id}`, { manager_id: headId })).status, 200);
  const off = await call(admin, 'PATCH', path, { active: false });
  assert.equal(off.status, 200);
  assert.equal(off.body.active, false);
  assert.equal((await call(admin, 'PATCH', path, { active: true })).status, 403, 'only a Head of Company brings it back');
  assert.equal((await call(ceo, 'PATCH', path, { active: true })).status, 200);
});
