// 👋 학생 접속 알림 — 학생이 그날 처음 사이트에 들어오면 원장님 휴대폰으로 알림 (운영자 지시 2026-12-08)
//   · 학생마다 하루(한국 시간) 한 번 · 밤에도 바로 · 휴대폰 웹 알림으로만(무료, 문자는 안 보내요)
//   · 원장님 「📬 받은 알림 기록」에도 남겨요.
// 저장소 push: 'visit/날짜/아이디' → 그날 이미 알렸다는 표시, 'settings' → { visit: true|false } (기본 켬)
import { getStore } from '@netlify/blobs';
import { pushTo, addInbox, getSubs } from './push.mjs';
import { getMember } from './store.mjs';

const store = () => getStore({ name: 'push', consistency: 'strong' });
const kstNow = () => new Date(Date.now() + 9 * 3600 * 1000);
const norm = u => String(u || '').trim().toLowerCase();

export async function getPushSettings() {
  const s = (await store().get('settings', { type: 'json' })) || {};
  return { visit: s.visit !== false };
}
export async function savePushSettings(b = {}) {
  const s = await getPushSettings();
  if (typeof b.visit === 'boolean') s.visit = b.visit;
  await store().setJSON('settings', s);
  return s;
}

export async function visitHello(username) {
  const u = norm(username);
  if (!u) return { sent: false, why: 'no_user' };
  const kst = kstNow(), date = kst.toISOString().slice(0, 10);
  const key = `visit/${date}/${u}`;
  if (await store().get(key)) return { sent: false, why: 'already' };
  await store().set(key, kst.toISOString());
  if (!(await getPushSettings()).visit) return { sent: false, why: 'off' };
  let name = '';
  try { const m = await getMember(u); name = (m && (m.name || m.displayName)) || ''; } catch (e) {}
  const h = kst.getUTCHours(), mm = String(kst.getUTCMinutes()).padStart(2, '0');
  const time = `${h < 12 ? '오전' : '오후'} ${h % 12 || 12}:${mm}`;
  const text = `[버클리] 👋 ${name ? `${name}(${u})` : u} 학생이 오늘 처음 들어왔어요 (${time})`;
  try { await addInbox('admin', '', text, 'visit', (await getSubs('admin')).length ? 'push' : ''); } catch (e) {}
  const r = await pushTo('admin', '', text, 'visit');
  return { sent: r.ok > 0 };
}
