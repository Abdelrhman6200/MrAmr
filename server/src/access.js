// Hierarchy-based access rules.
//
// - Leadership — the Head of Company (ceo), the Operations Manager and anyone
//   marked admin — sees and can change everyone's work.
// - Everyone else sees work that involves themselves or anyone in their
//   reporting line (direct and indirect reports), plus everything in projects
//   they own or are a member of.
// - Tasks can be assigned to yourself, your reporting line, or any manager
//   (so e.g. Customer Service can raise a bug with the Product Owner). A team
//   leader can also assign to the members of their department.
// - People lists and the org chart show a team alone: your department, your
//   reporting line, the managers above you, and anyone you cover for.
//   Leadership (Head of Company, Operations Manager) sees everyone.
// - Only a manager can review a task (see reviewerIds).
// - A deputy acting for a manager (a delegation covering today) also has that
//   manager's reporting line and reviews, as if it were their own.
import { bump, readCounter } from './db.js';
import { departmentOf, isLeadRole, isLeadership, isManagerRole } from './meta.js';
import { localDate } from './time.js';

export const isCeo = (user) => user.role === 'ceo';
// Leadership sees and changes every team's people and work.
const seesAll = (user) => isCeo(user) || isLeadership(user);

export function makeAccess(db) {
  // The org chart is cached in memory. Several server instances may run at once,
  // so a shared 'org' counter in the database (bumped by every user change) tells
  // each instance when its copy is stale; sync() checks it once per request.
  let org = null;
  let orgVersion = -1;

  // `known`: the current version if the caller already read it (saves a round trip).
  // Delegations start and end by date, so the copy is also refreshed each new day.
  async function sync(known) {
    const version = known ?? (await readCounter(db, 'org'));
    const today = localDate();
    if (org && version === orgVersion && org.day === today) return;
    const [rows, cover] = await Promise.all([
      db.all('SELECT id, manager_id, role, active FROM users'),
      db.all(
        `SELECT d.user_id, d.deputy_id FROM delegations d JOIN users u ON u.id = d.user_id AND u.active = 1
         WHERE d.starts_on <= ? AND d.ends_on >= ?`,
        [today, today],
      ),
    ]);
    const children = new Map();
    for (const r of rows) {
      if (r.manager_id == null) continue;
      if (!children.has(r.manager_id)) children.set(r.manager_id, []);
      children.get(r.manager_id).push(r.id);
    }
    const covering = new Map(); // deputy -> managers they act for today
    const deputies = new Map(); // manager -> their deputies today
    for (const d of cover) {
      if (!covering.has(d.deputy_id)) covering.set(d.deputy_id, new Set());
      covering.get(d.deputy_id).add(d.user_id);
      if (!deputies.has(d.user_id)) deputies.set(d.user_id, []);
      deputies.get(d.user_id).push(d.deputy_id);
    }
    org = { rows, children, reports: new Map(), effective: new Map(), covering, deputies, day: today };
    orgVersion = version;
  }

  // Call inside the transaction that changes users.
  async function invalidate(q = db) {
    await bump(q, 'org');
    org = null;
  }

  const chart = () => {
    if (!org) throw new Error('access.sync() must run before permission checks');
    return org;
  };

  // Managers userId is acting for today, and the deputies acting for userId.
  const covering = (userId) => chart().covering.get(userId) || new Set();
  const deputiesOf = (userId) => chart().deputies.get(userId) || [];
  const roleOf = (userId) => chart().rows.find((r) => r.id === userId)?.role;
  // Manager rights: a manager role, or acting for a manager today.
  const actsAsManager = (user) => isManagerRole(user.role) || covering(user.id).size > 0;

  // Everyone below userId, including the reporting lines of managers they act
  // for today. Returned sets are shared: don't mutate.
  function reportsOf(userId) {
    const { effective } = chart();
    const cover = covering(userId);
    if (!cover.size) return ownReports(userId);
    if (effective.has(userId)) return effective.get(userId);
    const out = new Set(ownReports(userId));
    for (const m of cover) for (const id of ownReports(m)) if (id !== userId) out.add(id);
    effective.set(userId, out);
    return out;
  }

  // Everyone below userId in the org chart itself.
  function ownReports(userId) {
    const { children, reports } = chart();
    if (reports.has(userId)) return reports.get(userId);
    const out = new Set();
    const stack = [...(children.get(userId) || [])];
    while (stack.length) {
      const id = stack.pop();
      if (out.has(id) || id === userId) continue;
      out.add(id);
      stack.push(...(children.get(id) || []));
    }
    reports.set(userId, out);
    return out;
  }

  // Self + everyone below in the org chart (+ the managers acted for, whose own work a deputy sees).
  const teamIds = (user) => new Set([user.id, ...reportsOf(user.id), ...covering(user.id)]);

  // Leadership manages everyone but themselves (the Head of Company, also themselves).
  const managesUser = (user, otherId) => isCeo(user) || (isLeadership(user) && otherId !== user.id) || reportsOf(user.id).has(otherId);

  // Would `newManagerId` as manager of `userId` create a reporting cycle?
  const wouldCycle = (userId, newManagerId) => newManagerId === userId || ownReports(userId).has(newManagerId);

  const projectById = (id) => db.get('SELECT id, owner_id FROM projects WHERE id = ?', [id]);

  async function projectIdsFor(user) {
    const rows = await db.all(
      `SELECT project_id AS id FROM project_members WHERE user_id = ?
       UNION SELECT id FROM projects WHERE owner_id = ANY(?::int[])`,
      [user.id, [...teamIds(user)]],
    );
    return new Set(rows.map((r) => r.id));
  }

  // Returns { sql, params } restricting a `tasks t` query to what the user may see.
  async function taskScope(user) {
    if (seesAll(user)) return { sql: 'TRUE', params: [] };
    const team = [...teamIds(user)];
    const projects = [...(await projectIdsFor(user))];
    return {
      sql: '(t.assignee_id = ANY(?::int[]) OR t.reporter_id = ANY(?::int[]) OR t.reviewer_id = ANY(?::int[]) OR t.project_id = ANY(?::int[]))',
      params: [team, team, team, projects],
    };
  }

  async function projectScope(user) {
    if (seesAll(user)) return { sql: 'TRUE', params: [] };
    return { sql: 'p.id = ANY(?::int[])', params: [[...(await projectIdsFor(user))]] };
  }

  async function canViewProject(user, project) {
    return seesAll(user) || (await projectIdsFor(user)).has(project.id);
  }

  function canManageProject(user, project) {
    return seesAll(user) || project.owner_id === user.id || reportsOf(user.id).has(project.owner_id);
  }

  async function managesTaskProject(user, task) {
    if (task.project_id == null) return false;
    const p = await projectById(task.project_id);
    return !!p && canManageProject(user, p);
  }

  async function canViewTask(user, task) {
    if (seesAll(user)) return true;
    const team = teamIds(user);
    if ([task.assignee_id, task.reporter_id, task.reviewer_id].some((id) => id != null && team.has(id))) return true;
    return task.project_id != null && (await projectIdsFor(user)).has(task.project_id);
  }

  async function canEditTask(user, task) {
    if (seesAll(user)) return true;
    if ([task.assignee_id, task.reporter_id, task.reviewer_id].includes(user.id)) return true;
    const reports = reportsOf(user.id);
    if (reports.has(task.assignee_id) || reports.has(task.reporter_id)) return true;
    return managesTaskProject(user, task);
  }

  // Weekly duties belong to the person's manager: they alone change or delete them.
  // The person ticks the steps and sends them for review.
  const managesDuty = (user, task) => seesAll(user) || reportsOf(user.id).has(task.assignee_id);

  async function canDeleteTask(user, task) {
    if (task.weekly_key) return managesDuty(user, task);
    if (seesAll(user) || task.reporter_id === user.id || reportsOf(user.id).has(task.reporter_id)) return true;
    return managesTaskProject(user, task);
  }

  // Who may change or remove a task's reviewer once one is set. The assignee alone
  // may not, otherwise they could drop the review and mark their own work done.
  // Adding a reviewer to a task without one only needs edit rights.
  async function canChangeReviewer(user, task) {
    if (task.reviewer_id == null) return canEditTask(user, task);
    if (seesAll(user) || task.reporter_id === user.id || task.reviewer_id === user.id) return true;
    if (task.assignee_id != null && reportsOf(user.id).has(task.assignee_id)) return true;
    return managesTaskProject(user, task);
  }

  // Reviewer can approve; so can anyone managing the reviewer, and leadership.
  function canReviewTask(user, task) {
    if (task.reviewer_id == null) return false;
    return seesAll(user) || task.reviewer_id === user.id || reportsOf(user.id).has(task.reviewer_id) || covering(user.id).has(task.reviewer_id);
  }

  async function assignableIds(user, projectId = null) {
    const rows = chart().rows.filter((r) => r.active);
    const active = new Set(rows.map((r) => r.id));
    if (seesAll(user)) return active;
    const ids = teamIds(user);
    for (const r of rows) if (isManagerRole(r.role)) ids.add(r.id);
    if (isLeadRole(user.role)) {
      const dept = departmentOf(user.role);
      for (const r of rows) if (departmentOf(r.role) === dept) ids.add(r.id);
    }
    if (projectId != null) {
      const p = await projectById(projectId);
      const member = p && (await db.get('SELECT 1 FROM project_members WHERE project_id = ? AND user_id = ?', [projectId, user.id]));
      if (p && (p.owner_id === user.id || member || canManageProject(user, p))) {
        for (const r of await db.all('SELECT user_id FROM project_members WHERE project_id = ?', [projectId])) ids.add(r.user_id);
        ids.add(p.owner_id);
      }
    }
    return new Set([...ids].filter((id) => active.has(id)));
  }

  const canAdminUsers = (user) => isLeadership(user);

  // The people `user` can see in lists and the org chart: their own team alone.
  function visibleIds(user) {
    const rows = chart().rows.filter((r) => r.active);
    if (seesAll(user)) return new Set(rows.map((r) => r.id));
    const dept = departmentOf(user.role);
    const ids = new Set(rows.filter((r) => departmentOf(r.role) === dept).map((r) => r.id));
    for (const id of teamIds(user)) ids.add(id);
    // Who you report to, up to the top.
    const byId = new Map(chart().rows.map((r) => [r.id, r]));
    const up = new Set([user.id]);
    for (let m = byId.get(user.id)?.manager_id; m != null && !up.has(m); m = byId.get(m)?.manager_id) {
      up.add(m);
      ids.add(m);
    }
    return new Set([...ids].filter((id) => rows.some((r) => r.id === id)));
  }

  // Who can review a task: managers (managers, team leaders and the Head of Company).
  const reviewerIds = () => new Set(chart().rows.filter((r) => r.active && isManagerRole(r.role)).map((r) => r.id));

  return {
    sync,
    invalidate,
    reportsOf,
    ownReports,
    covering,
    deputiesOf,
    roleOf,
    actsAsManager,
    teamIds,
    managesUser,
    wouldCycle,
    taskScope,
    projectScope,
    canViewProject,
    canManageProject,
    canViewTask,
    canEditTask,
    canDeleteTask,
    managesDuty,
    canReviewTask,
    canChangeReviewer,
    assignableIds,
    canAdminUsers,
    visibleIds,
    reviewerIds,
  };
}
