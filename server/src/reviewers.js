// Who reviews someone's work: always their manager. Nobody picks a reviewer, and
// it follows the org chart: when someone's manager changes, so does the reviewer
// of their open tasks.
import { isManagerRole } from './meta.js';

// From users' { id, manager_id, role, active }: a function giving a person's
// reviewer. That is the nearest active manager above them, or null at the top.
export function managerFinder(rows) {
  const byId = new Map(rows.map((r) => [r.id, r]));
  return (userId) => {
    const seen = new Set([userId]);
    let up = byId.get(byId.get(userId)?.manager_id);
    while (up && !seen.has(up.id)) {
      if (up.active && isManagerRole(up.role)) return up.id;
      seen.add(up.id);
      up = byId.get(up.manager_id);
    }
    return null;
  };
}

// Puts every open task with its assignee's manager. Safe to repeat; returns how many changed.
export async function assignReviewers(q) {
  const managerOf = managerFinder(await q.all('SELECT id, manager_id, role, active FROM users'));
  const people = (await q.all("SELECT DISTINCT assignee_id AS id FROM tasks WHERE assignee_id IS NOT NULL AND status <> 'done'")).map((r) => r.id);
  if (!people.length) return 0;
  const { rowCount } = await q.run(
    // Weekly duties made before someone had a manager also count as given by that manager.
    `UPDATE tasks t SET reviewer_id = m.reviewer,
       reporter_id = CASE WHEN t.weekly_key IS NOT NULL AND t.reporter_id = t.assignee_id AND m.reviewer IS NOT NULL THEN m.reviewer ELSE t.reporter_id END
     FROM unnest(?::int[], ?::int[]) AS m(person, reviewer)
     WHERE t.assignee_id = m.person AND t.status <> 'done' AND t.reviewer_id IS DISTINCT FROM m.reviewer
       AND NOT (t.status = 'in_review' AND m.reviewer IS NULL)`,
    [people, people.map(managerOf)],
  );
  return rowCount;
}
