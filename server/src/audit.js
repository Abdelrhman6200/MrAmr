// The audit log: who changed people, permissions, SOPs, deputies, leave,
// shifts and recurring work. Call it inside the transaction making the change.
export const audit = (q, user, action, entity, entityId = null, detail = {}) =>
  q.run('INSERT INTO audit_log (user_id, action, entity, entity_id, detail) VALUES (?, ?, ?, ?, ?)', [
    user?.id ?? null,
    action,
    entity,
    entityId,
    // Changes made with the operator key have no user row; the log marks them (see /admin/audit).
    typeof detail === 'string' ? detail : JSON.stringify(user?.operator ? { ...detail, via: 'operator key' } : detail),
  ]);
