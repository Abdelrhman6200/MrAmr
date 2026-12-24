import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { api, getToken, setErrorTranslator, setFailureHandler, setPasswordNeededHandler, setToken, setUnauthorizedHandler } from './api.js';
import { turnOffAlerts } from './push.js';
import { DICTS, localeOf, setActiveLocale, translate, translateError } from './i18n.js';

const LANG_KEY = 'taskflow.lang';
function storedLang() {
  try {
    return localStorage.getItem(LANG_KEY);
  } catch {
    return null;
  }
}
const browserLang = () => (navigator.language || '').toLowerCase().startsWith('ar') ? 'ar' : 'en';

const AppContext = createContext(null);
export const useApp = () => useContext(AppContext);

// Leadership: the Head of Company, the Operations Manager, and anyone marked admin
// (server/src/meta.js isLeadership). They see and change every team's work.
export const isLeadershipUser = (meta, user) => !!user && (!!meta?.userAdminRoles.includes(user.role) || !!user.is_admin);

export function AppProvider({ children }) {
  const [user, setUser] = useState(null);
  const [meta, setMeta] = useState(null);
  const [users, setUsers] = useState([]);
  const [reviewers, setReviewers] = useState([]);
  const [booting, setBooting] = useState(true);
  const [bootError, setBootError] = useState(null);
  // Bumped after any mutation so mounted views refetch.
  const [version, setVersion] = useState(0);
  const [toast, setToast] = useState(null);
  const [lang, setLangState] = useState(() => storedLang() || browserLang());

  const refresh = useCallback(() => setVersion((v) => v + 1), []);

  const forget = useCallback(() => {
    setToken(null);
    setUser(null);
  }, []);
  // Signing out also stops this device's alerts, which could be a shared one
  // (not when a sign-in just expires: the person is still theirs to alert).
  const logout = useCallback(async () => {
    await Promise.race([turnOffAlerts().catch(() => {}), new Promise((r) => setTimeout(r, 2000))]);
    forget();
  }, [forget]);

  useEffect(() => setUnauthorizedHandler(forget), [forget]);
  useEffect(() => setPasswordNeededHandler(() => setUser((u) => (u && !u.must_change_password ? { ...u, must_change_password: true } : u))), []);

  useEffect(() => {
    document.documentElement.lang = lang;
    document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
    setErrorTranslator((m) => translateError(lang, m));
  }, [lang]);

  // A choice made on this device wins; otherwise use the account's saved language.
  const adoptUserLang = (u) => {
    if (!storedLang() && (u.language === 'ar' || u.language === 'en')) setLangState(u.language);
  };

  const setLang = useCallback((next) => {
    setLangState(next);
    try {
      localStorage.setItem(LANG_KEY, next);
    } catch {
      /* storage unavailable */
    }
    setUser((u) => {
      if (u && !u.must_change_password && u.language !== next) api.patch(`/users/${u.id}`, { language: next }).catch(() => {});
      return u ? { ...u, language: next } : u;
    });
  }, []);

  const boot = useCallback(async () => {
    setBooting(true);
    setBootError(null);
    try {
      // Both at once: each is a round trip to the server.
      // An expired sign-in (401) just means showing the sign-in page.
      const mePromise = getToken()
        ? api.get('/auth/me').catch((err) => {
            if (err.status === 401) return setToken(null);
            throw err;
          })
        : null;
      const [m, session] = await Promise.all([api.get('/meta'), mePromise]);
      setMeta(m);
      if (session) {
        const me = session.user;
        adoptUserLang(me);
        setUser(me);
      }
    } catch (err) {
      // Only a rejected login clears it; a network blip must not sign people out.
      if (err.status === 401) setToken(null);
      else setBootError({ code: err.code || 'unknown', reason: err.details?.reason });
    } finally {
      setBooting(false);
    }
  }, []);

  useEffect(() => {
    boot();
  }, [boot]);

  // Nothing loads until someone has chosen their own password.
  const ready = !!user && !user.must_change_password;
  useEffect(() => {
    if (ready) api.get('/users').then(setUsers).catch(() => {});
    // Who can review a task: managers only.
    if (ready) api.get('/users/reviewers').then(setReviewers).catch(() => {});
  }, [user, version]);

  // Current and upcoming deputies involving this user (see the Team page's Cover tab).
  const [delegations, setDelegations] = useState([]);
  useEffect(() => {
    if (ready) api.get('/delegations').then(setDelegations).catch(() => {});
  }, [user, version]);

  const signIn = (token, u) => {
    setToken(token);
    adoptUserLang(u);
    setUser(u);
  };

  const login = async (email, password) => {
    const res = await api.post('/auth/login', { email, password });
    signIn(res.token, res.user);
  };

  const notify = useCallback((message, kind = 'info') => {
    setToast({ message, kind, id: Date.now() });
  }, []);

  // A page that couldn't load says why (once per message).
  useEffect(() => setFailureHandler((err) => setToast((t) => (t?.message === err.message ? t : { message: err.message, kind: 'error', id: Date.now() }))), []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 3500);
    return () => clearTimeout(t);
  }, [toast]);

  const value = useMemo(() => {
    const t = (key, vars) => translate(lang, key, vars);
    // Server lists carry English labels; Arabic comes from the dictionary.
    const label = (prefix, key, english) => (lang === 'ar' && DICTS.ar[`${prefix}.${key}`]) || english || key;
    const find = (list, key) => list?.find((x) => x.key === key)?.label;
    const roleLabel = (role) => label('role', role, meta?.roles[role]?.label);
    const deptOf = (role) => meta?.roles[role]?.department;
    const isCsManager = (role) => deptOf(role) === 'customer_service' && meta?.roles[role]?.level !== 'member';
    const covering = user ? delegations.filter((d) => d.active && d.deputy_id === user.id) : [];
    const isLeadership = isLeadershipUser(meta, user);
    // Everyone below the user in the org chart, plus the lines of the managers
    // they act for today (the server's reportsOf): whom they manage.
    const reportIds = new Set();
    if (user) {
      const kids = new Map();
      for (const u of users) if (u.manager_id) kids.set(u.manager_id, [...(kids.get(u.manager_id) || []), u.id]);
      const stack = [...(kids.get(user.id) || []), ...covering.flatMap((d) => kids.get(d.user_id) || [])];
      while (stack.length) {
        const id = stack.pop();
        if (id === user.id || reportIds.has(id)) continue;
        reportIds.add(id);
        stack.push(...(kids.get(id) || []));
      }
    }
    const locale = localeOf(lang);
    setActiveLocale(locale);
    return {
      lang,
      setLang,
      t,
      locale,
      dir: lang === 'ar' ? 'rtl' : 'ltr',
      statusLabel: (k) => label('status', k, find(meta?.statuses, k)),
      priorityLabel: (k) => label('priority', k, find(meta?.priorities, k)),
      typeLabel: (k) => label('type', k, find(meta?.taskTypes, k)),
      trackLabel: (k) => label('track', k, find(meta?.tracks, k)),
      projectStatusLabel: (k) => label('pstatus', k, find(meta?.projectStatuses, k)),
      callStatusLabel: (k) => label('callStatus', k, find(meta?.callStatuses, k)),
      canUseCalls: user ? isLeadership || meta?.roles[user.role]?.department === 'customer_service' || covering.some((d) => isCsManager(d.user_role)) : false,
      // Managing calls: CS managers and team leaders, or acting for one today.
      canManageCalls: user ? isLeadership || isCsManager(user.role) || covering.some((d) => isCsManager(d.user_role)) : false,
      delegations,
      // Managers this user is acting for today, and who is acting for this user.
      covering,
      coveredBy: user ? delegations.filter((d) => d.active && d.user_id === user.id) : [],
      user,
      setUser,
      meta,
      users,
      reviewers,
      booting,
      bootError,
      retryBoot: boot,
      version,
      refresh,
      login,
      signIn,
      logout,
      notify,
      toast,
      roleLabel,
      // Someone's job title; one that is just their role's (English) name shows in the reader's language.
      jobTitle: (u) => (u?.title && u.title !== meta?.roles[u.role]?.label ? u.title : roleLabel(u?.role)),
      deptOf,
      deptLabel: (d) => label('dept', d, meta?.departments[d]?.label),
      deptColor: (d) => meta?.departments[d]?.color ?? '#64748b',
      isManager: user ? meta?.roles[user.role]?.level !== 'member' || covering.length > 0 : false,
      isUserAdmin: isLeadership,
      reportIds,
      // Whose task list is worth opening: one's own, one's reporting line, the
      // managers acted for, or anyone for leadership (others show only shared tasks).
      seesWorkOf: (id) => !!user && (id === user.id || isLeadership || reportIds.has(id) || covering.some((d) => d.user_id === id)),
      userById: (id) => users.find((u) => u.id === id),
    };
  }, [user, meta, users, reviewers, delegations, booting, bootError, boot, version, refresh, logout, notify, toast, lang, setLang]);

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}
