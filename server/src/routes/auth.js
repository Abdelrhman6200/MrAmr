import { Router } from 'express';
import { hashPassword, requireAuth, selfUser, signToken, verifyPassword } from '../auth.js';
import { HttpError, badRequest } from '../http.js';
import { createLoginLimiter } from '../security.js';
import { renderEmail } from '../mail.js';
import { background } from '../background.js';
import { translate } from '../../../client/src/i18n.js';
import { checkNewPassword, createResetToken, findResetToken, isExpired, isWeakPassword, passwordDue, setPassword } from '../passwords.js';
import { bump } from '../db.js';
import { autoLoadSample } from '../seed.js';
import { deviceOf, record } from '../usage.js';
import { nowUtc } from '../time.js';

const RESET_HOURS = 1;
// Checked when an email has no account, so a wrong email takes as long as a wrong password.
const DECOY_HASH = hashPassword('decoy-password-never-used');

export default function authRoutes({ db, secret, mailer, appUrl, autoSample }) {
  const r = Router();
  const byEmail = (email) => db.get('SELECT * FROM users WHERE email = ?', [String(email || '').trim().toLowerCase()]);
  const byId = (id) => db.get('SELECT * FROM users WHERE id = ?', [id]);
  const limiter = createLoginLimiter(db);
  // Stops "forgot password" from being used to flood someone's inbox.
  const resetLimiter = createLoginLimiter(db, { namespace: 'reset', maxPerAccount: 3, maxPerIp: 10 });
  // Knowing the password isn't enough any more: it was given to them, and its time is up.
  const expired = () => new HttpError(403, 'The password you were given has expired. Ask your manager for a new link.', 'password_expired');
  const canEmailResets = () => mailer.enabled && !!appUrl;

  r.post('/login', async (req, res) => {
    const { email, password } = req.body || {};
    const wait = await limiter.retryAfter(req.ip, email);
    if (wait) {
      res.set('Retry-After', String(wait));
      throw new HttpError(429, 'Too many failed sign-in attempts. Try again in a few minutes.', 'rate_limited', { minutes: Math.ceil(wait / 60) });
    }
    const user = email ? await byEmail(email) : null;
    const passwordOk = verifyPassword(String(password || ''), user ? user.password_hash : DECOY_HASH);
    const device = deviceOf(req.get('user-agent'));
    if (!user || !user.active || !passwordOk) {
      await limiter.fail(req.ip, email);
      // Only attempts on a real account are kept (not whatever was typed).
      if (user) await record(db, { userId: user.id, kind: 'sign_in_failed', label: user.active ? 'wrong password' : 'inactive account', device });
      throw new HttpError(401, 'Invalid email or password');
    }
    await limiter.succeed(req.ip, email);
    // A password anyone could guess has to be replaced first (the demo accounts keep theirs).
    if (isWeakPassword(password, user.email) && !user.email.endsWith('@taskflow.local')) user.must_change_password = 1;
    if (user.must_change_password) user.password_due ??= passwordDue();
    if (await isExpired(db, user)) {
      await record(db, { userId: user.id, kind: 'sign_in_failed', label: 'password expired', device });
      throw expired();
    }
    await db.run('UPDATE users SET last_seen_at = ?, must_change_password = ?, password_due = ? WHERE id = ?', [nowUtc(), user.must_change_password, user.password_due, user.id]);
    await record(db, { userId: user.id, kind: 'sign_in', device });
    res.json({ token: signToken(user, secret), user: selfUser(user) });
  });

  // First run: while nobody has an account, the first visitor creates the Head of Company.
  r.post('/setup', async (req, res) => {
    const b = req.body || {};
    const name = String(b.name || '').trim().slice(0, 120);
    const email = String(b.email || '').trim().toLowerCase();
    if (!name) throw badRequest('name is required');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) throw badRequest('email is invalid');
    checkNewPassword(b.password, { email });
    const user = await db.tx(async (tx) => {
      await tx.run('SELECT pg_advisory_xact_lock(4244)');
      if ((await tx.get('SELECT COUNT(*) AS n FROM users')).n > 0) return null;
      const created = await tx.get(
        "INSERT INTO users (name, email, password_hash, role, avatar_color, language) VALUES (?, ?, ?, 'ceo', '#15803d', ?) RETURNING *",
        [name, email, hashPassword(b.password), b.language === 'ar' ? 'ar' : 'en'],
      );
      await bump(tx, 'org');
      return created;
    });
    if (!user) throw new HttpError(409, 'TaskFlow is already set up. Sign in instead.', 'already_setup');
    if (autoSample) await autoLoadSample(db, user.email).catch((err) => console.error('Loading the sample data failed:', err));
    res.status(201).json({ token: signToken(user, secret), user: selfUser(user) });
  });

  r.get('/me', requireAuth(db, secret), (req, res) => res.json({ user: selfUser(req.user) }));

  // Signs out other devices; this one gets a fresh token. Someone choosing their
  // first own password has just signed in with the one they were given.
  r.post('/change-password', requireAuth(db, secret), async (req, res) => {
    const { currentPassword, newPassword } = req.body || {};
    if (!req.user.must_change_password && !verifyPassword(String(currentPassword || ''), req.user.password_hash)) throw badRequest('Current password is incorrect');
    if (await isExpired(db, req.user)) throw expired(); // signed in before it ran out
    checkNewPassword(newPassword, { email: req.user.email, currentHash: req.user.password_hash });
    await setPassword(db, req.user.id, newPassword);
    res.json({ ok: true, token: signToken(await byId(req.user.id), secret) });
  });

  // Always answers the same way so it can't be used to discover who has an account.
  r.post('/forgot', async (req, res) => {
    const email = String(req.body?.email || '').trim();
    if (!canEmailResets()) return res.json({ ok: true, email_enabled: false });
    if (!email || (await resetLimiter.retryAfter(req.ip, email))) return res.json({ ok: true, email_enabled: true });
    await resetLimiter.fail(req.ip, email);
    const user = await byEmail(email);
    if (user && user.active) {
      const token = await createResetToken(db, user.id, RESET_HOURS);
      const lang = user.language === 'ar' ? 'ar' : 'en';
      const t = (k, v) => translate(lang, k, v);
      const { html, text } = renderEmail(lang, {
        heading: t('mail.resetHeading'),
        paragraphs: [t('mail.resetIntro', { name: user.name.split(' ')[0] }), t('mail.resetExpiry', { hours: RESET_HOURS }), t('mail.resetIgnore')],
        button: { url: `${appUrl}/reset?token=${token}`, label: t('mail.resetButton') },
      });
      // Not awaited: replying only after the send would reveal which emails have accounts.
      background('Password reset email', () => mailer.send({ to: user.email, subject: t('mail.resetSubject'), html, text }));
    }
    res.json({ ok: true, email_enabled: true });
  });

  r.get('/reset/:token', async (req, res) => {
    const reset = await findResetToken(db, req.params.token);
    if (!reset) throw new HttpError(400, 'This reset link is invalid or has expired', 'reset_invalid');
    res.json({ name: reset.name, email: reset.email });
  });

  r.post('/reset', async (req, res) => {
    const { token, password } = req.body || {};
    const reset = await findResetToken(db, token);
    if (!reset) throw new HttpError(400, 'This reset link is invalid or has expired', 'reset_invalid');
    checkNewPassword(password, { email: reset.email });
    await setPassword(db, reset.user_id, password);
    const user = await byId(reset.user_id);
    await db.run('UPDATE users SET last_seen_at = ? WHERE id = ?', [nowUtc(), user.id]);
    await record(db, { userId: user.id, kind: 'sign_in', label: 'password reset', device: deviceOf(req.get('user-agent')) });
    res.json({ token: signToken(user, secret), user: selfUser(user) });
  });

  return r;
}
