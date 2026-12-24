// Phone and browser alerts (Web Push): each new notification is sent to the
// devices its person turned alerts on for. The browser makers' own services carry
// them (Google, Apple, Mozilla, Microsoft), encrypted so only the device reads
// them. The keys that identify this server are made once and kept in the database.
import { generateVAPIDKeys, sendNotification } from 'web-push';
import { storedSecret } from './db.js';
import { notificationText } from './mail.js';
import { translate } from '../../client/src/i18n.js';
import { nowUtc, utcAgo } from './time.js';

export const MAX_DEVICES = 10;
const FRESH_MS = 60 * 60 * 1000; // older news is left for the app itself

// The server posts to the address a browser gives us, so only the browser makers'
// push services are accepted (anything else could point it at other machines).
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^jmt17\.google\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)push\.apple\.com$/, /(^|\.)notify\.windows\.com$/];

const bytes = (s) => (typeof s === 'string' && /^[A-Za-z0-9_-]+=*$/.test(s) ? Buffer.from(s, 'base64url').length : 0);

// { endpoint, p256dh, auth } from a browser's PushSubscription, or null if it isn't one.
export function parseSubscription(value) {
  const endpoint = value?.endpoint;
  const { p256dh, auth } = value?.keys ?? {};
  if (typeof endpoint !== 'string' || endpoint.length > 1000 || bytes(p256dh) !== 65 || bytes(auth) !== 16) return null;
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.port || url.username || !PUSH_HOSTS.some((h) => h.test(url.hostname))) return null;
  return { endpoint: url.href, p256dh, auth };
}

// `subject`: this site's address, which push services ask senders to give.
export async function createPusher(db, subject) {
  const vapid = JSON.parse(await storedSecret(db, 'vapid', () => JSON.stringify(generateVAPIDKeys())));
  const vapidDetails = { subject: /^https:/.test(subject || '') ? subject : 'mailto:taskflow@example.com', ...vapid };
  return {
    publicKey: vapid.publicKey,
    send: (sub, payload) =>
      sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, JSON.stringify(payload), { vapidDetails, TTL: 24 * 3600, urgency: 'high', timeout: 10_000 }),
  };
}

// Sends `payload` to each device; ones that no longer exist are forgotten.
async function deliver(db, pusher, subs, payloadFor) {
  const gone = [];
  let sent = 0;
  await Promise.all(
    subs.map(async (s) => {
      try {
        await pusher.send(s, payloadFor(s));
        sent++;
      } catch (err) {
        if (err.statusCode === 404 || err.statusCode === 410) gone.push(s.id);
        else console.error('Phone alert failed:', err.statusCode || err.message);
      }
    }),
  );
  if (gone.length) await db.run('DELETE FROM push_subscriptions WHERE id = ANY(?::int[])', [gone]);
  return sent;
}

const page = (lang, body, url, tag) => ({ title: 'TaskFlow', body, url, tag, lang, dir: lang === 'ar' ? 'rtl' : 'ltr' });

// The first alert on a device, so people see at once that it works.
export const sendWelcome = (db, pusher, sub, lang) => deliver(db, pusher, [sub], () => page(lang, translate(lang, 'push.welcome'), '/', 'welcome'));

// Sends the notifications not sent yet. Each is claimed first (pushed = 1), so two
// instances never send it twice. One that fails isn't retried: it's in the app.
export async function dispatchPushes(db, pusher) {
  if (!pusher) return 0;
  const claimed = await db.all(
    `UPDATE notifications SET pushed = 1 WHERE id IN (
       SELECT n.id FROM notifications n
       WHERE n.pushed = 0 AND n.read = 0 AND n.created_at >= ?
         AND EXISTS (SELECT 1 FROM push_subscriptions s JOIN users u ON u.id = s.user_id AND u.active = 1 WHERE s.user_id = n.user_id AND s.created_at <= n.created_at)
       ORDER BY n.id LIMIT 500 FOR UPDATE OF n SKIP LOCKED)
     RETURNING id, user_id, type, message, task_id, link, params`,
    [utcAgo(FRESH_MS)],
  );
  if (!claimed.length) return 0;
  const byUser = new Map();
  for (const n of claimed.sort((a, b) => a.id - b.id)) byUser.set(n.user_id, [...(byUser.get(n.user_id) || []), n]);
  const subs = await db.all('SELECT s.*, u.language FROM push_subscriptions s JOIN users u ON u.id = s.user_id WHERE s.user_id = ANY(?::int[])', [[...byUser.keys()]]);
  let sent = 0;
  // A burst arrives as one alert rather than a string of them.
  for (const [userId, list] of byUser) {
    const devices = subs.filter((s) => s.user_id === userId);
    const messages = (lang) =>
      list.length > 3
        ? [page(lang, translate(lang, 'push.many', { n: list.length }), '/', 'many')]
        : list.map((n) => page(lang, notificationText(lang, n), n.link || (n.task_id ? `/?task=${n.task_id}` : '/'), `n${n.id}`));
    for (let i = 0; i < messages('en').length; i++) sent += await deliver(db, pusher, devices, (s) => messages(s.language === 'ar' ? 'ar' : 'en')[i]);
  }
  return sent;
}

// Keeps one device for `userId`: a phone someone else signed in on before moves to them.
export async function saveSubscription(db, userId, sub, device) {
  return db.tx(async (tx) => {
    const row = await tx.get(
      `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, device) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, device = EXCLUDED.device, created_at = ?
       RETURNING *`,
      [userId, sub.endpoint, sub.p256dh, sub.auth, device, nowUtc()],
    );
    await tx.run('DELETE FROM push_subscriptions WHERE user_id = ? AND id NOT IN (SELECT id FROM push_subscriptions WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?)', [userId, userId, MAX_DEVICES]);
    return row;
  });
}

// Runs one dispatch at a time per instance; a request during one schedules another.
export function pushDispatcher(db, pusher) {
  let running = null;
  let again = false;
  return () => {
    if (!pusher) return Promise.resolve();
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      try {
        do {
          again = false;
          await dispatchPushes(db, pusher);
        } while (again);
      } catch (err) {
        console.error('Sending phone alerts failed:', err.message);
      } finally {
        running = null;
      }
    })();
    return running;
  };
}
