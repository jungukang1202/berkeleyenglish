// 📱 학원 휴대폰으로 문자 보내기 (운영자 지시 2026-11-28)
// 학원 안드로이드 휴대폰에 「SMS Gateway」 앱(sms-gate.app)을 깔아 두면, 사이트가 그 휴대폰에 "이 번호로 이 문자 보내"라고 시켜요.
// 휴대폰이 진짜 문자로 학생에게 보내요(학원 휴대폰 번호로 감, 문자 무제한 요금제면 무료).
//
// 사이트 설정(Netlify 환경 변수):
//   SMSGATE_USER, SMSGATE_PASS  — 앱의 Cloud Server 칸에 나오는 Username · Password (꼭 필요)
//   SMSGATE_PASSPHRASE          — (선택) 앱 설정 → Encryption에 넣은 암호. 넣으면 번호·내용을 암호화해서 중계 서버도 못 봐요
//   SMSGATE_URL                 — (선택) 기본 https://api.sms-gate.app/3rdparty/v1
//
// 저장소 sms:
//   'phones'          → { 아이디: { phone, on } }        학생 전화번호 · 자동 문자 받기
//   'settings'        → { daily: { on, hour, days, text } }
//   'sent/YYYY-MM-DD' → { 아이디: 보낸 시각 }             (같은 날 두 번 안 보내게)
//   'log'             → [{ at, kind, to, phone, text, id, state }]  (최근 150건)
import { getStore } from '@netlify/blobs';
import crypto from 'node:crypto';
import { listMembers, memberDisplayName, listSets, getSet, lessonDateOfSet } from './store.mjs';
import { getSummary } from './practice.mjs';
import { getAccess, canSeeVideoWith } from './access.mjs';
import { listLessons } from './videos.mjs';
import { getBook, parseUnitSetId } from './books.mjs';
import { pushTo, pushCounts, getSubs, addInbox } from './push.mjs';
import { recordingLessonIds } from './nvoim-video.mjs';

const store = () => getStore({ name: 'sms', consistency: 'strong' });
const norm = u => String(u || '').trim().toLowerCase();
export const kstNow = () => new Date(Date.now() + 9 * 3600 * 1000);
export const kstDate = () => kstNow().toISOString().slice(0, 10);
const API = () => (process.env.SMSGATE_URL || 'https://api.sms-gate.app/3rdparty/v1').replace(/\/+$/, '');

// 학생 문자에는 이름을 넣지 않아요(운영자 지시 2026-11-28) — 원장님 알림에는 누가 했는지 이름이 들어가요
export const DEFAULT_TEXT = '[버클리] #{인사} #{안내} ▶ berkeleyenglish.co.kr/member';
const OLD_DEFAULT_TEXTS = [
  '[버클리] #{이름} 학생, #{인사} #{안내} ▶ berkeleyenglish.co.kr/member',
  '[버클리] #{이름} 학생, 안녕하세요 😊 #{안내} ▶ berkeleyenglish.co.kr/member',
  '[버클리] #{이름} 학생, #{안내} berkeleyenglish.co.kr/member',
  '[버클리] #{이름} 학생, 오늘 쉐도잉 아직 안 했어요! 5분만 해 볼까요? berkeleyenglish.co.kr/member',
  '[버클리] #{이름} 학생, #{수업날짜} 수업 피드백 쉐도잉을 아직 안 했어요! 5분만 복습해 볼까요? berkeleyenglish.co.kr/member',
];
export const LESSON_DAYS = 7; // 최근 며칠 안의 수업을 챙길지
export const DEFAULT_SETTINGS = { daily: { on: false, hour: 17, second: true, hour2: 21, days: 'all', text: DEFAULT_TEXT, video: true, lessonVideo: true }, notify: { on: false, phone: '', parents: true } };
export const NOTIFY_FROM = 9, NOTIFY_TO = 22; // 원장님 알림은 오전 9시 ~ 오후 10시에만 (그 밖의 시간은 모아 두었다가 아침에)

export const configured = () => !!(process.env.SMSGATE_USER && process.env.SMSGATE_PASS);

/* ---------- 전화번호 ---------- */
// 010-1234-5678 · 01012345678 · +82 10 1234 5678 → +821012345678
export function toE164(raw) {
  let d = String(raw || '').replace(/[^\d+]/g, '');
  if (!d) return '';
  if (d.startsWith('+')) d = d.slice(1);
  if (d.startsWith('82')) d = '0' + d.slice(2);
  if (!/^01[016789]\d{7,8}$/.test(d)) return '';
  return '+82' + d.slice(1);
}
export const prettyPhone = e => { const d = String(e || '').replace(/^\+82/, '0'); return d.length === 11 ? `${d.slice(0, 3)}-${d.slice(3, 7)}-${d.slice(7)}` : d; };

export async function getPhones() { return (await store().get('phones', { type: 'json' })) || {}; }
// 학생마다 { phone: 학생 번호(공부 안내 문자), on: 받기, parent: 학부모 번호(선택 — 아이가 공부하면 알림) }
export async function savePhones(map) {
  const out = {}, bad = [];
  for (const [u, v] of Object.entries(map || {})) {
    const o = v && typeof v === 'object' ? v : { phone: v };
    const rawS = String(o.phone || '').trim(), rawP = String(o.parent || '').trim();
    if (!rawS && !rawP && o.on !== false) continue; // 번호 없이 「받기」만 끈 학생도 기억해요(알림을 켠 학생 — 운영자 지시 2026-12-04)
    const e = rawS ? toE164(rawS) : '', pe = rawP ? toE164(rawP) : '';
    if ((rawS && !e) || (rawP && !pe)) { bad.push(u); continue; }
    const rec = { on: o.on !== false };
    if (e) rec.phone = e;
    if (pe) rec.parent = pe;
    out[norm(u)] = rec;
  }
  if (bad.length) { const err = new Error(`전화번호가 이상해요: ${bad.join(', ')} (010으로 시작하는 휴대폰 번호만 돼요)`); err.status = 400; throw err; }
  await store().setJSON('phones', out);
  return out;
}

/* ---------- 설정 ---------- */
export async function getSettings() {
  const r = (await store().get('settings', { type: 'json' })) || {};
  const daily = Object.assign({}, DEFAULT_SETTINGS.daily, r.daily || {});
  if (OLD_DEFAULT_TEXTS.includes(daily.text)) daily.text = DEFAULT_TEXT; // 기준이 바뀌어서 예전 기본 문구는 새 기본 문구로
  // 1차 오후 5시 · 2차 오후 9시(운영자 지시 2026-11-28) — 그 전에 저장한 설정(2차가 없던 때)은 시각을 새 기본으로
  if (!r.daily || r.daily.hour2 === undefined) { daily.hour = 17; daily.hour2 = 21; daily.second = true; }
  const notify = Object.assign({}, DEFAULT_SETTINGS.notify, r.notify || {});
  return { daily, notify };
}
export async function saveSettings(b) {
  const cur = await getSettings(), d = (b && b.daily) || {};
  const hour = Math.round(Number(d.hour));
  const n = (b && b.notify) || {};
  let nPhone = cur.notify.phone;
  if (n.phone !== undefined) {
    nPhone = String(n.phone || '').trim() ? toE164(n.phone) : '';
    if (String(n.phone || '').trim() && !nPhone) { const e = new Error('원장님 휴대폰 번호가 이상해요 (010으로 시작하는 번호)'); e.status = 400; throw e; }
  }
  const next = { daily: {
    on: d.on === undefined ? cur.daily.on : !!d.on,
    hour: hour >= 6 && hour <= 23 ? hour : cur.daily.hour,
    second: d.second === undefined ? cur.daily.second !== false : !!d.second,
    hour2: (h2 => h2 >= 6 && h2 <= 23 ? h2 : cur.daily.hour2)(Math.round(Number(d.hour2))),
    days: ['all', 'weekdays', 'mon-sat'].includes(d.days) ? d.days : cur.daily.days,
    text: String(d.text == null ? cur.daily.text : d.text).replace(/\s+/g, ' ').trim().slice(0, 300) || DEFAULT_TEXT,
    video: d.video === undefined ? cur.daily.video : !!d.video,
    lessonVideo: d.lessonVideo === undefined ? cur.daily.lessonVideo : !!d.lessonVideo,
  }, notify: {
    on: n.on === undefined ? cur.notify.on : !!n.on,
    phone: nPhone,
    parents: n.parents === undefined ? cur.notify.parents !== false : !!n.parents,
  } };
  if (next.daily.second && next.daily.hour2 <= next.daily.hour) { const e = new Error('2차 문자는 1차보다 늦은 시각이어야 해요.'); e.status = 400; throw e; }
  if (next.notify.on && !next.notify.phone && (await getSubs('admin')).length) { /* 원장님 기기 알림을 켰으면 번호 없이도 돼요 */ }
  else if (next.notify.on && !next.notify.phone) { const e = new Error('과제 완료 알림을 받을 원장님 휴대폰 번호를 넣어 주세요.'); e.status = 400; throw e; }
  await store().setJSON('settings', next);
  return next;
}
export function dayAllowed(days, kst = kstNow()) {
  const w = kst.getUTCDay(); // 0=일
  if (days === 'weekdays') return w >= 1 && w <= 5;
  if (days === 'mon-sat') return w >= 1;
  return true;
}

/* ---------- 기록 ---------- */
export async function getLog() { return (await store().get('log', { type: 'json' })) || []; }
async function addLog(items) {
  if (!items.length) return;
  const log = await getLog();
  await store().setJSON('log', items.concat(log).slice(0, 150));
}
async function sentToday(date) { return (await store().get('sent/' + date, { type: 'json' })) || {}; }
async function markSent(date, users) {
  if (!users.length) return;
  const m = await sentToday(date);
  users.forEach(u => { m[u] = new Date().toISOString(); });
  await store().setJSON('sent/' + date, m);
}

/* ---------- SMS Gateway 앱에 보내기 ---------- */
function enc(value) { // 앱의 암호 모드(AES-256-CBC + PBKDF2-SHA1)
  const pass = process.env.SMSGATE_PASSPHRASE;
  if (!pass) return value;
  const iter = 75000, salt = crypto.randomBytes(16);
  const key = crypto.pbkdf2Sync(pass, salt, iter, 32, 'sha1');
  const c = crypto.createCipheriv('aes-256-cbc', key, salt);
  const data = Buffer.concat([c.update(String(value), 'utf8'), c.final()]);
  return `$aes-256-cbc/pbkdf2-sha1$i=${iter}$${salt.toString('base64')}$${data.toString('base64')}`;
}
function authHeader() {
  return 'Basic ' + Buffer.from(`${process.env.SMSGATE_USER}:${process.env.SMSGATE_PASS}`).toString('base64');
}
async function gate(path, opts = {}) {
  if (!configured()) { const e = new Error('아직 휴대폰 열쇠(SMSGATE_USER · SMSGATE_PASS)가 사이트 설정에 없어요.'); e.status = 400; throw e; }
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 12000);
  try {
    const r = await fetch(API() + path, Object.assign({}, opts, { signal: ctl.signal, headers: Object.assign({ Authorization: authHeader(), 'Content-Type': 'application/json' }, opts.headers || {}) }));
    const txt = await r.text(); let j = null; try { j = txt ? JSON.parse(txt) : null; } catch (e) {}
    if (r.status === 401 || r.status === 403) { const e = new Error('휴대폰 열쇠가 맞지 않아요. 앱의 Username · Password를 다시 확인해 주세요.'); e.status = 400; throw e; }
    if (!r.ok) { const e = new Error(`문자 중계 서버 오류 (${r.status}) ${(j && (j.message || j.error)) || txt.slice(0, 120)}`); e.status = 502; throw e; }
    return j;
  } catch (e) {
    if (e.name === 'AbortError') { const x = new Error('문자 중계 서버가 응답하지 않아요. 잠시 뒤 다시 해 주세요.'); x.status = 504; throw x; }
    throw e;
  } finally { clearTimeout(t); }
}
export async function sendOne(phoneE164, text) {
  const encrypted = !!process.env.SMSGATE_PASSPHRASE;
  const body = {
    textMessage: { text: enc(text) },
    phoneNumbers: [enc(phoneE164)],
    withDeliveryReport: true,
    ttl: 3 * 3600, // 휴대폰이 꺼져 있다가 한밤중에 켜져도 3시간 지난 문자는 보내지 않아요
  };
  if (encrypted) body.isEncrypted = true;
  const r = await gate('/messages', { method: 'POST', body: JSON.stringify(body) });
  return { id: r && r.id, state: (r && r.state) || 'Pending' };
}
export async function messageState(id) {
  const r = await gate('/messages/' + encodeURIComponent(id));
  const rec = r && Array.isArray(r.recipients) && r.recipients[0];
  return { state: (r && r.state) || '', error: (rec && rec.error) || '' };
}
export async function deviceStatus() {
  if (!configured()) return { configured: false };
  try {
    const list = await gate('/devices');
    const d = Array.isArray(list) ? list.slice().sort((a, b) => String(b.lastSeen || '').localeCompare(String(a.lastSeen || '')))[0] : null;
    return { configured: true, ok: true, device: d ? { name: d.name || '', lastSeen: d.lastSeen || '' } : null, encrypted: !!process.env.SMSGATE_PASSPHRASE };
  } catch (e) { return { configured: true, ok: false, error: e.message, encrypted: !!process.env.SMSGATE_PASSPHRASE }; }
}

/* ---------- 오늘 공부 시간 (공부 시간 기록을 읽기만 해요) ---------- */
export async function studiedToday(username, date = kstDate()) {
  const rec = await getStore({ name: 'study-time', consistency: 'strong' }).get(`${norm(username)}/${date.slice(0, 7)}`, { type: 'json' });
  const row = rec && rec.days && rec.days[date.slice(8, 10)];
  return row ? Object.values(row).reduce((a, b) => a + (Number(b) || 0), 0) : 0;
}

export async function fillText(tpl, username, lessonDate = '', guide = '', greet = '') {
  let name = '';
  try { name = await memberDisplayName(username); } catch (e) {}
  const md = lessonDate ? `${Number(lessonDate.slice(5, 7))}/${Number(lessonDate.slice(8, 10))}` : '지난';
  return String(tpl || DEFAULT_TEXT).replace(/#\{이름\}/g, name || username).replace(/#\{아이디\}/g, username).replace(/#\{수업날짜\}/g, md).replace(/#\{안내\}/g, guide).replace(/#\{인사\}/g, greet || '안녕하세요 😊');
}

// 최근 수업(피드백 회차) 중 아직 한 번도 연습하지 않은 회차 — 운영자 지시 2026-11-28
// 「수업을 안 했으면 문자를 보내지 마」: 최근 7일 안에 수업이 없으면 null(보내지 않음)
export async function pendingLesson(username, date = kstDate()) {
  const from = new Date(Date.parse(date + 'T00:00:00Z') - (LESSON_DAYS - 1) * 86400000).toISOString().slice(0, 10);
  const sets = (await listSets(username)).filter(x => x.lessonDate && x.lessonDate >= from && x.lessonDate <= date && x.sentenceCount > 0);
  if (!sets.length) return { lesson: null };
  const sum = await getSummary(username);
  const done = id => { const x = sum[id]; return !!(x && ((x.listen || 0) + (x.spoke || 0) + (x.failed || 0)) > 0); };
  const todo = sets.filter(x => !done(x.id)); // 최근 수업이 앞
  return { lesson: sets[0], todo: todo[0] || null, todoCount: todo.length };
}

// 🎬 영상쉐도잉 · 🎥 수업영상쉐도잉 — 이 학생에게 보이는 영상이 있는지, 오늘 했는지 (video-progress 읽기만)
async function videoStatus(username, ctx, date) {
  const u = norm(username);
  const access = await getAccess(u);
  const visible = ctx.lessons.filter(v => canSeeVideoWith(v, u, access));
  const lessonIds = new Set(visible.filter(v => ctx.recIds.has(v.id)).map(v => v.id));
  const hasVideo = visible.some(v => !ctx.recIds.has(v.id)), hasLessonVideo = lessonIds.size > 0;
  let videoToday = false, lessonVideoToday = false;
  const ps = getStore({ name: 'video-progress', consistency: 'strong' });
  const { blobs } = await ps.list({ prefix: `${u}/` });
  await Promise.all(blobs.map(async b => {
    const p = await ps.get(b.key, { type: 'json' }).catch(() => null);
    const t = p && (p.updatedAt || (p.last && p.last.at));
    if (!t || new Date(Date.parse(t) + 9 * 3600 * 1000).toISOString().slice(0, 10) !== date) return;
    const id = b.key.slice(u.length + 1);
    if (ctx.recIds.has(id)) lessonVideoToday = true; else videoToday = true;
  }));
  return { hasVideo, hasLessonVideo, videoToday, lessonVideoToday };
}

// 학생에게 보낼 안내 — 운영자 지시 2026-11-28
//  · 수업 피드백쉐도잉을 안 했으면 「꼭 하라고」
//  · 영상쉐도잉 · 수업영상쉐도잉을 오늘 안 했으면 「해 보라고 권장」
//  · 최근 7일 안에 수업이 없었으면 아무것도 보내지 않아요
// 내용은 같게, 말투·표현은 다양하게(운영자 지시 2026-11-28) — 학생·날짜마다 다른 표현을 골라요.
// 같은 날 같은 학생은 늘 같은 표현이라 「미리 보기」와 실제 문자가 똑같아요.
export const PHRASES = {
  greet: ['안녕하세요 😊', '오늘 하루 잘 보내고 있나요? 🙂', '반가워요 👋', '오늘도 수고 많았어요 😊', '잘 지내고 있죠? 😄', '오늘도 화이팅이에요 💪'],
  feedback: [
    D => `${D} 수업 피드백 쉐도잉이 아직 남아 있어요. 오늘 꼭 한 번 해 주세요!`,
    D => `${D} 수업 피드백 쉐도잉을 아직 못 한 것 같아요. 오늘 꼭 해 봐요!`,
    D => `${D} 수업에서 배운 표현, 피드백 쉐도잉으로 오늘 꼭 복습해 주세요!`,
    D => `${D} 수업 피드백 쉐도잉이 기다리고 있어요. 잊지 말고 오늘 꼭 해 주세요!`,
    D => `${D} 수업 복습(피드백 쉐도잉)이 아직이에요. 오늘 꼭 한 번 따라 말해 봐요!`,
    D => `${D} 수업 피드백 쉐도잉, 오늘 안에 꼭 해 주세요. 5분이면 충분해요!`,
  ],
  // 2차(오후 9시) — 1차를 받고도 아직 안 했을 때: 조금 더 간절하게, 하지만 부드럽게
  greet2: ['오늘 하루도 수고 많았어요 😊', '늦은 시간에 미안해요 🙏', '아직 깨어 있죠? 🙂', '하루 마무리 잘하고 있나요? 🌙'],
  feedback2: [
    D => `${D} 수업 피드백 쉐도잉이 아직이에요! 자기 전에 5분만 꼭 해 주세요 🙏`,
    D => `오늘이 가기 전에 ${D} 수업 피드백 쉐도잉 꼭 해 주세요! 선생님이 기다리고 있어요 😊`,
    D => `${D} 수업 복습이 아직 남아 있어요. 잠들기 전에 꼭 한 번 따라 말해 봐요 💪`,
    D => `오늘 마지막 알림이에요! ${D} 수업 피드백 쉐도잉, 오늘 안에 꼭 해 주세요!`,
    D => `${D} 수업 피드백 쉐도잉, 딱 5분이면 돼요. 오늘 꼭 하고 자요 🙏`,
  ],
  optional: [
    R => `시간 여유가 있으면 ${R}도 같이 해 보면 더 좋아요 🙂`,
    R => `여유가 되면 ${R}도 해 보세요. 실력이 쑥쑥 늘어요 🙂`,
    R => `조금 더 하고 싶다면 ${R}도 추천해요 👍`,
    R => `시간이 남으면 ${R}까지 해 보는 것도 좋아요 🙂`,
    R => `덤으로 ${R}도 하면 금상첨화예요 ✨`,
  ],
  actOne: [
    n => `원장님, ${n} 학생이 공부했어요 👏`,
    n => `원장님, ${n} 학생이 쉐도잉을 했어요 🎉`,
    n => `원장님, 기쁜 소식이에요! ${n} 학생이 열심히 했어요 😊`,
    n => `원장님, ${n} 학생 공부 완료 ✅`,
  ],
  parentOne: [
    n => `안녕하세요, 버클리원어민영어회화예요 😊 ${n} 학생이 공부했어요 👏`,
    n => `안녕하세요 😊 ${n} 학생이 열심히 쉐도잉했어요 🎉`,
    n => `학부모님, 기쁜 소식이에요! ${n} 학생이 공부를 마쳤어요 😊`,
    n => `안녕하세요, 버클리예요 🙂 ${n} 학생이 과제를 했어요 ✅`,
  ],
  actMany: ['원장님, 공부한 학생들 소식이에요 👏', '원장님, 쉐도잉을 한 학생들이에요 🎉', '원장님, 열심히 한 학생들이에요 😊', '원장님, 공부 완료한 학생들 알려 드려요 ✅'],
};
export function pick(list, seed) {
  const h = crypto.createHash('sha256').update(String(seed)).digest();
  return list[h.readUInt32BE(0) % list.length];
}

// 학생에게 보낼 안내 — 운영자 지시 2026-11-28
//  · 수업 피드백 = 필수: 안 했으면 「꼭 하라고」 (문자는 이때만 보내요)
//  · 영상쉐도잉 · 수업영상쉐도잉 = 선택: 오늘 안 했으면 「여유가 있으면 해 보라고」 그 문자에 덧붙이기만
//  · 최근 7일 안에 수업이 없었으면 아무것도 보내지 않아요
function buildGuide(r, v, st, seed = '', stage = 1) {
  const md = d => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
  const rec = [];
  if (st.daily.video && v.hasVideo && !v.videoToday) rec.push('영상 쉐도잉');
  if (st.daily.lessonVideo && v.hasLessonVideo && !v.lessonVideoToday) rec.push('수업영상 쉐도잉');
  const parts = [];
  if (stage === 2) { // 2차는 꼭 해야 할 피드백만 (선택 권장은 1차에만)
    if (r.todo) parts.push(pick(PHRASES.feedback2, seed + '/f2')(md(r.todo.lessonDate)));
    return { guide: parts.join(' '), rec: [], greet: pick(PHRASES.greet2, seed + '/g2') };
  }
  if (r.todo) parts.push(pick(PHRASES.feedback, seed + '/f')(md(r.todo.lessonDate)));
  if (r.todo && rec.length) parts.push(pick(PHRASES.optional, seed + '/o')(rec.join('이랑 ')));
  return { guide: parts.join(' '), rec, greet: pick(PHRASES.greet, seed + '/g') };
}

// 오늘 문자를 받을 학생: 번호가 있고 · 받기 켬 · 지금 회원 · 최근 7일 안에 수업이 있었고 ·
// 그 수업 피드백쉐도잉을 아직 안 함(영상 권장은 덧붙이기만) · 그 차수(1차 오후 5시 / 2차 오후 9시)를 오늘 아직 안 보냄
const sentKey = (u, stage) => (stage === 2 ? `${u}#2` : u);
// 지금 시각에 맞는 차수: 2차 시각이 지났으면 2차, 아니면 1차
export function stageNow(st, kst = kstNow()) { return st.daily.second && kst.getUTCHours() >= st.daily.hour2 ? 2 : 1; }
export async function dailyTargets(date = kstDate(), stage = 1) {
  const [phones, members, sent, st, lessons, recIds, pc] = await Promise.all([getPhones(), listMembers(), sentToday(date), getSettings(), listLessons().catch(() => []), recordingLessonIds().catch(() => []), pushCounts().catch(() => ({ students: {}, parents: {}, admin: 0 }))]);
  const ctx = { lessons, recIds: new Set(recIds) };
  const alive = new Set(members.map(m => norm(m.username)));
  const out = [];
  // 🔔 번호가 없어도 알림을 켠 학생·학부모는 받아요 (운영자 지시 2026-12-04)
  const cands = new Set([...Object.keys(phones), ...Object.keys(pc.students), ...Object.keys(pc.parents)]);
  for (const u of cands) {
    const p = phones[u] || {};
    if (!alive.has(u)) continue;
    const student = p.on !== false && !!(p.phone || pc.students[u]); // 관리자가 「받기」를 끄면 학생 알림도 안 가요
    const parent = !!pc.parents[u];                                 // 학부모가 직접 알림을 켰으면 안내를 받아요
    if (!student && !parent) continue;
    const r = await pendingLesson(u, date);
    const v = r.lesson ? await videoStatus(u, ctx, date) : { hasVideo: false, hasLessonVideo: false, videoToday: false, lessonVideoToday: false };
    const g = r.lesson ? buildGuide(r, v, st, `${u}/${date}`, stage) : { guide: '', rec: [] };
    const need = !!g.guide;
    const already = !!sent[sentKey(u, stage)];
    let nm = ''; try { nm = await memberDisplayName(u); } catch (e) {}
    out.push({
      username: u, phone: student ? (p.phone || '') : '', stage, already, first: !!sent[u], send: need && !already,
      student, parent, pushS: student && !!pc.students[u], pushP: parent,
      lesson: r.lesson ? { date: r.lesson.lessonDate, title: r.lesson.title } : null,
      todo: r.todo ? { date: r.todo.lessonDate, title: r.todo.title } : null,
      todoCount: r.todoCount || 0,
      video: v, rec: g.rec,
      text: need ? await fillText(st.daily.text, u, r.todo ? r.todo.lessonDate : '', g.guide, g.greet) : '',
      parentText: need && parent ? `👪 학부모님께 — ${nm && nm !== u ? `${nm}(${u})` : u} 학생의 공부 안내예요. ${g.guide}` : '',
    });
  }
  return out.sort((a, b) => (a.username < b.username ? -1 : 1));
}

// 보낼 사람 목록 → 실제로 보낼 곳(학생 · 학부모)
export function recipientsOf(targets) {
  const out = [];
  for (const t of targets) {
    if (!t.send) continue;
    if (t.student) out.push({ username: t.username, who: 's', phone: t.phone, text: t.text });
    if (t.parent && t.parentText) out.push({ username: t.username, who: 'p', phone: '', text: t.parentText });
  }
  return out;
}

// 보내기 (5개씩 나눠서). kind: daily · manual · test · done
// 🔔 문자를 보내기 직전에 먼저 그 사람이 켠 기기로 알림을 보내고, 한 기기라도 받으면 문자는 보내지 않아요(무료).
//    알림이 안 가면(알림 꺼짐 · 기기 없어짐) 그때만 문자. 시험 문자는 늘 문자로. (운영자 지시 2026-12-04)
export async function sendMany(list, kind, stage = 1) {
  const date = kstDate(), logs = [], okUsers = new Set(), fail = [];
  let ok = 0, viaPush = 0, viaSms = 0;
  for (let i = 0; i < list.length; i += 5) {
    await Promise.all(list.slice(i, i + 5).map(async x => {
      const base = { at: new Date().toISOString(), kind, stage: kind === 'daily' || kind === 'manual' ? stage : undefined, to: x.username || '', who: x.who || '', phone: x.phone || '', text: x.text };
      let done = false, viaOf = '';
      if (kind !== 'test' && x.who) {
        try {
          const r = await pushTo(x.who, x.username, x.text, kind);
          if (r.ok) { done = true; viaOf = 'push'; viaPush++; logs.push(Object.assign(base, { via: 'push', id: '', state: 'Push', devices: r.ok })); }
        } catch (e) {}
      }
      if (!done && x.phone && (configured() || kind === 'test')) {
        try {
          const r = await sendOne(x.phone, x.text);
          done = true; viaOf = 'sms'; viaSms++;
          logs.push(Object.assign(base, { via: 'sms', id: r.id, state: r.state }));
        } catch (e) {
          fail.push({ to: x.username || x.phone, error: e.message });
          logs.push(Object.assign(base, { via: 'sms', id: '', state: 'Failed', error: e.message }));
          if (e.status === 400 && kind === 'test') throw e; // 시험 문자: 열쇠가 없거나 틀림
          return;
        }
      }
      if (!done) {
        const error = x.phone ? '알림이 안 가서 문자를 보내려 했지만, 문자 열쇠가 없어요' : '알림도 문자도 못 보냈어요';
        fail.push({ to: x.username || x.phone, error });
        logs.push(Object.assign(base, { via: '', id: '', state: 'Failed', error }));
        return;
      }
      ok++;
      if (x.username) okUsers.add(x.username);
      // 📬 받은 알림 기록 — 학생·학부모·원장님 모두, 알림으로 갔든 문자로 갔든 (운영자 지시 2026-12-08)
      if (kind !== 'test' && (x.who === 'admin' || ((x.who === 's' || x.who === 'p') && x.username))) { try { await addInbox(x.who, x.username, x.text, kind, viaOf); } catch (e) {} }
    }));
  }
  await addLog(logs);
  if (kind === 'daily' || kind === 'manual') await markSent(date, [...okUsers].map(u => sentKey(u, stage)));
  return { ok, fail, push: viaPush, sms: viaSms };
}

// 기록에 있는 문자들의 결과(보냄 · 받음 · 실패)를 앱에 물어서 고쳐 둬요
export async function refreshLog(limit = 40) {
  const log = await getLog();
  const todo = log.slice(0, limit).filter(x => x.id && !['Delivered', 'Failed'].includes(x.state));
  await Promise.all(todo.map(async x => {
    try { const s = await messageState(x.id); if (s.state) x.state = s.state; if (s.error) x.error = s.error; } catch (e) {}
  }));
  if (todo.length) await store().setJSON('log', log);
  return log;
}

/* ---------- 🔔 공부 알림 (원장님 휴대폰으로) — 운영자 지시 2026-11-28 ----------
 * 모든 학생이 💬 수업 피드백 · 📖 교재 · 🎬 영상 · 🎥 수업영상 쉐도잉을 하면 원장님 휴대폰으로 알려요.
 * 연습 기록 코드는 잠긴 파일이라 건드리지 않고, 30분마다 기록을 읽어서 새로 한 공부를 찾아요(읽기만).
 *   · 수업 피드백 · 교재: practice-summary 의 회차/단원별 횟수가 늘었으면 → 그날 처음 한 번만 알림
 *   · 영상 · 수업영상: video-progress 가 오늘 바뀌었으면 → 영상마다 그날 처음 한 번만 알림
 *   sms : 'act-state' → { 아이디: { c:{ 회차ID: 횟수 }, v:{ 영상ID: 바뀐 시각 } } }   (처음 한 번은 기준만 잡아요)
 *         'act-day'   → { date, keys:{ '아이디|종류|ID': 1 } }                      (오늘 이미 알린 것)
 *         'done-queue'→ [{ username, kind, label, spoke, at }]                       (밤이라 아직 못 보낸 알림)
 */
const KIND_ORDER = ['feedback', 'book', 'lvideo', 'video'];
async function findNewActivity() {
  const s = store();
  const state = (await s.get('act-state', { type: 'json' })) || null;
  const first = !state;
  const next = state || {};
  const today = kstDate();
  let day = (await s.get('act-day', { type: 'json' })) || {};
  if (day.date !== today) day = { date: today, keys: {} };
  const [lessons, recIds] = await Promise.all([listLessons().catch(() => []), recordingLessonIds().catch(() => [])]);
  const titleOf = new Map(lessons.map(v => [v.id, v.title || '']));
  const rec = new Set(recIds);
  const md = d => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
  const bookCache = new Map();
  const found = [];
  const ps = getStore({ name: 'video-progress', consistency: 'strong' });
  for (const m of await listMembers()) {
    const u = norm(m.username);
    const mine = next[u] || (next[u] = { c: {}, v: {} });
    mine.c = mine.c || {}; mine.v = mine.v || {};
    // 💬 수업 피드백 · 📖 교재 (연습 횟수가 늘었는지)
    const sum = await getSummary(u);
    for (const [id, x] of Object.entries(sum || {})) {
      const n = ((x && x.listen) || 0) + ((x && x.spoke) || 0) + ((x && x.failed) || 0);
      const before = mine.c[id] || 0;
      if (n <= before) { if (n < before) mine.c[id] = n; continue; }
      mine.c[id] = n;
      if (first) continue;
      const bu = parseUnitSetId(id);
      const kind = bu ? 'book' : 'feedback';
      const dkey = `${u}|${kind}|${id}`;
      if (day.keys[dkey]) continue;
      let label = '';
      if (bu) {
        if (!bookCache.has(bu.bookId)) bookCache.set(bu.bookId, await getBook(bu.bookId).catch(() => null));
        const b = bookCache.get(bu.bookId);
        label = b ? `교재 「${b.title}」${b.units && b.units[bu.unit] ? ' ' + b.units[bu.unit].title : ''}` : '교재';
      } else {
        let set = null; try { set = await getSet(u, id); } catch (e) {}
        if (!set) continue;
        const d = lessonDateOfSet(set);
        label = d ? `${md(d)} 수업 피드백` : '수업 피드백';
      }
      day.keys[dkey] = 1;
      found.push({ username: u, kind, label, spoke: Math.max(0, ((x && x.spoke) || 0) - 0), at: new Date().toISOString() });
    }
    // 🎬 영상 · 🎥 수업영상 (오늘 진도가 바뀌었는지)
    const { blobs } = await ps.list({ prefix: `${u}/` });
    for (const b of blobs) {
      const id = b.key.slice(u.length + 1);
      const p = await ps.get(b.key, { type: 'json' }).catch(() => null);
      const t = p && (p.updatedAt || (p.last && p.last.at));
      if (!t || t === mine.v[id]) continue;
      mine.v[id] = t;
      if (first) continue;
      if (new Date(Date.parse(t) + 9 * 3600 * 1000).toISOString().slice(0, 10) !== today) continue;
      const kind = rec.has(id) ? 'lvideo' : 'video';
      const dkey = `${u}|${kind}|${id}`;
      if (day.keys[dkey]) continue;
      day.keys[dkey] = 1;
      const title = titleOf.get(id) || '';
      found.push({ username: u, kind, label: `${kind === 'lvideo' ? '수업영상' : '영상'}${title ? ' 「' + title.slice(0, 30) + '」' : ''}`, at: new Date().toISOString() });
    }
  }
  await s.setJSON('act-state', next);
  await s.setJSON('act-day', day);
  return found;
}

export async function notifyDone() {
  const st = await getSettings();
  const found = await findNewActivity(); // 알림을 꺼 둬도 기준은 계속 따라가요(켤 때 예전 것이 한꺼번에 오지 않게)
  const phones = await getPhones();
  const pc = await pushCounts().catch(() => ({ students: {}, parents: {}, admin: 0 }));
  // 원장님: 번호가 있거나, 관리자 화면에서 원장님 기기 알림을 켰으면 · 학부모: 번호(+관리자 설정)가 있거나 학부모가 직접 알림을 켰으면
  const ownerOn = !!(st.notify.on && (st.notify.phone || pc.admin));
  const parentWay = u => { const p = phones[u] || {}; const ph = st.notify.parents !== false && p.parent && p.parent !== st.notify.phone ? p.parent : ''; return (ph || pc.parents[u]) ? { phone: ph } : null; };
  const parentsOn = Object.keys(pc.parents).length > 0 || (st.notify.parents !== false && Object.values(phones).some(p => p && p.parent));
  if (!ownerOn && !parentsOn) return { sent: 0, found: found.length };
  const s = store();
  const queue = ((await s.get('done-queue', { type: 'json' })) || []).concat(found).slice(-80);
  const hour = kstNow().getUTCHours();
  if (!queue.length || hour < NOTIFY_FROM || hour >= NOTIFY_TO) { await s.setJSON('done-queue', queue); return { sent: 0, queued: queue.length }; }
  const md = d => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
  // 학생별로 묶어요: 김철수 — 11/27 수업 피드백(따라 말하기 5번) · 교재 「…」 · 수업영상 「…」
  const byUser = new Map();
  for (const q of queue) {
    const kind = q.kind || 'feedback';
    const label = q.label || (q.date ? `${md(q.date)} 수업 피드백` : '수업 피드백');
    const item = label + (kind === 'feedback' && q.spoke ? `(따라 말하기 ${q.spoke}번)` : '');
    if (!byUser.has(q.username)) byUser.set(q.username, []);
    byUser.get(q.username).push({ kind, item });
  }
  const lines = [];
  for (const [u, list] of byUser) {
    let name = ''; try { name = await memberDisplayName(u); } catch (e) {}
    list.sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
    // 이름(아이디)로 보여줘요 — 이름이 같은 학생도 구별되게 (운영자 지시 2026-12-01)
    lines.push({ username: u, name: name && name !== u ? `${name}(${u})` : u, what: [...new Set(list.map(x => x.item))].join(' · ') });
  }
  // 사람이 보낸 것처럼 부드러운 말투로, 표현은 다양하게(운영자 지시 2026-11-28)
  const seed = Date.now();
  const out = [];
  // 👩‍🏫 원장님: 모든 학생을 한 통으로
  if (ownerOn) out.push({ who: 'admin', username: '', phone: st.notify.phone || '', text: (lines.length === 1
    ? `[버클리] ${pick(PHRASES.actOne, seed)(lines[0].name)} ${lines[0].what}`
    : `[버클리] ${pick(PHRASES.actMany, seed)} ${lines.map(x => `${x.name}: ${x.what}`).join(' / ')}`).slice(0, 900) });
  // 👪 학부모(선택): 자기 아이 것만 (운영자 지시 2026-11-28)
  if (parentsOn) for (const x of lines) {
    const w = parentWay(x.username);
    if (w) out.push({ who: 'p', username: x.username, phone: w.phone, text: `[버클리] ${pick(PHRASES.parentOne, seed + x.username)(x.name)} ${x.what}`.slice(0, 900) });
  }
  if (!out.length) { await s.setJSON('done-queue', []); return { sent: 0 }; }
  try {
    const r = await sendMany(out, 'done');
    await s.setJSON('done-queue', []);
    return { sent: queue.length, messages: r.ok };
  } catch (e) { await s.setJSON('done-queue', queue); throw e; }
}
