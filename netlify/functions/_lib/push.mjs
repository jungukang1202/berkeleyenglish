// 🔔 휴대폰 웹 알림(웹 푸시) — 문자 대신 무료로 보내기 (운영자 지시 2026-12-04)
// 외부 패키지 없이 node:crypto만으로 표준 Web Push를 보내요.
//   · VAPID(RFC 8292): P-256 열쇠를 처음 한 번 만들어 저장소 push/'vapid'에 두고 계속 써요(바꾸면 모든 구독이 끊겨요).
//   · 내용 암호화(RFC 8291, aes128gcm)
// 저장소 push:
//   'vapid'          → { publicKey(base64url 65바이트), privateJwk }
//   'subs/s/아이디'   → 학생 기기 [{ endpoint, keys:{p256dh,auth}, ua, at }] (최근 5대)
//   'subs/p/아이디'   → 학부모 기기
//   'subs/admin'     → 원장님 기기
//   'inbox/s/아이디' · 'inbox/p/아이디' → 받은 알림 최근 200개 [{ at, kind, text, via }]
//   'inbox/admin'    → 원장님이 받은 알림 최근 500개 (운영자 지시 2026-12-08: 한 번 보고 사라지지 않게 기록)
//   ⚠️ 저장소 열쇠에 #을 쓰면 안 돼요(주소의 # 뒤가 잘려 저장이 깨져요).
import { getStore } from '@netlify/blobs';
import crypto from 'node:crypto';

const store = () => getStore({ name: 'push', consistency: 'strong' });
const norm = u => String(u || '').trim().toLowerCase();
const b64u = buf => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = s => Buffer.from(String(s || '').replace(/-/g, '+').replace(/_/g, '/'), 'base64');

export const SITE = 'https://berkeleyenglish.co.kr';
export const TITLE = '🔔 버클리원어민영어회화';
const MAX_DEVICES = 5, INBOX_MAX = 200, INBOX_MAX_ADMIN = 500, TTL = 3 * 3600;

/* ---------- VAPID ---------- */
let vapidCache = null;
export async function getVapid() {
  if (vapidCache) return vapidCache;
  let v = await store().get('vapid', { type: 'json' });
  if (!v || !v.publicKey || !v.privateJwk) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = publicKey.export({ format: 'jwk' });
    v = { publicKey: b64u(Buffer.concat([Buffer.from([4]), unb64u(jwk.x), unb64u(jwk.y)])), privateJwk: privateKey.export({ format: 'jwk' }) };
    await store().setJSON('vapid', v);
  }
  vapidCache = v;
  return v;
}
export function vapidHeader(endpoint, v, now = Date.now()) {
  const aud = new URL(endpoint).origin;
  const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const body = b64u(JSON.stringify({ aud, exp: Math.floor(now / 1000) + 12 * 3600, sub: SITE }));
  const key = crypto.createPrivateKey({ key: v.privateJwk, format: 'jwk' });
  const sig = crypto.sign('sha256', Buffer.from(`${head}.${body}`), { key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${v.publicKey}`;
}

/* ---------- 내용 암호화 (RFC 8291 aes128gcm) ---------- */
export function encrypt(plain, p256dh, auth, opts = {}) {
  const uaPublic = unb64u(p256dh), authSecret = unb64u(auth);
  const ecdh = crypto.createECDH('prime256v1');
  if (opts.asPrivate) ecdh.setPrivateKey(opts.asPrivate); else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const secret = ecdh.computeSecret(uaPublic);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', secret, authSecret, keyInfo, 32));
  const salt = opts.salt || crypto.randomBytes(16);
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const c = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ct = Buffer.concat([c.update(Buffer.concat([Buffer.from(plain, 'utf8'), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, ct]);
}

/* ---------- 기기(구독) ---------- */
const subKey = (who, u) => (who === 'admin' ? 'subs/admin' : `subs/${who === 'p' ? 'p' : 's'}/${norm(u)}`);
export async function getSubs(who, u) { return (await store().get(subKey(who, u), { type: 'json' })) || []; }
async function putSubs(who, u, list) {
  if (list.length) await store().setJSON(subKey(who, u), list);
  else await store().delete(subKey(who, u));
}
function cleanSub(s) {
  if (!s || typeof s.endpoint !== 'string' || !/^https:\/\//.test(s.endpoint) || !s.keys || !s.keys.p256dh || !s.keys.auth) return null;
  return { endpoint: s.endpoint.slice(0, 1000), keys: { p256dh: String(s.keys.p256dh).slice(0, 200), auth: String(s.keys.auth).slice(0, 100) } };
}
// 한 기기는 한 사람 몫으로만: 다른 곳에 같은 기기가 있으면 빼요
async function removeEndpointEverywhere(endpoint, except) {
  const { blobs } = await store().list({ prefix: 'subs/' });
  for (const b of blobs) {
    if (b.key === except) continue;
    const list = (await store().get(b.key, { type: 'json' })) || [];
    const next = list.filter(x => x.endpoint !== endpoint);
    if (next.length !== list.length) { if (next.length) await store().setJSON(b.key, next); else await store().delete(b.key); }
  }
}
export async function subscribe(who, u, sub, ua = '') {
  const s = cleanSub(sub);
  if (!s) { const e = new Error('알림 구독 정보가 이상해요.'); e.status = 400; throw e; }
  const key = subKey(who, u);
  await removeEndpointEverywhere(s.endpoint, key);
  const list = (await getSubs(who, u)).filter(x => x.endpoint !== s.endpoint);
  list.unshift(Object.assign(s, { ua: String(ua || '').slice(0, 160), at: new Date().toISOString() }));
  await putSubs(who, u, list.slice(0, MAX_DEVICES));
  return list.length;
}
export async function unsubscribe(who, u, endpoint) {
  if (!endpoint) return 0;
  if (who) { const list = await getSubs(who, u); await putSubs(who, u, list.filter(x => x.endpoint !== endpoint)); return 1; }
  await removeEndpointEverywhere(endpoint, '');
  return 1;
}
// 알림을 켠 사람 목록 { students:{아이디:기기 수}, parents:{…}, admin: 기기 수 }
export async function pushCounts() {
  const out = { students: {}, parents: {}, admin: 0 };
  const { blobs } = await store().list({ prefix: 'subs/' });
  for (const b of blobs) {
    const n = ((await store().get(b.key, { type: 'json' })) || []).length;
    if (!n) continue;
    if (b.key === 'subs/admin') out.admin = n;
    else if (b.key.startsWith('subs/s/')) out.students[b.key.slice(7)] = n;
    else if (b.key.startsWith('subs/p/')) out.parents[b.key.slice(7)] = n;
  }
  return out;
}

/* ---------- 보내기 ---------- */
export async function sendToSub(sub, payload, v) {
  v = v || await getVapid();
  const body = encrypt(JSON.stringify(payload), sub.keys.p256dh, sub.keys.auth);
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 10000);
  try {
    const r = await fetch(sub.endpoint, {
      method: 'POST', body, signal: ctl.signal,
      headers: { 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: String(TTL), Urgency: 'high', Authorization: vapidHeader(sub.endpoint, v) },
    });
    return r.status;
  } catch (e) { return 0; } finally { clearTimeout(t); }
}
// 문자에서 머리말([버클리])과 끝 링크를 빼고 본문만
export function pushBody(text) {
  return String(text || '').replace(/^\s*\[[^\]]{1,20}\]\s*/, '').replace(/\s*▶?\s*(https?:\/\/)?berkeleyenglish\.co\.kr\/\S*\s*$/i, '').trim();
}
// 그 사람의 기기 모두에 보내요 → { ok: 받은 기기 수, gone: 지운 기기 수, tried }
export async function pushTo(who, u, text, kind = '') {
  const list = await getSubs(who, u);
  if (!list.length) return { ok: 0, gone: 0, tried: 0 };
  const v = await getVapid();
  const at = new Date().toISOString();
  const payload = { title: TITLE, body: pushBody(text), url: who === 'admin' ? '/inbox.html?a=1' : '/inbox.html', at, who, kind, tag: `${kind || 'bk'}-${at}` };
  let ok = 0; const keep = [];
  await Promise.all(list.map(async s => {
    const st = await sendToSub(s, payload, v);
    if (st >= 200 && st < 300) { ok++; keep.push(s); }
    else if (st === 404 || st === 410) { /* 없어진 기기 → 지워요 */ }
    else keep.push(s);
  }));
  const gone = list.length - keep.length;
  if (gone) await putSubs(who, u, list.filter(s => keep.includes(s)));
  return { ok, gone, tried: list.length };
}

/* ---------- 📬 받은 알림 ---------- */
const inboxKey = (who, u) => (who === 'admin' ? 'inbox/admin' : `inbox/${who === 'p' ? 'p' : 's'}/${norm(u)}`);
export async function addInbox(who, u, text, kind = '', via = '') {
  if (who !== 's' && who !== 'p' && who !== 'admin') return;
  const list = (await store().get(inboxKey(who, u), { type: 'json' })) || [];
  list.unshift({ at: new Date().toISOString(), kind, via, text: pushBody(text) });
  await store().setJSON(inboxKey(who, u), list.slice(0, who === 'admin' ? INBOX_MAX_ADMIN : INBOX_MAX));
}
export async function getInbox(who, u) { return (await store().get(inboxKey(who, u), { type: 'json' })) || []; }
