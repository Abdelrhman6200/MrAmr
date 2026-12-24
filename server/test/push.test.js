// Phone alerts (Web Push): which addresses are accepted, and what is sent where.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, randomBytes } from 'node:crypto';
import { generateRequestDetails } from 'web-push';
import { createApp } from '../src/app.js';
import { DEMO_PASSWORD } from '../src/seed.js';
import { createPusher, dispatchPushes, parseSubscription } from '../src/push.js';
import { testDb } from './helpers.js';

const keys = () => {
  const ecdh = createECDH('prime256v1');
  return { p256dh: ecdh.generateKeys('base64url'), auth: randomBytes(16).toString('base64url') };
};
const phone = (n, host = 'fcm.googleapis.com') => ({ endpoint: `https://${host}/fcm/send/${n}`, keys: keys() });

let db;
let server;
let base;
let sent = [];
let failWith = null;
const pusher = {
  publicKey: 'test-key',
  send: async (sub, payload) => {
    if (failWith) throw Object.assign(new Error('refused'), { statusCode: failWith });
    sent.push({ endpoint: sub.endpoint, ...payload });
  },
};

before(async () => {
  db = await testDb();
  server = createApp({ db, secret: 'test-secret', pusher }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}/api`;
});
beforeEach(() => {
  sent = [];
  failWith = null;
});
after(async () => {
  server.close();
  await db.close();
});

// Alerts go out after the response: wait for `n` of them.
async function arrived(n) {
  for (let i = 0; i < 200 && sent.length < n; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(sent.length, n);
}

async function signIn(email) {
  const res = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password: DEMO_PASSWORD }) });
  const { token, user } = await res.json();
  const call = async (method, path, body) => {
    const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  return { user, call };
}

test('only the browser makers’ push services are accepted', () => {
  for (const host of ['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com', 'wns2-par02p.notify.windows.com']) assert.ok(parseSubscription(phone(1, host)), host);
  for (const endpoint of ['https://example.com/x', 'http://fcm.googleapis.com/x', 'https://fcm.googleapis.com.evil.io/x', 'https://evilpush.apple.com/x', 'https://169.254.169.254/latest', 'https://fcm.googleapis.com:8443/x', 'https://a@fcm.googleapis.com/x', 'nonsense', '', null]) {
    assert.equal(parseSubscription({ endpoint, keys: keys() }), null, String(endpoint));
  }
  assert.equal(parseSubscription({ ...phone(1), keys: { p256dh: 'short', auth: 'short' } }), null);
  assert.equal(parseSubscription(null), null);
});

test('the server’s keys are made once, and messages are signed and encrypted with them', async () => {
  const a = await createPusher(db, 'https://tasks.example.org');
  const b = await createPusher(db, 'https://tasks.example.org');
  assert.equal(a.publicKey, b.publicKey);
  const vapid = JSON.parse((await db.get("SELECT value FROM app_secrets WHERE key = 'vapid'")).value);
  const req = generateRequestDetails(phone(1), 'a private title', { vapidDetails: { subject: 'https://tasks.example.org', ...vapid } });
  assert.match(req.headers.Authorization, /^vapid t=/);
  assert.ok(!req.body.toString('latin1').includes('private'));
});

test('new notifications reach the devices their person turned alerts on for', async () => {
  const head = await signIn('cs.head@taskflow.local');
  const agent = await signIn('support1@taskflow.local');
  assert.equal((await agent.call('GET', '/push')).body.key, 'test-key');
  assert.equal((await agent.call('POST', '/push/subscribe', { endpoint: 'https://example.com/x', keys: keys() })).status, 400);

  const mine = phone('agent');
  assert.equal((await agent.call('POST', '/push/subscribe', { ...mine, welcome: true })).status, 201);
  await arrived(1);
  assert.match(sent[0].body, /Alerts are on/);
  assert.equal((await agent.call('GET', '/push')).body.devices, 1);

  sent = [];
  const { id } = (await head.call('POST', '/tasks', { title: 'Call the parents', assignee_id: agent.user.id })).body;
  await arrived(1);
  assert.equal(sent[0].endpoint, mine.endpoint);
  assert.match(sent[0].body, /Call the parents/);
  assert.equal(sent[0].url, `/?task=${id}`);
  assert.equal(await dispatchPushes(db, pusher), 0, 'each is sent once');

  // In their language, and a burst comes as one alert.
  await agent.call('PATCH', `/users/${agent.user.id}`, { language: 'ar' });
  sent = [];
  for (let i = 0; i < 5; i++) await db.run("INSERT INTO notifications (user_id, type, message, params) VALUES (?, 'due_tomorrow', 'x', ?)", [agent.user.id, JSON.stringify({ title: `T${i}` })]);
  await dispatchPushes(db, pusher);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].dir, 'rtl');
  assert.match(sent[0].body, /5/);

  // Old news isn't sent; and nothing from before alerts were on.
  sent = [];
  await db.run("INSERT INTO notifications (user_id, type, message, created_at) VALUES (?, 'comment', 'old', '2026-01-01 00:00:00')", [agent.user.id]);
  await dispatchPushes(db, pusher);
  assert.equal(sent.length, 0);
});

test('a device follows whoever signs in on it, and is forgotten when it goes', async () => {
  const a = await signIn('support2@taskflow.local');
  const b = await signIn('support3@taskflow.local');
  const shared = phone('shared');
  await a.call('POST', '/push/subscribe', shared);
  await b.call('POST', '/push/subscribe', shared);
  assert.equal((await a.call('GET', '/push')).body.devices, 0);
  assert.equal((await b.call('GET', '/push')).body.devices, 1);
  await a.call('POST', '/push/unsubscribe', { endpoint: shared.endpoint });
  assert.equal((await b.call('GET', '/push')).body.devices, 1, 'nobody else can turn it off');

  const add = () => db.run("INSERT INTO notifications (user_id, type, message) VALUES (?, 'comment', 'hello')", [b.user.id]);
  failWith = 500;
  await add();
  await dispatchPushes(db, pusher);
  assert.equal((await b.call('GET', '/push')).body.devices, 1, 'a passing problem keeps the device');
  failWith = 410;
  await add();
  await dispatchPushes(db, pusher);
  assert.equal((await b.call('GET', '/push')).body.devices, 0);

  for (let i = 0; i < 12; i++) await a.call('POST', '/push/subscribe', phone(`many${i}`));
  assert.equal((await a.call('GET', '/push')).body.devices, 10);
});
