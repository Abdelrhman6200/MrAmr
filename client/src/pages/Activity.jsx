import { useEffect, useMemo, useState } from 'react';
import { Navigate, useSearchParams } from 'react-router-dom';
import { api } from '../api.js';
import { useApp } from '../context.jsx';
import { describeEvent } from '../usageLabels.js';
import { parseServerTime } from '../time.js';
import { Avatar, Empty, Spinner, formatDate, formatDateTime, timeAgo } from '../components/ui.jsx';
import Icon from '../components/Icon.jsx';

const KINDS = ['sign_in', 'sign_in_failed', 'view', 'action'];
const HOUR = 3600 * 1000;

const msSince = (value) => {
  const d = parseServerTime(value);
  return d ? Date.now() - d.getTime() : Infinity;
};

// Who has used the system, when, and what they did (Head of Company, Operations Manager
// and admins). Only metadata is recorded: sign-ins, which pages were opened and which
// changes were made. Nothing a person typed is stored.
export default function Activity() {
  const { t, lang, user, isUserAdmin, notify, roleLabel, jobTitle } = useApp();
  const [params, setParams] = useSearchParams();
  const tab = params.get('tab') === 'feed' ? 'feed' : 'people';
  const userFilter = params.get('user') || '';
  const kind = KINDS.includes(params.get('kind')) ? params.get('kind') : '';
  const from = params.get('from') || '';
  const to = params.get('to') || '';

  const setParam = (changes) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(changes)) (v ? next.set(k, v) : next.delete(k));
    setParams(next, { replace: true });
  };

  const [days, setDays] = useState(30);
  const [summary, setSummary] = useState(null);
  const [q, setQ] = useState('');
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!isUserAdmin) return;
    setSummary(null);
    api.get('/admin/usage/people', { days }).then(setSummary, () => setFailed(true));
  }, [days, isUserAdmin]);

  if (!isUserAdmin) return <Navigate to="/" replace />;

  const people = summary?.people || [];
  const nameOf = (id) => people.find((p) => p.id === Number(id))?.name || '';

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>{t('activity.title')}</h1>
          <p className="muted">{t('activity.intro')}</p>
        </div>
        <div className="seg">
          <button className={tab === 'people' ? 'active' : ''} onClick={() => setParams({}, { replace: true })}>
            {t('activity.people')}
          </button>
          <button className={tab === 'feed' ? 'active' : ''} onClick={() => setParam({ tab: 'feed' })}>
            {t('activity.feed')}
          </button>
        </div>
      </div>
      {summary?.since && (
        <p className="muted sm" style={{ marginTop: -8 }}>
          {t('activity.since', { date: formatDate(summary.since) })}
        </p>
      )}
      {failed ? (
        <Empty icon="alert">{t('activity.error')}</Empty>
      ) : tab === 'people' ? (
        <People
          summary={summary}
          days={days}
          setDays={setDays}
          q={q}
          setQ={setQ}
          t={t}
          roleLabel={roleLabel}
          jobTitle={jobTitle}
          onOpen={(id) => setParams({ tab: 'feed', user: String(id) }, { replace: true })}
        />
      ) : (
        <Feed
          people={people}
          userFilter={userFilter}
          kind={kind}
          from={from}
          to={to}
          setParam={setParam}
          nameOf={nameOf}
          t={t}
          lang={lang}
          notify={notify}
          me={user}
        />
      )}
    </div>
  );
}

function People({ summary, days, setDays, q, setQ, t, roleLabel, jobTitle, onOpen }) {
  const rows = useMemo(() => {
    const people = summary?.people || [];
    const needle = q.trim().toLowerCase();
    return people
      .filter((p) => !needle || `${p.name} ${roleLabel(p.role)} ${p.title || ''}`.toLowerCase().includes(needle))
      .sort((a, b) => msSince(a.last_seen_at) - msSince(b.last_seen_at) || a.name.localeCompare(b.name));
  }, [summary, q, roleLabel]);

  if (!summary) return <Spinner />;
  const all = summary.people;
  const day = all.filter((p) => p.last_seen_at && msSince(p.last_seen_at) < 24 * HOUR).length;
  const week = all.filter((p) => p.last_seen_at && msSince(p.last_seen_at) < 7 * 24 * HOUR).length;
  const never = all.filter((p) => !p.last_seen_at).length;
  const changes = all.reduce((sum, p) => sum + p.actions, 0);

  return (
    <>
      <div className="stats">
        <div className="stat">
          <div className="stat-value">{day}</div>
          <div className="stat-label">{t('activity.active24')}</div>
        </div>
        <div className="stat">
          <div className="stat-value">{week}</div>
          <div className="stat-label">{t('activity.active7')}</div>
        </div>
        <div className="stat">
          <div className="stat-value">{never}</div>
          <div className="stat-label">{t('activity.never')}</div>
        </div>
        <div className="stat">
          <div className="stat-value">{changes}</div>
          <div className="stat-label">{t('activity.changesIn', { days })}</div>
        </div>
      </div>
      <div className="filters">
        <input className="search" placeholder={t('activity.search')} value={q} onChange={(e) => setQ(e.target.value)} />
        <select value={days} onChange={(e) => setDays(Number(e.target.value))} aria-label={t('activity.range')}>
          {[7, 30, 90].map((d) => (
            <option key={d} value={d}>
              {t('activity.lastDays', { days: d })}
            </option>
          ))}
        </select>
      </div>
      {rows.length === 0 ? (
        <Empty icon="team">{t('activity.noPeople')}</Empty>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>{t('users.name')}</th>
                <th>{t('activity.lastActive')}</th>
                <th>{t('activity.signIns')}</th>
                <th>{t('activity.pages')}</th>
                <th>{t('activity.changes')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((p) => (
                <tr key={p.id}>
                  <td style={{ minWidth: 190 }}>
                    <div className="row gap-sm">
                      <Avatar name={p.name} color={p.avatar_color} size={28} />
                      <div>
                        <div>{p.name}</div>
                        <div className="muted sm">{jobTitle(p)}</div>
                      </div>
                    </div>
                  </td>
                  <td className="nowrap">
                    {p.last_seen_at ? (
                      <span title={formatDateTime(p.last_seen_at)}>{timeAgo(p.last_seen_at)}</span>
                    ) : (
                      <span className="muted">{t('activity.notSeen')}</span>
                    )}
                  </td>
                  <td>
                    {p.sign_ins}
                    {p.failed_sign_ins > 0 && (
                      <span className="pill status-blocked" style={{ marginInlineStart: 6 }} title={t('activity.failedHint')}>
                        {t('activity.failedCount', { count: p.failed_sign_ins })}
                      </span>
                    )}
                  </td>
                  <td>{p.views}</td>
                  <td>{p.actions}</td>
                  <td>
                    <button className="link" onClick={() => onOpen(p.id)}>
                      {t('activity.viewFeed')}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function Feed({ people, userFilter, kind, from, to, setParam, nameOf, t, lang, notify }) {
  const [rows, setRows] = useState(null);
  const [more, setMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState(false);

  const query = { user_id: userFilter || undefined, kind: kind || undefined, from: from || undefined, to: to || undefined };
  const key = JSON.stringify(query);

  useEffect(() => {
    let live = true;
    setRows(null);
    setError(false);
    api.get('/admin/usage/events', query).then(
      (page) => {
        if (!live) return;
        setRows(page);
        setMore(page.length === 100);
      },
      () => live && setError(true),
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const older = async () => {
    setLoadingMore(true);
    try {
      const page = await api.get('/admin/usage/events', { ...query, before: rows.at(-1).id });
      setRows((r) => [...r, ...page]);
      setMore(page.length === 100);
    } catch (e) {
      notify(e.message, 'error');
    } finally {
      setLoadingMore(false);
    }
  };

  const exportCsv = () => {
    const search = new URLSearchParams(Object.entries(query).filter(([, v]) => v)).toString();
    api
      .download(`/admin/usage/export${search ? `?${search}` : ''}`, 'taskflow-activity.csv')
      .then(() => notify(t('activity.exported'), 'success'))
      .catch((e) => notify(e.message, 'error'));
  };

  const filtered = !!(userFilter || kind || from || to);

  return (
    <>
      <div className="filters">
        <select value={userFilter} onChange={(e) => setParam({ user: e.target.value })} aria-label={t('activity.person')}>
          <option value="">{t('activity.everyone')}</option>
          {people.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
          {userFilter && !people.some((p) => p.id === Number(userFilter)) && <option value={userFilter}>#{userFilter}</option>}
        </select>
        <select value={kind} onChange={(e) => setParam({ kind: e.target.value })} aria-label={t('activity.type')}>
          <option value="">{t('activity.allTypes')}</option>
          {KINDS.map((k) => (
            <option key={k} value={k}>
              {t(`activity.kind.${k}`)}
            </option>
          ))}
        </select>
        <label className="row gap-sm muted sm">
          {t('activity.from')}
          <input type="date" value={from} max={to || undefined} onChange={(e) => setParam({ from: e.target.value })} />
        </label>
        <label className="row gap-sm muted sm">
          {t('activity.to')}
          <input type="date" value={to} min={from || undefined} onChange={(e) => setParam({ to: e.target.value })} />
        </label>
        {filtered && (
          <button className="link" onClick={() => setParam({ user: '', kind: '', from: '', to: '' })}>
            {t('activity.clear')}
          </button>
        )}
        <div className="grow" />
        <button className="btn" onClick={exportCsv}>
          <Icon name="download" />
          {t('activity.export')}
        </button>
      </div>
      {error ? (
        <Empty icon="alert">{t('activity.error')}</Empty>
      ) : !rows ? (
        <Spinner />
      ) : rows.length === 0 ? (
        <Empty icon="note">{filtered ? t('activity.noneMatch') : t('activity.none')}</Empty>
      ) : (
        <section className="panel flush">
          <div className="table-wrap" style={{ border: 0, boxShadow: 'none' }}>
            <table className="table">
              <tbody>
                {rows.map((e) => (
                  <tr key={e.id}>
                    <td className="muted sm nowrap">{formatDateTime(e.created_at)}</td>
                    <td>
                      <b>{e.user_name || nameOf(e.user_id) || '—'}</b>
                      <span style={e.kind === 'sign_in_failed' || (e.status ?? 0) >= 400 ? { color: 'var(--danger)' } : undefined}> · {describeEvent(e, lang)}</span>
                    </td>
                    <td className="muted sm">{e.device || ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {more && (
            <div className="row gap" style={{ padding: 12 }}>
              <button className="btn sm" disabled={loadingMore} onClick={older}>
                {loadingMore ? '…' : t('audit.more')}
              </button>
            </div>
          )}
        </section>
      )}
    </>
  );
}
