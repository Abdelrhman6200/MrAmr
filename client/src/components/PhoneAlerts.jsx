import { useEffect, useState } from 'react';
import { useApp } from '../context.jsx';
import { alertState, turnOffAlerts, turnOnAlerts } from '../push.js';
import Icon from './Icon.jsx';

const LATER_KEY = 'taskflow.push.later';
const LATER_DAYS = 14;
const putOff = () => {
  try {
    return Date.now() - Number(localStorage.getItem(LATER_KEY) || 0) < LATER_DAYS * 864e5;
  } catch {
    return false;
  }
};

function useAlerts() {
  const { user, notify, t } = useApp();
  const [state, setState] = useState(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    alertState(user.id).then(setState, () => setState('unsupported'));
  }, [user.id]);
  const turnOn = async () => {
    setBusy(true);
    try {
      const next = await turnOnAlerts(user.id);
      setState(next);
      if (next === 'on') notify(t('push.turnedOn'), 'success');
    } catch {
      notify(t('push.failed'), 'error');
    } finally {
      setBusy(false);
    }
  };
  const turnOff = async () => {
    setBusy(true);
    await turnOffAlerts();
    setState('off');
    setBusy(false);
    notify(t('push.turnedOff'));
  };
  return { state, busy, turnOn, turnOff };
}

// The home page's offer to turn alerts on; "Not now" puts it away for two weeks.
export function AlertsCard() {
  const { t } = useApp();
  const { state, busy, turnOn } = useAlerts();
  const [later, setLater] = useState(putOff);
  if (later || !['off', 'ios', 'blocked'].includes(state)) return null;
  const dismiss = () => {
    try {
      localStorage.setItem(LATER_KEY, String(Date.now()));
    } catch {
      /* storage unavailable */
    }
    setLater(true);
  };
  return (
    <section className="panel alerts-card">
      <Icon name="bell" size={22} />
      <div className="grow">
        <strong>{t('push.title')}</strong>
        <p className="muted">{t(state === 'ios' ? 'push.ios' : state === 'blocked' ? 'push.blocked' : 'push.hint')}</p>
      </div>
      <div className="row gap-sm">
        {state === 'off' && (
          <button className="btn primary" disabled={busy} onClick={turnOn}>
            {t('push.turnOn')}
          </button>
        )}
        <button className="btn" onClick={dismiss}>
          {t('push.later')}
        </button>
      </div>
    </section>
  );
}

// The same on the profile page, always there.
export function AlertsSetting() {
  const { t } = useApp();
  const { state, busy, turnOn, turnOff } = useAlerts();
  if (!state) return null;
  const text = { on: 'push.isOn', off: 'push.hint', ios: 'push.ios', blocked: 'push.blocked', unsupported: 'push.unsupported' }[state];
  return (
    <section className="panel">
      <h2>{t('push.titleDevice')}</h2>
      <p className="muted">{t(text)}</p>
      {state === 'off' && (
        <button className="btn primary" disabled={busy} onClick={turnOn}>
          {t('push.turnOn')}
        </button>
      )}
      {state === 'on' && (
        <button className="btn" disabled={busy} onClick={turnOff}>
          {t('push.turnOff')}
        </button>
      )}
    </section>
  );
}
