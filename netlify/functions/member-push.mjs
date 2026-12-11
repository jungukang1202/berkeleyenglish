// 🔔 학생 화면 — 휴대폰 웹 알림 켜기 · 끄기 · 시험 · 받은 알림 (회원 토큰, 운영자 지시 2026-12-04)
// GET  → { publicKey, devices:{ s, p }, inbox:{ s:[…], p:[…] } }
// POST { action:'subscribe', who:'s'|'p', subscription }  → { ok, devices }
// POST { action:'unsubscribe', endpoint }                  → { ok }
// POST { action:'test', who }                              → { ok, sent }
// POST { action:'hello' }  → 👋 그날 처음 들어오면 원장님께 알림(하루 한 번, 운영자 지시 2026-12-08)
import { requireAuth, jsonResponse } from './_lib/auth.mjs';
import { getVapid, getSubs, subscribe, unsubscribe, pushTo, getInbox } from './_lib/push.mjs';
import { visitHello } from './_lib/visit.mjs';

export default async (req) => {
  const auth = requireAuth(req, 'member');
  if (!auth) return jsonResponse({ error: 'unauthorized' }, 401);
  const u = auth.username;
  try {
    if (req.method === 'GET') {
      const [v, s, p, is, ip] = await Promise.all([getVapid(), getSubs('s', u), getSubs('p', u), getInbox('s', u), getInbox('p', u)]);
      return jsonResponse({ publicKey: v.publicKey, devices: { s: s.length, p: p.length }, endpoints: { s: s.map(x => x.endpoint), p: p.map(x => x.endpoint) }, inbox: { s: is, p: ip } });
    }
    if (req.method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
    let b; try { b = await req.json(); } catch (e) { return jsonResponse({ error: 'invalid_json' }, 400); }
    const who = b.who === 'p' ? 'p' : 's';
    if (b.action === 'subscribe') {
      const n = await subscribe(who, u, b.subscription, req.headers.get('user-agent'));
      return jsonResponse({ ok: true, devices: n });
    }
    if (b.action === 'unsubscribe') {
      const ep = String(b.endpoint || '');
      await unsubscribe('s', u, ep); await unsubscribe('p', u, ep); // 내 기기만 지워요
      return jsonResponse({ ok: true });
    }
    if (b.action === 'hello') return jsonResponse(await visitHello(u));
    if (b.action === 'test') {
      const r = await pushTo(who, u, who === 'p' ? '시험 알림이에요. 자녀가 공부하면 이렇게 알려 드려요 😊' : '시험 알림이에요. 공부 안내가 이렇게 와요 😊', 'test');
      return jsonResponse({ ok: r.ok > 0, sent: r.ok });
    }
    return jsonResponse({ error: 'unknown_action' }, 400);
  } catch (e) {
    return jsonResponse({ error: 'failed', message: e.message }, e.status || 500);
  }
};

export const config = { path: '/api/member-push' };
