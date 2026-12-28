// Service worker: gør appen installérbar og lader den åbne uden net.
// Net først (altid nyeste version); kun hvis nettet mangler, bruges den senest hentede kopi. Kun egne filer – aldrig Supabase/Google.
const CACHE = 'sindal-app-v1';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  const req = e.request; const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  e.respondWith(fetch(req).then((res) => { if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); } return res; })
    .catch(() => caches.match(req).then((hit) => hit || caches.match('./'))));
});

// Klik på en notifikation åbner/fokuserer appen
self.addEventListener('notificationclick', (e) => { e.notification.close();
  const url = new URL(e.notification.data?.url || './', self.registration.scope); const act = url.searchParams.get('do');
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((cs) => {
    if (cs[0]) { if (act) cs[0].postMessage({ do: act }); return cs[0].focus(); } return self.clients.openWindow(url.href); })); });

// Push fra serveren (påmindelse om SMS før besøg)
self.addEventListener('push', (e) => {
  let d = {}; try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Sindal Vinduespolering', { body: d.body || '', tag: d.tag || undefined, renotify: !!d.tag, icon: '../icon-192.png', badge: '../icon-192.png', data: { url: d.url || './' } }));
});
