// What happens once a day: the week's duties and the day's recurring tasks are
// created, unfinished ones from past weeks are marked missed, and reminders go
// out. Runs from the daily cron, or the day's first request if that comes
// earlier. Every step is safe to repeat and to run from several instances.
import { ensureRecurring, ensureWeeklyDuties, markMissed } from './weekly.js';
import { assignReviewers } from './reviewers.js';
import { sendReminders } from './reminders.js';

export async function dailyWork(db) {
  await ensureWeeklyDuties(db);
  await ensureRecurring(db);
  await assignReviewers(db);
  await markMissed(db);
  await sendReminders(db);
}

const CRON_EVERY_SECONDS = 10 * 60;

// True for one caller every ten minutes. Without a CRON_SECRET anyone can call the
// cron address; the work is harmless to repeat, and this keeps it from being a load.
export async function claimCronRun(db, now = Math.floor(Date.now() / 1000)) {
  const row = await db.get(
    `INSERT INTO app_state (key, value) VALUES ('cron_at', ?)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value WHERE app_state.value <= EXCLUDED.value - ? RETURNING value`,
    [now, CRON_EVERY_SECONDS],
  );
  return !!row;
}
