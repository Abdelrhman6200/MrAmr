import crypto from 'node:crypto';
import { hashPassword, verifyPassword } from './auth.js';
import { setPassword } from './passwords.js';
import { bump, readCounter } from './db.js';
import { autoLoadSample, seed } from './seed.js';
import { ROLES } from './meta.js';
import { audit } from './audit.js';
import { firstWeek, setWeeklyRole } from './weekly.js';

// First run on an empty database. With ADMIN_EMAIL and ADMIN_PASSWORD it creates
// one Head of Company account (production); otherwise, where demo data is
// allowed, it loads the demo organisation. Safe when several instances start at once.
export async function bootstrap(db, env = process.env, { allowDemo = true, autoSample = false } = {}) {
  const outcome = await firstRun(db, env, allowDemo);
  await addAccounts(db, env);
  await addDemoAccounts(db);
  await addGatheringCenters(db);
  await mergeDuplicateCenters(db);
  await switchOnWeeklyLists(db);
  // Template data for trying the app, loaded once without anyone clicking anything.
  if (autoSample) {
    try {
      await autoLoadSample(db, env.ADMIN_EMAIL);
    } catch (err) {
      console.error('Loading the sample data failed:', err);
    }
  }
  return outcome;
}

async function firstRun(db, env, allowDemo) {
  if ((await db.get('SELECT COUNT(*) AS n FROM users')).n > 0 || env.ADMIN_RESET === '1') {
    await recoverAdmin(db, env);
    if ((await db.get('SELECT COUNT(*) AS n FROM users')).n > 0) return null;
  }
  const { ADMIN_EMAIL, ADMIN_PASSWORD, ADMIN_NAME } = env;
  if (ADMIN_EMAIL && ADMIN_PASSWORD) {
    if (ADMIN_PASSWORD.length < 8) throw new Error('ADMIN_PASSWORD must be at least 8 characters');
    const created = await db.tx(async (tx) => {
      await tx.run('SELECT pg_advisory_xact_lock(4244)');
      if ((await tx.get('SELECT COUNT(*) AS n FROM users')).n > 0) return false;
      await tx.run("INSERT INTO users (name, email, password_hash, role, avatar_color) VALUES (?, ?, ?, 'ceo', '#15803d')", [
        ADMIN_NAME || 'Administrator',
        ADMIN_EMAIL.trim().toLowerCase(),
        hashPassword(ADMIN_PASSWORD),
      ]);
      await bump(tx, 'org');
      return true;
    });
    if (created) console.log(`Empty database — created the Head of Company account ${ADMIN_EMAIL}`);
    return created ? 'admin' : null;
  }
  if (!allowDemo) {
    console.warn('The database has no users. Set ADMIN_EMAIL and ADMIN_PASSWORD to create the first account.');
    return 'empty';
  }
  await seed(db, { lang: env.SAMPLE_LANG }); // SAMPLE_LANG=ar: the demo in Arabic
  console.log('Empty database — loaded demo organisation (password: password123). Set ADMIN_EMAIL and ADMIN_PASSWORD to start without demo data.');
  return 'demo';
}

// Locked out with no email set up (or the account doesn't exist): set ADMIN_RESET=1 with ADMIN_EMAIL and ADMIN_PASSWORD,
// redeploy, sign in with that password, then remove the three settings.
// Only someone who can change the deployment's settings can do this. Each password
// is applied once: settings left behind don't undo one chosen in the app later.
async function recoverAdmin(db, env) {
  const { ADMIN_RESET, ADMIN_EMAIL, ADMIN_PASSWORD } = env;
  if (ADMIN_RESET !== '1' || !ADMIN_EMAIL || !ADMIN_PASSWORD) return;
  if (ADMIN_PASSWORD.length < 8) throw new Error('ADMIN_PASSWORD must be at least 8 characters');
  const email = ADMIN_EMAIL.trim().toLowerCase();
  const applied = crypto.createHash('sha256').update(`${email}\n${ADMIN_PASSWORD}`).digest('hex');
  if ((await db.get("SELECT value FROM app_secrets WHERE key = 'admin_reset'"))?.value === applied) return;
  const done = () => db.run("INSERT INTO app_secrets (key, value) VALUES ('admin_reset', ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [applied]);
  const user = await db.get('SELECT id, password_hash FROM users WHERE email = ?', [email]);
  if (!user) {
    // No such account yet: create it as a Head of Company.
    await db.tx(async (tx) => {
      await tx.run(
        "INSERT INTO users (name, email, password_hash, role, avatar_color) VALUES (?, ?, ?, 'ceo', '#15803d') ON CONFLICT (email) DO NOTHING",
        [env.ADMIN_NAME || email.split('@')[0], email, hashPassword(ADMIN_PASSWORD)],
      );
      await bump(tx, 'org');
    });
    await done();
    return console.log(`ADMIN_RESET: created the Head of Company account ${email}. Remove ADMIN_RESET from the settings now.`);
  }
  // Already set: don't sign people out again on every start.
  if (verifyPassword(ADMIN_PASSWORD, user.password_hash)) return done();
  await setPassword(db, user.id, ADMIN_PASSWORD);
  await db.run('UPDATE users SET active = 1 WHERE id = ?', [user.id]);
  await done();
  console.log(`ADMIN_RESET: set a new password for ${ADMIN_EMAIL}. Remove ADMIN_RESET from the settings now.`);
}

// Staff accounts from the deployment's settings, for when adding them in the app
// isn't an option: ADD_ACCOUNTS holds one account per line (or separated by ;)
//   email, role, name, manager's email, title
// (role as in meta.js, e.g. marketing_member; the last three are optional) and
// ADD_ACCOUNTS_PASSWORD their first password. An account that already exists is
// left alone, so the settings can stay; remove them once everyone has signed in.
export async function addAccounts(db, env = process.env) {
  const { ADD_ACCOUNTS, ADD_ACCOUNTS_PASSWORD } = env;
  if (!ADD_ACCOUNTS) return 0;
  if (!ADD_ACCOUNTS_PASSWORD || ADD_ACCOUNTS_PASSWORD.length < 8) {
    console.warn('ADD_ACCOUNTS: set ADD_ACCOUNTS_PASSWORD (at least 8 characters) too.');
    return 0;
  }
  const rows = ADD_ACCOUNTS.split(/[;\n]/)
    .map((line) => line.split(',').map((x) => x.trim()))
    .filter(([email]) => email);
  return createAccounts(db, rows, hashPassword(ADD_ACCOUNTS_PASSWORD), 'ADD_ACCOUNTS');
}

// The company's first staff for the demo, created once if missing (an account
// that exists, or was removed after, is left alone). First password: 12345678 —
// stored scrambled; change it after signing in.
const DEMO_ACCOUNTS = [
  ['ahmedrawymahmoud@gmail.com', 'marketing_manager', 'Ahmed Rawy', 'abdelrhman.shoman62@gmail.com', 'Marketing Manager'],
  ['razanomar1515@gmail.com', 'marketing_member', 'Razan Omar', 'ahmedrawymahmoud@gmail.com', 'Marketing Coordinator'],
];
const DEMO_HASH =
  'scrypt$decd35212b19cc838ce8b67c77e0cc4a$dd13b9a02a2c7498271c8a8ea91650c38d9638636828ab58ea3168e18a3928341401f5621cde2481ca1cd0e742beb1f2574f61c0ca8338ff6024c485b8e0d59f';

export async function addDemoAccounts(db) {
  // Once per database: removing one later doesn't bring it back.
  if (await readCounter(db, 'demo_accounts')) return 0;
  // Not before the Head of Company exists: the first visitor still sets up the site.
  if (!(await db.get("SELECT 1 FROM users WHERE role = 'ceo' AND active = 1"))) return 0;
  const added = await createAccounts(db, DEMO_ACCOUNTS, DEMO_HASH, 'Demo accounts');
  await bump(db, 'demo_accounts');
  return added;
}

async function createAccounts(db, rows, hash, label) {
  let added = 0;
  for (const [rawEmail, role, name, managerEmail, title] of rows) {
    const email = rawEmail.toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !ROLES[role]) {
      console.warn(`${label}: skipped "${rawEmail}" (needs an email and a role such as marketing_member).`);
      continue;
    }
    const created = await db.tx(async (tx) => {
      if (await tx.get('SELECT 1 FROM users WHERE email = ?', [email])) return false;
      const manager = managerEmail ? await tx.get('SELECT id FROM users WHERE email = ?', [managerEmail.toLowerCase()]) : null;
      await tx.run(
        "INSERT INTO users (name, email, password_hash, role, title, manager_id, avatar_color, must_change_password) VALUES (?, ?, ?, ?, ?, ?, '#0ea5e9', 1) ON CONFLICT (email) DO NOTHING",
        [name || email.split('@')[0], email, hash, role, title || ROLES[role].label, manager?.id ?? null],
      );
      await bump(tx, 'org');
      return true;
    });
    if (created) {
      added++;
      console.log(`${label}: created ${email} (${role}).`);
    }
  }
  return added;
}

// The teams whose weekly list (the "every week" steps of their role's SOP) the
// company asked to have on, switched on once per database. A role a manager has
// already switched on or off is left alone; from then on it's up to them (SOPs page).
const WEEKLY_LIST_ROLES = ['marketing_member', 'platform_member', 'cs_member', 'ops_member', 'media_producer', 'content_quality', 'ops_qc'];

export async function switchOnWeeklyLists(db) {
  if (await readCounter(db, 'weekly_lists')) return 0;
  // Not before the company is set up.
  if (!(await db.get("SELECT 1 FROM users WHERE role = 'ceo' AND active = 1"))) return 0;
  let on = 0;
  await db.tx(async (tx) => {
    await tx.run('SELECT pg_advisory_xact_lock(4246)');
    if (await readCounter(tx, 'weekly_lists')) return;
    const from = firstWeek();
    for (const role of WEEKLY_LIST_ROLES) {
      if (await tx.get('SELECT 1 FROM app_state WHERE key = ?', [`weekly:${role}`])) continue;
      await setWeeklyRole(tx, role, from);
      await audit(tx, null, 'switched on', 'weekly list', null, { role, from });
      on++;
    }
    await bump(tx, 'weekly_lists');
  });
  if (on) console.log(`Weekly lists: switched on for ${on} roles.`);
  return on;
}

// The company's centers and when everyone gathers at each on its days (24-hour
// times), created once per database: a center that exists, or is removed later,
// is left alone. Edit them on the Centers page.
const CENTERS = [
  ['سنتر المصري حصري', 'sat', '08:30'],
  ['سنتر الفردوس', 'sat', '12:30'],
  ['سنتر المنير', 'sat', '15:30'],
  ['سنتر المصري ستار', 'sun', '08:00'],
  ['سنتر جلاكسي', 'sun', '12:00'],
  ['سنتر بين الجناين', 'mon', '08:00'],
  ['قاعة تارجت (سنتر أوك)', 'mon', '11:30'],
  ['سنتر المصري هرم', 'mon', '15:00'],
  ['سنتر iQ', 'tue', '08:30'],
];

export async function addGatheringCenters(db) {
  if (await readCounter(db, 'gather_centers')) return 0;
  let added = 0;
  await db.tx(async (tx) => {
    // Several server instances start together on Vercel: one at a time, and the
    // ones after it find it done.
    await tx.run('SELECT pg_advisory_xact_lock(4246)');
    if (await readCounter(tx, 'gather_centers')) return;
    for (const [name, day, gather] of CENTERS) {
      if (await tx.get('SELECT 1 FROM centers WHERE name = ?', [name])) continue;
      const { id } = await tx.get('INSERT INTO centers (name, capacity) VALUES (?, 2) RETURNING id', [name]);
      await tx.run('INSERT INTO center_days (center_id, day, gather_time) VALUES (?, ?, ?)', [id, day, gather]);
      added++;
    }
    await bump(tx, 'gather_centers');
  });
  if (added) console.log(`Centers: created ${added}.`);
  return added;
}

// Instances that started together each created these centers (before the lock
// above): merge the copies of each into one, once. The one kept is the one with
// the most sessions (else the oldest); sessions, days and the availability
// choices that named a copy move to it.
export async function mergeDuplicateCenters(db) {
  if (await readCounter(db, 'centers_deduped')) return 0;
  let removed = 0;
  await db.tx(async (tx) => {
    await tx.run('SELECT pg_advisory_xact_lock(4246)');
    if (await readCounter(tx, 'centers_deduped')) return;
    const rows = await tx.all(
      `SELECT c.id, c.name, (SELECT COUNT(*) FROM center_assignments a WHERE a.center_id = c.id)::int AS sessions
       FROM centers c WHERE c.name = ANY(?::text[]) ORDER BY c.name, sessions DESC, c.id`,
      [CENTERS.map((c) => c[0])],
    );
    const keep = new Map(); // name -> the center kept
    const copies = new Map(); // a removed copy -> the center kept
    for (const r of rows) {
      if (!keep.has(r.name)) keep.set(r.name, r.id);
      else copies.set(r.id, keep.get(r.name));
    }
    for (const [copy, kept] of copies) {
      await tx.run('UPDATE center_assignments SET center_id = ? WHERE center_id = ?', [kept, copy]);
      await tx.run('INSERT INTO center_days (center_id, day, gather_time) SELECT ?, day, gather_time FROM center_days WHERE center_id = ? ON CONFLICT (center_id, day) DO NOTHING', [kept, copy]);
      await tx.run('DELETE FROM centers WHERE id = ?', [copy]);
      removed++;
    }
    if (copies.size) {
      for (const a of await tx.all('SELECT id, center_ids FROM availability')) {
        let ids;
        try {
          ids = JSON.parse(a.center_ids);
        } catch {
          continue;
        }
        if (!Array.isArray(ids) || !ids.some((i) => copies.has(i))) continue;
        await tx.run('UPDATE availability SET center_ids = ? WHERE id = ?', [JSON.stringify([...new Set(ids.map((i) => copies.get(i) ?? i))]), a.id]);
      }
    }
    await bump(tx, 'centers_deduped');
  });
  if (removed) console.log(`Centers: merged ${removed} duplicate(s).`);
  return removed;
}
