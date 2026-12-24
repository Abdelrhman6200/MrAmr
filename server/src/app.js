import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { requireAuth } from './auth.js';
import { makeAccess } from './access.js';
import { HttpError } from './http.js';
import { DEPARTMENTS, ROLES, STATUSES, PRIORITIES, TASK_TYPES, TRACKS, PROJECT_STATUSES, USER_ADMIN_ROLES, CALL_STATUSES, CENTER_ADMIN_ROLES, WEEKDAYS } from './meta.js';
import authRoutes from './routes/auth.js';
import userRoutes from './routes/users.js';
import projectRoutes from './routes/projects.js';
import taskRoutes from './routes/tasks.js';
import dashboardRoutes from './routes/dashboard.js';
import notificationRoutes from './routes/notifications.js';
import callRoutes from './routes/calls.js';
import centerRoutes from './routes/centers.js';
import adminRoutes from './routes/admin.js';
import sopRoutes from './routes/sops.js';
import delegationRoutes from './routes/delegations.js';
import recurringRoutes from './routes/recurring.js';
import gradeRoutes from './routes/grades.js';
import { leaveRoutes, shiftRoutes } from './routes/people.js';
import platformRoutes from './routes/platform.js';
import usageRoutes from './routes/usage.js';
import pushRoutes from './routes/push.js';
import dutyRoutes from './routes/duties.js';
import { trackChanges } from './usage.js';
import { cors, securityHeaders } from './security.js';
import { createMailer, emailDispatcher } from './mail.js';
import { background } from './background.js';
import { autoLoadSample, readStatus } from './seed.js';
import { claimCronRun, dailyWork } from './daily.js';
import { pushDispatcher } from './push.js';
import { localDate } from './time.js';
import { sendWeeklyDigests } from './digest.js';

// digests: send the managers' weekly summaries (off in tests).
// pusher: sends phone alerts (see push.js); without one they are off.
export function createApp({ db, secret, staticDir, mailer = createMailer({}), appUrl = null, corsOrigins = [], cronSecret = null, autoSample = false, digests = false, pusher = null }) {
  const app = express();
  const access = makeAccess(db);
  // appUrl (APP_URL) is the public address used in emailed links; never derived from request headers.
  const ctx = { db, secret, access, mailer, pusher, autoSample, appUrl: appUrl ? appUrl.replace(/\/+$/, '') : null };
  const dispatchEmails = emailDispatcher(db, mailer, ctx.appUrl);
  app.locals.dispatchEmails = dispatchEmails;
  const dispatchPushes = pushDispatcher(db, pusher);

  // Behind a reverse proxy (nginx, a load balancer) set TRUST_PROXY=1 so login throttling sees real client IPs.
  if (process.env.TRUST_PROXY) app.set('trust proxy', Number(process.env.TRUST_PROXY) || process.env.TRUST_PROXY);
  app.disable('x-powered-by');
  app.use(securityHeaders);
  if (corsOrigins.length) app.use('/api', cors(corsOrigins));

  // Hosting platforms cap request bodies (Vercel: 4.5 MB); big call sheets are sent in parts.
  app.use(express.json({ limit: '4mb' }));

  // Changes can create notifications; email them, and alert phones, once the response is on its way.
  if (mailer.enabled || pusher) {
    app.use('/api', (req, res, next) => {
      if (req.method !== 'GET') {
        res.on('finish', () => {
          if (res.statusCode >= 400) return;
          if (mailer.enabled) background('Notification emails', dispatchEmails);
          if (pusher) background('Phone alerts', dispatchPushes);
        });
      }
      next();
    });
  }

  // The login page only offers demo accounts while the demo company is loaded.
  // demo: the login page offers demo accounts. needsSetup: until the first account
  // exists, the web app shows a set-up form instead of sign-in. One round trip.
  const appState = () =>
    db.get(`SELECT
      EXISTS (SELECT 1 FROM users WHERE email = 'ceo@taskflow.local' AND active = 1) AS demo,
      NOT EXISTS (SELECT 1 FROM users) AS needs_setup,
      EXISTS (SELECT 1 FROM sample_rows) AS sample_data`);

  const api = express.Router();
  // Also says where the server and the database run: if they're far apart, every
  // page waits on long round trips (fix: Vercel → Settings → Functions → region).
  api.get('/health', async (_req, res) => {
    const start = Date.now();
    await db.get('SELECT 1');
    const where = {};
    if (process.env.VERCEL_REGION) where.server_region = process.env.VERCEL_REGION;
    if (db.region) where.database_region = db.region;
    const ms = where.server_region ? { database_ms: Date.now() - start } : {};
    // Whether the template data loaded (and why not, if it didn't).
    const sample = autoSample ? { sample_data: (await appState()).sample_data, sample_status: await readStatus(db, 'sample') } : {};
    res.json({ ok: true, ...where, ...ms, ...sample });
  });
  api.get('/meta', async (_req, res) => {
    const state = await appState();
    res.json({ departments: DEPARTMENTS, roles: ROLES, statuses: STATUSES, priorities: PRIORITIES, taskTypes: TASK_TYPES, tracks: TRACKS, projectStatuses: PROJECT_STATUSES, userAdminRoles: USER_ADMIN_ROLES, callStatuses: CALL_STATUSES, centerAdminRoles: CENTER_ADMIN_ROLES, weekdays: WEEKDAYS, emailEnabled: mailer.enabled, resetByEmail: mailer.enabled && !!ctx.appUrl, demo: state.demo, needsSetup: state.needs_setup, sampleData: state.sample_data });
  });
  // The daily job (Vercel Cron): the day's work and reminders, the managers' weekly
  // summaries, and any emails left behind. With a CRON_SECRET only Vercel can call
  // it; without one it still runs, at most every ten minutes (see claimCronRun).
  api.get('/cron/emails', async (req, res) => {
    if (cronSecret) {
      if (req.get('authorization') !== `Bearer ${cronSecret}`) throw new HttpError(401, 'Not authenticated');
    } else if (!(await claimCronRun(db))) return res.json({ ok: true, skipped: true });
    await dailyWork(db);
    if (digests) await sendWeeklyDigests(db, localDate());
    await Promise.all([dispatchEmails(), dispatchPushes()]);
    res.json({ ok: true });
  });
  api.use('/auth', authRoutes(ctx));
  api.use(requireAuth(db, secret));
  // Still on the password they were given: only /auth (above) answers until they choose their own.
  api.use((req, _res, next) => next(req.user.must_change_password ? new HttpError(403, 'Choose a new password first', 'password_change_required') : undefined));
  // Refresh the cached org chart if another instance changed it.
  api.use(async (req, _res, next) => {
    try {
      await access.sync(req.orgVersion);
      next();
    } catch (err) {
      next(err);
    }
  });
  // The day's work (see daily.js), checked once per instance per day and whenever
  // the people change (a new assistant gets their duties straight away).
  let dailyChecked = null;
  let dailyRun = null;
  api.use(async (req, _res, next) => {
    const key = `${localDate()}:${req.orgVersion}`;
    if (key === dailyChecked) return next();
    // Usually done in a moment; if the database is slow it finishes in the
    // background rather than holding up the page.
    if (!dailyRun) {
      dailyRun = background('Creating recurring work', async () => {
        await dailyWork(db);
        dailyChecked = key;
        await dispatchPushes();
      }).finally(() => (dailyRun = null));
      // Only the request that started it waits, and not for long.
      await Promise.race([dailyRun, new Promise((r) => setTimeout(r, 4000).unref?.())]);
    }
    // The managers' weekly summaries don't hold up this request.
    if (digests) {
      background('Weekly summaries', async () => {
        if (await sendWeeklyDigests(db, localDate())) await dispatchEmails();
      });
    }
    next();
  });
  api.use(trackChanges(db));
  api.use('/usage', usageRoutes(ctx));
  api.use('/push', pushRoutes(ctx));
  api.use('/duties', dutyRoutes(ctx));
  api.use('/users', userRoutes(ctx));
  api.use('/projects', projectRoutes(ctx));
  api.use('/tasks', taskRoutes(ctx));
  // The template data normally loads when the server starts; if that didn't
  // finish, the Head of Company opening the dashboard tries again (once per instance).
  let sampleChecked = !autoSample;
  let sampleRun = null;
  api.use('/dashboard', (req, _res, next) => {
    if (!sampleChecked && !sampleRun && req.user.role === 'ceo') {
      // In the background: the dashboard doesn't wait for it.
      sampleRun = background('Loading the sample data', async () => {
        await autoLoadSample(db, req.user.email);
        sampleChecked = true;
      }).finally(() => (sampleRun = null));
    }
    next();
  });
  api.use('/dashboard', dashboardRoutes(ctx));
  api.use('/notifications', notificationRoutes(ctx));
  api.use('/calls', callRoutes(ctx));
  api.use('/centers', centerRoutes(ctx));
  api.use('/admin', adminRoutes(ctx));
  api.use('/sops', sopRoutes(ctx));
  api.use('/delegations', delegationRoutes(ctx));
  api.use('/recurring', recurringRoutes(ctx));
  api.use('/grades', gradeRoutes(ctx));
  api.use('/leave', leaveRoutes(ctx));
  api.use('/shifts', shiftRoutes(ctx));
  api.use('/platform', platformRoutes(ctx));
  api.use((_req, _res, next) => next(new HttpError(404, 'Unknown API route')));
  app.use('/api', api);

  if (staticDir && fs.existsSync(staticDir)) {
    // redirect: false — /guides (the page) shares its name with the videos' folder.
    app.use(express.static(staticDir, { redirect: false }));
    app.get(/^(?!\/api).*/, (_req, res) => res.sendFile(path.join(staticDir, 'index.html')));
  }

  app.use((err, req, res, _next) => {
    const status = err.status || (err.type === 'entity.parse.failed' ? 400 : 500);
    if (status >= 500) console.error(err);
    if (status >= 500) {
      // An error code (database or network) helps diagnose without revealing anything;
      // the Head of Company also sees the underlying message.
      const ref = typeof err.code === 'string' && /^([0-9A-Z]{5}|E[A-Z_]+)$/.test(err.code) ? err.code : undefined;
      const message = req.user?.role === 'ceo' ? String(err.message || '').slice(0, 200) : undefined;
      return res.status(status).json({ error: 'Internal server error', code: 'internal', details: { ref, message } });
    }
    res.status(status).json({ error: err.message, code: err.code, details: err.details });
  });

  return app;
}
