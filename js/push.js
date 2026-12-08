/* 🔔 학생 화면 — 「공부 알림 받기 (무료)」 칸 · 📬 받은 알림 (운영자 지시 2026-12-04)
 *  - 문자 대신 무료 휴대폰 웹 알림으로 공부 안내 · 공부 다 함 알림을 받아요.
 *  - 「🧑‍🎓 학생이 받기」 · 「👪 학부모님이 받기」 → 알림 허용 → 이 기기를 /api/member-push에 저장.
 *  - 아이폰·아이패드는 Safari → 공유(□↑) → 홈 화면에 추가 → 홈 화면 아이콘으로 열어야 켤 수 있어요(iOS 16.4 이상).
 *  - 학생 홈(글상자 아래)에만 보여요. 공부 화면(?view=…)에서는 숨겨요.
 *  - 👋 그날 처음 들어오면 원장님께 알림(서버가 학생마다 하루 한 번만 보내요, 운영자 지시 2026-12-08).
 *  - 「📬 받은 알림」: 알림을 누르면 내용이 사라지니까 여기서 다시 봐요(안 본 알림은 🆕, 본 때는 이 기기에 기억).
 */
(function () {
  const TOKEN_KEY = 'shadowing_member_token', SEEN_KEY = 'push_inbox_seen';
  const API = '/api/member-push';
  const ls = { get(k) { try { return localStorage.getItem(k) || ''; } catch (e) { return ''; } }, set(k, v) { try { localStorage.setItem(k, v); } catch (e) {} } };
  const token = () => ls.get(TOKEN_KEY);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const ua = navigator.userAgent || '';
  const isIOS = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  const standalone = () => !!(navigator.standalone || (window.matchMedia && matchMedia('(display-mode: standalone)').matches));
  const inApp = /KAKAOTALK|NAVER\(inapp|Instagram|FBAN|FBAV|Line\/|DaumApps|everytimeApp/i.test(ua);
  const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const DAYS = ['일', '월', '화', '수', '목', '금', '토'];
  const when = iso => { const d = new Date(iso); if (isNaN(d)) return ''; return `${d.getMonth() + 1}/${d.getDate()} (${DAYS[d.getDay()]}) ${d.toLocaleTimeString('ko-KR', { hour: 'numeric', minute: '2-digit' })}`; };
  const onStudyScreen = () => /[?&]view=/.test(location.search);
  let reg = null, info = null, box = null, msg = '';

  async function api(method, body) {
    const r = await fetch(API, { method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() }, body: body ? JSON.stringify(body) : undefined });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.message || ('서버 오류 ' + r.status));
    return d;
  }
  async function getReg() {
    if (reg) return reg;
    reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    await navigator.serviceWorker.ready;
    return reg;
  }
  async function currentSub() { try { return await (await getReg()).pushManager.getSubscription(); } catch (e) { return null; } }
  function b64ToBytes(s) { const pad = '='.repeat((4 - (s.length % 4)) % 4); const raw = atob((s + pad).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(raw, c => c.charCodeAt(0)); }

  function ensureBox() {
    if (box && box.isConnected) return box;
    const anchor = document.getElementById('hubSticky');
    if (!anchor) return null;
    box = document.createElement('div');
    box.id = 'pushBox';
    box.style.cssText = 'margin:12px 0 4px;';
    anchor.insertAdjacentElement('afterend', box);
    return box;
  }
  const btn = (id, text, primary) => `<button type="button" id="${id}" style="font:inherit;font-weight:800;font-size:.92rem;padding:9px 14px;border-radius:10px;cursor:pointer;margin:8px 6px 0 0;${primary ? 'background:#E65100;color:#fff;border:2px solid #E65100;' : 'background:#fff;color:#BF360C;border:2px solid #FFB74D;'}">${text}</button>`;
  const on = (id, fn) => { const el = document.getElementById(id); if (el) el.onclick = fn; };

  function inboxHTML() {
    const all = [].concat(((info && info.inbox.s) || []).map(x => Object.assign({ w: 's' }, x)), ((info && info.inbox.p) || []).map(x => Object.assign({ w: 'p' }, x))).sort((a, b) => (a.at < b.at ? 1 : -1));
    if (!all.length) return '';
    const seen = ls.get(SEEN_KEY);
    const fresh = all.filter(x => x.at > seen).length;
    return `<details id="pushInbox" style="margin-top:10px;background:#fff;border:1px solid #FFCC80;border-radius:10px;padding:6px 10px;">
      <summary style="cursor:pointer;font-weight:800;">📬 받은 알림 ${all.length}개${fresh ? ` <span style="background:#FFE0B2;color:#E65100;border-radius:6px;padding:0 6px;">새 알림 ${fresh}</span>` : ''}</summary>
      ${all.map(x => `<div style="border-top:1px dashed #FFE0B2;padding:6px 0;font-size:.88rem;"><div style="color:#8D6E63;font-size:.78rem;">${x.at > seen ? '🆕 ' : ''}${esc(when(x.at))}${x.w === 'p' ? ' · <b style="color:#303F9F;">👪 학부모님께</b>' : ''}</div><div>${esc(x.text)}</div></div>`).join('')}
    </details>`;
  }

  async function render() {
    const el = ensureBox(); if (!el) return;
    if (!token() || onStudyScreen()) { el.innerHTML = ''; return; }
    const head = '<b style="font-size:1.02rem;">🔔 공부 알림 받기 <span style="color:#2E7D32;">(무료)</span></b><br><span style="color:#5D4037;font-size:.88rem;">공부 안내와 「공부 다 했어요」 소식을 문자 대신 휴대폰 알림으로 받아요.</span>';
    let body = '';
    if (inApp) {
      body = `<br>⚠️ 카카오톡·네이버 앱 안의 화면에서는 알림을 켤 수 없어요. 오른쪽 위 ⋮ 또는 공유 → 「다른 브라우저로 열기」(${isIOS ? '사파리' : '크롬'})로 열어 주세요.`;
    } else if (isIOS && !standalone()) {
      body = `<br>📱 <b>아이폰·아이패드는 이렇게 켜요</b> (처음 한 번, iOS 16.4 이상)<br>① 사파리 아래쪽 <b>공유 버튼(□↑)</b> → ② <b>「홈 화면에 추가」</b> → ③ 홈 화면의 <b>버클리 쉐도잉</b> 아이콘으로 열고 로그인 → ④ 여기서 「알림 받기」를 누르고 「허용」`;
    } else if (!supported) {
      body = '<br>이 브라우저는 알림을 지원하지 않아요. 휴대폰 크롬(안드로이드)이나 사파리(아이폰, 홈 화면에 추가)로 열어 주세요.';
    } else if (Notification.permission === 'denied') {
      body = `<br>🔕 이 기기에서 알림이 <b>차단</b>되어 있어요. ${isIOS ? '설정 → 알림 → 버클리 쉐도잉 → 「알림 허용」을 켜 주세요.' : '브라우저 설정 → 사이트 설정 → 알림에서 이 사이트를 「허용」으로 바꾼 뒤 새로고침해 주세요.'}`;
    } else {
      const sub = Notification.permission === 'granted' ? await currentSub() : null;
      const who = sub && info ? (info.endpoints.s.includes(sub.endpoint) ? 's' : info.endpoints.p.includes(sub.endpoint) ? 'p' : '') : '';
      if (who) {
        body = `<br>✅ <b>이 기기에서 ${who === 'p' ? '👪 학부모님' : '🧑‍🎓 학생'} 알림을 받고 있어요.</b>${msg ? ` <span style="color:#2E7D32;font-weight:800;">${esc(msg)}</span>` : ''}<br>${btn('pushTest', '🧪 시험 알림 보내기')}${btn('pushOff', '알림 끄기')}`;
      } else {
        body = `${msg ? `<br><span style="color:#C62828;font-weight:700;">${esc(msg)}</span>` : ''}<br>${btn('pushOnS', '🧑‍🎓 학생이 받기', true)}${btn('pushOnP', '👪 학부모님이 받기', true)}`;
      }
    }
    el.innerHTML = `<div style="background:#FFF3E0;border:2px solid #E65100;border-radius:14px;padding:12px 14px;line-height:1.6;color:#3E2723;">${head}${body}${inboxHTML()}</div>`;
    on('pushOnS', () => turnOn('s')); on('pushOnP', () => turnOn('p'));
    on('pushOff', turnOff); on('pushTest', test);
    const det = document.getElementById('pushInbox');
    if (det) det.addEventListener('toggle', () => { if (det.open) { const all = [].concat((info.inbox.s || []), (info.inbox.p || [])).map(x => x.at).sort(); if (all.length) ls.set(SEEN_KEY, all[all.length - 1]); } });
  }

  async function load() {
    if (!token()) { info = null; return render(); }
    try { info = await api('GET'); } catch (e) { info = { inbox: { s: [], p: [] }, endpoints: { s: [], p: [] } }; }
    render();
  }
  async function turnOn(who) {
    const b = document.getElementById(who === 'p' ? 'pushOnP' : 'pushOnS'); if (b) { b.disabled = true; b.textContent = '켜는 중…'; }
    try {
      const perm = await Notification.requestPermission(); // 버튼을 누른 순간에 물어봐야 해요
      if (perm !== 'granted') { msg = perm === 'denied' ? '' : '「허용」을 눌러야 알림을 받을 수 있어요.'; return load(); }
      const r = await getReg();
      let sub = await r.pushManager.getSubscription();
      if (!sub) sub = await r.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(info.publicKey) });
      await api('POST', { action: 'subscribe', who, subscription: sub.toJSON() });
      msg = '켜졌어요! 🎉';
    } catch (e) { msg = '알림을 켜지 못했어요: ' + (e && e.message ? e.message : e); }
    load();
  }
  async function turnOff() {
    try { const sub = await currentSub(); if (sub) { await api('POST', { action: 'unsubscribe', endpoint: sub.endpoint }).catch(() => {}); await sub.unsubscribe(); } } catch (e) {}
    msg = ''; load();
  }
  async function test() {
    const sub = await currentSub();
    const who = sub && info.endpoints.p.includes(sub.endpoint) ? 'p' : 's';
    try { const r = await api('POST', { action: 'test', who }); msg = r.ok ? '시험 알림을 보냈어요. 곧 휴대폰에 떠요!' : '시험 알림이 가지 않았어요. 알림을 껐다가 다시 켜 주세요.'; } catch (e) { msg = '시험 알림을 보내지 못했어요.'; }
    render();
  }

  // 로그인 · 로그아웃은 화면을 새로 고치지 않고 바뀌어서, 토큰이 바뀌면 다시 불러와요
  // 처음 화면 ↔ 공부 화면도 새로 고치지 않고 바뀌어서(?view=…), 주소가 바뀌면 다시 그려요
  let last = null, lastSearch = location.search;
  function tick() {
    const t = token();
    if (t !== last) { last = t; msg = ''; lastSearch = location.search; hello(t); return load(); }
    if (location.search !== lastSearch) { lastSearch = location.search; render(); }
  }
  // 👋 학생 접속 알림: 이 기기에서 오늘 이미 알렸으면 다시 묻지 않아요(서버도 하루 한 번만)
  function hello(t) {
    if (!t) return;
    const k = new Date().toDateString() + '|' + t.slice(-12);
    if (ls.get('visit_hello') === k) return;
    fetch(API, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + t }, body: JSON.stringify({ action: 'hello' }) })
      .then(r => { if (r.ok) ls.set('visit_hello', k); }).catch(() => {});
  }
  window.addEventListener('pageshow', () => { const t = token(); if (t) hello(t); });
  window.addEventListener('popstate', () => setTimeout(tick, 50));
  function start() {
    if (supported && !inApp) getReg().catch(() => {});
    tick(); setInterval(tick, 1500);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
