const TOKEN_KEY = 'taskflow.token';

// Where the API lives: the same site by default (on Vercel it's the api/ function).
// Only if the API is hosted elsewhere, set VITE_API_URL at build time to its address.
export const API_BASE = `${(import.meta.env.VITE_API_URL || '').replace(/\/+$/, '')}/api`;

export const getToken = () => {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
};
export const setToken = (t) => {
  try {
    if (t) localStorage.setItem(TOKEN_KEY, t);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* storage unavailable */
  }
};

export class ApiError extends Error {
  constructor(status, message, code, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

let onUnauthorized = () => {};
let onFailure = () => {};
// Told when loading something fails (not a sign-in that expired), so a page
// waiting on it shows why instead of loading forever. Changes report their own errors.
export const setFailureHandler = (fn) => (onFailure = fn);
const TIMEOUT_MS = 30_000;
let translateMessage = (m) => m;
export const setErrorTranslator = (fn) => (translateMessage = fn);
export const setUnauthorizedHandler = (fn) => (onUnauthorized = fn);
// Told when the account must choose its own password before going on.
let onPasswordNeeded = () => {};
export const setPasswordNeededHandler = (fn) => (onPasswordNeeded = fn);

// Thrown when the API can't be reached or something other than the API answered
// (e.g. a static host returning its index.html because VITE_API_URL is missing).
const unreachable = () => new ApiError(0, translateMessage('Could not reach the server. Check your connection and try again.'), 'server_unreachable');

async function request(method, path, body) {
  try {
    return await send(method, path, body);
  } catch (err) {
    if (method === 'GET' && err.status !== 401 && err.code !== 'password_change_required') onFailure(err);
    throw err;
  }
}

async function send(method, path, body) {
  const token = getToken();
  let res;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
  try {
    res = await fetch(`${API_BASE}${path}`, {
      method,
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: abort.signal,
    });
  } catch {
    if (abort.signal.aborted) throw new ApiError(504, translateMessage('The server took too long to answer. Please try again.'), 'timeout');
    throw unreachable();
  } finally {
    clearTimeout(timer);
  }
  if (res.status === 204) return null;
  // Vercel answers a request that ran past its time limit with a plain-text 504.
  if (res.status === 504) throw new ApiError(504, translateMessage('The server took too long to answer. Please try again.'), 'timeout');
  if (!(res.headers.get('content-type') || '').includes('application/json')) throw unreachable();
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && path !== '/auth/login') onUnauthorized();
    if (data.code === 'password_change_required') onPasswordNeeded();
    const why = res.status >= 500 ? [data.details?.ref, data.details?.message].filter(Boolean).join(': ') : '';
    const ref = why ? ` (${why})` : '';
    throw new ApiError(res.status, translateMessage(data.error || res.statusText) + ref, data.code, data.details);
  }
  return data;
}

const qs = (params = {}) => {
  const p = Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '');
  return p.length ? `?${new URLSearchParams(p)}` : '';
};

// Downloads an authenticated file response (e.g. a backup) to the user's device.
async function download(path, fallbackName) {
  const token = getToken();
  const res = await fetch(`${API_BASE}${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new ApiError(res.status, translateMessage(data.error || res.statusText), data.code, data.details);
  }
  const disposition = res.headers.get('content-disposition') || '';
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
  const name = (encoded && decodeURIComponent(encoded)) || /filename="?([^";]+)"?/.exec(disposition)?.[1] || fallbackName;
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Sends a file as the request body; its name and type go in the query string.
async function upload(path, file) {
  const token = getToken();
  let res;
  try {
    res = await fetch(`${API_BASE}${path}${qs({ name: file.name, type: file.type })}`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: file,
    });
  } catch {
    throw unreachable();
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const message = res.status === 413 ? 'That file is too big (4 MB at most)' : data.error || res.statusText;
    throw new ApiError(res.status, translateMessage(message), data.code, data.details);
  }
  return data;
}

// Opens an authenticated file in a new tab (images and PDFs), or downloads it.
async function openFile(path, name, mime) {
  if (!/^image\/(png|jpe?g|gif|webp)$|^application\/pdf$/.test(mime || '')) return download(path, name);
  // Open the tab now, while the click still counts, then fill it in.
  const win = window.open('', '_blank');
  const token = getToken();
  const res = await fetch(`${API_BASE}${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  if (!res.ok) {
    win?.close();
    throw new ApiError(res.status, translateMessage('File not found'));
  }
  const url = URL.createObjectURL(await res.blob());
  if (win) win.location.href = url;
  else window.location.href = url;
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

export const api = {
  download,
  upload,
  openFile,
  get: (path, params) => request('GET', path + qs(params), undefined),
  post: (path, body) => request('POST', path, body || {}),
  patch: (path, body) => request('PATCH', path, body),
  put: (path, body) => request('PUT', path, body),
  del: (path) => request('DELETE', path),
};
