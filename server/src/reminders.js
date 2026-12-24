// Reminders, as notifications (so they show in the app and reach phones that
// turned alerts on): the day before something is due, and mid-week for anyone who
// hasn't started their weekly duties. task_reminders keeps each to once.
import { localDate, localDayStartUtc } from './time.js';
import { weekStart } from './weekly.js';

const shift = (date, days) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 864e5).toISOString().slice(0, 10);
const NUDGE_DAY = 3; // Tuesday (0 = Saturday)

const MESSAGES = {
  due_tomorrow: (p) => `Due tomorrow: "${p.title}"`,
  duty_nudge: (p) => `You haven't started "${p.title}" yet`,
  duty_reminder: (p) => `${p.actor} is reminding you to finish "${p.title}"`,
};

// Sends `type` once per task and `kind` to each task's assignee; returns how many
// went out. `where` picks from tasks t; nobody on approved leave today is reminded.
async function remind(db, { type, kind, where, params, today, actor = null }) {
  return db.tx(async (tx) => {
    const tasks = await tx.all(
      `WITH picked AS (
         INSERT INTO task_reminders (task_id, kind)
         SELECT t.id, ? FROM tasks t JOIN users u ON u.id = t.assignee_id AND u.active = 1
         WHERE ${where}
           AND NOT EXISTS (SELECT 1 FROM leave_requests l WHERE l.user_id = u.id AND l.status = 'approved' AND l.starts_on <= ? AND l.ends_on >= ?)
         ON CONFLICT DO NOTHING RETURNING task_id)
       SELECT t.id, t.title, t.assignee_id FROM tasks t JOIN picked p ON p.task_id = t.id ORDER BY t.id`,
      [kind, ...params, today, today],
    );
    if (!tasks.length) return 0;
    const details = tasks.map((t) => ({ title: t.title, ...(actor ? { actor: actor.name } : {}) }));
    await tx.run(
      `INSERT INTO notifications (user_id, type, message, task_id, params)
       SELECT n.user_id, ?, n.message, n.task_id, n.params FROM unnest(?::int[], ?::text[], ?::int[], ?::text[]) AS n(user_id, message, task_id, params)`,
      [type, tasks.map((t) => t.assignee_id), details.map(MESSAGES[type]), tasks.map((t) => t.id), details.map((d) => JSON.stringify(d))],
    );
    return tasks.length;
  });
}

export async function sendReminders(db, today = localDate()) {
  const tomorrow = shift(today, 1);
  // Not for something only given to them today.
  let sent = await remind(db, {
    type: 'due_tomorrow',
    kind: `due:${tomorrow}`,
    where: "t.status IN ('todo', 'in_progress', 'blocked') AND t.due_date = ? AND t.created_at < ?",
    params: [tomorrow, localDayStartUtc(today)],
    today,
  });
  const week = weekStart(today);
  if (today === shift(week, NUDGE_DAY)) {
    sent += await remind(db, {
      type: 'duty_nudge',
      kind: 'nudge',
      where: "t.weekly_key = ? AND t.status IN ('todo', 'in_progress') AND NOT EXISTS (SELECT 1 FROM checklist_items c WHERE c.task_id = t.id AND c.done = 1)",
      params: [week],
      today,
    });
  }
  return sent;
}

// A manager's "remind them": everyone in `userIds` whose duties this week are
// unfinished, at most once a day each.
export const remindDuties = (db, actor, userIds, today = localDate()) =>
  remind(db, {
    type: 'duty_reminder',
    kind: `manual:${today}`,
    where: "t.weekly_key = ? AND t.status NOT IN ('done', 'in_review', 'missed') AND t.assignee_id = ANY(?::int[]) AND t.assignee_id <> ?",
    params: [weekStart(today), userIds, actor.id],
    today,
    actor,
  });
