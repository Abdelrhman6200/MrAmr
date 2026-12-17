import { useEffect, useRef, useState } from 'react';
import { NavLink, useLocation, useNavigate } from 'react-router-dom';
import { api } from '../api.js';
import { useApp } from '../context.jsx';
import { Avatar, timeAgo, useTaskDialog } from './ui.jsx';
import TaskDetail from './TaskDetail.jsx';
import TaskForm from './TaskForm.jsx';
import Icon from './Icon.jsx';
import { canSeePlatform } from '../pages/Platform.jsx';
import { canSeeGrades } from '../pages/Grades.jsx';

const NAV = [
  { to: '/', key: 'nav.dashboard', icon: 'dashboard', end: true },
  { to: '/tasks', key: 'nav.tasks', icon: 'tasks' },
  { to: '/projects', key: 'nav.projects', icon: 'projects' },
  { to: '/calendar', key: 'nav.calendar', icon: 'calendar' },
  { to: '/centers', key: 'nav.centers', icon: 'centers' },
  { to: '/calls', key: 'nav.calls', icon: 'calls', calls: true },
  { to: '/team', key: 'nav.team', icon: 'team' },
  { to: '/reports', key: 'nav.reports', icon: 'reports' },
  { to: '/platform', key: 'nav.platform', icon: 'upload', platform: true },
  { to: '/grades', key: 'nav.grades', icon: 'note', grades: true },
  { to: '/sops', key: 'sop.title', icon: 'checklist' },
  { to: '/guides', key: 'guides.title', icon: 'eye' },
];

export function Logo({ size = 28 }) {
  return (
    <span className="logo" style={{ width: size, height: size }}>
      <Icon name="check" size={size * 0.6} strokeWidth={3} />
    </span>
  );
}

// Searches tasks from anywhere; "/" focuses it.
function GlobalSearch() {
  const { t } = useApp();
  const navigate = useNavigate();
  const ref = useRef(null);
  const [q, setQ] = useState('');
  useEffect(() => {
    const onKey = (e) => {
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName) || document.activeElement?.isContentEditable;
      if (e.key === '/' && !typing) {
        e.preventDefault();
        ref.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const submit = (e) => {
    e.preventDefault();
    navigate(`/tasks?q=${encodeURIComponent(q.trim())}`);
    ref.current?.blur();
  };
  return (
    <form className="global-search" onSubmit={submit} role="search">
      <Icon name="search" size={16} />
      <input ref={ref} value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('nav.search')} aria-label={t('nav.search')} />
      <kbd>/</kbd>
    </form>
  );
}

export function LanguageSwitch({ className = '' }) {
  const { lang, setLang, t } = useApp();
  return (
    <div className={`seg lang-switch ${className}`} role="group" aria-label={t('common.language')}>
      <button type="button" className={lang === 'en' ? 'active' : ''} onClick={() => setLang('en')} lang="en">
        English
      </button>
      <button type="button" className={lang === 'ar' ? 'active' : ''} onClick={() => setLang('ar')} lang="ar">
        العربية
      </button>
    </div>
  );
}

function Notifications() {
  const { version, t, userById } = useApp();
  const { open: openTask } = useTaskDialog();
  const navigate = useNavigate();
  const [data, setData] = useState({ unread: 0, items: [] });
  const [open, setOpen] = useState(false);
  const ref = useRef(null);

  const load = () => api.get('/notifications').then(setData).catch(() => {});
  useEffect(() => {
    load();
    const timer = setInterval(load, 30000);
    return () => clearInterval(timer);
  }, [version]);

  useEffect(() => {
    const onDoc = (e) => ref.current && !ref.current.contains(e.target) && setOpen(false);
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, []);

  const click = async (n) => {
    if (!n.read) await api.post(`/notifications/${n.id}/read`);
    setOpen(false);
    if (n.link) navigate(n.link);
    else if (n.task_id) openTask(n.task_id);
    load();
  };

  // Rebuild the message in the current language when we have its parts.
  // `for`: a copy sent to the deputy of the person it was meant for.
  const text = (n) => {
    const body = n.params ? t(`notif.${n.type}`, { ...n.params, day: n.params.day && t(`day.${n.params.day}`) }) : n.message;
    return n.params?.for ? `${t('notif.for', { name: userById(n.params.for)?.name || '' })} ${body}` : body;
  };

  return (
    <div className="notif" ref={ref}>
      <button className="icon-btn bell" onClick={() => setOpen((o) => !o)} aria-label={t('notif.title')}>
        <Icon name="bell" size={19} />
        {data.unread > 0 && <span className="badge">{data.unread > 9 ? '9+' : data.unread}</span>}
      </button>
      {open && (
        <div className="notif-panel">
          <div className="notif-head">
            <strong>{t('notif.title')}</strong>
            {data.unread > 0 && (
              <button className="link" onClick={() => api.post('/notifications/read-all').then(load)}>
                {t('notif.markAll')}
              </button>
            )}
          </div>
          {data.items.length === 0 && (
            <div className="notif-empty">
              <Icon name="inbox" size={28} />
              <span>{t('notif.empty')}</span>
            </div>
          )}
          {data.items.map((n) => (
            <button key={n.id} className={`notif-item ${n.read ? '' : 'unread'}`} onClick={() => click(n)}>
              <span>{text(n)}</span>
              <small className="muted">{timeAgo(n.created_at)}</small>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export default function Layout({ children }) {
  const { user, meta, logout, jobTitle, isUserAdmin, canUseCalls, toast, t } = useApp();
  const { current, create } = useTaskDialog();
  const [menu, setMenu] = useState(false);
  const location = useLocation();
  useEffect(() => setMenu(false), [location.pathname]);
  // Browser tab: "Tasks · TaskFlow".
  useEffect(() => {
    const section = location.pathname.split('/')[1];
    const item = [...NAV, { to: '/users', key: 'nav.users' }, { to: '/activity', key: 'activity.title' }, { to: '/audit', key: 'audit.title' }, { to: '/settings', key: 'settings.title' }].find((n) => n.to === `/${section}`);
    document.title = item ? `${t(item.key)} · TaskFlow` : 'TaskFlow';
  }, [location.pathname, t]);
  // Tell the server which page was opened (the path and tab only, never ids or search
  // text) so the Activity page can show it. It waits a moment so a page that redirects
  // straight away (after signing in, or one the person may not open) is not counted.
  // Failures are ignored: this must never get in the way.
  const lastView = useRef('');
  useEffect(() => {
    const path = location.pathname + location.search;
    if (path === lastView.current) return undefined;
    const timer = setTimeout(() => {
      lastView.current = path;
      api.post('/usage/view', { path }).catch(() => {});
    }, 700);
    return () => clearTimeout(timer);
  }, [location.pathname, location.search]);

  return (
    <div className={`shell ${menu ? 'menu-open' : ''}`}>
      <aside className="sidebar">
        <div className="brand">
          <Logo /> TaskFlow
        </div>
        <button className="btn primary block new-task" onClick={() => create()}>
          <Icon name="plus" />
          {t('nav.newTask')}
        </button>
        <nav>
          {NAV.filter((n) => (!n.calls || canUseCalls) && (!n.platform || canSeePlatform(meta, user)) && (!n.grades || canSeeGrades(meta, user))).map((n) => (
            <NavLink key={n.to} to={n.to} end={n.end} className="nav-link">
              <Icon name={n.icon} />
              {t(n.key)}
            </NavLink>
          ))}
          {isUserAdmin && (
            <>
              <div className="nav-section">{t('nav.admin')}</div>
              <NavLink to="/users" className="nav-link">
                <Icon name="users" />
                {t('nav.users')}
              </NavLink>
              <NavLink to="/activity" className="nav-link">
                <Icon name="reports" />
                {t('activity.title')}
              </NavLink>
              <NavLink to="/audit" className="nav-link">
                <Icon name="note" />
                {t('audit.title')}
              </NavLink>
            </>
          )}
        </nav>
        <div className="sidebar-foot">
          <NavLink to="/settings" className="me">
            <Avatar name={user.name} color={user.avatar_color} size={32} />
            <div className="grow">
              <div className="me-name">{user.name}</div>
              <div className="me-role">{jobTitle(user)}</div>
            </div>
          </NavLink>
          <button className="icon-btn sign-out" onClick={logout} title={t('nav.signOut')} aria-label={t('nav.signOut')}>
            <Icon name="logout" className="flip" />
          </button>
        </div>
      </aside>
      <div className="scrim" onClick={() => setMenu(false)} />
      <div className="main">
        <header className="topbar">
          <button className="icon-btn hamburger" onClick={() => setMenu(true)} aria-label={t('nav.menu')}>
            <Icon name="menu" size={20} />
          </button>
          <GlobalSearch />
          <div className="grow" />
          <LanguageSwitch />
          <Notifications />
        </header>
        <main className="content">{children}</main>
      </div>
      {current === 'new' && <TaskForm />}
      {current && current !== 'new' && <TaskDetail id={Number(current)} />}
      {toast && (
        <div className={`toast ${toast.kind}`} role="status">
          <Icon name={toast.kind === 'error' ? 'alert' : 'check'} size={16} />
          {toast.message}
        </div>
      )}
    </div>
  );
}
