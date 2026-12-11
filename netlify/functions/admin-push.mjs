// 🔔 관리자 — 휴대폰 웹 알림 (관리자 토큰, 운영자 지시 2026-12-04)
// GET  → { publicKey, counts:{ students:{아이디:기기 수}, parents:{…}, admin: 기기 수 }, endpoints:[원장님 기기], inbox:[원장님이 받은 알림 기록] }
// POST { action:'subscribe', subscription } · { action:'unsubscribe', endpoint } · { action:'test' } · { action:'settings', visit }
import { requireAuth, jsonResponse } from './_lib/auth.mjs';
import { getVapid, getSubs, subscribe, unsubscribe, pushTo, pushCounts, getInbox } from './_lib/push.mjs';
import { getPushSettings, savePushSettings } from './_lib/visit.mjs';

export default async (req) => {
  if (!requireAuth(req, 'admin')) return jsonResponse({ error: 'unauthorized' }, 401);
  try {
    if (req.method === 'GET') {
      const [v, counts, mine, inbox, settings] = await Promise.all([getVapid(), pushCounts(), getSubs('admin'), getInbox('admin'), getPushSettings()]);
      return jsonResponse({ publicKey: v.publicKey, counts, endpoints: mine.map(x => x.endpoint), inbox, settings });
    }
    if (req.method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
    let b; try { b = await req.json(); } catch (e) { return jsonResponse({ error: 'invalid_json' }, 400); }
    if (b.action === 'settings') return jsonResponse({ settings: await savePushSettings({ visit: !!b.visit }) });
    if (b.action === 'subscribe') return jsonResponse({ ok: true, devices: await subscribe('admin', '', b.subscription, req.headers.get('user-agent')) });
    if (b.action === 'unsubscribe') { await unsubscribe('admin', '', String(b.endpoint || '')); return jsonResponse({ ok: true }); }
    if (b.action === 'test') { const r = await pushTo('admin', '', '시험 알림이에요. 학생이 공부하면 이렇게 알려 드려요 👏', 'test'); return jsonResponse({ ok: r.ok > 0, sent: r.ok }); }
    return jsonResponse({ error: 'unknown_action' }, 400);
  } catch (e) {
    return jsonResponse({ error: 'failed', message: e.message }, e.status || 500);
  }
};

export const config = { path: '/api/admin-push' };
