// מאפשר לדף /sign לעבוד בלי אינטרנט: אחרי טעינה אחת הקבצים נשמרים בטאבלט
const V = 'sign-v2', FILES = ['/sign', '/sign.webmanifest', '/studio1.png', '/heebo-hebrew-wght-normal.woff2', '/heebo-latin-wght-normal.woff2', '/logo.png', '/sign-icon-192.png', '/sign-icon-512.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(V).then(c => Promise.all(FILES.map(f => c.add(f).catch(() => {})))).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== V).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url); if (e.request.method !== 'GET' || u.origin !== location.origin) return;
  if (e.request.mode === 'navigate' && u.pathname === '/sign') { // כשיש רשת: הגרסה העדכנית. בלי רשת: הגרסה השמורה
    e.respondWith(fetch(e.request).then(r => { if (r.ok) { const c = r.clone(); caches.open(V).then(ca => ca.put('/sign', c)); } return r; }).catch(() => caches.match('/sign'))); return;
  }
  if (FILES.includes(u.pathname)) e.respondWith(caches.match(u.pathname).then(r => r || fetch(e.request)));
});
