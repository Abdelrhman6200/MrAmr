import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { useApp } from '../context.jsx';
import { Avatar, Progress, formatDate, useTaskDialog } from './ui.jsx';
import Icon from './Icon.jsx';

// One's own weekly duties and repeating tasks, ticked right on the home page.
export function MyDuties({ duties }) {
  return duties.map((d) => <DutyCard key={d.id} task={d} />);
}

function DutyCard({ task }) {
  const { t, notify, refresh, user } = useApp();
  const { open } = useTaskDialog();
  const [items, setItems] = useState(task.checklist);
  const [busy, setBusy] = useState(false);
  // Newer data from the server (another device, or the task's own window).
  useEffect(() => setItems(task.checklist), [task.checklist]);

  const done = items.filter((i) => i.done).length;
  const closed = task.status === 'done' || task.status === 'in_review';
  const reviewed = task.reviewer_id && task.reviewer_id !== user.id;
  const title = task.this_week ? t('duty.mine') : task.title;

  const set = (id, value) => setItems((list) => list.map((i) => (i.id === id ? { ...i, done: value } : i)));
  // Ticks at once; undone if the server can't save it.
  const toggle = (item) => {
    set(item.id, !item.done);
    api.patch(`/tasks/${task.id}/checklist/${item.id}`, { done: !item.done }).catch((err) => {
      set(item.id, item.done);
      notify(err.message, 'error');
    });
  };
  const finish = async () => {
    setBusy(true);
    try {
      await api.patch(`/tasks/${task.id}`, { status: reviewed ? 'in_review' : 'done' });
      notify(t(reviewed ? 'duty.sent' : 'duty.finished'), 'success');
      refresh();
    } catch (err) {
      notify(err.code === 'required_steps' ? `${err.message}: ${err.details.steps.join(' · ')}` : err.message, 'error');
      refresh();
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className={`panel duty-card ${closed ? 'closed' : ''}`} aria-label={title}>
      <div className="duty-head">
        <div className="grow">
          <h2>{title}</h2>
          <div className="muted sm">
            {t('duty.due', { date: formatDate(task.due_date) })}
            {items.length > 0 && <> · {t('duty.progress', { done, total: items.length })}</>}
          </div>
        </div>
        <button className="link sm" onClick={() => open(task.id)}>
          {t('duty.details')}
        </button>
      </div>
      {task.sent_back && (
        <div className="alert warning">
          <Icon name="undo" size={16} /> <span>{t('duty.sentBack', { note: task.sent_back })}</span>
        </div>
      )}
      {items.length > 0 && <Progress value={done} total={items.length} />}
      {items.length > 0 && (
        <ul className="duty-steps">
          {items.map((i) => (
            <li key={i.id}>
              <label className={i.done ? 'done' : ''}>
                <input type="checkbox" checked={i.done} disabled={closed} onChange={() => toggle(i)} />
                <span>{i.text}</span>
              </label>
            </li>
          ))}
        </ul>
      )}
      {task.status === 'in_review' && (
        <div className="alert info">
          <Icon name="clock" size={16} /> {t('duty.waiting', { name: task.reviewer_name })}
        </div>
      )}
      {task.status === 'done' && (
        <div className="alert success">
          <Icon name="check" size={16} /> {t('duty.approved')}
        </div>
      )}
      {!closed &&
        (done === items.length ? (
          <button className="btn primary duty-send" disabled={busy} onClick={finish}>
            <Icon name="check" /> {reviewed ? t('duty.send', { name: task.reviewer_name }) : t('duty.finish')}
          </button>
        ) : (
          <p className="muted sm duty-hint">{t('duty.tickAll', { total: items.length })}</p>
        ))}
    </section>
  );
}

// For reviewers: every weekly list waiting for them, approved together or one by one.
export function ListReviews({ lists }) {
  const { t, notify, refresh } = useApp();
  const [busy, setBusy] = useState(false);
  if (!lists.length) return null;
  const run = async (work) => {
    setBusy(true);
    try {
      await work();
      return true;
    } catch (err) {
      notify(err.message, 'error');
      return false;
    } finally {
      setBusy(false);
      refresh();
    }
  };
  const approve = (ids) =>
    run(async () => {
      const { approved } = await api.post('/tasks/approve', { ids });
      notify(t('lists.approved', { n: approved }), 'success');
    });
  const sendBack = (id, comment) =>
    run(async () => {
      await api.post(`/tasks/${id}/review`, { decision: 'changes', comment });
      notify(t('lists.sentBack'), 'success');
    });
  const approveAll = () => confirm(t('lists.confirmAll', { n: lists.length })) && approve(lists.map((l) => l.id));

  return (
    <section className="panel span-2 list-reviews">
      <div className="duty-head">
        <div className="grow">
          <h2>{t('lists.title', { n: lists.length })}</h2>
          <div className="muted sm">{t('lists.hint')}</div>
        </div>
        {lists.length > 1 && (
          <button className="btn success" disabled={busy} onClick={approveAll}>
            <Icon name="check" /> {t('lists.approveAll')}
          </button>
        )}
      </div>
      <ul>
        {lists.map((l) => (
          <ListRow key={l.id} list={l} busy={busy} onApprove={() => approve([l.id])} onSendBack={(note) => sendBack(l.id, note)} />
        ))}
      </ul>
    </section>
  );
}

function ListRow({ list, busy, onApprove, onSendBack }) {
  const { t } = useApp();
  const { open } = useTaskDialog();
  const [note, setNote] = useState(null); // null: not sending it back
  const submit = async (e) => {
    e.preventDefault();
    if (await onSendBack(note.trim())) setNote(null);
  };
  return (
    <li>
      <div className="list-row">
        <button className="list-who" onClick={() => open(list.id)}>
          <Avatar name={list.assignee_name} color={list.assignee_color} size={32} />
          <span className="grow">
            <b>{list.assignee_name}</b>
            <span className="muted sm">
              {t('lists.week', { date: formatDate(list.weekly_key) })} · {list.checklist_done}/{list.checklist_total}
              {list.comment_count > 0 && (
                <>
                  {' '}
                  · <Icon name="comment" size={13} /> {list.comment_count}
                </>
              )}
              {list.attachment_count > 0 && (
                <>
                  {' '}
                  · <Icon name="note" size={13} /> {t('lists.files', { n: list.attachment_count })}
                </>
              )}
              {list.missed_at && <> · {t('lists.late')}</>}
            </span>
          </span>
        </button>
        {note === null && (
          <div className="row gap-sm">
            <button className="btn sm success" disabled={busy} onClick={onApprove}>
              <Icon name="check" size={14} /> {t('task.approve')}
            </button>
            <button className="btn sm" disabled={busy} onClick={() => setNote('')}>
              <Icon name="undo" size={14} /> {t('lists.sendBack')}
            </button>
          </div>
        )}
      </div>
      {note !== null && (
        <form className="list-note" onSubmit={submit}>
          <textarea autoFocus required rows={2} aria-label={t('lists.why')} placeholder={t('lists.why')} value={note} onChange={(e) => setNote(e.target.value)} />
          <div className="row gap-sm">
            <button className="btn sm warn" disabled={busy || !note.trim()}>
              {t('lists.sendBack')}
            </button>
            <button type="button" className="btn sm" onClick={() => setNote(null)}>
              {t('common.cancel')}
            </button>
          </div>
        </form>
      )}
    </li>
  );
}

const finished = (p) => p.status === 'done' || p.status === 'in_review';

// For managers: who has finished this week's duties, and a nudge for the rest.
export function TeamDuties() {
  const { t, version, notify, isUserAdmin, reportIds } = useApp();
  const { open } = useTaskDialog();
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(false);
  const canSee = isUserAdmin || reportIds.size > 0;
  useEffect(() => {
    if (canSee) api.get('/duties/team').then(setData).catch(() => {});
  }, [version, canSee]);
  if (!data?.people.length) return null;

  const left = data.people.filter((p) => !finished(p));
  const message = t('duty.message', {
    date: formatDate(data.due_date),
    n: left.length,
    names: left.map((p) => `- ${p.name}${p.done ? ` (${p.done}/${p.total})` : ''}`).join('\n'),
    url: window.location.origin,
  });
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(message);
      notify(t('duty.copied'), 'success');
    } catch {
      window.prompt(t('duty.copy'), message);
    }
  };
  const remind = async () => {
    setBusy(true);
    try {
      const { sent } = await api.post('/duties/remind');
      notify(sent ? t('duty.reminded', { n: sent }) : t('duty.remindedNone'), sent ? 'success' : 'info');
    } catch (err) {
      notify(err.message, 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="panel span-2 team-duties">
      <div className="duty-head">
        <div className="grow">
          <h2>{t('duty.team')}</h2>
          <div className="muted sm">
            {t('duty.due', { date: formatDate(data.due_date) })} · {t('duty.teamProgress', { n: data.people.length - left.length, total: data.people.length })}
          </div>
        </div>
        {left.length > 0 && (
          <div className="row gap-sm wrap">
            <button className="btn sm primary" disabled={busy} onClick={remind}>
              <Icon name="bell" size={14} /> {t('duty.remind')}
            </button>
            <button className="btn sm" onClick={copy}>
              <Icon name="note" size={14} /> {t('duty.copy')}
            </button>
            <a className="btn sm" href={`https://wa.me/?text=${encodeURIComponent(message)}`} target="_blank" rel="noopener noreferrer">
              <Icon name="comment" size={14} /> {t('duty.whatsapp')}
            </a>
          </div>
        )}
      </div>
      <Progress value={data.people.length - left.length} total={data.people.length} />
      <ul className="team-duty-list">
        {[...left, ...data.people.filter(finished)].map((p) => (
          <li key={p.id}>
            <button onClick={() => open(p.task_id)}>
              <Avatar name={p.name} color={p.avatar_color} size={24} />
              <span className="grow">{p.name}</span>
              <span className={`duty-state ${finished(p) ? 'ok' : p.done ? 'some' : ''}`}>
                {finished(p) ? t(`duty.state.${p.status}`) : p.done ? `${p.done}/${p.total}` : t('duty.state.none')}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
