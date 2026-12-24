// Turning alerts on and off for the device someone is using (see push.js).
import { Router } from 'express';
import { badRequest } from '../http.js';
import { background } from '../background.js';
import { parseSubscription, saveSubscription, sendWelcome } from '../push.js';
import { deviceOf } from '../usage.js';

export default function pushRoutes({ db, pusher }) {
  const r = Router();

  // key: what the browser needs to subscribe; null when alerts can't be sent.
  r.get('/', async (req, res) => {
    const { n } = await db.get('SELECT COUNT(*)::int AS n FROM push_subscriptions WHERE user_id = ?', [req.user.id]);
    res.json({ key: pusher?.publicKey ?? null, devices: n });
  });

  r.post('/subscribe', async (req, res) => {
    if (!pusher) throw badRequest('Phone alerts are not available');
    const sub = parseSubscription(req.body);
    if (!sub) throw badRequest('This browser cannot receive alerts');
    const row = await saveSubscription(db, req.user.id, sub, deviceOf(req.get('user-agent')));
    if (req.body.welcome) background('First phone alert', () => sendWelcome(db, pusher, row, req.user.language === 'ar' ? 'ar' : 'en'));
    res.status(201).json({ ok: true });
  });

  r.post('/unsubscribe', async (req, res) => {
    await db.run('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?', [req.user.id, String(req.body?.endpoint || '')]);
    res.json({ ok: true });
  });

  return r;
}
