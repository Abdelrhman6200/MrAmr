import { Router } from 'express';
import { HttpError, forbidden, optionalId } from '../http.js';
import { departmentOf, isLeadership } from '../meta.js';
import { hasSampleData, noteStatus, removeSampleData, seed } from '../seed.js';
import { DAY, localDayStartUtc, localStamp, utcAgo } from '../time.js';
import { describeEvent } from '../../../client/src/usageLabels.js';
import { requireKind } from '../usage.js';
import { OPERATOR_DEVICE, OPERATOR_NAME } from '../operator.js';

// Everything worth keeping, in an order that respects foreign keys when restoring.
const BACKUP_TABLES = [
  'users',
  'projects',
  'project_members',
  'tasks',
  'checklist_items',
  'comments',
  'activity',
  'notifications',
  'call_lists',
  'calls',
  'call_logs',
  'centers',
  'center_days',
  'availability_rounds',
  'availability',
  'center_assignments',
  'sops',
  'delegations',
  'recurring_tasks',
  'weekly_skips',
  'students',
  'assessments',
  'marks',
  'mistakes',
  'leave_requests',
  'shifts',
  'audit_log',
  'usage_log',
  'platform_stats',
  'platform_progress',
];
// Not in the backup: attachments (files can be large; download them from their tasks)
// and the devices alerts go to (each turns them on again).

const safeJson = (s) => {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
};

export default function adminRoutes({ db }) {
  const r = Router();
  r.use((req, _res, next) => next(isLeadership(req.user) ? undefined : forbidden()));

  // A consistent JSON snapshot of every table (one read-only transaction).
  r.get('/backup', async (_req, res) => {
    const tables = await db.tx(async (tx) => {
      await tx.run('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const out = {};
      for (const name of BACKUP_TABLES) out[name] = await tx.all(`SELECT * FROM ${name} ORDER BY 1`);
      return out;
    });
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    res.setHeader('content-disposition', `attachment; filename="taskflow-backup-${stamp}.json"`);
    res.json({ app: 'taskflow', version: 1, created_at: new Date().toISOString(), tables });
  });

  // Who changed what, newest first.
  r.get('/audit', async (req, res) => {
    const before = Number(req.query.before) || null;
    const rows = await db.all(
      `SELECT a.*, COALESCE(u.name, CASE WHEN a.user_id IS NULL AND a.detail LIKE '%"via":"operator key"%' THEN '${OPERATOR_NAME}' END) AS user_name
       FROM audit_log a LEFT JOIN users u ON u.id = a.user_id
       WHERE (?::int IS NULL OR a.id < ?) ORDER BY a.id DESC LIMIT 100`,
      [before, before],
    );
    res.json(rows.map((r) => ({ ...r, detail: safeJson(r.detail) })));
  });

  // ---- usage: who signed in, what they opened and changed -----------------------
  // The events matching ?user_id, ?kind, ?from and ?to (local dates), newest first.
  const eventFilter = (q) => {
    const where = [];
    const params = [];
    const userId = optionalId(q.user_id, 'user_id');
    if (userId) (where.push('l.user_id = ?'), params.push(userId));
    if (q.kind) (where.push('l.kind = ?'), params.push(requireKind(q.kind)));
    if (/^\d{4}-\d{2}-\d{2}$/.test(q.from || '')) (where.push('l.created_at >= ?'), params.push(localDayStartUtc(q.from)));
    if (/^\d{4}-\d{2}-\d{2}$/.test(q.to || '')) (where.push('l.created_at < ?'), params.push(localDayStartUtc(new Date(Date.parse(`${q.to}T00:00:00Z`) + DAY).toISOString().slice(0, 10))));
    return { where, params };
  };
  const EVENTS = `SELECT l.id, l.user_id, COALESCE(u.name, CASE WHEN l.device = '${OPERATOR_DEVICE}' THEN '${OPERATOR_NAME}' END) AS user_name, l.kind, l.label, l.entity_id, l.status, l.device, l.created_at
    FROM usage_log l LEFT JOIN users u ON u.id = l.user_id`;

  // Everyone's last activity and what they did in the last ?days (default 30).
  r.get('/usage/people', async (req, res) => {
    const days = Math.min(365, Math.max(1, Number(req.query.days) || 30));
    const people = await db.all(
      `SELECT u.id, u.name, u.role, u.title, u.avatar_color, u.created_at, u.last_seen_at,
         COUNT(l.id) FILTER (WHERE l.kind = 'sign_in')::int AS sign_ins,
         COUNT(l.id) FILTER (WHERE l.kind = 'sign_in_failed')::int AS failed_sign_ins,
         COUNT(l.id) FILTER (WHERE l.kind = 'view')::int AS views,
         COUNT(l.id) FILTER (WHERE l.kind = 'action')::int AS actions,
         MAX(l.created_at) FILTER (WHERE l.kind = 'sign_in') AS last_sign_in
       FROM users u LEFT JOIN usage_log l ON l.user_id = u.id AND l.created_at >= ?
       WHERE u.active = 1 GROUP BY u.id ORDER BY u.name`,
      [utcAgo(days * DAY)],
    );
    const { since } = await db.get('SELECT MIN(created_at) AS since FROM usage_log');
    res.json({ days, since, people: people.map((p) => ({ ...p, department: departmentOf(p.role) })) });
  });

  r.get('/usage/events', async (req, res) => {
    const before = Number(req.query.before) || null;
    const { where, params } = eventFilter(req.query);
    if (before) (where.push('l.id < ?'), params.push(before));
    const rows = await db.all(`${EVENTS} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY l.id DESC LIMIT 100`, params);
    res.json(rows);
  });

  // The same events as a spreadsheet (up to 20,000 rows), in the app's local time.
  r.get('/usage/export', async (req, res) => {
    const { where, params } = eventFilter(req.query);
    const rows = await db.all(`${EVENTS} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY l.id DESC LIMIT 20000`, params);
    const cell = (v) => {
      const s = String(v ?? '');
      const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
      return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
    };
    const lines = [['Date', 'Time', 'Person', 'What', 'Device', 'Result'].join(',')];
    for (const e of rows) {
      const { date, time } = localStamp(e.created_at);
      lines.push([date, time, e.user_name || '', describeEvent(e, 'en'), e.device, e.status ?? ''].map(cell).join(','));
    }
    res.setHeader('content-type', 'text/csv; charset=utf-8');
    res.setHeader('content-disposition', `attachment; filename="taskflow-activity-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send(`\uFEFF${lines.join('\r\n')}\r\n`);
  });

  // Sample team, projects, tasks, calls and centers for trying the app out.
  r.post('/sample', async (req, res) => {
    if (req.user.role !== 'ceo') throw forbidden('Only the Head of Company can load sample data');
    if (await hasSampleData(db)) throw new HttpError(409, 'Sample data is already loaded', 'sample_loaded');
    const clash = await db.get("SELECT 1 FROM users WHERE email LIKE '%@taskflow.local' LIMIT 1");
    if (clash) throw new HttpError(409, 'Sample data is already loaded', 'sample_loaded');
    await seed(db, { ceo: req.user });
    await noteStatus(db, 'sample', `loaded under ${req.user.email}`);
    res.status(201).json({ ok: true });
  });

  r.delete('/sample', async (req, res) => {
    if (req.user.role !== 'ceo') throw forbidden('Only the Head of Company can remove sample data');
    res.json({ removed: await removeSampleData(db, req.user) });
  });

  return r;
}
