/* 🔔 버클리원어민영어회화 — 휴대폰 웹 알림 서비스 워커 (운영자 지시 2026-12-04)
 * - push를 받으면 알림을 띄워요(아이콘 · 제목 · 본문).
 * - 알림을 누르면 받은 알림 화면(inbox.html)을 열고, 주소 뒤에 #t=알림 내용&at=받은 때 를 붙여 바로 보여줘요.
 *   이미 열린 그 화면이 있으면 새 창 대신 그 화면을 바꿔요.
 * - 화면 파일은 캐시하지 않아요(늘 최신 화면).
 * - 알림은 누르거나 지울 때까지 화면에 남겨 둬요(requireInteraction), 내용은 받은 알림 화면에 기록돼요(운영자 지시 2026-12-08).
 */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = { body: e.data ? e.data.text() : '' }; }
  const title = d.title || '🔔 버클리원어민영어회화';
  const body = d.body || '새 알림이 왔어요.';
  let url = d.url || '/inbox.html';
  if (/inbox\.html/.test(url)) url = url.split('#')[0] + '#t=' + encodeURIComponent(body) + '&at=' + encodeURIComponent(d.at || new Date().toISOString()) + (d.who === 'p' ? '&w=p' : '');
  e.waitUntil(self.registration.showNotification(title, {
    body, icon: '/images/icons/icon-192.png', badge: '/images/icons/badge-96.png',
    tag: d.tag || undefined, renotify: !!d.tag, requireInteraction: true, data: { url },
  }));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/inbox.html';
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const path = url.split('#')[0];
    for (const c of all) {
      try {
        if (new URL(c.url).pathname === path) {
          if (c.navigate) await c.navigate(url);
          return c.focus();
        }
      } catch (err) {}
    }
    return self.clients.openWindow(url);
  })());
});
