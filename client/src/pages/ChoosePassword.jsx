import { useState } from 'react';
import { api } from '../api.js';
import { useApp } from '../context.jsx';
import AuthShell from '../components/AuthShell.jsx';

// Shown instead of the app while someone still has the password they were given.
export default function ChoosePassword() {
  const { t, user, signIn, logout, notify } = useApp();
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [show, setShow] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e) => {
    e.preventDefault();
    if (!show && password !== confirm) return setError(t('reset.mismatch'));
    setBusy(true);
    setError('');
    try {
      const { token } = await api.post('/auth/change-password', { newPassword: password });
      signIn(token, { ...user, must_change_password: false });
      notify(t('settings.changed'), 'success');
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };

  const type = show ? 'text' : 'password';
  return (
    <AuthShell>
      <form className="login-card" onSubmit={submit}>
        <div className="auth-heading">
          <h2>{t('choose.title')}</h2>
        </div>
        <p className="muted">{t('choose.why', { name: user.name })}</p>
        {error && <div className="alert error">{error}</div>}
        {/* So the browser saves the new password for the right account. */}
        <input type="email" autoComplete="username" value={user.email} readOnly hidden />
        <label>
          {t('reset.new')}
          <input type={type} required minLength={8} autoFocus autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />
          <span className="hint">{t('users.passwordHint')}</span>
        </label>
        {!show && (
          <label>
            {t('reset.confirm')}
            <input type="password" required minLength={8} autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
          </label>
        )}
        <label className="check">
          <input type="checkbox" checked={show} onChange={(e) => setShow(e.target.checked)} /> {t('choose.show')}
        </label>
        <button className="btn primary block" disabled={busy}>
          {t('choose.save')}
        </button>
        <button type="button" className="link" onClick={logout}>
          {t('nav.signOut')}
        </button>
      </form>
    </AuthShell>
  );
}
