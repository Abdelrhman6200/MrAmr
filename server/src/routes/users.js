import { Router } from 'express';
import crypto from 'node:crypto';
import { canExpire, createResetToken, passwordDue, setPassword } from '../passwords.js';
import { hashPassword, publicUser } from '../auth.js';
import { badRequest, forbidden, idParam, notFound, oneOf, optionalDate, optionalId, requiredString } from '../http.js';
import { ROLES, USER_ADMIN_ROLES, departmentOf } from '../meta.js';
import { audit } from '../audit.js';
import { assignReviewers } from '../reviewers.js';
import { localDate } from '../time.js';

const AVATAR_COLORS = ['#6366f1', '#0ea5e9', '#14b8a6', '#22c55e', '#eab308', '#f97316', '#ef4444', '#ec4899', '#8b5cf6', '#64748b'];
// New accounts start in the language of whoever adds them (staff are added by
// an admin working in Arabic, so they open in Arabic); each person can switch.
const INSERT_USER =
  'INSERT INTO users (name, email, password_hash, role, title, manager_id, avatar_color, language, password_due, must_change_password) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1) RETURNING id';
const languageOf = (user) => (user.language === 'ar' ? 'ar' : 'en');

export default function userRoutes({ db, access }) {
  const RESET_LINK_HOURS = 72;
  const MAX_DUE_DAYS = 30;
  const r = Router();
  const byId = (id, q = db) => q.get('SELECT * FROM users WHERE id = ?', [id]);

  const withDept = (u) => ({ ...publicUser(u), department: departmentOf(u.role) });

  // Each person sees their own team alone (see access.visibleIds); the Head of
  // Company and the Operations Manager see everyone.
  r.get('/', async (req, res) => {
    const rows = await db.all('SELECT * FROM users ORDER BY name');
    const includeInactive = req.query.all === '1' && access.canAdminUsers(req.user);
    const visible = access.visibleIds(req.user);
    res.json(rows.filter((u) => (includeInactive || u.active) && (includeInactive || visible.has(u.id) || u.id === req.user.id)).map(withDept));
  });

  // Pick lists reach across teams: names and roles only, no contact details.
  const pickable = (u) => ({ id: u.id, name: u.name, title: u.title, role: u.role, avatar_color: u.avatar_color, manager_id: u.manager_id, department: departmentOf(u.role) });

  r.get('/assignable', async (req, res) => {
    const projectId = optionalId(req.query.project_id, 'project_id') ?? null;
    const ids = await access.assignableIds(req.user, projectId);
    const rows = await db.all('SELECT * FROM users WHERE active = 1 ORDER BY name');
    const nameOf = new Map(rows.map((u) => [u.id, u.name]));
    // With who will review the work: their manager.
    const reviewer = (id) => (id == null ? null : { id, name: nameOf.get(id) });
    res.json(rows.filter((u) => ids.has(u.id)).map((u) => ({ ...pickable(u), reviewer: reviewer(access.managerOf(u.id)) })));
  });

  // Who still has the password they were given, and until when it works: a
  // manager's own people, or everyone for the admins (who can move the date).
  const givenPasswords = async (user) => {
    const all = access.canAdminUsers(user);
    const reports = access.reportsOf(user.id);
    const people = await db.all('SELECT * FROM users WHERE active = 1 ORDER BY name');
    const mine = people.filter((u) => u.id !== user.id && (all || reports.has(u.id)));
    return {
      total: mine.length,
      people: mine
        .filter((u) => u.must_change_password)
        .map((u) => {
          const expires = canExpire(u, people);
          return { id: u.id, name: u.name, role: u.role, avatar_color: u.avatar_color, due: expires ? u.password_due : null, expired: expires && !!u.password_due && localDate() > u.password_due };
        }),
    };
  };
  r.get('/passwords', async (req, res) => res.json(await givenPasswords(req.user)));
  r.put('/passwords', async (req, res) => {
    if (!access.canAdminUsers(req.user)) throw forbidden('Only the Head of Company or Operations Manager can change this');
    const due = optionalDate(req.body?.due, 'due');
    if (!due || due < localDate() || due > localDate(MAX_DUE_DAYS)) throw badRequest('Choose a date within the next 30 days');
    await db.tx(async (tx) => {
      const { rowCount } = await tx.run('UPDATE users SET password_due = ? WHERE must_change_password = 1 AND active = 1', [due]);
      await audit(tx, req.user, 'updated', 'given passwords', null, { until: due, people: rowCount });
    });
    res.json(await givenPasswords(req.user));
  });

  r.get('/:id', async (req, res) => {
    const u = await byId(idParam(req.params.id));
    if (!u || (u.id !== req.user.id && !access.visibleIds(req.user).has(u.id))) throw notFound('User not found');
    res.json({ ...withDept(u), reports: [...access.reportsOf(u.id)], manages: access.managesUser(req.user, u.id) });
  });

  async function validateManager(managerId, userId = null) {
    if (managerId == null) return null;
    const m = await byId(managerId);
    if (!m || !m.active) throw badRequest('Manager not found');
    if (userId != null && access.wouldCycle(userId, managerId)) throw badRequest('That manager would create a reporting loop');
    return managerId;
  }

  r.post('/', async (req, res) => {
    if (!access.canAdminUsers(req.user)) throw forbidden('Only the Head of Company or Operations Manager can add users');
    const b = req.body || {};
    const name = requiredString(b.name, 'name', 120);
    const email = requiredString(b.email, 'email', 200).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw badRequest('email is invalid');
    const role = oneOf(b.role, Object.keys(ROLES), 'role');
    if (role === 'ceo' && req.user.role !== 'ceo') throw forbidden('Only the Head of Company can create another Head of Company');
    if (typeof b.password !== 'string' || b.password.length < 8) throw badRequest('password must be at least 8 characters');
    const managerId = await validateManager(optionalId(b.manager_id, 'manager_id') ?? null);
    if (await db.get('SELECT 1 FROM users WHERE email = ?', [email])) throw badRequest('A user with that email already exists');
    const color = AVATAR_COLORS[Math.floor(Math.random() * AVATAR_COLORS.length)];
    const user = await db.tx(async (tx) => {
      // No title: the role's name shows, in each reader's language.
      const { id } = await tx.get(INSERT_USER, [name, email, hashPassword(b.password), role, b.title?.trim() || null, managerId, color, languageOf(req.user), passwordDue()]);
      await audit(tx, req.user, 'created', 'user', id, { name, email, role, manager_id: managerId });
      await access.invalidate(tx);
      return byId(id, tx);
    });
    res.status(201).json(withDept(user));
  });

  // Bulk import from a spreadsheet. Each row: { name, email, role?, manager_email?, title?, password? }.
  // Rows are processed in order, so a manager can be created earlier in the same sheet.
  // Passwords not supplied are generated and returned once so they can be handed out.
  r.post('/import', async (req, res) => {
    if (!access.canAdminUsers(req.user)) throw forbidden('Only the Head of Company or Operations Manager can add users');
    const b = req.body || {};
    if (!Array.isArray(b.rows) || !b.rows.length) throw badRequest('The sheet has no rows to import');
    if (b.rows.length > 1000) throw badRequest('Import at most 1000 people at a time');
    const defaultRole = b.default_role ? oneOf(b.default_role, Object.keys(ROLES), 'default_role') : null;
    const defaultManager = await validateManager(optionalId(b.default_manager_id, 'default_manager_id') ?? null);

    const results = await db.tx(async (tx) => {
      const byEmail = (email) => tx.get('SELECT id, active FROM users WHERE email = ?', [email]);
      const out = [];
      for (const [i, row] of b.rows.entries()) {
        const email = String(row?.email ?? '').trim().toLowerCase();
        const base = { row: i + 1, name: String(row?.name ?? '').trim(), email };
        try {
          if (!base.name) throw badRequest('Name is missing');
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw badRequest('Email is missing or invalid');
          if (await byEmail(email)) {
            out.push({ ...base, status: 'skipped', message: 'A user with that email already exists' });
            continue;
          }
          const role = row.role ? oneOf(row.role, Object.keys(ROLES), 'role') : defaultRole;
          if (!role) throw badRequest('Role is missing');
          if (role === 'ceo' && req.user.role !== 'ceo') throw forbidden('Only the Head of Company can create another Head of Company');
          let managerId = defaultManager;
          if (row.manager_email) {
            const m = await byEmail(String(row.manager_email).trim().toLowerCase());
            if (!m || !m.active) throw badRequest('Manager email not found');
            managerId = m.id;
          }
          const supplied = typeof row.password === 'string' && row.password.length >= 8;
          const password = supplied ? row.password : crypto.randomBytes(9).toString('base64url').slice(0, 12);
          const color = AVATAR_COLORS[i % AVATAR_COLORS.length];
          const title = String(row.title ?? '').trim().slice(0, 120) || null;
          await tx.run(INSERT_USER, [base.name.slice(0, 120), email, hashPassword(password), role, title, managerId, color, languageOf(req.user), passwordDue()]);
          out.push({ ...base, status: 'created', role, password: supplied ? undefined : password });
        } catch (err) {
          if (!err.status) throw err;
          out.push({ ...base, status: 'error', message: err.message });
        }
      }
      await access.invalidate(tx);
      return out;
    });
    res.json({
      created: results.filter((x) => x.status === 'created').length,
      skipped: results.filter((x) => x.status === 'skipped').length,
      errors: results.filter((x) => x.status === 'error').length,
      results,
    });
  });

  // A one-time link an admin can send by WhatsApp/SMS when email isn't set up.
  // The client builds the URL from its own origin; only the token comes from here.
  r.post('/:id/reset-link', async (req, res) => {
    if (!access.canAdminUsers(req.user)) throw forbidden();
    const target = await byId(idParam(req.params.id));
    if (!target || !target.active) throw notFound('User not found');
    if (target.role === 'ceo' && req.user.role !== 'ceo') throw forbidden('Only the Head of Company can edit that account');
    const token = await createResetToken(db, target.id, RESET_LINK_HOURS, req.user.id);
    res.json({ token, hours: RESET_LINK_HOURS });
  });

  r.patch('/:id', async (req, res) => {
    const target = await byId(idParam(req.params.id));
    if (!target) throw notFound('User not found');
    const isSelf = target.id === req.user.id;
    const admin = access.canAdminUsers(req.user);
    if (!admin && !isSelf) throw forbidden();
    // A Head-of-Company account is edited by a Head of Company. The exception is an admin (or the
    // operator key): they may rename it, set its title, language or phone, or deactivate it (a
    // duplicate, say) while another Head of Company remains and nobody reports to it. Its email,
    // role, rights, password and manager stay with the Head of Company.
    const limitedCeoEdit = target.role === 'ceo' && req.user.role !== 'ceo' && (!!req.user.operator || !!req.user.is_admin);
    if (target.role === 'ceo' && req.user.role !== 'ceo' && !limitedCeoEdit) throw forbidden('Only the Head of Company can edit that account');
    const b = req.body || {};
    if (limitedCeoEdit) {
      const sealed = ['email', 'role', 'is_admin', 'password', 'manager_id'].filter((k) => b[k] !== undefined);
      if (sealed.length) throw forbidden(`Only the Head of Company can change a Head of Company's ${sealed.join(', ')}`);
      if (b.active && !target.active) throw forbidden('Only the Head of Company can reactivate that account');
      if (b.active !== undefined && !b.active && target.active) {
        if (!(await db.get("SELECT 1 FROM users WHERE role = 'ceo' AND active = 1 AND id <> ?", [target.id]))) throw badRequest('Add another Head of Company first');
        if (await db.get('SELECT 1 FROM users WHERE manager_id = ? AND active = 1', [target.id])) throw badRequest('Move the people who report to that account first');
      }
    }
    const fields = {};
    if (b.name !== undefined) fields.name = requiredString(b.name, 'name', 120);
    if (b.title !== undefined) fields.title = String(b.title || '').trim();
    if (b.language !== undefined) fields.language = oneOf(b.language, ['en', 'ar'], 'language');
    if (b.email_notifications !== undefined) fields.email_notifications = b.email_notifications ? 1 : 0;
    if (b.phone !== undefined) {
      fields.phone = String(b.phone || '').trim().slice(0, 30);
      if (fields.phone && !/^\+?[\d\s()-]{8,}$/.test(fields.phone)) throw badRequest('Enter a valid phone number');
    }
    if (admin) {
      if (b.email !== undefined) {
        const email = requiredString(b.email, 'email', 200).toLowerCase();
        const clash = await db.get('SELECT id FROM users WHERE email = ? AND id != ?', [email, target.id]);
        if (clash) throw badRequest('A user with that email already exists');
        fields.email = email;
      }
      // Admin: leadership rights whatever the role. Nobody takes their own away.
      if (b.is_admin !== undefined) {
        fields.is_admin = b.is_admin ? 1 : 0;
        if (isSelf && !fields.is_admin && target.is_admin) throw badRequest('You cannot remove your own admin rights');
      }
      if (b.role !== undefined) {
        fields.role = oneOf(b.role, Object.keys(ROLES), 'role');
        if (fields.role === 'ceo' && req.user.role !== 'ceo') throw forbidden('Only the Head of Company can grant that role');
        // Your own role changes only if you stay an admin, and the company keeps a Head.
        if (isSelf && fields.role !== target.role) {
          if (!USER_ADMIN_ROLES.includes(fields.role) && !(fields.is_admin ?? target.is_admin)) throw badRequest('You cannot change your own role');
          if (target.role === 'ceo' && !(await db.get("SELECT 1 FROM users WHERE role = 'ceo' AND active = 1 AND id <> ?", [target.id]))) {
            throw badRequest('Add another Head of Company first');
          }
        }
      }
      if (b.manager_id !== undefined) fields.manager_id = await validateManager(optionalId(b.manager_id, 'manager_id'), target.id);
      if (b.active !== undefined) {
        if (isSelf && !b.active) throw badRequest('You cannot deactivate yourself');
        fields.active = b.active ? 1 : 0;
      }
      if (b.password !== undefined && (typeof b.password !== 'string' || b.password.length < 8)) {
        throw badRequest('password must be at least 8 characters');
      }
    }
    const keys = Object.keys(fields);
    const user = await db.tx(async (tx) => {
      if (keys.length) {
        await tx.run(`UPDATE users SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...keys.map((k) => fields[k]), target.id]);
      }
      // Same path as a reset: signs them out everywhere and cancels outstanding reset links.
      if (admin && b.password !== undefined) await setPassword(tx, target.id, b.password, { temporary: !isSelf });
      // Changes to someone's access are kept in the audit log.
      const changed = ['email', 'role', 'manager_id', 'active', 'is_admin'].filter((k) => k in fields && fields[k] !== target[k]);
      if (changed.length || (admin && b.password !== undefined)) {
        await audit(tx, req.user, 'updated', 'user', target.id, {
          name: target.name,
          ...Object.fromEntries(changed.map((k) => [k, [target[k], fields[k]]])),
          ...(admin && b.password !== undefined ? { password: 'reset' } : {}),
        });
      }
      await access.invalidate(tx);
      // Open work goes to whoever is the manager now.
      if (['role', 'manager_id', 'active'].some((k) => changed.includes(k))) await assignReviewers(tx);
      return byId(target.id, tx);
    });
    res.json(withDept(user));
  });

  return r;
}
