import crypto from 'node:crypto';
import { hashPassword, verifyPassword } from './auth.js';
import { badRequest } from './http.js';
import { isLeadership } from './meta.js';
import { localDate, nowUtc } from './time.js';

export const MIN_PASSWORD = 8;
// A password someone was given works for a week: whoever else knows it can't use
// it for ever. After that they need a new one, or a link, from an admin.
export const GIVEN_PASSWORD_DAYS = 7;
export const passwordDue = () => localDate(GIVEN_PASSWORD_DAYS);

const COMMON = new Set(
  `password passw0rd p@ssword p@ssw0rd password1 password12 password123 password1234 qwerty12 qwerty123 qwertyui qwertyuiop asdfghjk asdfghjkl
   zxcvbnm1 1q2w3e4r 1qaz2wsx q1w2e3r4 abc12345 abcd1234 a1234567 a12345678 12345678a 11223344 12341234 12121212 iloveyou sunshine princess
   football baseball welcome1 admin123 admin1234 administrator changeme letmein1 trustno1 taskflow taskflow1 taskflow123 mohamed123 ahmed123 egypt123`.split(/\s+/),
);
const RUNS = ['01234567890123456789', '98765432109876543210', 'abcdefghijklmnopqrstuvwxyz'];

// Among the first anyone would try: common ones, 12345678 and the like (also in
// Arabic digits), one character repeated, or the person's own email.
export function isWeakPassword(password, email = '') {
  const p = String(password).toLowerCase().replace(/[\u0660-\u0669]/g, (d) => d.charCodeAt(0) - 0x660);
  const mail = email.toLowerCase();
  return COMMON.has(p) || /^(.)\1*$/.test(p) || RUNS.some((r) => r.includes(p)) || p === mail || p === mail.split('@')[0];
}

// The rules for a password someone chooses for themselves; throws what is wrong.
export function checkNewPassword(password, { email = '', currentHash = null } = {}) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD) throw badRequest('New password must be at least 8 characters');
  if (isWeakPassword(password, email)) throw badRequest('That password is too easy to guess. Choose another one.');
  if (currentHash && verifyPassword(password, currentHash)) throw badRequest('Choose a password different from the current one');
}

// Who could let `user` back in if their given password ran out: any admin for staff
// and other admins, but only another Head of Company for a Head of Company. An
// admin's runs out only when there is such a person, so nobody locks everyone out.
export function canExpire(user, people) {
  if (user.role !== 'ceo' && !isLeadership(user)) return true;
  return people.some((p) => p.id !== user.id && p.active && !p.must_change_password && (user.role === 'ceo' ? p.role === 'ceo' : p.role === 'ceo' || isLeadership(p)));
}

export async function isExpired(q, user) {
  if (!user.must_change_password || !user.password_due || localDate() <= user.password_due) return false;
  return canExpire(user, await q.all('SELECT id, role, is_admin, active, must_change_password FROM users WHERE active = 1'));
}

const hash = (token) => crypto.createHash('sha256').update(token).digest('hex');
const inHours = (hours) => new Date(Date.now() + hours * 36e5).toISOString().replace('T', ' ').slice(0, 19);

// Returns a single-use token; only its hash is stored. `q` is the db or a transaction.
export async function createResetToken(q, userId, hours, createdBy = null) {
  const token = crypto.randomBytes(32).toString('base64url');
  await q.run('INSERT INTO password_resets (user_id, token_hash, expires_at, created_by) VALUES (?, ?, ?, ?)', [
    userId,
    hash(token),
    inHours(hours),
    createdBy,
  ]);
  return token;
}

export async function findResetToken(q, token) {
  if (typeof token !== 'string' || token.length < 20) return null;
  return q.get(
    `SELECT r.*, u.email, u.name, u.language FROM password_resets r JOIN users u ON u.id = r.user_id
     WHERE r.token_hash = ? AND r.used_at IS NULL AND r.expires_at > ? AND u.active = 1`,
    [hash(token), nowUtc()],
  );
}

// Sets the password, burns every outstanding reset token and signs out all sessions.
// `temporary`: chosen by someone else, so the person picks their own at the next sign-in.
export async function setPassword(q, userId, password, { temporary = false } = {}) {
  await q.tx(async (tx) => {
    await tx.run('UPDATE users SET password_hash = ?, session_version = session_version + 1, must_change_password = ?, password_due = ? WHERE id = ?', [
      hashPassword(password),
      temporary ? 1 : 0,
      temporary ? passwordDue() : null,
      userId,
    ]);
    await tx.run('UPDATE password_resets SET used_at = ? WHERE user_id = ? AND used_at IS NULL', [nowUtc(), userId]);
  });
}
