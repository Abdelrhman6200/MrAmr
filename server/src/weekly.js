// Recurring weekly duties: each week, everyone in the roles below gets one task
// with the week's checklist, due on Friday and reviewed by their manager. Safe to
// call often and from several instances: a unique index on (assignee_id,
// weekly_key) keeps it to one task per person per week.
//
// Two kinds of role have one: those in meta WEEKLY_DUTIES (the assistants), and
// any role a manager switched on from the SOPs page, whose checklist is the
// "every week" part of the role's own SOP (see weeklyRoles).
import { ROLES, WEEKLY_DUTIES, isManagerRole } from './meta.js';
import { localDate, nowUtc } from './time.js';
import { translate } from '../../client/src/i18n.js';
import { roleSopFor } from '../../client/src/roleSops.js';

const shift = (date, days) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 864e5).toISOString().slice(0, 10);

// The Saturday that starts the current week, in the app's time zone.
export function weekStart(today = localDate()) {
  const weekday = new Date(`${today}T00:00:00Z`).getUTCDay(); // Saturday = 6
  return shift(today, -((weekday + 1) % 7));
}

// Roles switched on from the SOPs page, and the first week each one is for. Kept
// in app_state as "weekly:<role>" = that Saturday as a number (20261226).
export async function weeklyRoles(q) {
  const rows = await q.all("SELECT key, value FROM app_state WHERE key LIKE 'weekly:%' AND value > 0");
  return Object.fromEntries(
    rows.map((r) => [r.key.slice(7), String(r.value).replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3')]).filter(([role]) => ROLES[role] && !WEEKLY_DUTIES[role]),
  );
}

// Switched on by Sunday, a role starts this week; later than that, next Saturday
// (nobody gets a week's list with a day or two left to do it).
export function firstWeek(today = localDate()) {
  const week = weekStart(today);
  return today <= shift(week, 1) ? week : shift(week, 7);
}

export const setWeeklyRole = (q, role, week) =>
  q.run('INSERT INTO app_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [`weekly:${role}`, week ? Number(week.replaceAll('-', '')) : 0]);

export async function ensureWeeklyDuties(db, week = weekStart()) {
  const started = Object.entries(await weeklyRoles(db)).filter(([, from]) => from <= week).map(([role]) => role);
  const roles = [...Object.keys(WEEKLY_DUTIES), ...started];
  const people = await db.all(
    `SELECT u.id, u.name, u.role, u.language, u.manager_id, (SELECT role FROM users WHERE id = u.manager_id) AS manager_role FROM users u
     WHERE u.active = 1 AND u.role = ANY(?::text[])
       AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.assignee_id = u.id AND t.weekly_key = ?)
       AND NOT EXISTS (SELECT 1 FROM weekly_skips s WHERE s.user_id = u.id AND s.week = ?)`,
    [roles, week, week],
  );
  if (!people.length) return 0;
  const custom = started.length
    ? Object.fromEntries((await db.all("SELECT type, steps FROM sops WHERE type LIKE 'role:%'")).map((r) => [r.type, JSON.parse(r.steps)]))
    : {};
  const itemsFor = (role, lang) => (WEEKLY_DUTIES[role] ? WEEKLY_DUTIES[role].map((key) => translate(lang, key)) : roleSopFor(role, lang, custom).weekly);
  let created = 0;
  await db.tx(async (tx) => {
    for (const u of people) {
      const lang = u.language === 'ar' ? 'ar' : 'en';
      const items = itemsFor(u.role, lang);
      if (!items.length) continue; // the role's SOP has nothing weekly
      const title = translate(lang, 'weekly.title', { date: week });
      const task = await tx.get(
        `INSERT INTO tasks (title, description, type, priority, assignee_id, reporter_id, reviewer_id, start_date, due_date, weekly_key)
         VALUES (?, ?, 'weekly_duties', 'high', ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING id`,
        [title, translate(lang, WEEKLY_DUTIES[u.role] ? 'weekly.description' : 'weekly.roleDescription'), u.id, u.manager_id ?? u.id, isManagerRole(u.manager_role) ? u.manager_id : null, week, shift(week, 6), week],
      );
      if (!task) continue; // another instance got there first
      created++;
      // Every weekly duty is required before the task can go to review.
      await tx.run(
        'INSERT INTO checklist_items (task_id, text, required, position) SELECT ?, text, 1, pos - 1 FROM unnest(?::text[]) WITH ORDINALITY AS i(text, pos)',
        [task.id, items],
      );
      await tx.run("INSERT INTO activity (task_id, user_id, action, detail) VALUES (?, NULL, 'created', ?)", [task.id, title]);
      await tx.run("INSERT INTO notifications (user_id, type, message, task_id, params) VALUES (?, 'weekly_duties', ?, ?, ?)", [
        u.id,
        `Your duties for the week of ${week} are ready`,
        task.id,
        JSON.stringify({ title, date: week }),
      ]);
    }
  });
  return created;
}

// Weekly duties go to the person's manager for review. Ones created before they
// had a manager get theirs now, so nobody approves (or deletes) their own.
export async function assignDutyReviewers(db) {
  const managers = Object.keys(ROLES).filter(isManagerRole);
  const { rowCount } = await db.run(
    `UPDATE tasks t SET reviewer_id = m.id, reporter_id = CASE WHEN t.reporter_id = t.assignee_id THEN m.id ELSE t.reporter_id END
     FROM users u JOIN users m ON m.id = u.manager_id AND m.active = 1 AND m.role = ANY(?::text[])
     WHERE u.id = t.assignee_id AND t.weekly_key IS NOT NULL AND t.reviewer_id IS NULL AND t.status NOT IN ('done', 'in_review')`,
    [managers],
  );
  return rowCount;
}

// Repeating work left unfinished when its period ends is marked missed instead of
// staying overdue for ever: weekly duties once the week is over, recurring tasks
// once the next one exists. Work in review, or blocked (its manager was told), is
// left alone. Missed work can still be finished late.
export async function markMissed(db, today = localDate()) {
  const now = nowUtc();
  const { rowCount } = await db.run(
    `UPDATE tasks t SET status = 'missed', missed_at = ?, updated_at = ?
     WHERE t.missed_at IS NULL AND t.status IN ('todo', 'in_progress') AND t.due_date < ?
       AND ((t.weekly_key IS NOT NULL AND t.weekly_key < ?)
         OR (t.recurring_id IS NOT NULL AND EXISTS (SELECT 1 FROM tasks n WHERE n.recurring_id = t.recurring_id AND n.recur_key > t.recur_key)))`,
    [now, now, today, weekStart(today)],
  );
  return rowCount;
}

// ---- recurring tasks --------------------------------------------------------
// Each active recurring task gets one task per period: daily (not on Fridays),
// weekly (due on its weekday, 0 = Saturday) or monthly (due on its day).

const lastDay = (ym) => new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0)).getUTCDate();

// The period key and due date of `r` for `today`, or null if nothing is due (a daily one on Friday).
export function periodOf(r, today = localDate()) {
  if (r.frequency === 'daily') return new Date(`${today}T00:00:00Z`).getUTCDay() === 5 ? null : { key: today, due: today };
  if (r.frequency === 'weekly') {
    const week = weekStart(today);
    return { key: week, due: shift(week, Number(r.weekday) || 0) };
  }
  const ym = today.slice(0, 7);
  const day = Math.min(Math.max(Number(r.month_day) || 1, 1), lastDay(ym));
  return { key: ym, due: `${ym}-${String(day).padStart(2, '0')}` };
}

export async function ensureRecurring(db, today = localDate()) {
  const rows = await db.all(
    `SELECT r.*, u.language, u.name AS assignee_name FROM recurring_tasks r JOIN users u ON u.id = r.assignee_id AND u.active = 1
     WHERE r.active = 1`,
  );
  const due = rows.map((r) => ({ r, period: periodOf(r, today) })).filter((x) => x.period);
  if (!due.length) return 0;
  const have = new Set(
    (await db.all('SELECT recurring_id, recur_key FROM tasks WHERE recurring_id = ANY(?::int[]) AND recur_key = ANY(?::text[])', [
      due.map((x) => x.r.id),
      [...new Set(due.map((x) => x.period.key))],
    ])).map((x) => `${x.recurring_id}:${x.recur_key}`),
  );
  const missing = due.filter((x) => !have.has(`${x.r.id}:${x.period.key}`));
  if (!missing.length) return 0;
  const { stepsFor } = await import('./routes/sops.js');
  let created = 0;
  await db.tx(async (tx) => {
    for (const { r, period } of missing) {
      const task = await tx.get(
        `INSERT INTO tasks (project_id, title, description, type, priority, assignee_id, reporter_id, reviewer_id, start_date, due_date, track, recurring_id, recur_key)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING id`,
        [r.project_id, r.title, r.description || '', r.type, r.priority, r.assignee_id, r.created_by ?? r.assignee_id, r.reviewer_id, period.key.length === 7 ? `${period.key}-01` : period.key, period.due, r.track || '', r.id, period.key],
      );
      if (!task) continue; // another instance got there first
      created++;
      const steps = await stepsFor(tx, r.type, r.language === 'ar' ? 'ar' : 'en');
      if (steps.length) {
        await tx.run(
          'INSERT INTO checklist_items (task_id, text, required, position) SELECT ?, s.text, s.required::int, s.pos - 1 FROM unnest(?::text[], ?::boolean[]) WITH ORDINALITY AS s(text, required, pos)',
          [task.id, steps.map((s) => s.text), steps.map((s) => s.required)],
        );
      }
      await tx.run("INSERT INTO activity (task_id, project_id, user_id, action, detail) VALUES (?, ?, NULL, 'created', ?)", [task.id, r.project_id, r.title]);
      await tx.run("INSERT INTO notifications (user_id, type, message, task_id, params) VALUES (?, 'recurring_task', ?, ?, ?)", [
        r.assignee_id,
        `Your recurring task "${r.title}" is ready`,
        task.id,
        JSON.stringify({ title: r.title, date: period.due }),
      ]);
    }
  });
  return created;
}
