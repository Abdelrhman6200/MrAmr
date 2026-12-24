// Lets TaskFlow be installed on a phone and open without a connection.
// - Pages: the network first, the last saved copy of the app when offline.
// - Built files (/assets/…, named by their contents): saved the first time.
// - The API is never cached: the data is always live.
// It also shows the alerts the server sends (server/src/push.js), even when the app is closed.
const CACHE = 'taskflow-v1';

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(['/', '/manifest.webmanifest', '/icon.svg'])).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;

  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put('/', copy));
          return res;
        })
        .catch(() => caches.match('/')),
    );
    return;
  }

  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      caches.match(req).then(
        (hit) =>
          hit ||
          fetch(req).then((res) => {
            if (res.ok) {
              const copy = res.clone();
              caches.open(CACHE).then((c) => c.put(req, copy));
            }
            return res;
          }),
      ),
    );
  }
});

self.addEventListener('push', (event) => {
  let alert = {};
  try {
    alert = event.data.json();
  } catch {
    /* shown with the default text */
  }
  event.waitUntil(
    self.registration.showNotification(alert.title || 'TaskFlow', {
      body: alert.body || '',
      tag: alert.tag,
      lang: alert.lang,
      dir: alert.dir || 'auto',
      icon: '/icon-192.png',
      badge: '/badge-96.png',
      data: { url: alert.url || '/' },
    }),
  );
});

// Opens what the alert is about, in the app's window if there is one.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = new URL(event.notification.data?.url || '/', self.location.origin);
  if (url.origin !== self.location.origin) return;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (windows) => {
      for (const w of windows) {
        try {
          await w.navigate(url.href);
          return await w.focus();
        } catch {
          /* try the next one, or open a new window */
        }
      }
      return self.clients.openWindow(url.href);
    }),
  );
});
