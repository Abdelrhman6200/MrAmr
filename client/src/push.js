// Alerts on the device being used (Web Push). The server side is server/src/push.js;
// public/sw.js shows each alert when it arrives.
import { api } from './api.js';

const OWNER_KEY = 'taskflow.push'; // the account this device's alerts are for
const store = (fn) => {
  try {
    return fn(localStorage);
  } catch {
    return null;
  }
};

const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const installed = () => window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true;
const supported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

const registration = async () => (supported() ? (await navigator.serviceWorker.getRegistration()) || null : null);
const subscription = async () => (await registration())?.pushManager.getSubscription() ?? null;

// on | off | blocked | ios (must be on the home screen first) | unsupported
export async function alertState(userId) {
  if (isIos() && !installed()) return 'ios';
  if (!supported() || !(await registration())) return 'unsupported';
  if (Notification.permission === 'denied') return 'blocked';
  const on = Notification.permission === 'granted' && (await subscription()) && store((s) => s.getItem(OWNER_KEY)) === String(userId);
  return on ? 'on' : 'off';
}

const keyBytes = (key) => Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const sameKey = (sub, key) => {
  const have = new Uint8Array(sub.options.applicationServerKey || []);
  const want = keyBytes(key);
  return have.length === want.length && have.every((b, i) => b === want[i]);
};

async function subscribe(userId, welcome) {
  const { key } = await api.get('/push');
  if (!key) throw new Error('off');
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (sub && !sameKey(sub, key)) {
    await sub.unsubscribe();
    sub = null;
  }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key) });
  await api.post('/push/subscribe', { ...sub.toJSON(), welcome });
  store((s) => s.setItem(OWNER_KEY, String(userId)));
}

// Must be called from a tap: browsers only ask for permission then.
export async function turnOnAlerts(userId) {
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') return permission === 'denied' ? 'blocked' : 'off';
  await subscribe(userId, true);
  return 'on';
}

export async function turnOffAlerts() {
  store((s) => s.removeItem(OWNER_KEY));
  const sub = await subscription();
  if (!sub) return;
  await api.post('/push/unsubscribe', { endpoint: sub.endpoint }).catch(() => {});
  await sub.unsubscribe().catch(() => {});
}
