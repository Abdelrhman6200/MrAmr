import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { testDb } from './helpers.js';
import { DEMO_PASSWORD } from '../src/seed.js';
import { createMailer, dispatchNotificationEmails } from '../src/mail.js';
import { isWeakPassword } from '../src/passwords.js';
import { ensureSchema } from '../src/db.js';

const outbox = [];
const fakeMailer = { enabled: true, send: async (msg) => outbox.push(msg) };
let db;
let base;
let server;

async function call(method, path, body, token) {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}
const login = async (email, password = DEMO_PASSWORD) => (await call('POST', '/auth/login', { email, password })).body.token;
const tokenFrom = (text) => /token=([\w-]+)/.exec(text)[1];

before(async () => {
  db = await testDb();
  server = createApp({ db, secret: 'test', mailer: fakeMailer, appUrl: 'https://tasks.example.com/' }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

test('email is off without SMTP settings', () => {
  assert.equal(createMailer({}).enabled, false);
});

test('forgot password emails a single-use link built from APP_URL, never from the request', async () => {
  outbox.length = 0;
  const res = await fetch(`${base}/api/auth/forgot`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', host: 'evil.example' },
    body: JSON.stringify({ email: 'instructor2@taskflow.local' }),
  });
  assert.equal(res.status, 200);
  assert.equal(outbox.length, 1);
  assert.equal(outbox[0].to, 'instructor2@taskflow.local');
  assert.match(outbox[0].text, /^.*https:\/\/tasks\.example\.com\/reset\?token=/m);
  assert.doesNotMatch(outbox[0].html, /evil\.example/);

  const token = tokenFrom(outbox[0].text);
  const oldSession = await login('instructor2@taskflow.local');
  assert.equal((await call('GET', `/auth/reset/${token}`)).body.email, 'instructor2@taskflow.local');
  assert.equal((await call('POST', '/auth/reset', { token, password: 'short' })).status, 400);
  const done = await call('POST', '/auth/reset', { token, password: 'brand-new-pass' });
  assert.equal(done.status, 200);
  assert.ok(done.body.token);

  // Single use, old sessions signed out, new password works.
  assert.equal((await call('POST', '/auth/reset', { token, password: 'another-pass' })).body.code, 'reset_invalid');
  assert.equal((await call('GET', '/auth/me', null, oldSession)).status, 401);
  assert.equal((await call('GET', '/auth/me', null, done.body.token)).status, 200);
  assert.ok(await login('instructor2@taskflow.local', 'brand-new-pass'));
});

test('forgot password does not reveal whether an account exists', async () => {
  outbox.length = 0;
  const known = await call('POST', '/auth/forgot', { email: 'qc@taskflow.local' });
  const unknown = await call('POST', '/auth/forgot', { email: 'nobody@taskflow.local' });
  assert.deepEqual(known.body, unknown.body);
  assert.equal(outbox.length, 1);
});

test('changing your password keeps this session and signs out the others', async () => {
  const a = await login('marketing1@taskflow.local');
  const b = await login('marketing1@taskflow.local');
  const res = await call('POST', '/auth/change-password', { currentPassword: DEMO_PASSWORD, newPassword: 'fresh-password-1' }, a);
  assert.equal(res.status, 200);
  assert.equal((await call('GET', '/auth/me', null, res.body.token)).status, 200);
  assert.equal((await call('GET', '/auth/me', null, a)).status, 401);
  assert.equal((await call('GET', '/auth/me', null, b)).status, 401);
});

test('admins can create a reset link; others cannot', async () => {
  const ops = await login('ops@taskflow.local');
  const hoc = await login('content.head@taskflow.local');
  const target = (await call('GET', '/users', null, ops)).body.find((u) => u.email === 'support2@taskflow.local');
  assert.equal((await call('POST', `/users/${target.id}/reset-link`, {}, hoc)).status, 403);
  const link = await call('POST', `/users/${target.id}/reset-link`, {}, ops);
  assert.equal(link.status, 200);
  assert.equal(link.body.hours, 72);
  assert.equal((await call('POST', '/auth/reset', { token: link.body.token, password: 'from-admin-link' })).status, 200);
  const ceo = (await call('GET', '/users', null, ops)).body.find((u) => u.role === 'ceo');
  assert.equal((await call('POST', `/users/${ceo.id}/reset-link`, {}, ops)).status, 403);
});

test('notification emails: one per person, in their language, respecting opt-out', async () => {
  outbox.length = 0;
  await db.run('UPDATE notifications SET emailed = 1');
  const ids = Object.fromEntries((await db.all('SELECT email, id FROM users')).map((u) => [u.email, u.id]));
  await db.run("UPDATE users SET language = 'ar' WHERE id = ?", [ids['instructor1@taskflow.local']]);
  await db.run('UPDATE users SET email_notifications = 0 WHERE id = ?', [ids['instructor3@taskflow.local']]);
  const ins = (...v) => db.run('INSERT INTO notifications (user_id, type, message, task_id, link, params) VALUES (?, ?, ?, ?, ?, ?)', v);
  await ins(ids['instructor1@taskflow.local'], 'assigned', 'X assigned you "A"', 1, null, JSON.stringify({ actor: 'Karim', title: 'A' }));
  await ins(ids['instructor1@taskflow.local'], 'center_assigned', 'fallback', null, '/centers?tab=mine', JSON.stringify({ actor: 'Karim', center: 'Maadi', day: 'tue', start: '10:00', end: '12:00' }));
  await ins(ids['instructor3@taskflow.local'], 'assigned', 'X assigned you "B"', 2, null, JSON.stringify({ actor: 'Karim', title: 'B' }));

  assert.equal(await dispatchNotificationEmails(db, fakeMailer, 'https://tasks.example.com'), 1);
  assert.equal(outbox.length, 1);
  const mail = outbox[0];
  assert.equal(mail.to, 'instructor1@taskflow.local');
  assert.match(mail.subject, /2 إشعار جديد/);
  assert.match(mail.text, /أسند إليك Karim مهمة "A"/);
  assert.match(mail.text, /يوم الثلاثاء/);
  assert.match(mail.text, /https:\/\/tasks\.example\.com\/\?task=1/);
  assert.match(mail.html, /dir="rtl"/);

  // Everything is marked as handled, so nothing is sent twice.
  assert.equal(await dispatchNotificationEmails(db, fakeMailer, 'https://tasks.example.com'), 0);
});

test('users can turn notification emails off for themselves', async () => {
  const token = await login('product@taskflow.local');
  const me = (await call('GET', '/auth/me', null, token)).body.user;
  assert.equal(me.email_notifications, true);
  const res = await call('PATCH', `/users/${me.id}`, { email_notifications: false }, token);
  assert.equal(res.body.email_notifications, false);
});

test('easy passwords are recognised', () => {
  for (const p of ['12345678', '123456789', '87654321', '00000000', 'aaaaaaaa', 'Password123', 'qwertyuiop', '١٢٣٤٥٦٧٨', 'rana.adel', 'Rana.Adel@x.io']) assert.equal(isWeakPassword(p, 'rana.adel@x.io'), true, p);
  for (const p of ['nile-boat-77', '12345679', 'rana.adel.7', 'كلمة سر طويلة']) assert.equal(isWeakPassword(p, 'rana.adel@x.io'), false, p);
});

test('someone given a password chooses their own before anything else', async () => {
  const ops = await login('ops@taskflow.local');
  const { body: created } = await call('POST', '/users', { name: 'Rana Adel', email: 'rana@example.com', role: 'instructor', password: 'given-by-ops' }, ops);
  assert.ok(!('must_change_password' in created));
  assert.ok((await call('GET', '/users', null, ops)).body.every((u) => !('must_change_password' in u)), 'colleagues can’t see who still has a given password');

  const first = (await call('POST', '/auth/login', { email: 'rana@example.com', password: 'given-by-ops' })).body;
  assert.equal(first.user.must_change_password, true);
  const shut = await call('GET', '/tasks', null, first.token);
  assert.deepEqual([shut.status, shut.body.code], [403, 'password_change_required']);
  assert.equal((await call('PATCH', `/users/${created.id}`, { name: 'R' }, first.token)).status, 403);
  assert.equal((await call('GET', '/auth/me', null, first.token)).body.user.must_change_password, true);

  const choose = (newPassword, token = first.token) => call('POST', '/auth/change-password', { newPassword }, token);
  assert.equal((await choose('short')).status, 400);
  assert.match((await choose('12345678')).body.error, /too easy/);
  assert.match((await choose('given-by-ops')).body.error, /different/);
  const done = await choose('nile-boat-77');
  assert.equal(done.status, 200);
  assert.equal((await call('GET', '/tasks', null, done.body.token)).status, 200);
  assert.equal((await call('GET', '/auth/me', null, first.token)).status, 401, 'the old sign-in ended');
  assert.equal((await call('POST', '/auth/login', { email: 'rana@example.com', password: 'nile-boat-77' })).body.user.must_change_password, false);
  // From then on the current password is needed again.
  assert.match((await choose('another-boat-78', done.body.token)).body.error, /Current password/);

  // An admin setting a new one starts it over; a reset link doesn't (they choose it there).
  await call('PATCH', `/users/${created.id}`, { password: 'given-again-1' }, ops);
  assert.equal((await call('POST', '/auth/login', { email: 'rana@example.com', password: 'given-again-1' })).body.user.must_change_password, true);
  const link = await call('POST', `/users/${created.id}/reset-link`, {}, ops);
  assert.match((await call('POST', '/auth/reset', { token: link.body.token, password: 'password' })).body.error, /too easy/);
  assert.equal((await call('POST', '/auth/reset', { token: link.body.token, password: 'chosen-by-rana' })).body.user.must_change_password, false);
});

test('an easy password has to be replaced at the next sign-in, except on the demo accounts', async () => {
  const { hashPassword } = await import('../src/auth.js');
  await db.run("INSERT INTO users (name, email, password_hash, role, avatar_color, session_version) VALUES ('Old', 'old@example.com', ?, 'instructor', '#000', 3)", [hashPassword('12345678')]);
  assert.equal((await call('POST', '/auth/login', { email: 'old@example.com', password: '12345678' })).body.user.must_change_password, true);
  assert.equal((await call('POST', '/auth/login', { email: 'ops@taskflow.local', password: DEMO_PASSWORD })).body.user.must_change_password, false);
});

test('accounts from before this: whoever never changed their password is asked to, once', async () => {
  const add = (email, version) => db.run("INSERT INTO users (name, email, password_hash, role, avatar_color, session_version, must_change_password) VALUES ('X', ?, 'x', 'instructor', '#000', ?, NULL)", [email, version]);
  await add('never@example.com', 0);
  await add('changed@example.com', 1);
  await add('demo-old@taskflow.local', 0);
  const upgrade = async () => {
    await db.run("UPDATE app_state SET value = 14 WHERE key = 'schema'");
    await ensureSchema(db);
  };
  const flag = async (email) => (await db.get('SELECT must_change_password AS f FROM users WHERE email = ?', [email])).f;
  await upgrade();
  assert.deepEqual([await flag('never@example.com'), await flag('changed@example.com'), await flag('demo-old@taskflow.local')], [1, 0, 0]);
  await db.run("UPDATE users SET must_change_password = 0 WHERE email = 'never@example.com'");
  await upgrade();
  assert.equal(await flag('never@example.com'), 0);
});
