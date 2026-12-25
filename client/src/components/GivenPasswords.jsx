import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { useApp } from '../context.jsx';
import { Avatar, Progress, formatDate, todayISO } from './ui.jsx';
import Icon from './Icon.jsx';

// For managers: who hasn't chosen their own password yet, and until when the one
// they were given works. On the Users page (`manage`) the admins also move that
// date and make sign-in links. The message for the WhatsApp group names nobody:
// colleagues may know the password those people were given.
export default function GivenPasswords({ manage = false }) {
  const { t, version, notify, isUserAdmin, reportIds, user } = useApp();
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(false);
  const canSee = isUserAdmin || reportIds.size > 0;
  useEffect(() => {
    if (canSee) api.get('/users/passwords').then(setData).catch(() => {});
  }, [version, canSee]);
  if (!data?.people.length) return null;

  const { people, total } = data;
  const due = people.filter((p) => p.due && !p.expired).map((p) => p.due).sort()[0];
  const message = due ? t('given.message', { date: formatDate(due), url: window.location.origin }) : t('given.messageLate', { url: window.location.origin });
  const copy = async (text, done) => {
    try {
      await navigator.clipboard.writeText(text);
      notify(done, 'success');
    } catch {
      window.prompt(t('duty.copy'), text);
    }
  };
  const link = async (p) => {
    setBusy(true);
    try {
      const { token, hours } = await api.post(`/users/${p.id}/reset-link`);
      await copy(t('given.linkMessage', { name: p.name, hours, url: `${window.location.origin}/reset?token=${token}` }), t('given.linkCopied', { name: p.name }));
    } catch (err) {
      notify(err.message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const move = async (e) => {
    const date = e.target.value;
    if (!date || date === due) return;
    try {
      setData(await api.put('/users/passwords', { due: date }));
      notify(t('given.moved', { date: formatDate(date) }), 'success');
    } catch (err) {
      notify(err.message, 'error');
    }
  };

  return (
    <section className="panel span-2 given-passwords">
      <div className="duty-head">
        <div className="grow">
          <h2>{t('given.title')}</h2>
          <div className="muted sm">
            {t('given.progress', { n: total - people.length, total })}
            {due && <> · {t('given.until', { date: formatDate(due) })}</>}
          </div>
        </div>
        <div className="row gap-sm wrap">
          <button className="btn sm primary" onClick={() => copy(message, t('duty.copied'))}>
            <Icon name="note" size={14} /> {t('duty.copy')}
          </button>
          <a className="btn sm" href={`https://wa.me/?text=${encodeURIComponent(message)}`} target="_blank" rel="noopener noreferrer">
            <Icon name="comment" size={14} /> {t('duty.whatsapp')}
          </a>
        </div>
      </div>
      <Progress value={total - people.length} total={total} />
      {manage && (
        <label className="given-date">
          {t('given.date')}
          <input type="date" key={due} defaultValue={due} min={todayISO()} max={todayISO(30)} onBlur={move} />
        </label>
      )}
      <details open={manage}>
        <summary>{t('given.who', { n: people.length })}</summary>
        <ul>
          {people.map((p) => (
            <li key={p.id}>
              <Avatar name={p.name} color={p.avatar_color} size={24} />
              <span className="grow">{p.name}</span>
              <span className={`duty-state ${p.expired ? 'some' : ''}`}>{p.expired ? t('given.locked') : p.due ? formatDate(p.due) : t('given.never')}</span>
              {manage && (p.role !== 'ceo' || user.role === 'ceo') && (
                <button className="btn sm" disabled={busy} onClick={() => link(p)}>
                  <Icon name="key" size={14} /> {t('given.link')}
                </button>
              )}
            </li>
          ))}
        </ul>
        <p className="muted sm">{t(manage ? 'given.linkHint' : 'given.lockedHint')}</p>
      </details>
    </section>
  );
}
