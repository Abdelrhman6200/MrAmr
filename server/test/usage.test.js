// Usage tracking: sign-ins, last seen, pages opened and changes made, and who may read them.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { DEMO_PASSWORD } from '../src/seed.js';
import { deviceOf, pageLabel } from '../src/usage.js';
import { describeEvent } from '../../client/src/usageLabels.js';
import { testDb } from './helpers.js';

let db;
let server;
let base;
const as = {};

async function signIn(email, password = DEMO_PASSWORD, ua = 'Mozilla/5.0 (Linux; Android 14) Chrome/126.0 Mobile Safari/537.36') {
  const res = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': ua }, body: JSON.stringify({ email, password }) });
  const { token, user } = await res.json();
  const call = async (method, path, body) => {
    const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const type = r.headers.get('content-type') || '';
    return { status: r.status, body: type.includes('json') ? await r.json().catch(() => null) : await r.text() };
  };
  return { user, call, status: res.status };
}

before(async () => {
  db = await testDb();
  server = createApp({ db, secret: 'test-secret' }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}/api`;
  as.ceo = await signIn('ceo@taskflow.local');
  as.ins1 = await signIn('instructor1@taskflow.local');
});

after(async () => {
  server.close();
  await db.close();
});

const events = async (query = '') => (await as.ceo.call('GET', `/admin/usage/events${query}`)).body;
const person = async (id) => (await as.ceo.call('GET', '/admin/usage/people')).body.people.find((p) => p.id === id);

test('labels hide ids and devices are summarised', () => {
  assert.equal(pageLabel('/projects/42'), '/projects/:id');
  assert.equal(pageLabel('/team?tab=leave&x=1'), '/team?tab=leave');
  assert.equal(pageLabel('/tasks/'), '/tasks');
  assert.equal(pageLabel('/'), '/');
  assert.equal(pageLabel('https://evil.example/'), null);
  assert.equal(pageLabel('/a b'), null);
  assert.equal(pageLabel(undefined), null);
  assert.equal(deviceOf('Mozilla/5.0 (Linux; Android 14) Chrome/126.0 Mobile Safari/537.36'), 'Chrome · Android');
  assert.equal(deviceOf('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Safari/604.1'), 'Safari · iOS');
  assert.equal(deviceOf(''), '');
  assert.equal(describeEvent({ kind: 'view', label: '/team?tab=leave' }, 'en'), 'Opened the team chart (leave)');
  assert.equal(describeEvent({ kind: 'action', label: 'POST /tasks', status: 201 }, 'en'), 'Created a task');
  assert.equal(describeEvent({ kind: 'action', label: 'POST /tasks', status: 403 }, 'en'), 'Created a task — failed');
  assert.equal(describeEvent({ kind: 'action', label: 'PATCH /widgets/:id', status: 200 }, 'en'), 'Updated widgets');
});

test('a sign-in is recorded with the device, and sets last seen', async () => {
  const mine = (await events('?kind=sign_in')).filter((e) => e.user_id === as.ins1.user.id);
  assert.equal(mine.length, 1);
  assert.equal(mine[0].device, 'Chrome · Android');
  assert.ok((await person(as.ins1.user.id)).last_seen_at);
  assert.equal((await person(as.ins1.user.id)).sign_ins, 1);
});

test('wrong passwords on a real account are kept; typed emails that match nobody are not', async () => {
  const bad = await signIn('instructor1@taskflow.local', 'not-the-password');
  assert.equal(bad.status, 401);
  await signIn('nobody@example.com', 'whatever');
  const failed = await events('?kind=sign_in_failed');
  assert.equal(failed.length, 1);
  assert.equal(failed[0].user_id, as.ins1.user.id);
  assert.equal(failed[0].label, 'wrong password');
  assert.ok(!JSON.stringify(await events()).includes('nobody@example.com'));
});

test('changes are logged with how they ended; reading is not', async () => {
  const before = (await events('?kind=action')).length;
  await as.ins1.call('GET', '/tasks');
  await as.ins1.call('GET', '/projects');
  assert.equal((await events('?kind=action')).length, before, 'reads are not logged');

  const made = await as.ins1.call('POST', '/tasks', { title: 'Tracked task' });
  assert.equal(made.status, 201);
  await as.ins1.call('POST', `/tasks/${made.body.id}/comments`, { body: 'hello' });
  await as.ins1.call('PATCH', `/tasks/${made.body.id}`, { priority: 'high' });
  const refused = await as.ins1.call('POST', '/users', { name: 'x', email: 'x@y.zz', role: 'instructor', password: DEMO_PASSWORD });
  assert.equal(refused.status, 403);

  const log = (await events('?kind=action')).filter((e) => e.user_id === as.ins1.user.id);
  const find = (label) => log.find((e) => e.label === label);
  assert.equal(find('POST /tasks').status, 201);
  assert.equal(find('PATCH /tasks/:id').entity_id, made.body.id);
  assert.ok(find('POST /tasks/:id/comments'));
  assert.equal(find('POST /users').status, 403, 'a refused change is kept, with its result');
  assert.ok(!JSON.stringify(log).includes('Tracked task') && !JSON.stringify(log).includes('hello'), 'nothing typed is stored');
});

test('pages opened are recorded without ids; junk is refused', async () => {
  assert.equal((await as.ins1.call('POST', '/usage/view', { path: '/projects/17?tab=people' })).status, 204);
  assert.equal((await as.ins1.call('POST', '/usage/view', { path: 'javascript:alert(1)' })).status, 400);
  assert.equal((await as.ins1.call('POST', '/usage/view', {})).status, 400);
  const views = (await events('?kind=view')).filter((e) => e.user_id === as.ins1.user.id);
  assert.equal(views.length, 1);
  assert.equal(views[0].label, '/projects/:id?tab=people');
  // Opening a page is not itself logged as a change.
  assert.equal((await events('?kind=action')).filter((e) => e.label.startsWith('POST /usage')).length, 0);
});

test('last seen moves when someone uses the app, not when a tab polls for notifications', async () => {
  const old = '2026-01-01 00:00:00';
  const seen = async () => (await db.get('SELECT last_seen_at FROM users WHERE id = ?', [as.ins1.user.id])).last_seen_at;
  await db.run('UPDATE users SET last_seen_at = ? WHERE id = ?', [old, as.ins1.user.id]);
  assert.equal((await as.ins1.call('GET', '/notifications')).status, 200);
  assert.equal(await seen(), old, 'the 30-second poll is not use');
  assert.equal((await as.ins1.call('GET', '/tasks')).status, 200);
  assert.ok((await seen()) > old, 'opening something is');
  // Fresh enough: no new write.
  const now = await seen();
  await as.ins1.call('GET', '/tasks');
  assert.equal(await seen(), now);
});

test('only leadership reads the usage, and people lists never show last seen', async () => {
  for (const path of ['/admin/usage/people', '/admin/usage/events', '/admin/usage/export']) {
    assert.equal((await as.ins1.call('GET', path)).status, 403, path);
    assert.equal((await as.ceo.call('GET', path)).status, 200, path);
  }
  for (const who of ['ceo', 'ins1']) {
    const users = (await as[who].call('GET', '/users')).body;
    assert.ok(users.every((u) => !('last_seen_at' in u)), who);
    assert.ok(!('last_seen_at' in (await as[who].call('GET', '/auth/me')).body.user), who);
  }
  const ops = await signIn('ops@taskflow.local');
  assert.equal((await ops.call('GET', '/admin/usage/people')).status, 200, 'the Operations Manager is leadership');
});

test('events filter by person, kind and day, and page backwards', async () => {
  const mine = await events(`?user_id=${as.ins1.user.id}`);
  assert.ok(mine.length > 5 && mine.every((e) => e.user_id === as.ins1.user.id));
  assert.ok(mine.every((e, i) => i === 0 || mine[i - 1].id > e.id), 'newest first');
  assert.ok((await events('?kind=view')).every((e) => e.kind === 'view'));
  assert.equal((await as.ceo.call('GET', '/admin/usage/events?kind=nope')).status, 400);
  const today = new Date().toISOString().slice(0, 10);
  assert.ok((await events(`?from=${today}&to=${today}`)).length > 0);
  assert.equal((await events('?from=2020-01-01&to=2020-01-31')).length, 0);
  const page = await events(`?before=${mine[2].id}&user_id=${as.ins1.user.id}`);
  assert.ok(page.every((e) => e.id < mine[2].id));
});

test('the spreadsheet has readable rows in local time', async () => {
  const res = await as.ceo.call('GET', `/admin/usage/export?user_id=${as.ins1.user.id}`);
  assert.equal(res.status, 200);
  const lines = res.body.replace(/^\uFEFF/, '').trim().split('\r\n');
  assert.equal(lines[0], 'Date,Time,Person,What,Device,Result');
  assert.ok(lines.length > 5);
  assert.ok(lines.some((l) => l.includes('Created a task')));
  assert.ok(lines.some((l) => l.includes('Signed in') && l.includes('Chrome · Android')));
  assert.ok(lines.every((l, i) => i === 0 || /^\d{4}-\d{2}-\d{2},\d{2}:\d{2}:\d{2},/.test(l)));
});

test('the people summary counts what each person did', async () => {
  const p = await person(as.ins1.user.id);
  assert.ok(p.sign_ins >= 1 && p.failed_sign_ins === 1 && p.views === 1 && p.actions >= 4);
  assert.ok(p.last_seen_at && p.last_sign_in);
  const idle = (await as.ceo.call('GET', '/admin/usage/people')).body.people.find((x) => x.role === 'cs_member');
  assert.equal(idle.last_seen_at, null);
  assert.equal(idle.sign_ins + idle.views + idle.actions, 0);
  assert.ok((await as.ceo.call('GET', '/admin/usage/people')).body.since);
});
