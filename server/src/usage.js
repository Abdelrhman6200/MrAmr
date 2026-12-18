// Who used the app, when and on what: sign-ins, the pages they opened and the
// changes they made. Leadership reads it on the Activity page (routes/admin.js).
// Reading data is not logged (only its pages), and nothing typed is stored.
import { badRequest } from './http.js';
import { OPERATOR_DEVICE } from './operator.js';
import { background } from './background.js';
import { DAY, nowUtc, utcAgo } from './time.js';

export const KINDS = ['sign_in', 'sign_in_failed', 'view', 'action'];
export const KEEP_DAYS = 365;
// Someone counts as active again once this long has passed since they were last seen.
const SEEN_EVERY_MS = 5 * 60 * 1000;
const CHANGING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

// "Chrome · Android": enough to tell a phone from a laptop, nothing more.
export function deviceOf(userAgent = '') {
  const ua = String(userAgent);
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /SamsungBrowser/.test(ua) ? 'Samsung Internet' : /Firefox|FxiOS/.test(ua) ? 'Firefox' : /Chrome|CriOS/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : '';
  const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad|iPod/.test(ua) ? 'iOS' : /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : '';
  return [browser, os].filter(Boolean).join(' · ');
}

// Never throws: tracking must not break what someone is doing.
export async function record(db, { userId = null, kind, label = '', entityId = null, status = null, device = '' }) {
  try {
    await db.run('INSERT INTO usage_log (user_id, kind, label, entity_id, status, device) VALUES (?, ?, ?, ?, ?, ?)', [
      userId,
      kind,
      String(label).slice(0, 160),
      entityId,
      status,
      String(device).slice(0, 60),
    ]);
  } catch (err) {
    console.error('Recording usage failed:', err.message);
  }
}

// The opened page as a label without ids: "/projects/:id", "/team?tab=leave".
export function pageLabel(value) {
  const [pathname, query = ''] = String(value ?? '').split('?');
  if (!/^\/[A-Za-z0-9/_-]{0,80}$/.test(pathname)) return null;
  const tab = new URLSearchParams(query).get('tab');
  const path = pathname.replace(/\/\d+(?=\/|$)/g, '/:id').replace(/(.)\/$/, '$1');
  return /^[a-z_-]{1,20}$/.test(tab || '') ? `${path}?tab=${tab}` : path;
}

// Marks someone as seen now, at most every few minutes (no extra work in between).
export async function touchLastSeen(db, user, now = Date.now()) {
  const seen = user.last_seen_at ? Date.parse(`${user.last_seen_at.replace(' ', 'T')}Z`) : 0;
  if (now - seen < SEEN_EVERY_MS) return;
  user.last_seen_at = nowUtc();
  try {
    await db.run('UPDATE users SET last_seen_at = ? WHERE id = ?', [user.last_seen_at, user.id]);
  } catch (err) {
    console.error('Updating last seen failed:', err.message);
  }
}

// The app asks for notifications every 30 seconds from any open tab: that is
// a tab being left open, not someone using the app.
export const isBackgroundPoll = (req) => req.method === 'GET' && /^\/api\/notifications\/?$/.test(req.originalUrl.split('?')[0]);

// "PATCH /tasks/:id": the router's name from the URL (Express forgets the mount
// path when a request ends in an error) and the matched route's pattern.
const urlPath = (req) => req.originalUrl.split('?')[0].replace(/^\/api/, '');
const routeLabel = (req) => {
  const route = typeof req.route?.path === 'string' && req.route.path !== '/' ? req.route.path : '';
  return `${req.method} /${urlPath(req).split('/')[1] ?? ''}${route}`;
};
// The first id in the URL: the task, project or person acted on.
const entityOf = (req) => {
  const id = urlPath(req).split('/').find((s) => /^\d+$/.test(s));
  return id ? Number(id) : null;
};

// Logs every change a signed-in person makes, with how it ended. Waits for the
// record before the response goes out, so it survives a serverless function
// being frozen once it has answered.
export function trackChanges(db) {
  return (req, res, next) => {
    if (!CHANGING.has(req.method)) return next();
    const end = res.end;
    let logged = false;
    res.end = function (...args) {
      if (logged || !req.user || !req.route) return end.apply(this, args);
      logged = true;
      const label = routeLabel(req);
      if (label.startsWith('POST /usage/')) return end.apply(this, args);
      if (Math.random() < 0.01) background('Pruning the usage log', () => db.run('DELETE FROM usage_log WHERE created_at < ?', [utcAgo(KEEP_DAYS * DAY)]));
      record(db, { userId: req.user.id, kind: 'action', label, entityId: entityOf(req), status: res.statusCode, device: req.user.operator ? OPERATOR_DEVICE : deviceOf(req.get('user-agent')) }).finally(() => end.apply(this, args));
      return this;
    };
    next();
  };
}

export const requireKind = (value) => {
  if (!KINDS.includes(value)) throw badRequest(`kind must be one of ${KINDS.join(', ')}`);
  return value;
};
