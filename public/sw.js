self.addEventListener('install', (event) => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = { body: event.data ? event.data.text() : '' }; }
  const title = data.title || 'A.B Hair & Cosmetics';
  const options = {
    body: data.body || 'New order received',
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    data: { url: data.url || '/admin' },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = (event.notification.data && event.notification.data.url) || '/admin';
  event.waitUntil((async () => {
    const all = await clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of all) {
      if ('focus' in client) {
        try { await client.focus(); if ('navigate' in client) await client.navigate(target); return; } catch {}
      }
    }
    if (clients.openWindow) await clients.openWindow(target);
  })());
});

// Network-first; never cache API or non-admin navigations.
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.pathname.startsWith('/api/')) return;
  // Only handle admin-scope navigations; let the public shop behave normally.
  const isAdminNav = req.mode === 'navigate' && url.pathname.startsWith('/admin');
  if (!isAdminNav) return;
  event.respondWith(fetch(req).catch(() => caches.match(req).then((r) => r || caches.match('/admin'))));
});
