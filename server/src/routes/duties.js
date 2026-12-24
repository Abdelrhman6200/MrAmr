// The weekly duties as a manager sees them: who has finished this week's, a
// reminder to those who haven't, and which roles have a weekly list at all.
import { Router } from 'express';
import { badRequest, forbidden } from '../http.js';
import { ROLES, USER_ADMIN_ROLES, WEEKLY_DUTIES, isLeadership, isRole } from '../meta.js';
import { ensureWeeklyDuties, firstWeek, setWeeklyRole, weekStart, weeklyRoles } from '../weekly.js';
import { remindDuties } from '../reminders.js';
import { customSops } from './sops.js';
import { canEditRoleSop, roleSopFor } from '../../../client/src/roleSops.js';
import { audit } from '../audit.js';

export default function dutyRoutes({ db, access }) {
  const r = Router();

  // This week's duties of everyone below the user (everyone, for leadership).
  const team = async (user) => {
    const all = user.role === 'ceo' || isLeadership(user);
    return db.all(
      `SELECT t.id AS task_id, t.status, t.due_date, u.id, u.name, u.role, u.avatar_color,
         (SELECT COUNT(*)::int FROM checklist_items c WHERE c.task_id = t.id) AS total,
         (SELECT COUNT(*)::int FROM checklist_items c WHERE c.task_id = t.id AND c.done = 1) AS done
       FROM tasks t JOIN users u ON u.id = t.assignee_id AND u.active = 1
       WHERE t.weekly_key = ? AND u.id <> ? AND (?::boolean OR u.id = ANY(?::int[])) ORDER BY u.name`,
      [weekStart(), user.id, all, [...access.reportsOf(user.id)]],
    );
  };

  r.get('/team', async (req, res) => {
    const people = await team(req.user);
    res.json({ week: weekStart(), due_date: people[0]?.due_date ?? null, people });
  });

  // One reminder a day each, to those not finished yet.
  r.post('/remind', async (req, res) => {
    const people = await team(req.user);
    if (!people.length) throw forbidden('Nobody on your team has weekly duties');
    res.json({ sent: await remindDuties(db, req.user, people.map((p) => p.id)) });
  });

  // Roles with a weekly list: the built-in ones, and the first week of each one switched on.
  const roles = async () => ({ built_in: Object.keys(WEEKLY_DUTIES), on: await weeklyRoles(db), first_week: firstWeek() });
  r.get('/roles', async (_req, res) => res.json(await roles()));

  // Turns the "every week" part of a role's SOP into everyone in that role's weekly list.
  r.put('/roles/:role', async (req, res) => {
    const { role } = req.params;
    if (!isRole(role) || WEEKLY_DUTIES[role]) throw badRequest('This role’s weekly list can’t be switched');
    if (!isLeadership(req.user) && !canEditRoleSop(ROLES, USER_ADMIN_ROLES, req.user.role, role)) throw forbidden('Only the managers of this team can change its SOP');
    const on = !!req.body?.on;
    if (on && !roleSopFor(role, 'en', await customSops(db)).weekly.length) throw badRequest('Write what this role does every week first');
    const already = (await weeklyRoles(db))[role];
    if (on !== !!already) {
      const from = on ? firstWeek() : null;
      await db.tx(async (tx) => {
        await setWeeklyRole(tx, role, from);
        await audit(tx, req.user, on ? 'switched on' : 'switched off', 'weekly list', null, { role, ...(from ? { from } : {}) });
      });
      if (on) await ensureWeeklyDuties(db); // only does something if it starts this week
    }
    res.json(await roles());
  });

  return r;
}
