/* ==========================================================================
   shadowing-engine.js
   shadowing.html 안에 있던 "듣기(TTS) / 따라 말하기(STT) / 번역 / 문법 설명 /
   비슷한 표현 생성" 로직을 그대로 옮겨서, admin.html / member.html 에서도
   재사용할 수 있게 만든 공용 엔진입니다. (shadowing.html 자체는 손대지 않았어요.)

   사용법: <script src="js/shadowing-engine.js"></script> 를 넣으면
   전역 변수 window.ShadowingEngine 에 아래 함수/값들이 들어있습니다.
     - escapeHTML(s)
     - loadTranslationInto(krSpanEl, text)
     - buildShadowingControls(targetText)  → 듣기/따라 말하기 UI DOM 반환
     - explainDifference(x, o)             → 문법 해설 텍스트
     - buildVariantBlock(sentenceText)     → "비슷한 표현 4개" DOM (또는 null)
     - parseFeedbackBlock(text, pairMode)  → { newSentences, newWords }
     - parseWordsBlock(text)               → string[]
     - hasTTS, hasSTT
========================================================================== */
(function (global) {
  'use strict';

  function escapeHTML(s) { return s.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c])); }

  /* ===================== 번역 ===================== */
  const translationCache = new Map();

  async function translateOnceGoogle(text, target, source, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${source}&tl=${target}&dt=t&q=${encodeURIComponent(text)}`;
      const resp = await fetch(url, { signal: controller.signal });
      if (!resp.ok) throw new Error('google translate HTTP ' + resp.status);
      const data = await resp.json();
      const translated = Array.isArray(data) && Array.isArray(data[0])
        ? data[0].map(seg => (Array.isArray(seg) ? seg[0] : '')).join('')
        : '';
      if (!translated) throw new Error('empty google translation');
      return translated;
    } finally {
      clearTimeout(timer);
    }
  }

  // 🇰🇷 우리 서버 번역(/api/translate) — 화면에 한꺼번에 뜨는 문장들을 모아 30개씩 보내요 (운영자 지시 2026-12-24).
  //   예전 예비 번역(MyMemory)은 엉뚱한 뜻("I got it." → "네.")이 나와서 뺐어요. 서버가 안 되면 구글 번역, 그것도 안 되면 '다시 시도'.
  const KO_ENDPOINT = '/api/translate';
  let __koQueue = [], __koTimer = null, __koOffUntil = 0;
  function __koToken() { try { return localStorage.getItem('shadowing_member_token') || localStorage.getItem('shadowing_admin_token') || ''; } catch (e) { return ''; } }
  async function __koFlush() {
    clearTimeout(__koTimer); __koTimer = null;
    const batch = __koQueue.splice(0, 30);
    if (__koQueue.length) __koTimer = setTimeout(__koFlush, 0);
    if (!batch.length) return;
    let ko = [];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 28000);
    try {
      const r = await fetch(KO_ENDPOINT, { method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + __koToken() }, body: JSON.stringify({ sentences: batch.map(x => x.text) }) });
      if (!r.ok) throw new Error('translate HTTP ' + r.status);
      ko = (await r.json()).ko || [];
    } catch (e) { __koOffUntil = Date.now() + 60000; } // 1분 동안은 서버에 다시 묻지 않고 구글로
    finally { clearTimeout(timer); }
    batch.forEach((x, i) => x.done(ko[i] || ''));
  }
  function translateOnServer(text) {
    if (!__koToken() || Date.now() < __koOffUntil) return Promise.resolve('');
    return new Promise(done => {
      __koQueue.push({ text, done });
      if (!__koTimer) __koTimer = setTimeout(__koFlush, 60);
    });
  }

  async function translateOnce(text, target, source, timeoutMs) {
    if (target === 'ko' && source === 'en') {
      const ko = await translateOnServer(text);
      if (ko) return ko;
    }
    return await translateOnceGoogle(text, target, source, timeoutMs);
  }

  async function translateText(text, target = 'ko', source = 'en', retries = 2) {
    if (!text || !text.trim()) return '';
    const key = `${source}|${target}|${text}`;
    if (translationCache.has(key)) return translationCache.get(key);
    let lastErr = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const translated = await translateOnce(text, target, source, 6000);
        translationCache.set(key, translated);
        return translated;
      } catch (err) {
        lastErr = err;
        if (attempt < retries) await new Promise(r => setTimeout(r, 600 * (attempt + 1)));
      }
    }
    console.warn('translation failed after retries:', lastErr);
    return null;
  }

  function loadTranslationInto(krSpan, text) {
    if (!krSpan) return;
    krSpan.textContent = '번역 중...';
    translateText(text).then(tr => {
      if (!krSpan.isConnected) return;
      if (tr) {
        krSpan.textContent = tr;
        krSpan.classList.remove('kr-text-retry');
        krSpan.onclick = null;
      } else {
        krSpan.textContent = '번역 실패 (인터넷 연결을 확인하고 클릭하면 다시 시도해요) 🔄';
        krSpan.classList.add('kr-text-retry');
        krSpan.onclick = () => loadTranslationInto(krSpan, text);
      }
    });
  }

  /* ===================== TTS/STT 지원 여부 ===================== */
  const hasTTS = true; // 기기 음성 엔진이 없어도 인터넷 음성(/api/tts)으로 들을 수 있어서 항상 true
  const SpeechRecognitionCtor = window.SpeechRecognition || window.webkitSpeechRecognition;
  // 브라우저 내장 음성 인식(SpeechRecognition)은 Google 음성 서버를 쓰는 '진짜 Chrome'에서만 안정적이에요.
  // Edge·웨일·Brave·삼성 인터넷·Opera는 같은 기능이 있어도 Google 서버를 못 써서 오류(network 등)가 나고,
  // Safari는 Siri 설정에 따라 자주 실패하며, Firefox는 기능 자체가 없어요.
  // → Chrome이 아니면 사이트가 직접 녹음해서 서버(/api/stt)에서 받아쓰는 방식을 씁니다.
  function isGoogleChrome() {
    const ua = navigator.userAgent || '';
    if (/Edg\/|EdgA\/|EdgiOS|OPR\/|Opera|SamsungBrowser|Whale|YaBrowser|Vivaldi|CriOS|FxiOS|Firefox|NAVER|KAKAOTALK|Instagram|FBAN|FBAV|Line\//i.test(ua)) return false;
    const brands = navigator.userAgentData && navigator.userAgentData.brands;
    if (brands && brands.length) return brands.some(b => b.brand === 'Google Chrome');
    return /Chrome\/\d+/.test(ua) && navigator.vendor === 'Google Inc.' && !(navigator.brave);
  }
  const isChrome = isGoogleChrome();
  const canBrowserSTT = !!SpeechRecognitionCtor && isChrome;
  const canServerSTT = !!(window.MediaRecorder && navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  const hasSTT = canBrowserSTT || canServerSTT || !!SpeechRecognitionCtor;
  const isMobileDevice = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)
    || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1) // iPadOS
    // 안드로이드 태블릿 Chrome은 기본으로 '데스크톱 사이트' 모드라서 자신을 Linux PC라고 소개해요.
    // 터치 화면이면서 마우스·트랙패드(정밀 포인터)가 없으면 태블릿으로 봅니다.
    || (navigator.maxTouchPoints > 0 && /Linux|X11|CrOS/.test(navigator.userAgent)
        && !(window.matchMedia && window.matchMedia('(any-pointer: fine)').matches))
    || !!(navigator.userAgentData && navigator.userAgentData.platform === 'Android');

  // ── 듣기(원어민 음성) 재생 모듈 ──
  // 1순위: 기기 자체 음성 엔진(speechSynthesis). PC나 영어 음성이 설치된 기기는 이걸 그대로 씁니다.
  // 2순위: 기기에 영어 음성이 없거나 재생이 실패하면 → 사이트 서버(/api/tts)에서 받은 mp3로 대신 재생합니다.
  // 주소 끝에 ?voice=online 을 붙이면 PC에서도 인터넷 음성으로 강제 재생해서 테스트할 수 있어요.
  // iPad는 자신을 "Macintosh"로 표시해서 터치 지원 여부로 추가 판별합니다(isMobileDevice 참고).
  const TTS_AUDIO_ENDPOINT = '/api/tts';
  // 인터넷 음성(구글 목소리)은 기기 음성보다 원래 느리게 말해서, 같은 '빠르게'라도 느리게 들려요 → 1.2배 더 빠르게 보정
  const ONLINE_VOICE_SPEED_BOOST = 1.2;
  const __ttsKeepAlive = []; // 일부 브라우저가 재생 중인 발화 객체를 지워 onend가 안 오는 버그 방지
  // 태블릿·휴대폰(터치 화면)은 항상 인터넷 음성(mp3)으로 재생합니다. 태블릿 음성 엔진은 첫 재생 때 앞 단어(예: I)를
  // 잘라먹는 문제가 있었어요. PC는 기기 음성 엔진을 그대로 씁니다.
  // (주소 끝 ?voice=online → 인터넷 음성 강제, ?voice=device → 기기 음성 엔진 강제)
  let __voiceMode = /[?&]voice=online\b/.test(location.search) ? 'audio'
    : /[?&]voice=device\b/.test(location.search) ? null
    : (isMobileDevice || (navigator.maxTouchPoints || 0) > 0) ? 'audio'
    : null; // 'tts' | 'audio' | null(아직 모름)
  let __voiceGen = 0;
  let __lastTtsEnd = 0;     // 마지막으로 원어민 음성이 끝난 시각(첫 단어 잘림 방지용)          // stopVoice()가 불릴 때마다 증가 → 진행 중이던 재생이 "중단됨"을 알 수 있게
  // 지금 재생 중인 카드의 '멈춤' 함수(다른 카드를 누르면 앞 카드를 완전히 멈춰 소리 겹침 방지)
  let __activeShadowStop = null;
  let __activePracticeWrap = null; // 지금 연습 중인 문장 카드 (공부 시간을 피드백/교재로 나눠 재는 데 사용)
  const ENGINE_VERSION = '2026-12-24a'; // 배포할 때마다 바꿔서, 기기마다 최신 코드인지 화면 맨 아래에서 확인할 수 있게 합니다.
  // 화면 진단 표시(주소 끝 ?debug=1): 띵동·음성이 실제로 재생됐는지/막혔는지 오른쪽 아래에 보여줍니다.
  const __DEBUG_ON = /[?&]debug=1\b/.test(location.search);
  function __dbg(msg) {
    if (!__DEBUG_ON) return;
    try {
      let box = document.getElementById('__dbgBox');
      if (!box) {
        box = document.createElement('div');
        box.id = '__dbgBox';
        box.style.cssText = 'position:fixed;right:8px;bottom:8px;z-index:99999;max-width:min(360px,90vw);max-height:40vh;overflow:auto;background:rgba(27,42,78,.92);color:#fff;font:12px/1.5 monospace;padding:8px 10px;border-radius:8px;white-space:pre-wrap;';
        document.body.appendChild(box);
      }
      const t = new Date().toTimeString().slice(0, 8);
      box.textContent += `${t} ${msg}\n`;
      box.scrollTop = box.scrollHeight;
    } catch (e) {}
  }
  // 음성 엔진 깨우기용 문장. 예전엔 'Okay.'였는데 일부 기기(안드로이드 등)는 볼륨 설정을 무시해서
  // "okay"가 작게 들렸어요. 쉼표는 소리 없는 짧은 쉼으로 읽혀서 엔진만 깨우고 단어는 들리지 않아요.
  const WARMUP_TEXT = ',';
  // 페이지에서 처음 화면을 터치(또는 클릭)하는 순간, 거의 안 들리는 짧은 음성으로 태블릿 음성 엔진을 미리 깨워 둡니다.
  // (태블릿은 엔진이 처음 켜질 때 첫 단어가 잘리는 경우가 있어서, 버튼을 누르기 전에 준비시켜 두는 거예요)
  (function prewarmTTSOnFirstTouch() {
    if (!('speechSynthesis' in window)) return;
    const once = () => {
      document.removeEventListener('pointerdown', once, true);
      document.removeEventListener('touchstart', once, true);
      try {
        const synth = window.speechSynthesis;
        if (synth.speaking || synth.pending) return;
        const u = new SpeechSynthesisUtterance(WARMUP_TEXT);
        u.lang = 'en-US'; u.volume = 0.01; u.rate = 1.5;
        const v = pickEnglishVoice(); if (v) u.voice = v;
        __ttsKeepAlive.push(u);
        u.onend = u.onerror = () => { const k = __ttsKeepAlive.indexOf(u); if (k >= 0) __ttsKeepAlive.splice(k, 1); };
        synth.speak(u);
      } catch (e) {}
    };
    document.addEventListener('pointerdown', once, true);
    document.addEventListener('touchstart', once, true);
  })();
  let __voiceAudio = null;     // 인터넷 음성용 오디오 요소(하나를 계속 재사용해야 태블릿에서 재생 허용이 유지돼요)
  let __audioFinish = null;
  let __silentWavUrl = null;

  function __isEnglishVoice(v) { return /^en([-_]|$)/i.test(v.lang || ''); }
  function pickEnglishVoice() {
    if (!('speechSynthesis' in window)) return null;
    const all = window.speechSynthesis.getVoices() || [];
    // Mac(Safari)에는 영어 목록 맨 앞에 "Albert", "Bubbles" 같은 장난감·로봇 목소리가 있어서 빼고 고릅니다.
    const NOVELTY = /^(Albert|Bad News|Bahh|Bells|Boing|Bubbles|Cellos|Good News|Jester|Organ|Superstar|Trinoids|Whisper|Wobble|Zarvox|Fred|Junior|Kathy|Ralph|Grandma|Grandpa|Eddy|Flo|Reed|Rocko|Sandy|Shelley)\b/i;
    const voices = all.filter(v => !NOVELTY.test(v.name || ''));
    const lang = v => (v.lang || '').replace('_', '-').toLowerCase(); // 일부 Safari는 en_US 형식
    // 원래 사이트와 같은 기준: 첫 번째 미국 영어(en-US) 음성 → 없으면 아무 영어 음성
    return voices.find(v => lang(v) === 'en-us') || voices.find(v => lang(v).startsWith('en')) || null;
  }
  function __waitVoices(ms) {
    return new Promise(resolve => {
      const synth = window.speechSynthesis;
      const now = synth.getVoices() || [];
      if (now.length) return resolve(now);
      const t = setTimeout(() => resolve(synth.getVoices() || []), ms);
      try { synth.addEventListener('voiceschanged', () => { clearTimeout(t); resolve(synth.getVoices() || []); }, { once: true }); } catch (e) {}
    });
  }
  function __getVoiceAudio() {
    if (!__voiceAudio) { __voiceAudio = new Audio(); __voiceAudio.preload = 'auto'; }
    return __voiceAudio;
  }
  function __silentWav() {
    if (__silentWavUrl) return __silentWavUrl;
    const n = 400, bytes = new Uint8Array(44 + n), dv = new DataView(bytes.buffer);
    const str = (o, s) => { for (let i = 0; i < s.length; i++) bytes[o + i] = s.charCodeAt(i); };
    str(0, 'RIFF'); dv.setUint32(4, 36 + n, true); str(8, 'WAVE'); str(12, 'fmt ');
    dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
    dv.setUint32(24, 8000, true); dv.setUint32(28, 8000, true); dv.setUint16(32, 1, true); dv.setUint16(34, 8, true);
    str(36, 'data'); dv.setUint32(40, n, true); bytes.fill(128, 44);
    let bin = ''; bytes.forEach(b => bin += String.fromCharCode(b));
    return (__silentWavUrl = 'data:audio/wav;base64,' + btoa(bin));
  }

  // 버튼을 누른 "그 순간"(어떤 await보다도 먼저) 호출해야 합니다. 태블릿 브라우저는 사용자가 직접 누른
  // 동작 안에서 한 번 소리를 낸 적이 있어야 이후 자동 재생을 허용하기 때문에, 두 재생 방식을 모두 미리 깨워 둡니다.
  function unlockVoice() {
    // 기기에 영어 음성이 이미 준비되어 있으면 바로 기기 음성으로 확정하고, 인터넷 음성용 오디오는 건드리지 않습니다.
    if (!__voiceMode && 'speechSynthesis' in window && (window.speechSynthesis.getVoices() || []).some(__isEnglishVoice)) {
      __voiceMode = 'tts';
    }
    if ('speechSynthesis' in window && __voiceMode !== 'audio') {
      try {
        const synth = window.speechSynthesis;
        if (synth.paused) synth.resume();
        const u = new SpeechSynthesisUtterance(' ');
        u.lang = 'en-US';
        u.volume = 0;
        synth.speak(u);
      } catch (e) {}
    }
    // 기기 음성(PC·맥)을 쓸 때도 띵동은 오디오 재생기로 나오므로, 버튼을 누른 이 순간에 재생기도 깨워 둡니다.
    // (맥 Safari 등은 버튼으로 시작한 적 없는 재생기의 소리를 막아서, 예전엔 띵동이 안 날 수 있었어요)
    try {
      const a = __getVoiceAudio();
      if (a.paused) {
        a.src = __silentWav();
        const p = a.play();
        if (p && p.catch) p.catch(() => {});
      }
    } catch (e) {}
  }

  // USB·블루투스 이어폰은 소리가 없으면 절전 상태가 되고, 다시 깨어나는 0.5~1초 동안의 소리를 버려서
  // 첫 단어(예: I)가 잘려요. 연습하는 동안(터치 기기) 들리지 않는 무음을 계속 흘려 이어폰을 깨어 있게 합니다.
  // USB·블루투스 이어폰은 완전한 무음으로는 깨어나지 않고, 아주 작은 '실제 소리'가 있어야 깨어나요.
  // 기기 음성 엔진으로 거의 안 들리는(볼륨 0.01) 짧은 음성을 내서 이어폰을 깨웁니다(터치 기기만).
  // 깨우기 소리가 '실제로 나기 시작한 순간'(또는 최대 2.5초 뒤)에 끝나는 Promise를 돌려줍니다.
  // 태블릿 음성 엔진은 처음 켜지는 데 1~2초 걸려서, 기다리지 않으면 깨우기 전에 원어민 음성의 첫 단어가 지나가 버려요.
  function wakeOutputViaTTS() {
    if (!(isMobileDevice || (navigator.maxTouchPoints || 0) > 0)) return Promise.resolve();
    if (!('speechSynthesis' in window) || __voiceMode !== 'audio') return Promise.resolve(); // 인터넷 음성으로 재생할 때만
    return new Promise(resolve => {
      let done = false;
      const fin = () => { if (!done) { done = true; clearTimeout(timer); resolve(); } };
      const timer = setTimeout(fin, 1200); // 예전 2.5초 → 1.2초(소리 없는 깨우기는 시작 신호가 안 오는 기기가 있어 너무 오래 기다렸어요)
      try {
        const u = new SpeechSynthesisUtterance(WARMUP_TEXT);
        u.lang = 'en-US'; u.volume = 0.01; u.rate = 1.5;
        const v = pickEnglishVoice(); if (v) u.voice = v;
        __ttsKeepAlive.push(u);
        u.onstart = fin;
        u.onend = u.onerror = () => { const k = __ttsKeepAlive.indexOf(u); if (k >= 0) __ttsKeepAlive.splice(k, 1); fin(); };
        window.speechSynthesis.speak(u);
      } catch (e) { fin(); }
    });
  }
  let __keepAwakeAudio = null;
  function startOutputKeepAlive() {
    if (!(isMobileDevice || (navigator.maxTouchPoints || 0) > 0)) return;
    try {
      if (!__keepAwakeAudio) { __keepAwakeAudio = new Audio(__silentWav()); __keepAwakeAudio.loop = true; }
      const p = __keepAwakeAudio.play();
      if (p && p.catch) p.catch(() => {});
    } catch (e) {}
  }
  function stopOutputKeepAlive() {
    try { if (__keepAwakeAudio) __keepAwakeAudio.pause(); } catch (e) {}
  }

  function stopVoice() {
    __voiceGen++;
    if ('speechSynthesis' in window) {
      const synth = window.speechSynthesis;
      if (synth.speaking || synth.pending) synth.cancel();
    }
    if (__voiceAudio) { try { __voiceAudio.pause(); } catch (e) {} }
    if (__audioFinish) __audioFinish(false);
  }

  // 기기 음성 엔진으로 재생. 정상 재생(또는 사용자가 중단)이면 true, 엔진이 실제로 소리를 못 내면 false.
  function __speakViaSynth(text, rate) {
    return new Promise(resolve => {
      const synth = window.speechSynthesis;
      const utter = new SpeechSynthesisUtterance(text);
      utter.lang = 'en-US';
      utter.rate = rate;
      utter.volume = 1;
      const enVoice = pickEnglishVoice();
      if (enVoice) utter.voice = enVoice;
      __ttsKeepAlive.push(utter);
      let done = false, started = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        clearInterval(poll);
        const idx = __ttsKeepAlive.indexOf(utter);
        if (idx >= 0) __ttsKeepAlive.splice(idx, 1);
        __lastTtsEnd = Date.now();
        resolve(ok);
      };
      // 재생이 끝났는지는 onend 이벤트와 함께 synth.speaking 상태를 0.25초마다 직접 확인해서 판단합니다.
      // (예전처럼 문장 길이로 시간을 어림잡으면, 긴 문장·느린 속도에서 말이 끝나기 전에 마이크 단계로 넘어가 버려요.)
      // 5초가 지나도 재생이 시작되지 않으면 이 기기 음성 엔진이 작동하지 않는 것으로 보고 인터넷 음성으로 넘깁니다.
      const t0 = Date.now();
      const poll = setInterval(() => {
        if (synth.speaking) started = true;
        const elapsed = Date.now() - t0;
        if (!started && elapsed > 5000) { try { synth.cancel(); } catch (e) {} finish(false); return; }
        if (started && !synth.speaking && !synth.pending && elapsed > 600) { finish(true); return; }
        if (elapsed > 120000) finish(true);
      }, 250);
      utter.onstart = () => { started = true; };
      utter.onend = () => finish(true);
      utter.onerror = (e) => {
        const err = e && e.error;
        finish(err === 'interrupted' || err === 'canceled');
      };
      if (synth.paused) synth.resume();
      synth.speak(utter);
    });
  }

  function __splitForTTS(text, max) {
    const out = [];
    let rest = text.replace(/\s+/g, ' ').trim();
    while (rest.length > max) {
      let cut = -1;
      for (const re of [/[.!?;](?=\s)/g, /[,:](?=\s)/g, /\s/g]) {
        let m; re.lastIndex = 0;
        while ((m = re.exec(rest)) && m.index < max) cut = m.index + 1;
        if (cut > 0) break;
      }
      if (cut <= 0) cut = max;
      out.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest) out.push(rest);
    return out;
  }

  function __playAudioOnce(url, rate) {
    return new Promise(resolve => {
      const a = __getVoiceAudio();
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        clearTimeout(safety);
        clearInterval(rateTimer);
        a.onended = a.onerror = a.onloadedmetadata = a.onplaying = a.onratechange = null;
        if (__audioFinish === finish) __audioFinish = null;
        resolve(ok);
      };
      __audioFinish = finish;
      const safety = setTimeout(() => finish(false), 30000);
      a.onended = () => finish(true);
      a.onerror = () => finish(false);
      a.src = url;
      a.defaultPlaybackRate = rate;
      a.playbackRate = rate;
      // 태블릿 Chrome은 파일을 불러오면서 속도를 1배로 되돌리는 경우가 있어, 재생이 시작될 때 한 번 더 맞춥니다.
      const fixRate = () => { try { if (a.playbackRate !== rate) a.playbackRate = rate; } catch (e) {} };
      a.onloadedmetadata = fixRate;
      a.onplaying = fixRate;
      a.onratechange = fixRate; // 누가 속도를 바꾸면 바로 되돌림
      const rateTimer = setInterval(fixRate, 200); // 재생 중 0.2초마다 속도 확인(태블릿에서 1배로 돌아가는 경우 대비)
      try { a.preservesPitch = true; } catch (e) {}
      const p = a.play();
      if (p && p.catch) p.catch(() => finish(false));
    });
  }

  // ── 인터넷 음성 속도 조절(사이트가 직접 처리) ──
  // 태블릿 Chrome에 재생 속도(playbackRate)를 맡기면 빠른 속도에서 첫 소리(예: I)를 놓쳐요.
  // 그래서 음성 파일을 받아 사이트가 직접 '목소리 높이는 그대로, 길이만 짧게' 만든 뒤(WSOLA 방식), 1배속으로 재생합니다.
  // 소리 장치를 켜지 않는 계산 전용 도구(OfflineAudioContext)만 쓰므로 원어민 음성·마이크에 영향이 없어요.
  const __stretchCache = new Map(); // "속도|문장" → 만들어 둔 음성 주소(반복 재생 때 다시 만들지 않음)
  function __wsola(x, sr, rate) {
    const N = Math.max(256, Math.round(sr * 0.03) & ~1); // 30ms 구간
    const Hs = N / 2, Ha = Hs * rate, tol = Math.round(N / 4);
    const win = new Float32Array(N);
    for (let n = 0; n < N; n++) win[n] = 0.5 - 0.5 * Math.cos(2 * Math.PI * n / N);
    const outLen = Math.ceil(x.length / rate) + N;
    const y = new Float32Array(outLen), wsum = new Float32Array(outLen);
    let prev = 0, outPos = 0;
    for (let k = 0; ; k++) {
      const nominal = Math.round(k * Ha);
      if (nominal + N + tol >= x.length || outPos + N >= outLen) break;
      let best = nominal;
      if (k > 0) {
        const nat = prev + Hs;
        if (nat + N / 2 < x.length) {
          let bestC = -Infinity;
          for (let d = -tol; d <= tol; d += 2) {
            const p = nominal + d;
            if (p < 0 || p + N > x.length) continue;
            let c = 0;
            for (let n = 0; n < N / 2; n += 2) c += x[p + n] * x[nat + n];
            if (c > bestC) { bestC = c; best = p; }
          }
        }
      }
      for (let n = 0; n < N; n++) { y[outPos + n] += x[best + n] * win[n]; wsum[outPos + n] += win[n]; }
      prev = best; outPos += Hs;
    }
    const len = Math.min(outLen, outPos + N);
    const out = new Float32Array(len);
    for (let n = 0; n < len; n++) out[n] = wsum[n] > 1e-3 ? y[n] / wsum[n] : 0;
    return out;
  }
  function __wavBlob(samples, sr) {
    const bytes = new ArrayBuffer(44 + samples.length * 2), dv = new DataView(bytes);
    const str = (o, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
    str(0, 'RIFF'); dv.setUint32(4, 36 + samples.length * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
    dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
    dv.setUint32(24, sr, true); dv.setUint32(28, sr * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
    str(36, 'data'); dv.setUint32(40, samples.length * 2, true);
    for (let i = 0; i < samples.length; i++) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      dv.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    return new Blob([bytes], { type: 'audio/wav' });
  }
  // ── "띵동" 시작음 ──
  // 버튼을 누른 뒤 첫 원어민 음성 바로 앞에 "띵동"을 넣어 줍니다. 진짜 소리라서 USB·블루투스 이어폰도 확실히 깨워요.
  let __dingPending = false; // 재생 직전에 true → 그 원어민 음성 앞에 '띵동' 한 번(반복마다 다시 켬)
  function __dingSamples(sr) {
    const notes = [[659.25, 0.32], [523.25, 0.5]]; // 띵(미) → 동(도)
    const total = Math.round(sr * (notes[0][1] + notes[1][1]));
    const out = new Float32Array(total);
    let off = 0;
    for (const [f, d] of notes) {
      const n = Math.round(sr * d);
      for (let i = 0; i < n && off + i < total; i++) {
        const t = i / sr;
        const env = Math.min(1, t / 0.005) * Math.exp(-t * 4.5); // 종소리처럼 '띵' 하고 잦아듦
        out[off + i] = 0.3 * env * (Math.sin(2 * Math.PI * f * t) + 0.35 * Math.sin(4 * Math.PI * f * t) + 0.12 * Math.sin(6 * Math.PI * f * t));
      }
      off += n;
    }
    return out;
  }
  // ── "삐" 말할 차례 신호 ──
  // 원어민 음성이 끝나고 마이크가 켜지기 직전에 짧게 '삐' — "지금 말씀하세요!"와 함께 따라 말할 차례를 알려줘요.
  // (마이크를 켜기 '전에' 냅니다. 마이크가 켜진 뒤엔 태블릿이 통화 모드로 바뀌어 소리가 묻히고, 인식에도 섞일 수 있어요)
  function __beepSamples(sr) {
    const d = 0.18, n = Math.round(sr * d), out = new Float32Array(n), f = 1046.5; // 높은 도
    for (let i = 0; i < n; i++) {
      const t = i / sr;
      const env = Math.min(1, t / 0.006) * Math.min(1, (d - t) / 0.03); // 딱딱 끊기지 않게 부드럽게 켜고 끄기
      out[i] = 0.32 * env * Math.sin(2 * Math.PI * f * t);
    }
    return out;
  }
  let __beepUrl = null;
  function playBeep() {
    try {
      if (!__beepUrl) __beepUrl = URL.createObjectURL(__wavBlob(__beepSamples(24000), 24000));
      return __playAudioOnce(__beepUrl, 1).then(() => {}, () => {});
    } catch (e) { return Promise.resolve(); }
  }

  let __dingAudioUrl = null, __dingAudio = null;
  // PC(기기 음성 엔진)용: 띵동을 따로 재생하고 끝나면 resolve
  function __playDingStandalone() {
    // 1순위: 버튼을 누를 때 이미 깨워 둔 원어민 음성 재생기로 띵동을 틉니다.
    //        삼성 인터넷 등은 '버튼으로 깨운 재생기'가 아니면 자동 재생을 막아서 따로 만든 재생기로는 소리가 안 났어요.
    // 2순위: 그게 안 되면 예전처럼 띵동 전용 재생기로 시도합니다.
    return (async () => {
      try {
        if (!__dingAudioUrl) __dingAudioUrl = URL.createObjectURL(__wavBlob(__dingSamples(24000), 24000));
        const ok = await __playAudioOnce(__dingAudioUrl, 1);
        __dbg(ok ? '띵동(따로) 재생됨' : '띵동(따로) 재생 막힘 → 다른 방법 시도');
        if (ok) { await new Promise(r => setTimeout(r, 250)); return; }
      } catch (e) {}
      await new Promise(resolve => {
        let done = false;
        const fin = () => { if (!done) { done = true; resolve(); } };
        try {
          if (!__dingAudio) __dingAudio = new Audio();
          __dingAudio.src = __dingAudioUrl;
          __dingAudio.onended = () => setTimeout(fin, 250);
          __dingAudio.onerror = fin;
          const pr = __dingAudio.play();
          if (pr && pr.catch) pr.catch(() => { __dbg('띵동 전용 재생기도 막힘'); fin(); });
          setTimeout(fin, 2000);
        } catch (e) { fin(); }
      });
    })();
  }
  // 속도가 적용된 음성 주소를 돌려줍니다. 실패하면 null(그때는 예전처럼 Chrome 재생 속도로 처리).
  async function __getStretchedVoiceUrl(url, rate, withDing) {
    const key = rate.toFixed(3) + (withDing ? '|ding|' : '|') + url;
    if (__stretchCache.has(key)) return __stretchCache.get(key);
    try {
      const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      if (!OAC) return null;
      const res = await fetch(url);
      if (!res.ok) return null;
      const ab = await res.arrayBuffer();
      const ctx = new OAC(1, 2, 24000);
      const buf = await new Promise((resolve, reject) => {
        const p = ctx.decodeAudioData(ab, resolve, reject);
        if (p && p.then) p.then(resolve, reject);
      });
      const ch = buf.getChannelData(0);
      const stretched = Math.abs(rate - 1) < 0.02 ? ch : __wsola(ch, buf.sampleRate, rate);
      // 서버가 붙인 앞 무음(0.9초)도 빨라지면 짧아져요(빠르게 1.44배 → 0.63초). USB 이어폰은 깨어나는 데 약 0.7초가
      // 걸려 첫 단어(I)가 잘리므로, 속도와 상관없이 앞 무음이 항상 1초가 되도록 모자란 만큼 더 붙입니다.
      let out;
      if (withDing) {
        // [0.3초 무음] 띵동 [0.1초 쉼 + 서버 무음] 원어민 음성 — 띵동이 이어폰을 깨우므로 추가 무음은 필요 없어요.
        const ding = __dingSamples(buf.sampleRate);
        const pre = Math.round(0.3 * buf.sampleRate), gap = Math.round(0.1 * buf.sampleRate);
        out = new Float32Array(pre + ding.length + gap + stretched.length);
        out.set(ding, pre);
        out.set(stretched, pre + ding.length + gap);
      } else {
        const extra = Math.max(0, Math.round((1.0 - 0.9 / rate) * buf.sampleRate));
        out = new Float32Array(extra + stretched.length);
        out.set(stretched, extra);
      }
      const objUrl = URL.createObjectURL(__wavBlob(out, buf.sampleRate));
      __stretchCache.set(key, objUrl);
      return objUrl;
    } catch (e) {
      return null;
    }
  }

  async function __speakViaAudio(text, rate, gen, withDing) {
    const r = rate * ONLINE_VOICE_SPEED_BOOST;
    // 매번 재생 직전에 이어폰을 깨우고, 깨우기 소리가 실제로 날 때까지 기다린 뒤 재생합니다.
    // 띵동이 이어폰을 깨워 주므로, 띵동이 있는 재생은 깨우기 대기를 건너뜁니다(반복 사이 간격 단축).
    if (!withDing) await wakeOutputViaTTS();
    if (gen !== __voiceGen) return;
    let first = true;
    for (const chunk of __splitForTTS(text, 180)) {
      if (gen !== __voiceGen) return;
      const ding = withDing && first; first = false;
      const url = TTS_AUDIO_ENDPOINT + '?v=3&q=' + encodeURIComponent(chunk);
      const stretched = await __getStretchedVoiceUrl(url, r, ding);
      if (gen !== __voiceGen) return;
      // 사이트가 속도를 미리 적용한 파일이면 1배속으로, 실패했으면 예전처럼 Chrome 재생 속도로 재생
      if (!stretched && ding) { await __playDingStandalone(); if (gen !== __voiceGen) return; }
      const ok = stretched ? await __playAudioOnce(stretched, 1) : await __playAudioOnce(url, r);
      __dbg(`인터넷 음성 ${ok ? '재생됨' : '재생 실패/막힘'}${stretched ? (ding ? ' (띵동 포함 파일)' : '') : ' (가공 실패 → 원본)'}`);
      if (!ok) return;
    }
  }

  // 원어민이 '읽을' 영어 문장만 남겨요 (화면에 보이는 문장은 그대로). 교재 문장은 깨끗한 영어라 그대로이고,
  // 피드백 문장에는 선생님 메모가 섞여 있어서 영어 음성이 이상하게 읽었어요 — 특히 태블릿의 인터넷 음성(구글):
  // 한글 메모 "(학교에 갔어요)" · 화살표 "I go → I went"(고친 문장만) · 앞 번호/기호 "1." "-" "✓" · HTML 기호(&#39;) · 이모지
  function speechText(text) {
    const orig = String(text || '').trim();
    let t = orig.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/&#39;|&apos;/gi, "'").replace(/&quot;/gi, '"')
      .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&amp;/gi, '&');
    const parts = t.split(/\s*(?:→|->|=>|⇒|➡️?|➔)\s*/);
    if (parts.length > 1 && /[A-Za-z]/.test(parts[parts.length - 1])) t = parts[parts.length - 1];
    t = t.replace(/[(\[{（【][^)\]}）】]*[ᄀ-ᇿ㄰-㆏가-힯][^)\]}）】]*[)\]}）】]/g, ' ') // 한글이 든 괄호 메모
      .replace(/[ᄀ-ᇿ㄰-㆏가-힯]+[^A-Za-z]*/g, ' ') // 남은 한글
      .replace(/^\s*(?:[-*•·▶▷✓✔☞※]+|\d+[.)])\s*/, '') // 앞 번호·기호
      .replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
      .replace(/[^\x20-\x7EÀ-ɏ]/g, ' ') // 이모지·특수기호
      .replace(/-+>|=+>|<-+/g, ' ').replace(/[*#~_|<>=+^\\\/\[\]{}"]/g, ' ').replace(/(^|\s)[-–—]+(?=\s|$)/g, ' ') // 화살표·별표 같은 기호는 읽지 않아요
      .replace(/\s+/g, ' ').replace(/\s+([,.?!])/g, '$1').trim();
    return /[A-Za-z]/.test(t) ? t : orig;
  }

  // 문장 하나를 원어민 음성으로 읽어 줍니다(끝나면 resolve). 어떤 방식으로 재생할지는 자동으로 고릅니다.
  async function speakText(text, rate) {
    text = speechText(text); // 피드백·교재·영상 모두 같은 방식: 영어 문장만 읽어요
    const gen = __voiceGen;
    let withDing = __dingPending; // 버튼을 누른 뒤 첫 재생이면 앞에 '띵동'
    __dingPending = false;
    if (__voiceMode !== 'audio') {
      if (!('speechSynthesis' in window)) {
        __voiceMode = 'audio';
      } else if (!__voiceMode) {
        const voices = await __waitVoices(1500);
        if (gen !== __voiceGen) return;
        __voiceMode = voices.some(__isEnglishVoice) ? 'tts' : 'audio';
      }
    }
    if (__voiceMode === 'tts') {
      // 처음 재생하거나 4초 넘게 쉬었다가 재생하면 스피커·음성 엔진이 덜 깨어 있어 첫 단어가 잘려요 → 0.35초 기다렸다 시작
      if (Date.now() - __lastTtsEnd > 4000) {
        await new Promise(r => setTimeout(r, __lastTtsEnd ? 350 : 600)); // 페이지 첫 재생은 조금 더 기다림
        if (gen !== __voiceGen) return;
        // 소리 없는(볼륨 0) 짧은 준비 음성을 바로 앞에 줄 세워서, 스피커·음성 엔진이 이미 켜진 상태로 문장이 시작되게 합니다.
        try {
          const warm = new SpeechSynthesisUtterance(WARMUP_TEXT);
          warm.lang = 'en-US'; warm.volume = 0.01; warm.rate = 1.5; // 0이면 엔진이 건너뛰어서 효과가 없어요
          const v = pickEnglishVoice(); if (v) warm.voice = v;
          __ttsKeepAlive.push(warm);
          warm.onend = warm.onerror = () => { const k = __ttsKeepAlive.indexOf(warm); if (k >= 0) __ttsKeepAlive.splice(k, 1); };
          window.speechSynthesis.speak(warm);
        } catch (e) {}
      }
      if (withDing) { await __playDingStandalone(); withDing = false; if (gen !== __voiceGen) return; }
      __dbg(`기기 음성으로 재생 (띵동 ${withDing ? '먼저 재생함' : '없음'})`);
      const ok = await __speakViaSynth(text, rate);
      if (ok || gen !== __voiceGen) return;
      __voiceMode = 'audio'; // 이 기기는 음성 엔진이 실제로 소리를 못 냄 → 이후로는 인터넷 음성 사용
    }
    await __speakViaAudio(text, rate, gen, withDing);
  }

  // ── 따라 말하기 "서버 받아쓰기" 대체 모듈 ──
  // 안드로이드 Chrome 내장 음성 인식은 Google 음성 서비스에 녹음을 맡기는데, 기기에 따라 USB(충전 단자)
  // 이어폰 마이크를 쓰지 못해 no-speech만 나와요. 태블릿에서 no-speech가 2번 연속 나오면, 사이트가 직접
  // 녹음(MediaRecorder — 녹음 앱처럼 이어폰 마이크 사용 가능)해서 서버(/api/stt, Groq Whisper)에서 받아쓰도록 바꿉니다.
  // 주소 끝에 ?stt=server 를 붙이면 처음부터 서버 받아쓰기로 테스트할 수 있어요.
  const STT_SERVER_ENDPOINT = '/api/stt';
const STT_DEBUG = /[?&]debug=1\b/.test(location.search); // 주소 끝에 &debug=1 → 실패 원인을 화면에 표시
  // 태블릿·휴대폰은 처음부터 서버 받아쓰기를 씁니다. 안드로이드 Chrome 내장 인식은 Google 음성 서비스 상태,
  // USB 이어폰 등에 따라 소리를 못 받는 경우가 잦았어요. PC는 Chrome 내장 인식을 그대로 씁니다.
  // (주소 끝 ?stt=server → 서버 받아쓰기 강제, ?stt=browser → Chrome 내장 인식 강제)
  // 이 기기에서 Chrome 내장 인식이 실패한 적이 있으면 기억해 두고, 다음 접속부터 처음부터 서버 받아쓰기를 씁니다.
  const __STT_MEMO_KEY = 'shadowing_stt_server';
  const __isTouchDevice = (navigator.maxTouchPoints || 0) > 0;
  function __sttRememberedServer() { try { return localStorage.getItem(__STT_MEMO_KEY) === '1'; } catch (e) { return false; } }
  function __sttRememberServer() { try { localStorage.setItem(__STT_MEMO_KEY, '1'); } catch (e) {} }
  // 🎙️ 마이크 선택: 헤드셋처럼 '기본 마이크'가 아닌 마이크를 쓰려면 여기서 고른 마이크로 직접 녹음해요.
  // (Chrome 내장 음성 인식은 마이크를 고를 수 없어서, 마이크를 고르면 서버 받아쓰기 방식으로 바뀝니다)
  const __MIC_KEY = 'shadowing_mic_device';
  function __micDevice() { try { return localStorage.getItem(__MIC_KEY) || ''; } catch (e) { return ''; } }
  function __setMicDevice(id) { try { if (id) localStorage.setItem(__MIC_KEY, id); else localStorage.removeItem(__MIC_KEY); } catch (e) {} }
  let __sttMode = !canServerSTT ? 'browser'
    : __micDevice() ? 'server'
    : !SpeechRecognitionCtor ? 'server'
    : /[?&]stt=server\b/.test(location.search) ? 'server'
    : /[?&]stt=browser\b/.test(location.search) ? 'browser'
    : (isMobileDevice || !canBrowserSTT || __sttRememberedServer() ? 'server' : 'browser');
  let __sttNoSpeechStreak = 0;
  let __sttActive = null; // 진행 중인 서버 받아쓰기 녹음(중단 버튼용)

  // 🆘 서버 받아쓰기가 사용량 한도로 바쁘면(busy), PC Chrome은 이번 접속 동안 브라우저 내장 음성 인식으로 바꿔요(2026-12-22).
  //   기억하지 않아서 다음 접속엔 원래 방식으로 돌아가요. 바꾼 뒤에는 no-speech가 나와도 서버로 되돌리지 않아요.
  let __sttServerBusy = false;
  function noteServerSTTResult(result) {
    if (!result || result.ok || !result.busy || __sttMode !== 'server') return false;
    if (!(SpeechRecognitionCtor && isChrome && !isMobileDevice)) return false;
    __sttServerBusy = true;
    __sttMode = 'browser';
    return true;
  }
  // 브라우저 인식 결과를 기록해서, 태블릿에서 no-speech가 연달아 나오면 서버 받아쓰기로 전환합니다.
  // 전환되면 true를 돌려줍니다(화면에 안내 문구를 띄우는 데 사용).
  function noteBrowserSTTResult(result) {
    if (__sttMode !== 'browser' || __sttServerBusy) return false;
    if (result.ok) { __sttNoSpeechStreak = 0; return false; }
    // 인식 서비스 자체가 안 되는 오류는 다시 해도 소용없으니 바로 서버 받아쓰기로 바꾸고 기억합니다.
    if (canServerSTT && ['network', 'service-not-allowed', 'language-not-supported', 'start-failed'].includes(result.error)) {
      __sttMode = 'server';
      __sttRememberServer();
      return true;
    }
    if (result.error === 'no-speech' || result.error === 'audio-capture') __sttNoSpeechStreak++;
    // 터치 화면 기기(태블릿·휴대폰)는 한 번만 실패해도 바로 서버 받아쓰기로 바꾸고 그 기기에 기억합니다.
    // (기기 판별이 빗나가 태블릿이 PC로 보이는 경우까지 대비) PC는 2번 연속 실패 시에만 바꿉니다.
    const limit = (isMobileDevice || __isTouchDevice) ? 1 : 2;
    if (canServerSTT && __sttNoSpeechStreak >= limit) {
      __sttMode = 'server';
      if (isMobileDevice || __isTouchDevice) __sttRememberServer();
      return true;
    }
    return false;
  }

  const MIC_HELP_HTML = '🎙️ <b>마이크에 목소리가 들어오지 않아서 연습을 멈췄어요.</b><br>'
    + '① 위쪽 <b>"🎙️ 마이크 선택"</b>에서 헤드셋(이어폰) 마이크를 고르고 <b>🎤 소리 테스트</b>로 막대가 움직이는지 확인해 주세요.<br>'
    + '② 헤드셋 마이크 음소거 스위치가 꺼져 있는지 확인해 주세요.<br>'
    + '③ 그래도 안 되면 "🎙️ 마이크 사용" 체크를 끄고 듣기만으로 연습할 수 있어요.';

  // 연습 화면 맨 위의 "🎙️ 마이크 선택" 카드 (마이크 고르기 + 소리 테스트)
  function buildMicPicker() {
    if (!canServerSTT || !navigator.mediaDevices.enumerateDevices) return null;
    const box = document.createElement('div');
    box.className = 'mic-picker';
    box.innerHTML = `
      <style>
        .mic-picker{background:var(--panel,#fff); border:1px solid var(--border,#EAE1C8); border-radius:12px; padding:10px 12px; margin-bottom:14px; display:flex; flex-wrap:wrap; gap:8px; align-items:center; font-size:0.85rem;}
        .mic-picker.mic-picker-alert{border:2px solid #C4453A; background:#FFF4F2;}
        .mic-picker select{flex:1 1 220px; min-width:0; background:var(--input-bg,#FBF9F2); border:1px solid var(--border,#EAE1C8); border-radius:8px; padding:6px 8px; font-family:inherit; font-size:0.85rem; color:var(--text,#1B2A4E);}
        .mic-picker .mic-level{flex:1 1 120px; height:10px; background:#EEE7D4; border-radius:5px; overflow:hidden; min-width:80px;}
        .mic-picker .mic-level i{display:block; height:100%; width:0; background:#1E8E5A; transition:width .08s;}
        .mic-picker .mic-msg{flex-basis:100%; font-size:0.78rem; color:var(--muted,#7C7566);}
      </style>
      <b style="color:var(--text,#1B2A4E)">🎙️ 마이크 선택</b>
      <select class="mic-select"><option value="">기본 마이크 (컴퓨터 설정)</option></select>
      <button type="button" class="btn-ghost btn-small mic-test">🎤 소리 테스트</button>
      <div class="mic-level"><i></i></div>
      <div class="mic-msg">헤드셋을 쓰는데 "목소리가 들리지 않았어요"가 계속 나오면, 여기서 헤드셋 마이크를 고르고 소리 테스트를 해 보세요.</div>`;
    const sel = box.querySelector('.mic-select'), bar = box.querySelector('.mic-level i'), msg = box.querySelector('.mic-msg'), testBtn = box.querySelector('.mic-test');
    async function fill(askPermission) {
      try {
        let devs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput');
        if (askPermission && devs.length && !devs.some(d => d.label)) {
          const s = await navigator.mediaDevices.getUserMedia({ audio: true }); s.getTracks().forEach(t => t.stop());
          devs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput');
        }
        const cur = __micDevice();
        sel.innerHTML = '<option value="">기본 마이크 (컴퓨터 설정)</option>' + devs.filter(d => d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications')
          .map((d, i) => `<option value="${escapeHTML(d.deviceId)}">${escapeHTML(d.label || '마이크 ' + (i + 1))}</option>`).join('');
        sel.value = devs.some(d => d.deviceId === cur) ? cur : '';
      } catch (e) {}
    }
    fill(false);
    sel.addEventListener('focus', () => fill(true), { once: true });
    sel.addEventListener('mousedown', () => fill(true), { once: true });
    sel.addEventListener('change', () => {
      __setMicDevice(sel.value);
      box.classList.remove('mic-picker-alert');
      if (sel.value) { __sttMode = 'server'; msg.textContent = '✅ 이 마이크로 녹음해서 받아써요. 이 컴퓨터에서는 다음에도 이 마이크를 써요.'; }
      else { msg.textContent = '기본 마이크를 써요.'; }
    });
    if (navigator.mediaDevices.addEventListener) navigator.mediaDevices.addEventListener('devicechange', () => fill(false));
    let testing = false;
    testBtn.addEventListener('click', async () => {
      if (testing) return; testing = true;
      let stream = null, ctx = null, timer = null, peak = 0;
      try {
        const dev = sel.value;
        stream = await navigator.mediaDevices.getUserMedia({ audio: dev ? { deviceId: { exact: dev } } : true });
        await fill(false);
        const AC = window.AudioContext || window.webkitAudioContext;
        ctx = new AC(); const an = ctx.createAnalyser(); an.fftSize = 1024; ctx.createMediaStreamSource(stream).connect(an);
        const data = new Float32Array(an.fftSize);
        msg.textContent = '🎤 5초 동안 "Hello, hello" 하고 말해 보세요. 초록 막대가 움직이면 마이크가 잘 되는 거예요.';
        timer = setInterval(() => {
          an.getFloatTimeDomainData(data);
          let sum = 0; for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
          const rms = Math.sqrt(sum / data.length); if (rms > peak) peak = rms;
          bar.style.width = Math.min(100, rms * 600) + '%';
        }, 80);
        await new Promise(r => setTimeout(r, 5000));
        msg.textContent = peak >= 0.02 ? '✅ 소리가 잘 들어와요! 이 마이크로 연습하면 돼요.'
          : peak >= 0.004 ? '⚠️ 소리가 아주 작게 들어와요. 마이크를 입 가까이 대거나 다른 마이크를 골라 보세요.'
          : '❌ 소리가 전혀 안 들어와요. 다른 마이크를 고르거나 헤드셋 음소거를 풀어 주세요.';
        if (peak >= 0.02) box.classList.remove('mic-picker-alert');
      } catch (e) {
        msg.textContent = (e && e.name === 'NotAllowedError') ? '⚠️ 마이크 권한이 막혀 있어요. 주소창의 🔒을 눌러 마이크를 "허용"으로 바꿔 주세요.' : '⚠️ 이 마이크를 열 수 없어요. 다른 마이크를 골라 보세요.';
      } finally {
        clearInterval(timer); bar.style.width = '0';
        try { if (ctx && ctx.state !== 'closed') ctx.close().catch(() => {}); } catch (e) {}
        if (stream) stream.getTracks().forEach(t => t.stop());
        testing = false;
      }
    });
    return box;
  }

  function stopServerSTT() { if (__sttActive) __sttActive.abort(); }

  // 마이크로 직접 녹음 → 서버에서 받아쓰기. 결과 형식은 브라우저 인식과 같습니다({ ok, heard } / { ok:false, error }).
  // 녹음 길이는 문장 길이에 맞춰 정합니다(말이 느린 학생도 충분히 말할 수 있도록 여유 있게).

  // ── 서버 받아쓰기 업로드 ──
  // 1) 녹음 파일을 그대로 보내고, 실패하면 2) 어느 브라우저 녹음이든 받아쓰기 서비스가 확실히 읽는 WAV(16kHz)로 바꿔 한 번 더 보냅니다.
  //    (삼성 인터넷 등 일부 브라우저의 녹음 형식을 받아쓰기 서비스가 거부하는 경우 대비)
  // 3) 받아쓰기 엔진(Whisper)은 조용한 녹음에서 "Thank you." 같은 말을 지어내는 버릇이 있어서,
  //    연습 문장에 없는 그런 말만 나오면 "목소리가 안 들렸어요"로 처리합니다.
  const __STT_HALLUCINATIONS = /^(thank you( very much)?( for watching)?|thanks( for watching)?|bye( bye)?|you|okay|ok|so|um+|uh+|hmm+|oh|subtitles?.*|.*amara\.org.*)$/i;
  function __sttNorm(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9'\s]/g, ' ').replace(/\s+/g, ' ').trim(); }
  // 소리 변환기(OfflineAudioContext)는 처음 한 번 준비하는 데 0.5초 넘게 걸려서, 학생이 말하는 동안 미리 깨워 둬요.
  let __convertWarm = null;
  function __warmAudioConvert() {
    if (__convertWarm) return;
    try {
      const AC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      if (!AC) return;
      const c = new AC(1, 1600, 16000);
      const src = c.createBufferSource(); src.buffer = c.createBuffer(1, 1600, 16000); src.connect(c.destination); src.start(0);
      __convertWarm = Promise.resolve(c.startRendering()).catch(() => {});
    } catch (e) {}
  }
  // boost: 멀리서 말해 작게 녹음된 목소리를 키워요(가장 큰 소리 기준으로 최대 15배, 딸깍 소리 같은 순간 잡음은 무시).
  async function __toWav16k(blob, boost) {
    const AC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!AC) return null;
    const ab = await blob.arrayBuffer();
    const tmp = new AC(1, 2, 16000);
    const buf = await new Promise((resolve, reject) => {
      const p = tmp.decodeAudioData(ab, resolve, reject);
      if (p && p.then) p.then(resolve, reject);
    });
    const len = Math.max(1, Math.ceil(buf.duration * 16000));
    const ctx = new AC(1, len, 16000);
    const src = ctx.createBufferSource();
    src.buffer = buf; src.connect(ctx.destination); src.start(0);
    const out = await ctx.startRendering();
    const ch = out.getChannelData(0);
    if (boost && ch.length) {
      // 소리 크기의 99.5% 지점을 '가장 큰 소리'로 보고 0.7까지 키워요 (너무 조용하면 잡음만 커지니 최대 15배)
      const step = Math.max(1, Math.floor(ch.length / 20000)), mags = [];
      for (let i = 0; i < ch.length; i += step) mags.push(Math.abs(ch[i]));
      mags.sort((a, b) => a - b);
      const ref = mags[Math.floor(mags.length * 0.995)] || 0;
      const gain = ref > 0 ? Math.min(15, 0.7 / ref) : 1;
      if (gain > 1.05) for (let i = 0; i < ch.length; i++) ch[i] *= gain;
    }
    const bytes = new ArrayBuffer(44 + ch.length * 2), dv = new DataView(bytes);
    const str = (o, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
    str(0, 'RIFF'); dv.setUint32(4, 36 + ch.length * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
    dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
    dv.setUint32(24, 16000, true); dv.setUint32(28, 32000, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
    str(36, 'data'); dv.setUint32(40, ch.length * 2, true);
    for (let i = 0; i < ch.length; i++) { const v = Math.max(-1, Math.min(1, ch[i])); dv.setInt16(44 + i * 2, v < 0 ? v * 0x8000 : v * 0x7fff, true); }
    return new Blob([bytes], { type: 'audio/wav' });
  }
  async function __postSTT(body, type) {
    try {
      const r = await fetch(STT_SERVER_ENDPOINT, { method: 'POST', headers: { 'Content-Type': type }, body });
      const data = await r.json().catch(() => ({}));
      return r.ok ? { ok: true, data } : { ok: false, code: String(r.status), detail: data.error || '', busy: !!data.busy };
    } catch (e) {
      return { ok: false, code: 'network', detail: (e && e.message) || '' };
    }
  }
  async function __serverTranscribe(blob, type, targetText, dbg) {
    // 먼저 목소리를 키운 WAV(16kHz)로 보내요 — 멀리서·작게 말해도 잘 알아듣도록. (바꾸기 실패하면 원래 녹음 그대로)
    let boosted = null;
    try { boosted = await __toWav16k(blob, true); } catch (e) {}
    const pronP = boosted && __pronWanted(targetText) ? __pronCheck(boosted, targetText) : null; // 🗣️ 받아쓰기와 동시에 발음 평가
    let res = boosted ? await __postSTT(boosted, 'audio/wav') : await __postSTT(blob, type);
    let note = boosted ? ' (소리 키움)' : '';
    // 서버 받아쓰기 사용량이 다 찼으면(busy) 같은 녹음을 또 보내지 않아요 — 다시 보내도 한도만 더 써요(2026-12-22)
    if (!res.ok && res.busy) return { ok: false, error: 'server-stt-failed', busy: true, code: res.code, debug: dbg + (STT_DEBUG ? ` / 서버 ${res.code} ${res.detail}${note}` : '') };
    if (!res.ok && boosted) { res = await __postSTT(blob, type); note = ' (원래 녹음 재시도)'; }
    if (!res.ok && !boosted) {
      // 원래 형식이 거부됐거나 업로드가 끊김 → WAV로 바꿔 한 번 더
      const first = res;
      try {
        const wav = await __toWav16k(blob);
        if (wav) { res = await __postSTT(wav, 'audio/wav'); note = ' (WAV 재시도)'; }
      } catch (e) {}
      if (!res.ok) {
        if (!note) res = await __postSTT(blob, type); // 변환이 안 되면 원래 파일로 한 번 더
        if (!res.ok) return { ok: false, error: 'server-stt-failed', code: first.code, debug: dbg + (STT_DEBUG ? ` / 서버 ${first.code} ${first.detail}${note}` : '') };
      }
    }
    if (!res.ok) return { ok: false, error: 'server-stt-failed', code: res.code, debug: dbg + (STT_DEBUG ? ` / 서버 ${res.code} ${res.detail}${note}` : '') };
    if (STT_DEBUG) dbg += note;
    const data = res.data || {};
    const text = (data.text || '').trim();
    const n = __sttNorm(text);
    if (n && __STT_HALLUCINATIONS.test(n) && !__sttNorm(targetText).includes(n)) {
      return { ok: false, error: 'no-speech', debug: dbg + (STT_DEBUG ? ` / 지어낸 말 걸러냄 "${text}"` : '') };
    }
    return text ? { ok: true, heard: text, pron: pronP ? await pronP : null } : { ok: false, error: 'no-speech', debug: dbg + (STT_DEBUG ? ` / 원문 "${data.raw || ''}" / 무음확률 ${JSON.stringify(data.noSpeechProb)}` : '') };
  }


  // ── 🗣️ 발음 평가 (운영자 지시 2026-11-30) ──
  // 받아쓰기(구글·Whisper)는 '말이 되는 문장'으로 알아서 고쳐 적어서 R/L · P/B 실수를 숨겨요(I eat lice → rice).
  // 그래서 녹음을 Azure 발음 평가(/api/pron)에도 보내, R/L · P/B · F/V · W · TH 소리가 다르게 들린 단어는
  // 맞게 받아써졌어도 틀린 단어로 세어 점수를 깎고, 「🗣️ 발음 주의」 안내를 보여줘요.
  // 비용을 줄이려고: 그 문장을 두 번 연속 깨끗하게 말하면 이번 접속에서는 그 문장을 더 평가하지 않아요.
  //   (서버에 Azure 열쇠가 없거나 로그인하지 않았으면 예전처럼 받아쓰기로만 채점해요)
  const PRON_ENDPOINT = '/api/pron';
  let __pronOff = false;
  const __pronClean = new Map();
  const __pronKey = t => String(t || '').toLowerCase().replace(/[^a-z']+/g, ' ').trim();
  function __pronToken() { try { return localStorage.getItem('shadowing_member_token') || localStorage.getItem('shadowing_admin_token') || ''; } catch (e) { return ''; } }
  function __pronWanted(text) {
    if (__pronOff || !__pronToken()) return false;
    const k = __pronKey(text);
    if (!k || !/[rlpbfvw]|th/.test(k)) return false;
    return (__pronClean.get(k) || 0) < 2;
  }
  async function __pronCheck(wav, text) {
    if (!wav) return null;
    try {
      const r = await fetch(PRON_ENDPOINT, { method: 'POST', body: wav, headers: { 'Content-Type': 'audio/wav', 'X-Ref-Text': encodeURIComponent(String(text || '').slice(0, 400)), Authorization: 'Bearer ' + __pronToken() } });
      const d = await r.json().catch(() => ({}));
      if (!d || !d.ok) { if (r.status === 401 || (d && d.error === 'not_configured')) __pronOff = true; return null; }
      const k = __pronKey(text);
      __pronClean.set(k, (d.issues || []).length ? 0 : (__pronClean.get(k) || 0) + 1);
      return d;
    } catch (e) { return null; }
  }
  // 브라우저 인식(PC Chrome)은 소리 파일이 없어서, 소리 크기를 재려고 연 마이크로 같이 녹음해 둬요
  function __makeCapture() {
    let rec = null, chunks = [], done, started = false;
    const blob = new Promise(r => { done = r; });
    return {
      blob,
      start(stream) {
        try {
          const types = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
          const mt = types.find(t => { try { return MediaRecorder.isTypeSupported(t); } catch (e) { return false; } });
          rec = new MediaRecorder(stream, mt ? { mimeType: mt } : undefined);
          rec.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); };
          rec.onstop = () => done(chunks.length ? new Blob(chunks, { type: (rec.mimeType || 'audio/webm').split(';')[0] }) : null);
          rec.start(); started = true;
        } catch (e) { done(null); }
      },
      stop() { try { if (rec && rec.state !== 'inactive') rec.stop(); else if (!started) done(null); } catch (e) { done(null); } },
    };
  }
  const __PRON_TIP = {
    r: '혀끝을 어디에도 닿지 않게 뒤로 살짝 말아요', l: '혀끝을 윗니 뒤에 붙였다 떼요',
    p: '입술을 붙였다가 바람을 「퍼」 터뜨려요(목은 울리지 않게)', b: '입술을 붙였다 떼며 목을 울려요',
    f: '윗니를 아랫입술에 살짝 대고 바람을 내요', v: '윗니를 아랫입술에 대고 목을 울려요',
    w: '입술을 동그랗게 「우」 모았다가 펴요', th: '혀끝을 윗니와 아랫니 사이에 살짝 물어요',
  };
  function __pronNote(list) {
    const esc = escapeHTML;
    return '<div class="pron-note">🗣️ <b>발음 주의</b> — ' + list.map(x => `<b>${esc(x.word)}</b>: ${esc(x.sound)} 소리가 ${x.heardAs && x.confusable ? esc(x.heardAs) + '처럼 들려요' : '정확하지 않아요'}${__PRON_TIP[x.sound] ? ` <span class="pron-tip">(${esc(__PRON_TIP[x.sound])})</span>` : ''}`).join('<br>') + '</div>';
  }
  // 받아쓰기 채점 결과(base: compareWords) + 발음 평가 → 다르게 들린 단어를 틀린 단어로 세고 안내를 붙여요
  function __applyPron(base, pron) {
    if (!base || !pron || !pron.issues || !pron.issues.length || !base.total) return base;
    let html = base.html; const hit = [];
    pron.issues.forEach(x => {
      const w = escapeHTML(String(x.word || '')).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (!w) return;
      const re = new RegExp('<span class="w-ok">(' + w + ')</span>', 'i');
      if (re.test(html)) { html = html.replace(re, '<span class="w-miss w-pron">$1</span>'); hit.push(x); }
    });
    if (!hit.length) return base;
    const matched = Math.max(0, base.matched - hit.length);
    return Object.assign({}, base, { html: html + __pronNote(hit), matched, score: Math.round((matched / base.total) * 100), pron: hit });
  }
  try {
    const st = document.createElement('style');
    st.textContent = '.w-miss.w-pron{text-decoration:underline wavy #E65100;background:#FFF3E0;color:#E65100;}'
      + '.pron-note{margin-top:6px;padding:6px 10px;border-radius:8px;background:#FFF3E0;color:#BF360C;font-size:.85rem;line-height:1.55;}'
      + '.pron-note .pron-tip{color:#8D6E63;font-size:.8rem;}'
      // 「🔎 왜 틀렸을까요?」 접어서 보여주기 (운영자 지시 2026-11-30)
      + '.explain-fold>summary{cursor:pointer;list-style:none;white-space:normal;}'
      + '.explain-fold>summary::-webkit-details-marker{display:none;}'
      + '.explain-fold .explain-hint{font-size:.78rem;color:#8D6E63;font-weight:400;margin-left:4px;}'
      + '.explain-fold[open] .explain-hint{display:none;}'
      + '.explain-fold .explain-body{margin-top:6px;}'
      + '.variant-item .kr-meaning{margin:2px 0 6px;}';
    (document.head || document.documentElement).appendChild(st);
  } catch (e) {}

  // ── 말이 끝나면 녹음 일찍 멈추기 ──
  // 예전엔 문장 길이로 정한 시간(예: 6초)을 다 채워 녹음해서 다 말한 뒤에도 기다려야 했어요.
  // 마이크 소리 크기를 0.1초마다 재서, 말을 시작한 뒤 0.5초 동안 조용하면 바로 녹음을 끝냅니다.
  // (소리 크기를 못 재는 기기면 아무 일도 안 하고, 예전처럼 정해진 시간까지 녹음해요)
  // 학생 목소리가 멈추고 이만큼 조용하면 '말 끝' → 바로 채점하고 다음으로 (피드백·교재·영상 쉐도잉 모두)
  // 모든 따라 말하기가 이 함수 하나를 거쳐요(교재·영상 쉐도잉도 같은 엔진) → 교재나 영상을 새로 넣어도 이 기능은 그대로 적용돼요.
  const SILENCE_MS = 200;
  // 피드백·교재·영상 쉐도잉 모두: 조용함이 얼마나 이어져야 '목소리가 다 끝났다'고 볼지 (운영자 지시 2026-11-04: 말하는 도중에는 절대 넘어가지 않게, 끝나면 0.1초 후)
  //   said(문장의 끝 단어까지 글자로 확인됨) → 0.1초 — 말을 끝냈다는 증거가 있을 때만 바로 채점해요.
  //   글자를 못 받는 기기·끝 단어를 못 알아들은 경우: 소리만으로는 쉬는 것과 끝난 것을 구별할 수 없어서
  //   문장 길이의 0.7배 이상 말했으면 0.9초, 그보다 적으면 1.5초(숨 쉬거나 생각하는 중) 기다려요.
  // (운영자 지시 2026-11-11: 말을 끝냈는데 너무 오래 기다려요 → 0.9초·1.5초에서 0.6초·1.1초로 줄였어요)
  function quietNeedMs(voicedMs, targetMs, said) {
    if (said) return 100;
    return voicedMs >= targetMs * 0.7 ? 600 : 1100;
  }
  // 받아쓴 말에 문장의 끝 단어까지 들어왔는지 (PC Chrome처럼 말하는 동안 글자가 나오는 기기).
  // 문장 안에 같은 단어가 앞에도 있을 수 있어서 거의 모든 단어를 들은 뒤에만 인정해요. 끝 단어 발음이 조금 달라도 괜찮아요.
  // 채점과 같은 방식으로 비교해요: I'm = I am, 25 = twenty-five, gonna = going to … (예전엔 줄임말·숫자가 있으면 끝을 못 알아채 오래 기다렸어요)
  function heardToEnd(target, heard) {
    const T = __scoreTokens(speechText(target)), H = __scoreTokens(heard);
    if (!T.length || !H.length) return false;
    const last = T[T.length - 1];
    const near = h => __same(last, h) || (String(last.r).length > 3 && String(h.r).slice(0, 3) === String(last.r).slice(0, 3));
    if (!H.slice(-2).some(near)) return false;
    return compareWords(speechText(target), heard).score >= 65;
  }

  // 쉐도잉 따라 말하기의 기다리는 규칙. 문장을 말하는 데 걸리는 시간(ms)을 알면 넘겨요 (영상 속 문장 길이). 모르면 단어당 0.33초로 잡아요.
  function patientFor(text, ms) {
    const words = String(text || '').trim().split(/\s+/).filter(Boolean).length;
    return { targetMs: Math.max(600, Math.min(30000, Math.max(ms || 0, words * 330))), relQuiet: 0.08, relQuietEnd: 0.125 };
  }
  // extra(선택): 끝까지 기다려야 할 때 (patientFor가 만들어요)
  //   targetMs: 문장을 말하는 데 걸리는 시간 (있으면 quietNeedMs로 끝을 판단) · state.said: 끝 단어까지 들렸는지
  //   relQuiet: 목소리 최고점의 몇 배 아래를 '조용함'으로 볼지
  function __watchSilence(stream, onSilence, meter, quietLimitMs, extra) {
    const quietLimit = quietLimitMs || SILENCE_MS;
    const targetMs = extra && extra.targetMs;
    const isSaid = () => !!(extra && extra.state && extra.state.said);
    const minSpeak = (extra && extra.minSpeakMs) || 500;
    const relQuiet = extra && extra.relQuiet != null ? extra.relQuiet : 0.12;
    // relQuietEnd: 문장을 다 말한 뒤의 기준 — 방이 조금 시끄러워도 목소리가 끊긴 걸 바로 알아채요
    const relQuietEnd = extra && extra.relQuietEnd != null ? extra.relQuietEnd : relQuiet;
    let ctx = null, timer = null, stopped = false;
    const stop = () => { stopped = true; clearInterval(timer); try { if (ctx && ctx.state !== 'closed') ctx.close().catch(() => {}); } catch (e) {} };
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return stop;
      ctx = new AC();
      if (ctx.state === 'suspended' && ctx.resume) ctx.resume().catch(() => {});
      const src = ctx.createMediaStreamSource(stream);
      const an = ctx.createAnalyser();
      an.fftSize = 1024;
      src.connect(an);
      const data = new Float32Array(an.fftSize);
      const t0 = Date.now();
      let noise = 0, noiseN = 0, loudFrames = 0, speechAt = 0, quietMs = 0, level = 0, voicePeak = 0, voicedMs = 200, roomLevel = Infinity;
      timer = setInterval(() => {
        if (stopped) return;
        an.getFloatTimeDomainData(data);
        let sum = 0; for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
        const rms = Math.sqrt(sum / data.length);
        if (meter) { meter.measured = true; if (rms > meter.peak) meter.peak = rms; }
        const elapsed = Date.now() - t0;
        // 처음 0.4초: 주변 소음 크기 재기 — 삐 소리 뒤 학생이 곧바로 말을 시작해도 목소리를 소음으로 잘못 재지 않도록 '가장 조용한 순간'을 써요
        if (elapsed < 400) { noise = noiseN ? Math.min(noise, rms) : rms; noiseN++; return; }
        // (학생이 삐와 거의 동시에 말을 시작해 목소리가 섞여도 기준이 목소리보다 높아지지 않게 상한을 둬요)
        const floor = noiseN ? Math.min(noise, 0.008) : 0;
        // 휴대폰을 조금 멀리 두고 말해도 '말소리'로 알아보도록 기준을 낮게 잡아요 (예전 0.015 · 소음의 2.5배)
        const th = Math.max(0.006, floor * 1.8);
        if (!speechAt) {
          if (targetMs && elapsed > 10000) { stop(); onSilence(); return; } // 10초가 지나도 말을 시작하지 않으면 그만 기다려요
          loudFrames = rms > th ? loudFrames + 1 : 0;
          if (loudFrames >= 4) { speechAt = Date.now(); if (window.__sdbg) window.__sdbg.push(['start', speechAt, rms]); } // 0.2초 이상 소리가 나면 '말 시작'
          return;
        }
        // 학생 목소리가 0.5초 동안 들리지 않으면 바로 녹음을 끝내고 다음으로 넘어가요 (예전 1초)
        // (단어 사이 작은 소리도 '말소리'로 보도록 기준을 낮춰 두어서, 말하는 도중에 끊기지 않아요)
        // 말하는 동안 학생 목소리 크기(살짝 고르게 한 값)의 최고점을 기억해요.
        // 목소리가 멈추면 소리가 그 최고점의 1/8 아래로 뚝 떨어져요 → 휴대폰 자동 음량이 주변 소음을 키우거나
        // 방이 시끄러워서 '완전히 조용'해지지 않아도 사람 목소리가 끊긴 걸 바로 알아채요.
        level = level * 0.6 + rms * 0.4;
        if (level > voicePeak) voicePeak = level;
        // 방 소리(선풍기·에어컨·교실 소음): 말하는 동안 가장 조용했던 크기. 목소리가 끝나면 소리가 이만큼으로 내려가요.
        //   (예전엔 방이 시끄러우면 '조용함'을 못 알아채 말을 끝낸 뒤에도 한참 기다렸어요)
        if (Date.now() - speechAt > 300 && level < roomLevel) roomLevel = level; // 말 시작 직후(소리가 커지는 중)는 빼요
        const rel = !targetMs || isSaid() ? relQuietEnd : relQuiet;
        const quiet = rms < Math.max(th * 0.7, voicePeak * rel, Math.min(roomLevel * 1.6, voicePeak * 0.35));
        // 문장 길이의 3배 + 3초가 지나도 계속 소리가 나면(소음) 그만 기다리고 채점해요
        if (targetMs && Date.now() - speechAt > targetMs * 3 + 3000) { stop(); onSilence(); return; }
        if (!quiet) voicedMs += 50 + (quietMs <= 150 ? quietMs : 0); // 단어 사이 짧은 틈은 말한 시간에 넣어요
        quietMs = quiet ? quietMs + 50 : 0;
        const need = targetMs ? quietNeedMs(voicedMs, targetMs, isSaid()) : quietLimit;
        if (window.__sdbg && quiet !== window.__sdbgQ) { window.__sdbgQ = quiet; window.__sdbg.push([quiet ? 'quiet' : 'voice', Date.now(), +rms.toFixed(4), +voicePeak.toFixed(4), +roomLevel.toFixed(4)]); }
        if (quietMs >= need && Date.now() - speechAt >= minSpeak) { if (window.__sdbg) window.__sdbg.push(['end', Date.now(), need]); stop(); onSilence(); }
      }, 50);   // 0.05초마다 재서 말이 끝난 순간을 더 빨리 알아채요
    } catch (e) { stop(); }
    return stop;
  }

  // Chrome 내장 인식은 말이 끝난 걸 1초 넘게 늦게 알아채요. 마이크 소리 크기를 따로 재서
  // 학생 목소리가 멈추고 SILENCE_MS 뒤 바로 인식을 끝내요 (결과는 끝낸 순간까지 들은 말). 돌려주는 함수로 정리해요.
  function __stopRecognitionOnSilence(recognition, silenceMs, extra) {
    let stream = null, stopWatch = null, closed = false;
    const cap = extra && extra.capture; // 🗣️ 발음 평가용 녹음
    const cleanup = () => { closed = true; try { stopWatch && stopWatch(); } catch (e) {} if (cap) cap.stop(); if (stream) stream.getTracks().forEach(t => { try { t.stop(); } catch (e) {} }); };
    if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
      navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: true } }).then(st => {
        if (closed) { st.getTracks().forEach(t => t.stop()); return; }
        stream = st;
        if (cap) cap.start(st);
        stopWatch = __watchSilence(st, () => { try { recognition.stop(); } catch (e) {} }, { peak: 0, measured: false }, silenceMs, extra);
      }).catch(() => { if (cap) cap.stop(); }); // 따로 못 재면 Chrome이 스스로 끝낼 때까지 기다려요
    }
    if (cap && !(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)) cap.stop();
    return cleanup;
  }
  // 브라우저 인식 결과에 발음 평가 약속(pronP)을 붙여요 — 녹음 → WAV → /api/pron
  function __attachPron(result, cap, text) {
    if (!cap) return result;
    cap.stop(); // 아직 녹음 중이면 멈춰서 파일을 만들어요 (이미 멈췄으면 아무 일도 안 해요)
    if (!result || !result.ok) return result;
    result.pronP = cap.blob.then(b => (b ? __toWav16k(b, true).catch(() => null) : null)).then(w => __pronCheck(w, text)).catch(() => null);
    return result;
  }
  const __withTimeout = (p, ms) => Promise.race([p, new Promise(r => setTimeout(() => r(null), ms))]);

  function recordAndTranscribe(targetText, onReady, opts) {
    return new Promise(async (resolve) => {
      let settled = false, stream = null, recorder = null, timer = null, aborted = false;
      const chunks = [];
      const cleanup = () => {
        clearTimeout(timer);
        if (stream) stream.getTracks().forEach(t => { try { t.stop(); } catch (e) {} });
        if (__sttActive && __sttActive.owner === resolve) __sttActive = null;
      };
      const settle = (val) => { if (!settled) { settled = true; cleanup(); resolve(val); } };
      __sttActive = { owner: resolve, abort: () => { aborted = true; try { recorder && recorder.state !== 'inactive' && recorder.stop(); } catch (e) {} settle({ ok: false, error: 'aborted' }); } };

      // beepOnReady: 마이크가 켜져 "지금 말씀하세요!"가 뜨는 순간에 삐 (피드백·교재 쉐도잉)
      // 그 밖에는 예전처럼 마이크를 켜기 '전에' 삐 소리를 냅니다.
      const beepOnReady = !!(opts && opts.beepOnReady);
      if (!(opts && opts.noBeep) && !beepOnReady) { await playBeep(); await new Promise(r => setTimeout(r, 80)); }
      if (aborted) return settle({ ok: false, error: 'aborted' });
      try {
        // 에코 제거를 끄면 태블릿이 '통화 모드'로 바뀌지 않아 다음 원어민 음성도 정상적으로 나와요.
        // 자동 음량 조절(autoGainControl)은 켜 두어 작은 목소리를 키우고, 잡음 제거는 끄면 멀리서 말한 목소리가 깎이지 않아요.
        const base = { echoCancellation: false, noiseSuppression: false, autoGainControl: true, channelCount: 1 };
        const dev = __micDevice();
        try { stream = await navigator.mediaDevices.getUserMedia({ audio: dev ? Object.assign({ deviceId: { exact: dev } }, base) : base }); }
        catch (e1) {
          if (!dev || (e1 && (e1.name === 'NotAllowedError' || e1.name === 'SecurityError'))) throw e1;
          __setMicDevice(''); // 고른 마이크가 빠졌으면(헤드셋 뽑힘 등) 기본 마이크로
          stream = await navigator.mediaDevices.getUserMedia({ audio: base });
        }
      } catch (e) {
        const name = e && e.name;
        return settle({ ok: false, error: (name === 'NotAllowedError' || name === 'SecurityError') ? 'not-allowed' : 'audio-capture' });
      }
      if (aborted) return settle({ ok: false, error: 'aborted' });

      const types = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
      const mimeType = types.find(t => { try { return MediaRecorder.isTypeSupported(t); } catch (e) { return false; } });
      try { recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined); }
      catch (e) { return settle({ ok: false, error: 'audio-capture' }); }

      recorder.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
      recorder.onstop = async () => {
        if (stream) stream.getTracks().forEach(t => { try { t.stop(); } catch (e) {} });
        if (aborted) return settle({ ok: false, error: 'aborted' });
        const type = (recorder.mimeType || mimeType || 'audio/webm').split(';')[0];
        const blob = new Blob(chunks, { type });
        const dbg = STT_DEBUG ? `[진단] 녹음 ${(blob.size/1024).toFixed(1)}KB, ${type}` : '';
        if (!blob.size) return settle({ ok: false, error: 'no-speech', debug: dbg });
        // 마이크에 소리가 거의 전혀 안 들어왔으면(헤드셋 마이크가 선택 안 됨·음소거) 서버에 보내지 않고 바로 알려요.
        // (멀리서 작게 말한 소리는 서버로 보내서 키워 받아쓰도록, '전혀 없음' 기준을 아주 낮게 잡아요)
        if (meter.measured && meter.peak < 0.0015) return settle({ ok: false, error: 'mic-silent', debug: dbg });
        settle(await __serverTranscribe(blob, type, targetText, dbg));
      };

      const words = targetText.trim().split(/\s+/).filter(Boolean).length;
      // 최대 녹음 시간 (끝까지 기다리기 모드는 천천히 말하는 학생도 끝까지 들을 수 있게 더 길게)
      const seconds = opts && opts.patient ? Math.min(60, 5 + words * 1.2) : Math.min(25, 3 + words * 0.65);
      recorder.start();
      __warmAudioConvert(); // 말하는 동안 소리 변환기를 미리 준비 → 말이 끝나면 바로 채점
      const meter = { peak: 0, measured: false };
      let stopWatch = () => {};
      recorder.addEventListener('stop', () => stopWatch());
      if (onReady) onReady();
      if (beepOnReady) {
        // "지금 말씀하세요!"와 함께 삐 → 삐 소리가 끝난 뒤부터 학생 목소리를 재요 (삐 소리를 말소리로 착각하지 않게)
        await ((opts && opts.beepFn) || playBeep)();
        await new Promise(r => setTimeout(r, 100));
        if (settled || recorder.state === 'inactive') return;
      }
      stopWatch = __watchSilence(stream, () => { try { recorder.state !== 'inactive' && recorder.stop(); } catch (e) {} }, meter, opts && opts.silenceMs, opts && opts.patient);
      timer = setTimeout(() => { try { recorder.state !== 'inactive' && recorder.stop(); } catch (e) { settle({ ok: false, error: 'no-speech' }); } }, seconds * 1000);
    });
  }

  // 따라 말하기 결과가 실패일 때 화면에 보여줄 안내 문구
  function __sttFailTextBase(i, result) {
    if (result.switchedToServer) return `📱 이 기기에서는 브라우저 음성 인식이 소리를 받지 못하고 있어요(이어폰 마이크 등). 다음 차례부터 사이트가 직접 녹음해서 받아쓰는 방식으로 바꿨어요.`;
    if (result.switchedToBrowser) return `🔄 ${i}번째 시도: 서버 받아쓰기가 지금 붐벼서, 다음 차례부터 이 브라우저(Chrome)의 음성 인식으로 바꿨어요. 계속 진행합니다.`;
    if (result.error === 'server-stt-failed' && result.busy) return `⏳ ${i}번째 시도: 오늘 서버 받아쓰기 사용량이 다 찼어요(인터넷 문제 아님). 내일 다시 채워져요. 계속 진행합니다.`;
    if (result.error === 'server-stt-failed') return `⚠️ ${i}번째 시도: 서버 받아쓰기에 실패했어요${result.code ? ` (오류 ${result.code})` : ''}. 인터넷 연결을 확인해 주세요. 계속 진행합니다.`;
    if (result.error === 'mic-silent') return `🎙️ ${i}번째 시도: 마이크에 소리가 전혀 들어오지 않았어요. 위쪽 "🎙️ 마이크 선택"에서 헤드셋 마이크를 골라 보세요.`;
    if (result.error === 'no-speech') return `⚠️ ${i}번째 시도에서 목소리가 들리지 않았어요. "지금 말씀하세요!"가 뜬 뒤 또렷하게 말해 주세요. 계속 진행합니다.`;
    return `⚠️ ${i}번째 시도에서 소리를 인식하지 못했어요 (${result.error}). 계속 진행합니다.`;
  }
  function sttFailText(i, result) {
    const base = __sttFailTextBase(i, result);
    return result.debug ? base + ' ' + result.debug : base;
  }


  let micWarmupPromise = null;
  function warmupMic() {
    // 태블릿/휴대폰에서는 미리 마이크를 켜지 않습니다. 블루투스 이어폰은 마이크가 켜지는 순간 '통화 모드'로 바뀌어
    // 원어민 음성이 이어폰으로 나오지 않기 때문이에요. 마이크 권한은 따라 말하기 단계에서 물어봅니다.
    // 터치 화면 기기(PC로 잘못 판정된 태블릿 포함)나 서버 받아쓰기를 쓰는 중이면 미리 켜지 않습니다.
    // 마이크가 켜져 있으면 안드로이드에서 원어민 음성이 막혀 바로 '삐'로 넘어가 버려요.
    if (isMobileDevice || (navigator.maxTouchPoints || 0) > 0 || __sttMode === 'server') return Promise.resolve(null);
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return Promise.resolve(null);
    if (!micWarmupPromise) {
      micWarmupPromise = navigator.mediaDevices.getUserMedia({ audio: true })
        .then(stream => {
          // 태블릿/모바일에서는 마이크를 계속 켜 두면 오디오가 '녹음 모드'로 바뀌어 듣기(TTS) 소리가 안 나거나 매우 작아져요.
          // 권한만 받아 두고 바로 놓아줍니다. (PC는 기존처럼 붙잡아 두어 권한 재요청을 줄입니다.)
          if (isMobileDevice && stream) stream.getTracks().forEach(t => t.stop());
          return stream;
        })
        .catch(() => null);
    }
    return micWarmupPromise;
  }

  // 채점용 단어 나누기: 숫자는 글자로 쓰든 숫자로 쓰든 같게 봐요 (four = 4, twenty-four = 24, fourth = 4th, 1990 = nineteen ninety)
  // 줄임말도 풀어서 같게 봐요 (I'm = I am, don't = do not)
  const __NUM_ONES = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19 };
  const __NUM_TENS = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
  const __NUM_SCALES = { hundred: 100, thousand: 1000, million: 1000000 };
  const __NUM_ORD = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10, eleventh: 11, twelfth: 12, thirteenth: 13, fourteenth: 14, fifteenth: 15, sixteenth: 16, seventeenth: 17, eighteenth: 18, nineteenth: 19, twentieth: 20, thirtieth: 30, fortieth: 40, fiftieth: 50, sixtieth: 60, seventieth: 70, eightieth: 80, ninetieth: 90, hundredth: 100, thousandth: 1000 };
  const __CONTRACT = { "can't": 'can not', cannot: 'can not', "won't": 'will not', "shan't": 'shall not', "ain't": 'is not', "let's": 'let us' };
  // ── 일치도는 미국 영어 기준(운영자 지시 2026-11-10): 원어민(미국)이 자연스럽게 말하면 100%가 나오게 ──
  // 원어민은 단어를 붙여서·줄여서 말하고(gonna, I'd, it's), 받아쓰기는 그 소리를 그대로 적어요.
  // 그래서 또박또박 끊어 읽는 한국식 발음보다 원어민 발음이 오히려 낮게 나오던 문제를 막으려고, 뜻과 소리가 같은 표기는 같은 단어로 봐요.
  // ① 원어민이 줄여 말한 소리 → 원래 말 (gonna = going to, wanna = want to, 'cause = because …)
  const __REDUCED = {
    gonna: 'going to', wanna: 'want to', gotta: 'got to', hafta: 'have to', hasta: 'has to', oughta: 'ought to',
    kinda: 'kind of', sorta: 'sort of', lotta: 'lot of', lotsa: 'lots of', outta: 'out of', gimme: 'give me', lemme: 'let me',
    dunno: 'do not know', "c'mon": 'come on', cmon: 'come on', "y'all": 'you all', em: 'them', cuz: 'because', coz: 'because', cos: 'because',
    til: 'until', ok: 'okay', alright: 'all right', ya: 'you', yknow: 'you know', "y'know": 'you know', whaddya: 'what do you', watcha: 'what are you',
    whatcha: 'what are you', gotcha: 'got you', betcha: 'bet you', didja: 'did you', wouldja: 'would you', couldja: 'could you',
  };
  // 같은 말인데 줄여 쓰기도 하는 것 (heard 'cause' ↔ 원문 'because'), 'till' ↔ 'until'
  const __ALSO = { cause: ['because'], till: ['until'], because: ['cause'], until: ['till', 'til'] };
  // ② 영국식 철자 → 미국식 철자 (colour = color, realise = realize, centre = center, travelled = traveled …)
  const __BRIT = {
    grey: 'gray', greys: 'grays', programme: 'program', programmes: 'programs', cheque: 'check', cheques: 'checks', tyre: 'tire', tyres: 'tires',
    mum: 'mom', mums: 'moms', mummy: 'mommy', maths: 'math', aeroplane: 'airplane', aeroplanes: 'airplanes', jewellery: 'jewelry', pyjamas: 'pajamas',
    mould: 'mold', plough: 'plow', enrol: 'enroll', enrolment: 'enrollment', fulfil: 'fulfill', fulfilment: 'fulfillment', skilful: 'skillful',
    wilful: 'willful', practise: 'practice', practised: 'practiced', practises: 'practices', practising: 'practicing', judgement: 'judgment',
    ageing: 'aging', storey: 'story', storeys: 'stories', kerb: 'curb', draught: 'draft', manoeuvre: 'maneuver', cosy: 'cozy', sceptical: 'skeptical',
    learnt: 'learned', spelt: 'spelled', dreamt: 'dreamed', burnt: 'burned', spoilt: 'spoiled', smelt: 'smelled', leapt: 'leaped', spilt: 'spilled',
    doughnut: 'donut', doughnuts: 'donuts', gaol: 'jail', moustache: 'mustache', axe: 'ax', annexe: 'annex', disc: 'disk', discs: 'disks',
  };
  function __american(w) {
    if (__BRIT[w]) return __BRIT[w];
    return w
      .replace(/^(colo|favo|hono|labo|neighbo|behavio|humo|flavo|harbo|rumo|savo|vapo|odo|endeavo|armo|parlo|vigo|rigo|tumo|splendo|cando|clamo|valo)ur/, '$1r')
      .replace(/^(real|organ|recogn|apolog|critic|memor|emphas|special|priorit|summar|final|categor|minim|maxim|optim|util|visual|character|civil|modern|normal|personal|standard|sympath|symbol|author|custom|familiar|global|hospital|ideal|legal|local|neutral|popular|terror|central|capital|harmon|immun|mobil|natural|organ|real|personal|computer|energ|fantas|general|human|industrial|journal|liberal|material|moral|rational|social|sterl|stabil|tranquil|visual|vocal|western|glamor|agon|scrutin|baptis|colon|jeopard|hypnot|item|patron|polar|vandal|fertil|steril|equal|fossil|subsid|synchron|tyrann|pressur|euthan|ostrac|anglic|american|westerni|digit|monopol|catalog|dramat|emphas)is(e|es|ed|ing|ation|ations|er|ers|able)$/, '$1iz$2')
      .replace(/^(anal|paral|catal|breathal|dial|electrol|hydrol)ys(e|es|ed|ing|er|ers)$/, '$1yz$2')
      .replace(/^(cent|theat|met|lit|fib|calib|sab|spect|somb|lust|meag|kilomet|centimet|millimet|manoeuv)re(s|d)?$/, '$1er$2')
      .replace(/^(travel|cancel|model|label|fuel|signal|level|counsel|marvel|quarrel|dial|tunnel|total|jewel|rival|channel|pedal|duel|equal|panel|shovel|snorkel|spiral|yodel|grovel|libel|refuel|initial|unravel)l(ed|ing|er|ers)$/, '$1$2')
      .replace(/^(catal|dial|anal|monol|prol|epil|homol)ogue(s|d)?$/, '$1og$2')
      .replace(/^(lic|def|off|pret)ence(s)?$/, '$1ense$2');
  }
  // ③ 소리가 같은 단어 (받아쓰기가 다른 철자로 적어도 발음은 같아요): to = too = two, for = four, know = no …
  const __HOMO = {};
  [['2', 'to', 'too'], ['4', 'for', 'fore'], ['1', 'won'], ['8', 'ate'], ['there', 'their'], ['here', 'hear'], ['know', 'no'], ['right', 'write', 'rite'],
   ['by', 'buy', 'bye'], ['see', 'sea', 'c'], ['where', 'wear', 'ware'], ['whole', 'hole'], ['our', 'hour'], ['wait', 'weight'], ['week', 'weak'], ['new', 'knew'],
   ['would', 'wood'], ['i', 'eye'], ['meet', 'meat'], ['piece', 'peace'], ['son', 'sun'], ['flower', 'flour'], ['which', 'witch'], ['whether', 'weather'],
   ['allowed', 'aloud'], ['break', 'brake'], ['made', 'maid'], ['mail', 'male'], ['plane', 'plain'], ['road', 'rode'], ['tale', 'tail'], ['through', 'threw', 'thru'],
   ['way', 'weigh'], ['night', 'knight'], ['not', 'knot'], ['blue', 'blew'], ['pair', 'pear', 'pare'], ['so', 'sew', 'sow'], ['some', 'sum'], ['steal', 'steel'],
   ['stair', 'stare'], ['heal', 'heel'], ['hi', 'high'], ['dear', 'deer'], ['fair', 'fare'], ['great', 'grate'], ['knows', 'nose'], ['principal', 'principle'],
   ['role', 'roll'], ['seen', 'scene'], ['sale', 'sail'], ['tea', 'tee', 't'], ['bear', 'bare'], ['be', 'bee', 'b'], ['sent', 'cent', 'scent'], ['die', 'dye'],
   ['flew', 'flu'], ['hair', 'hare'], ['higher', 'hire'], ['in', 'inn'], ['oh', 'owe', 'o'],
   ['ad', 'add'], ['band', 'banned'], ['cell', 'sell'], ['dew', 'due', 'do'], ['knew', 'new'], ['missed', 'mist'], ['passed', 'past'], ['rain', 'reign', 'rein'],
   ['sight', 'site', 'cite'], ['soul', 'sole'], ['stationary', 'stationery'], ['threw', 'through'], ['vary', 'very'], ['waist', 'waste'], ['weak', 'week'],
   ['wore', 'war'], ['yolk', 'yoke'], ['guessed', 'guest'], ['which', 'witch'], ['berry', 'bury'], ['merry', 'marry', 'mary'], ['than', 'then'],
   ['you', 'u', 'yew', 'ewe'], ['are', 'r'], ['why', 'y'], ['or', 'oar', 'ore'], ['aunt', 'ant'], ['board', 'bored'], ['been', 'bean'], ['build', 'billed'],
   ['cereal', 'serial'], ['choose', 'chews'], ['duel', 'dual'], ['find', 'fined'], ['flee', 'flea'], ['grown', 'groan'], ['hall', 'haul'], ['heard', 'herd'],
   ['horse', 'hoarse'], ['him', 'hymn'], ['idol', 'idle'], ['need', 'knead'], ['lesson', 'lessen'], ['loan', 'lone'], ['main', 'mane'], ['manner', 'manor'],
   ['medal', 'meddle'], ['minor', 'miner'], ['morning', 'mourning'], ['pale', 'pail'], ['pain', 'pane'], ['patience', 'patients'], ['pause', 'paws'],
   ['peak', 'peek', 'pique'], ['poll', 'pole'], ['pray', 'prey'], ['presents', 'presence'], ['profit', 'prophet'], ['wrap', 'rap'], ['real', 'reel'],
   ['ring', 'wring'], ['rows', 'rose'], ['seem', 'seam'], ['sees', 'seas', 'seize'], ['shoe', 'shoo'], ['side', 'sighed'], ['steak', 'stake'], ['sweet', 'suite'],
   ['tax', 'tacks'], ['tide', 'tied'], ['toe', 'tow'], ['vain', 'vein', 'vane'], ['weighed', 'wade'], ['worn', 'warn'], ['wine', 'whine'], ['whale', 'wail'],
   ['colonel', 'kernel'], ['counsel', 'council'], ['creek', 'creak'], ['dough', 'doe'], ['feet', 'feat'], ['fur', 'fir'], ['flare', 'flair'], ['gate', 'gait'],
   ['genes', 'jeans'], ['hey', 'hay'], ['holy', 'wholly'], ['lie', 'lye'], ['might', 'mite'], ['mousse', 'moose'], ['navel', 'naval'], ['none', 'nun'],
   ['packed', 'pact'], ['pedal', 'peddle'], ['pie', 'pi'], ['pour', 'pore'], ['raise', 'rays', 'raze'], ['root', 'route'], ['sign', 'sine'], ['sleigh', 'slay'],
   ['sore', 'soar'], ['style', 'stile'], ['straight', 'strait'], ['tense', 'tents'], ['thrown', 'throne'], ['told', 'tolled'], ['veil', 'vale'], ['wave', 'waive'],
   ['wrote', 'rote'], ['queue', 'cue', 'q'], ['cheap', 'cheep'], ['chilly', 'chili', 'chile'], ['cymbal', 'symbol'],
   ['hare', 'hair'], ['jewel', 'joule'], ['knit', 'nit'], ['knob', 'nob'], ['knock', 'nock'], ['mall', 'maul'],
   ['muscle', 'mussel'], ['rack', 'wrack'], ['rest', 'wrest'], ['sole', 'soul'], ['tail', 'tale'], ['weather', 'whether'], ['wear', 'where']].forEach(g => g.forEach(w => { if (!__HOMO[w]) __HOMO[w] = g[0]; }));
  // ⑤ 줄임말과 소리가 같은 단어 (받아쓰기가 your / you're, its / it's 처럼 다르게 적어도 같은 소리예요) — 운영자 지시 2026-11-13
  //   줄임말을 풀어서(you're = you are) 비교한 점수와, 이 표로 한 단어로 묶어서 비교한 점수 중 높은 쪽을 써요
  const __CHOMO = {};
  [['your', "you're", 'yore'], ['its', "it's"], ['were', "we're"], ['whose', "who's"], ['there', 'their', "they're"], ['theirs', "there's"],
   ['aisle', 'isle', "i'll"], ['heal', 'heel', "he'll"], ['wheel', "we'll"], ['weed', "we'd"], ['heed', "he'd"], ['yule', "you'll"], ['weave', "we've"],
   ['eyed', "i'd"], ['wont', "won't"], ['lets', "let's"], ['shell', "she'll"]].forEach(g => g.forEach(w => { __CHOMO[w] = g[0]; }));
  // 대명사 뒤 's · 'd 는 두 가지 뜻이라 둘 다 맞게 봐요 (it's = it is / it has, I'd = I would / I had)
  const __PRON = /^(i|you|he|she|it|we|they|that|this|there|here|what|where|who|when|why|how|everyone|everybody|somebody|someone|nobody|nothing|something|everything|let)$/;
  function __numKind(w) {
    if (__NUM_ONES[w] != null) return 'ones';
    if (__NUM_TENS[w] != null) return 'tens';
    if (__NUM_SCALES[w] != null) return 'scale';
    if (__NUM_ORD[w] != null) return 'ord';
    return null;
  }
  // 1100~2099처럼 연도로 읽는 네 자리 숫자는 두 마디로 나눠요 (1990 → 19 90, 2026 → 20 26) — 어느 쪽으로 읽어도 맞게
  function __numKeys(n, ord) {
    const sfx = ord ? '#' : '';
    if (!ord && n >= 1100 && n <= 2099 && n % 100 >= 10 && !(n >= 2000 && n < 2010)) return [String(Math.floor(n / 100)), String(n % 100)];
    return [String(n) + sfx];
  }
  // → 단어 [{ k: 비교 열쇠, r: 원래 글자(붙여 쓰기 비교용), alt: [같게 볼 열쇠], d: 화면에 보일 글자 }]
  function __scoreTokens(s, keep) {
    let t = String(s || '').toLowerCase()
      .replace(/[‘’ʼ`]/g, "'")
      .replace(/(\d),(?=\d{3}\b)/g, '$1')       // 1,000 → 1000
      .replace(/(\d)\.(\d)/g, '$1 point $2')     // 3.5 → 3 point 5
      .replace(/(\d+(?:\s+point\s+\d+)?)\s*%/g, '$1 percent')
      .replace(/\$\s*(\d+)/g, '$1 dollars')
      .replace(/[-–—/:]/g, ' ')
      .replace(/[^a-z0-9'\s]/g, '');
    const raw = t.split(/\s+/).map(w => w.replace(/^'+|'+$/g, '')).filter(Boolean);
    const words = [];
    raw.forEach(w => {
      if (keep && __CHOMO[w]) { words.push({ w: __CHOMO[w], d: w }); return; } // ⑤ 줄임말과 소리가 같은 단어
      const push = (x, d, alt) => x.split(' ').forEach((p, k) => words.push({ w: __american(p), d: k ? '' : d, alt: k === x.split(' ').length - 1 ? alt : undefined }));
      if (__REDUCED[w]) { push(__REDUCED[w], w); return; }
      let x = __CONTRACT[w];
      if (x) { push(x, w); return; }
      let m = w.match(/^([a-z]+)'s$/);
      if (m && __PRON.test(m[1])) { push(m[1] + ' is', w, ['has']); return; }
      m = w.match(/^([a-z]+)'d$/);
      if (m && __PRON.test(m[1])) { push(m[1] + ' would', w, ['had']); return; }
      x = w.replace(/n't$/, ' not').replace(/'m$/, ' am').replace(/'re$/, ' are').replace(/'ve$/, ' have').replace(/'ll$/, ' will');
      if (x === w) { words.push({ w: __american(w), d: w, alt: __ALSO[w] }); return; }
      push(x, w); // 화면에는 원래 모양(I'm)으로 보여줘요
    });
    const out = [];
    const add = (k, d, alt, r) => out.push({ k: __HOMO[k] || k, r: r || k, d, alt: alt && alt.map(a => __HOMO[a] || a) });
    for (let i = 0; i < words.length;) {
      const w = words[i].w;
      let m = w.match(/^(\d+)(st|nd|rd|th)$/);
      if (m) { __numKeys(Number(m[1]), true).forEach((k, q) => add(k, q ? '' : words[i].d)); i++; continue; }
      if (/^\d+$/.test(w)) { __numKeys(Number(w), false).forEach((k, q) => add(k, q ? '' : words[i].d)); i++; continue; }
      if (!__numKind(w)) { add(w, words[i].d, words[i].alt); i++; continue; }
      // 글자로 쓴 숫자 덩어리 읽기: twenty four · one hundred and five · twenty-first
      let total = 0, cur = 0, last = null, j = i, ord = false;
      while (j < words.length) {
        const x = words[j].w, kind = __numKind(x);
        if (x === 'and' && last === 'scale' && j + 1 < words.length && __numKind(words[j + 1].w)) { j++; continue; }
        if (!kind) break;
        if (kind === 'ord') {
          const v = __NUM_ORD[x];
          if (v >= 100) { if (!(last === 'ones' || last === 'tens')) break; cur = (cur || 1) * v; if (v >= 1000) { total += cur; cur = 0; } }
          else if (v < 10 && last === 'tens') cur += v;
          else if (last === null || last === 'scale') cur += v;
          else break;
          ord = true; j++; break;
        }
        if (kind === 'ones') { const v = __NUM_ONES[x]; if (last === 'tens' && v > 0 && v < 10) cur += v; else if (last === null || last === 'scale') cur += v; else break; }
        else if (kind === 'tens') { if (last === null || last === 'scale') cur += __NUM_TENS[x]; else break; }
        else { const v = __NUM_SCALES[x]; if (!(last === 'ones' || last === 'tens') || cur === 0) break; if (v === 100) cur *= 100; else { total += cur * v; cur = 0; } }
        last = kind; j++;
      }
      if (j === i) { add(w, words[i].d); i++; continue; }
      const disp = words.slice(i, j).map(o => o.d).filter(Boolean).join(' ');
      __numKeys(total + cur, ord).forEach((k, q) => add(k, q ? '' : disp, undefined, j === i + 1 ? w : undefined)); // 한 단어 숫자는 붙여 쓰기 비교에 원래 글자(one)를 써요
      i = j;
    }
    return out;
  }
  // ④ 붙여 쓰기·띄어 쓰기만 다른 말은 같게 (every day = everyday, any more = anymore, high school = highschool)
  function __joinSplit(A, B) {
    const one = new Set(B.map(x => x.r));
    const out = [];
    for (let i = 0; i < A.length; i++) {
      if (i + 1 < A.length && !one.has(A[i].r) && one.has(A[i].r + A[i + 1].r)) {
        const r = A[i].r + A[i + 1].r;
        out.push({ k: __HOMO[r] || r, r, d: [A[i].d, A[i + 1].d].filter(Boolean).join(' ') }); i++;
      } else out.push(A[i]);
    }
    return out;
  }
  const __same = (a, b) => a.k === b.k || !!(a.alt && a.alt.includes(b.k)) || !!(b.alt && b.alt.includes(a.k));
  // 줄임말을 풀어서 비교한 점수와, 줄임말·소리가 같은 단어를 한 단어로 묶어 비교한 점수 중 높은 쪽(같으면 풀어서 비교한 쪽)
  function compareWords(target, heard) {
    const a = __compareOnce(target, heard, false);
    if (a.score >= 100 || !__keepHelps(target, heard)) return a;
    const b = __compareOnce(target, heard, true);
    return b.score > a.score ? b : a;
  }
  // 원문과 받아쓴 말에 같은 소리의 다른 철자(your ↔ you're …)가 함께 있을 때만 한 단어로 묶어 비교해요
  // (줄임말을 빼먹고 말했을 때 점수가 오르지 않게)
  function __keepHelps(target, heard) {
    const forms = s => { const m = {}; String(s || '').toLowerCase().replace(/[‘’ʼ`]/g, "'").replace(/[^a-z'\s]/g, ' ').split(/\s+/).forEach(w => { w = w.replace(/^'+|'+$/g, ''); const k = __CHOMO[w]; if (k) (m[k] = m[k] || []).push(w); }); return m; };
    const T = forms(target), H = forms(heard);
    return Object.keys(T).some(k => H[k] && T[k].join(' ') !== H[k].join(' ')); // 철자나 순서가 다르면
  }
  function __compareOnce(target, heard, keep) {
    let tw = __scoreTokens(target, keep);
    let hw = __scoreTokens(heard, keep);
    tw = __joinSplit(tw, hw); hw = __joinSplit(hw, tw);
    const dp = Array.from({ length: tw.length + 1 }, () => new Array(hw.length + 1).fill(0));
    for (let i = tw.length - 1; i >= 0; i--)
      for (let j = hw.length - 1; j >= 0; j--)
        dp[i][j] = __same(tw[i], hw[j]) ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);

    const span = (cls, o) => (o.d ? `<span class="${cls}">${escapeHTML(o.d)}</span>` : '');
    let i = 0, j = 0, html = '', matched = 0;
    while (i < tw.length && j < hw.length) {
      if (__same(tw[i], hw[j])) { html += span('w-ok', tw[i]); matched++; i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) { html += span('w-miss', tw[i]); i++; }
      else { html += span('w-extra', hw[j]); j++; }
    }
    while (i < tw.length) { html += span('w-miss', tw[i]); i++; }
    while (j < hw.length) { html += span('w-extra', hw[j]); j++; }

    const score = tw.length ? Math.round((matched / tw.length) * 100) : 0;
    return { score, html, matched, total: tw.length };
  }


  // onAttempt(기록): 반복 한 번이 끝날 때마다 호출(회원 화면에서 연습 기록을 서버에 보내는 데 사용).
  //   { mode:'listen' } 마이크 없이 듣기만 / { mode:'mic', ok:true, heard, score } 따라 말하기 성공 / { mode:'mic', ok:false, error }
  function buildShadowingControls(targetText, onAttempt) {
    const wrap = document.createElement('div');
    wrap.innerHTML = `
      <div class="controls">
        <select class="rate-select">
          <option value="1.2" selected>빠르게</option>
          <option value="1">보통 속도</option>
          <option value="0.8">약간 천천히</option>
          <option value="0.6">천천히</option>
        </select>
        <span class="repeat-field" style="display:flex; align-items:center; gap:4px;">
          <input type="number" class="repeat-input" min="1" max="30" value="20" style="width:52px; background:var(--input-bg); border:1px solid var(--border); border-radius:8px; color:var(--text); padding:6px 8px; font-size:0.82rem; font-family:inherit;">
          <span style="font-size:0.78rem; color:var(--muted);">회 반복</span>
        </span>
        <label class="mic-toggle-label" style="display:flex; align-items:center; gap:4px; font-size:0.78rem; color:var(--muted); cursor:${hasSTT ? 'pointer' : 'not-allowed'};" title="${hasSTT ? '마이크가 안 되거나 오류가 계속 나면 체크를 꺼서 듣기만 연습하세요.' : '이 브라우저는 마이크 녹음을 지원하지 않아요. 최신 Chrome·Edge·Safari로 열어주세요.'}">
          <input type="checkbox" class="mic-toggle" ${hasSTT ? 'checked' : 'disabled'}> 🎙️ 마이크 사용
        </label>
        <button class="btn-primary btn-small practice-btn" ${hasTTS ? '' : 'disabled title="이 브라우저는 TTS를 지원하지 않습니다"'}>▶ 연습 시작</button>
        <span class="repeat-count-badge" style="display:none;"></span>
        <span class="score-badge" style="display:none;"></span>
      </div>
      <div class="heard" style="display:none;"></div>
      <div class="word-compare"></div>
    `;
    const practiceBtn = wrap.querySelector('.practice-btn');
    const rateSelect = wrap.querySelector('.rate-select');
    const repeatInput = wrap.querySelector('.repeat-input');
    const micToggle = wrap.querySelector('.mic-toggle');
    const scoreBadge = wrap.querySelector('.score-badge');
    const repeatCountBadge = wrap.querySelector('.repeat-count-badge');
    const heardEl = wrap.querySelector('.heard');
    const compareEl = wrap.querySelector('.word-compare');

    let runState = { stopped: true, activeRecognition: null };
    let shadowingCount = 0, attemptSeq = 0;
    let practiceSession = '';
    function reportAttempt(rec) {
      if (typeof onAttempt !== 'function') return;
      try { onAttempt(Object.assign({ target: targetText, at: new Date().toISOString(), session: practiceSession }, rec)); } catch (e) {}
    }

    function speakOnce(rate) {
      return speakText(targetText, rate);
    }

    let sharedRecognition = null;
    function getSharedRecognition() {
      if (!sharedRecognition) {
        sharedRecognition = new SpeechRecognitionCtor();
        sharedRecognition.lang = 'en-US';
        sharedRecognition.interimResults = false;
        sharedRecognition.maxAlternatives = 1;
      }
      return sharedRecognition;
    }

    function runBrowserRecognition(onReady) {
      return new Promise((resolve) => {
        let settled = false, heard = null, lastError = null;
        const settle = (val) => { if (!settled) { settled = true; clearTimeout(hardStop); resolve(__attachPron(val, cap, targetText)); } }; // 🗣️ 발음 평가 붙이기

        const recognition = getSharedRecognition();
        runState.activeRecognition = recognition;
        // 긴 문장도 끝까지: Chrome이 짧게 쉬는 곳에서 스스로 끝내지 않게 이어 듣고, 말하는 동안 글자를 받아 끝 단어까지 말했는지 알아봐요
        const patient = patientFor(targetText);
        patient.state = { said: false };
        const cap = __pronWanted(targetText) ? __makeCapture() : null; // 🗣️ 발음 평가용으로 같이 녹음
        patient.capture = cap;
        recognition.continuous = true;
        recognition.interimResults = true;

        // 마이크가 완전히 닫힌 뒤(onend)에만 다음 단계로 넘어갑니다. 예전에는 오류(onerror)가 나는 즉시 넘어가서
        // 마이크가 아직 열려 있는 채로 다음 반복이 시작됐고, 그러면 다음 마이크가 바로 실패해서
        // 말할 틈 없이 원어민 음성만 반복되는 문제가 있었어요.
        const hardStop = setTimeout(() => {
          try { recognition.abort(); } catch (e) {}
          setTimeout(() => settle(heard ? { ok: true, heard } : { ok: false, error: lastError || 'no-speech' }), 1000);
        }, 60000);
        let stopOnSilence = null;
        recognition.onstart = async () => {
          if (onReady) onReady();
          try { await playBeep(); } catch (e) {}   // "지금 말씀하세요!"와 함께 삐 — 삐가 끝난 뒤부터 목소리를 재요
          if (!settled) stopOnSilence = __stopRecognitionOnSilence(recognition, SILENCE_MS, patient);
        };
        recognition.onresult = (event) => {
          heard = Array.from(event.results).map(r => r[0].transcript).join(' ').replace(/\s+/g, ' ').trim() || heard;
          if (heardToEnd(targetText, heard)) patient.state.said = true;
        };
        recognition.onerror = (event) => { lastError = event.error; };
        recognition.onend = () => { if (stopOnSilence) stopOnSilence(); settle(heard ? { ok: true, heard } : { ok: false, error: lastError || 'no-speech' }); };
        const tryStart = (canRetry) => {
          try { recognition.start(); }
          catch (e) {
            // 이전 인식이 아직 정리 중이면 잠깐 기다렸다가 한 번 더 시도합니다.
            if (canRetry) { try { recognition.abort(); } catch (_) {} setTimeout(() => tryStart(false), 700); }
            else settle({ ok: false, error: 'start-failed' });
          }
        };
        tryStart(true);
      });
    }

    // 따라 말하기 한 번: 평소엔 브라우저 내장 음성 인식, 이 기기에서 그게 안 되면 서버 받아쓰기.
    function runOneRecognition(onReady) {
      // '삐'는 마이크가 켜져 "🗣️ 지금 말씀하세요!"가 뜨는 순간에 나요 ("마이크 준비 중"에는 소리 없음)
      if (__sttMode === 'server') {
        const p = recordAndTranscribe(targetText, onReady, { beepOnReady: true, patient: patientFor(targetText) });
        return p.then(result => {
          if (noteServerSTTResult(result)) result.switchedToBrowser = true;
          return result;
        });
      }
      return Promise.resolve(runState.stopped ? { ok: false, error: 'aborted' } : runBrowserRecognition(onReady)).then(result => {
        if (noteBrowserSTTResult(result)) result.switchedToServer = true;
        return result;
      });
    }

    function micPermissionErrorHTML(errorCode) {
      if (errorCode === 'not-allowed' || errorCode === 'service-not-allowed') {
        if (location.protocol === 'file:') {
          return '⚠️ 마이크 권한이 계속 다시 요청돼요. 이 파일을 직접 열어서 쓸 때(file://) 크롬이 마이크 허용 상태를 저장하지 못해서 생기는 문제예요.<br>'
            + '해결 방법: 주소창의 🔒/카메라 아이콘을 눌러 "이 사이트에서 항상 허용"으로 바꿔보시거나, https 주소로 배포해서 사용해주세요. "🎙️ 마이크 사용" 체크를 끄면 듣기만으로도 계속 연습할 수 있어요.';
        }
        return '⚠️ 마이크 권한이 거부됐어요. 주소창의 🔒 아이콘을 눌러 마이크 권한을 "허용"으로 바꾸거나, "🎙️ 마이크 사용" 체크를 끄고 듣기만으로 연습해보세요.';
      }
      return null;
    }

    // 듣기(TTS)와 따라 말하기(마이크)를 버튼 하나로 합친 연습 루프입니다.
    // "🎙️ 마이크 사용" 체크가 꺼져 있으면(마이크가 안 될 때) 마이크 단계는 건너뛰고 듣기만 반복합니다.
    function stopThisCard() {
      runState.stopped = true;
      stopVoice(); stopServerSTT();
      if (runState.activeRecognition) { try { runState.activeRecognition.abort(); } catch (e) {} }
      practiceBtn.textContent = '▶ 연습 시작';
      stopOutputKeepAlive();
      if (__activeShadowStop === stopThisCard) __activeShadowStop = null;
    }

    practiceBtn.addEventListener('click', async () => {
      if (!runState.stopped) { stopThisCard(); return; }
      if (!hasTTS) return;
      // 다른 카드가 재생 중이면 그 카드의 반복을 완전히 멈춘 뒤 시작합니다(두 문장 소리가 겹치지 않게).
      if (__activeShadowStop && __activeShadowStop !== stopThisCard) __activeShadowStop();
      __activeShadowStop = stopThisCard;
      __activePracticeWrap = wrap;
      stopVoice();
      // 태블릿: 버튼을 누른 바로 이 순간(마이크 권한 대기 등 await 이전)에 음성 재생을 깨워야 소리가 납니다.
      unlockVoice();
      __dingPending = true; // 이번에 누른 뒤 첫 원어민 음성 앞에 '띵동' (무음 흘리기는 효과가 없어 뺐어요)

      let count = parseInt(repeatInput.value, 10);
      if (!count || count < 1) count = 1;
      if (count > 30) count = 30;
      repeatInput.value = count;

      const useMic = hasSTT && micToggle.checked;
      const rate = parseFloat(rateSelect.value);

      runState = { stopped: false, activeRecognition: null };
      practiceSession = Date.now().toString(36);
      heardEl.style.display = 'none';
      scoreBadge.style.display = 'none';
      compareEl.innerHTML = '';

      if (useMic) await warmupMic();
      let silentStreak = 0, failStreak = 0;

      for (let i = 1; i <= count; i++) {
        if (runState.stopped) break;
        practiceBtn.textContent = `⏹ 정지 (${i}/${count})`;
        __dingPending = true; // 반복할 때마다 원어민 음성 앞에 '띵동'
        await speakOnce(parseFloat(rateSelect.value) || rate); // 반복마다 지금 선택된 속도로(반복 중에 바꿔도 바로 반영)
        if (runState.stopped) break;
        if (!useMic) reportAttempt({ mode: 'listen', rep: i, of: count });

        if (useMic) {
          practiceBtn.textContent = `⏹ 정지 · 마이크 준비 중 (${i}/${count})`;
          const result = await runOneRecognition(() => {
            if (!runState.stopped) practiceBtn.textContent = `⏹ 정지 · 🗣️ 지금 말씀하세요! (${i}/${count})`;
          });
          if (runState.stopped) break;

          if (result.ok) {
            shadowingCount++;
            repeatCountBadge.style.display = 'inline-flex';
            repeatCountBadge.textContent = `🗣️ 따라 말한 횟수 ${shadowingCount}`;

            heardEl.style.display = 'block';
            heardEl.textContent = `👂 인식된 발음 (${i}/${count}): "${result.heard}"`;
            const base = compareWords(speechText(targetText), result.heard); // 한글 메모는 채점에서 빼요
            const showScore = (r) => {
              compareEl.innerHTML = r.html;
              scoreBadge.style.display = 'inline-flex';
              scoreBadge.textContent = `일치도 ${r.score}%`;
              scoreBadge.className = 'score-badge ' + (r.score >= 85 ? 'good' : r.score >= 60 ? 'mid' : 'bad');
            };
            // 🗣️ 발음 평가: 서버 받아쓰기는 이미 결과가 왔고, PC Chrome은 조금 뒤에 와요 → 오면 점수를 고쳐 보여주고 기록해요
            const seq = ++attemptSeq;
            const finish = (pron) => {
              const r = __applyPron(base, pron);
              if (seq === attemptSeq) showScore(r);
              reportAttempt({ mode: 'mic', ok: true, heard: result.heard, score: r.score, rep: i, of: count });
            };
            if (result.pronP) { showScore(base); __withTimeout(result.pronP, 6000).then(finish); }
            else finish(result.pron);
            silentStreak = 0; failStreak = 0;
          } else {
            reportAttempt({ mode: 'mic', ok: false, error: result.error || result.code || 'fail', rep: i, of: count });
            const permHTML = micPermissionErrorHTML(result.error);
            heardEl.style.display = 'block';
            if (permHTML) {
              heardEl.innerHTML = permHTML;
              break; // 권한 문제는 반복해도 소용없으니 멈춥니다 (마이크 사용 체크를 끄면 계속 진행 가능)
            }
            heardEl.textContent = sttFailText(i, result);
            if (result.error === 'mic-silent') silentStreak++; else silentStreak = 0;
            if (result.error === 'no-speech' || result.error === 'mic-silent') failStreak++; else failStreak = 0;
            // 마이크에 소리가 계속 안 들어오면 20번을 헛돌지 않고 멈춰서 마이크를 바꾸도록 안내해요.
            if (silentStreak >= 2 || failStreak >= 4) {
              heardEl.innerHTML = MIC_HELP_HTML;
              const picker = document.querySelector('.mic-picker');
              if (picker) { picker.classList.add('mic-picker-alert'); picker.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
              break;
            }
          }
        }

        // 따라 말하기가 끝나면 바로 다음 원어민 음성으로 넘어가요 (듣기만 할 때는 0.5초 쉬고)
        if (!runState.stopped && i < count) await new Promise(r => setTimeout(r, useMic ? 100 : 500));
      }
      runState.stopped = true;
      runState.activeRecognition = null;
      if (!__activeShadowStop || __activeShadowStop === stopThisCard) { stopOutputKeepAlive(); __activeShadowStop = null; }
      practiceBtn.textContent = '▶ 연습 시작';
    });

    return wrap;
  }

  if ('speechSynthesis' in window) window.speechSynthesis.onvoiceschanged = () => window.speechSynthesis.getVoices();

  function isSecureContextForMic() {
    const isLocalhost = ['localhost', '127.0.0.1'].includes(location.hostname);
    return location.protocol === 'https:' || isLocalhost;
  }

  /* ===================== x: / o: / w: 텍스트 파서 (공용) ===================== */
  // "x:", "x-", "x " 뿐 아니라 "[x]"(대괄호, 뒤에 공백 있어도/없어도) 형식도 인식합니다.
  const X_PREFIX_RE = /^(?:\[x\]\s*|x\s*(?:[:：\-－]\s*|\s+))/i;
  const O_PREFIX_RE = /^(?:\[o\]\s*|o\s*(?:[:：\-－]\s*|\s+))/i;
  const W_PREFIX_RE = /^(?:\[w\]\s*|w\s*(?:[:：\-－]\s*|\s+))/i;
  const ARROW_LEAD_RE = /^(?:-+>|=+>|→|⇒|➡️?|➔|➜|⟶)\s*/; // 줄 맨 앞 화살표
  const ARROW_MID_RE = /\s*(?:-+>|=+>|→|⇒|➡️?|➔|➜|⟶)\s*/;      // 줄 가운데 화살표

  function parseFeedbackBlock(text, pairMode) {
    const lines = text.split('\n');
    const newSentences = [];
    const newWords = [];
    let pendingX = '';
    let lastPlain = null; // 짝 모드가 꺼져 있을 때: 바로 위의 그냥 문장 줄 (다음 줄이 화살표면 그 줄을 고친 것)
    let pendingPairX = null;
    lines.forEach(raw => {
      const line = raw.trim();
      if (!line || line.startsWith('#')) return;
      const prevPlain = lastPlain; lastPlain = null;
      // 화살표 줄 "-> I'm happy." = 바로 위 줄(교정 전)을 고친 문장. 한 줄 "happy -> I'm happy."도 같은 한 세트예요. 화살표는 지워요.
      if (ARROW_LEAD_RE.test(line) && !X_PREFIX_RE.test(line) && !O_PREFIX_RE.test(line)) {
        const o = line.replace(ARROW_LEAD_RE, '').trim();
        const x = pendingPairX !== null ? pendingPairX : pendingX;
        if (!x && prevPlain && o) { prevPlain.x = prevPlain.o; prevPlain.o = o; return; } // 짝 모드가 꺼져 있어도 바로 위 줄과 한 세트
        if (o) newSentences.push(x ? { x, o, hideX: !!pairMode } : { x: '', o });
        else if (x) newSentences.push({ x: '', o: x });
        pendingPairX = null; pendingX = '';
        return;
      }
      if (ARROW_MID_RE.test(line) && !X_PREFIX_RE.test(line) && !O_PREFIX_RE.test(line) && !W_PREFIX_RE.test(line)) {
        if (pendingPairX !== null) { newSentences.push({ x: '', o: pendingPairX }); pendingPairX = null; }
        const parts = line.split(ARROW_MID_RE).map(s => s.trim()).filter(Boolean);
        const o = parts[parts.length - 1] || '', x = parts.length > 1 ? parts[0] : '';
        if (o) newSentences.push(x ? { x, o, hideX: !!pairMode } : { x: '', o });
        pendingX = '';
        return;
      }
      if (X_PREFIX_RE.test(line)) {
        pendingX = line.replace(X_PREFIX_RE, '');
      } else if (O_PREFIX_RE.test(line)) {
        const o = line.replace(O_PREFIX_RE, '');
        if (o) newSentences.push({ x: pendingX, o });
        pendingX = '';
      } else if (W_PREFIX_RE.test(line)) {
        const w = line.replace(W_PREFIX_RE, '');
        if (w) newWords.push(w);
      } else if (pairMode) {
        if (pendingPairX === null) {
          pendingPairX = line;
        } else {
          newSentences.push({ x: pendingPairX, o: line, hideX: true });
          pendingPairX = null;
        }
      } else {
        const item = { x: pendingX, o: line };
        newSentences.push(item);
        if (!pendingX) lastPlain = item;
        pendingX = '';
      }
    });
    if (pendingPairX !== null) {
      newSentences.push({ x: '', o: pendingPairX });
    }
    return { newSentences, newWords };
  }

  // 이미 저장된 문장/단어에 "[x]", "[o]", "x:", "o:" 같은 접두어가 실수로 남아있어도
  // 화면에 보여줄 때는 항상 깔끔하게 지워서 보여줍니다(과거에 저장된 데이터도 자동으로 교정됨).
  function stripLeadingLabel(text) {
    if (!text) return text;
    return String(text).trim().replace(ARROW_LEAD_RE, '').replace(X_PREFIX_RE, '').replace(O_PREFIX_RE, '').replace(W_PREFIX_RE, '').replace(ARROW_LEAD_RE, '').trim();
  }

  function parseWordsBlock(text) {
    return text
      .split(/[,\n]+/)
      .flatMap(chunk => chunk.trim().split(/\s+/))
      .map(w => w.replace(W_PREFIX_RE, '').trim())
      .filter(Boolean);
  }

  /* ===================== 문법 설명 엔진 (오프라인, 패턴 기반) ===================== */
  function normWords(s) {
    return s.toLowerCase().replace(/[.,!?;:]/g, '').split(/\s+/).filter(Boolean);
  }

  const BE_VERBS = ['am', 'is', 'are', 'was', 'were', 'be', 'been', 'being'];
  const AUX_VERBS = ['do', 'does', 'did', 'have', 'has', 'had', 'will', 'would', 'can', 'could', 'should', 'must', 'may', 'might', 'shall'];
  const MODAL_TO_PHRASES = ["have to", "has to", "had to", "need to", "needs to", "want to", "wants to", "going to", "used to", "try to", "tries to", "love to", "like to", "plan to", "planning to", "decide to", "decided to"];
  const PREPOSITIONS = ['to', 'at', 'in', 'on', 'for', 'of', 'with', 'from', 'by', 'about', 'into', 'onto', 'over', 'under', 'between', 'among', 'through', 'during', 'after', 'before', 'around', 'near', 'without', 'against', 'toward', 'towards', 'across'];
  const ARTICLES = ['a', 'an', 'the'];
  const PRONOUNS = ['i', 'you', 'he', 'she', 'it', 'we', 'they', 'me', 'him', 'her', 'us', 'them', 'this', 'that', 'these', 'those'];
  const COMMON_VERBS = ['go', 'goes', 'went', 'come', 'comes', 'came', 'get', 'gets', 'got', 'take', 'takes', 'took', 'make', 'makes', 'made', 'do', 'does', 'did', 'have', 'has', 'had', 'eat', 'eats', 'ate', 'play', 'plays', 'played', 'study', 'studies', 'studied', 'work', 'works', 'worked', 'watch', 'watches', 'watched', 'meet', 'meets', 'met', 'see', 'sees', 'saw', 'visit', 'visits', 'visited', 'buy', 'buys', 'bought', 'read', 'reads', 'stay', 'stays', 'stayed', 'feel', 'feels', 'felt', 'think', 'thinks', 'thought', 'know', 'knows', 'knew', 'say', 'says', 'said', 'tell', 'tells', 'told', 'give', 'gives', 'gave', 'use', 'uses', 'used', 'find', 'finds', 'found', 'want', 'wants', 'wanted', 'need', 'needs', 'needed', 'try', 'tries', 'tried', 'call', 'calls', 'called', 'ask', 'asks', 'asked', 'wear', 'wears', 'wore', 'sleep', 'sleeps', 'slept', 'run', 'runs', 'ran', 'walk', 'walks', 'walked', 'talk', 'talks', 'talked', 'speak', 'speaks', 'spoke', 'write', 'writes', 'wrote', 'listen', 'listens', 'listened', 'live', 'lives', 'lived'];
  const VERB_HINTS_SUFFIX = /(ed|ing|s)$/;

  function isPrep(w) { return PREPOSITIONS.includes(w); }
  function isArticle(w) { return ARTICLES.includes(w); }
  function isBe(w) { return BE_VERBS.includes(w); }
  function isAux(w) { return AUX_VERBS.includes(w); }
  function isPronoun(w) { return PRONOUNS.includes(w); }
  function looksLikeVerb(w) { return COMMON_VERBS.includes(w) || isBe(w) || isAux(w) || VERB_HINTS_SUFFIX.test(w); }

  function diffWordOps(xw, ow) {
    const n = xw.length, m = ow.length;
    const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i][j] = xw[i] === ow[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    const raw = [];
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (xw[i] === ow[j]) { raw.push({ type: 'same', xw: xw[i], ow: ow[j] }); i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) { raw.push({ type: 'del', xw: xw[i] }); i++; }
      else { raw.push({ type: 'ins', ow: ow[j] }); j++; }
    }
    while (i < n) { raw.push({ type: 'del', xw: xw[i] }); i++; }
    while (j < m) { raw.push({ type: 'ins', ow: ow[j] }); j++; }

    const ops = [];
    let k = 0;
    while (k < raw.length) {
      if (raw[k].type === 'same') { ops.push({ type: 'same', words: [raw[k].xw] }); k++; continue; }
      let dels = [], inss = [];
      while (k < raw.length && raw[k].type === 'del') { dels.push(raw[k].xw); k++; }
      while (k < raw.length && raw[k].type === 'ins') { inss.push(raw[k].ow); k++; }
      if (dels.length && inss.length) ops.push({ type: 'replace', from: dels, to: inss });
      else if (dels.length) ops.push({ type: 'delete', words: dels });
      else if (inss.length) ops.push({ type: 'insert', words: inss });
    }
    return ops;
  }

  function describeReplace(fromArr, toArr) {
    const from = fromArr.join(' '), to = toArr.join(' ');
    const TENSE_PAIRS = [["don't", "didn't"], ["doesn't", "didn't"], ["isn't", "wasn't"], ["aren't", "weren't"],
      ["is", "was"], ["are", "were"], ["am", "was"], ["do", "did"], ["does", "did"], ["will", "would"]];
    for (const [pres, past] of TENSE_PAIRS) {
      if (from === pres && to === past) {
        return `📌 시제(때) 오류 — "${pres}" → "${past}"\n동사 "${pres}"는 현재 시제인데, 이 문장은 이미 지나간 일(과거)을 말하고 있어요. 영어는 동사 자체의 형태를 바꿔서 시제를 나타내므로, 과거의 일에는 반드시 과거형 "${past}"를 써야 해요. 한국어는 "나는 어제 학교에 가요"처럼 시간부사만 바꿔도 되지만, 영어는 그렇게 하면 문법 오류가 됩니다.`;
      }
    }
    if (fromArr.length === 1 && toArr.length === 1) {
      const f = fromArr[0], t = toArr[0];
      if ((t === f + 's' || t === f + 'es') && !isBe(f) && !isAux(f) && !looksLikeVerb(f)) {
        return `📌 명사의 수(단수/복수) 오류 — "${f}" → "${t}"\n영어 명사는 하나(단수)인지 여럿(복수)인지에 따라 형태가 달라져요. 가리키는 대상이 두 개 이상이라면 명사 끝에 -s(또는 -es)를 붙여 복수형으로 써야 해요. 한국어 명사는 단/복수에 따라 형태가 거의 바뀌지 않아서("사과 한 개"나 "사과 여러 개"나 둘 다 "사과") 한국인 학습자가 자주 놓치는 부분이에요.`;
      }
      if ((t === f + 's' || t === f + 'es') && (looksLikeVerb(f) || looksLikeVerb(t))) {
        return `📌 주어-동사 수일치 오류 — "${f}" → "${t}"\n주어가 3인칭 단수(he, she, it 또는 사람/사물 이름 하나)일 때, 현재 시제 동사에는 반드시 -s(또는 -es)를 붙여야 해요. 그래서 동사원형 "${f}"가 아니라 "${t}"가 맞는 형태예요. 주어가 I, you, we, they이거나 복수일 때는 -s를 붙이지 않는다는 점도 함께 기억해두세요.`;
      }
      if (isPrep(f) && isPrep(t)) {
        return `📌 전치사 오류 — "${f}" → "${t}"\n전치사는 뜻이 비슷해 보여도 쓰임이 서로 다른 경우가 많아서, 문맥에 맞는 전치사를 골라 써야 해요. 이 문장에서는 "${f}"가 아니라 "${t}"를 쓰는 것이 관용적으로(원어민들이 실제로 쓰는 방식으로) 자연스러워요. 전치사는 규칙보다 표현 단위(연어, collocation)로 통째로 외워두는 게 좋아요.`;
      }
      if (isArticle(f) || isArticle(t)) {
        return `📌 관사 오류 — "${f}" → "${t}"\n영어는 명사 앞에 무엇을 쓰는지(a/an, the, 또는 아무것도 안 씀)로 그 명사가 "특정한 것"인지 "막연한 하나"인지를 구분해요. 한국어에는 관사 개념이 없어서 자주 실수하는 부분인데, 여기서는 "${t}"를 쓰는 것이 맞아요.`;
      }
      if (isPronoun(f) || isPronoun(t)) {
        return `📌 대명사/인칭 오류 — "${f}" → "${t}"\n문장 속 주어나 목적어 역할에 맞는 대명사 형태를 써야 해요. "${f}" 대신 "${t}"를 쓰는 것이 문맥(주격/목적격 또는 가리키는 대상)에 맞아요.`;
      }
      if (looksLikeVerb(f) && looksLikeVerb(t)) {
        return `📌 동사 형태 오류 — "${f}" → "${t}"\n같은 동사라도 시제나 형태(원형/과거형/과거분사/-ing형 등)에 따라 모양이 달라져요. 이 문장의 시제·문형에 맞는 형태는 "${f}"가 아니라 "${t}"예요.`;
      }
      return `📌 단어 선택 오류 — "${f}" → "${t}"\n"${f}"라는 단어 자체가 틀린 것은 아니지만, 이 문맥에서는 "${t}"가 의미상 더 정확하고 원어민이 실제로 쓰는 자연스러운 표현이에요.`;
    }
    return `📌 표현 교체 — "${from}" → "${to}"\n이 부분은 단어 하나가 아니라 표현 전체가 더 자연스러운 말로 바뀌었어요. 한국어 표현을 단어 하나하나 그대로 영어로 옮기기보다, 영어에서 실제로 쓰이는 표현 덩어리(구/관용표현) 단위로 익혀두는 것이 좋아요.`;
  }

  function describeInsert(words, prevWord, nextWord) {
    const phrase = words.join(' ');
    if (words.length === 1) {
      const w = words[0];
      if (isPrep(w)) {
        return `📌 전치사 "${w}" 누락\n"${prevWord || '(문장 앞부분)'}"과(와) "${nextWord || '(뒤 단어)'}" 사이에 전치사 "${w}"가 빠져 있었어요. 전치사는 명사(구)가 문장 속에서 시간·장소·방향·대상 등 어떤 역할을 하는지 표시해주는 말이라서, 빠지면 두 단어의 관계가 불명확해져요.`;
      }
      if (isArticle(w)) {
        return `📌 관사 "${w}" 누락\n"${nextWord || '뒤에 오는 명사'}" 앞에 관사 "${w}"가 빠져 있었어요. 셀 수 있는 명사가 하나만 있을 때는 그 앞에 a/an(막연한 하나) 또는 the(특정한 것)를 반드시 붙여야 해요. 한국어에는 이런 관사가 없어서 한국인 학습자가 가장 자주 빠뜨리는 부분이에요.`;
      }
      if (isBe(w)) {
        return `📌 be동사 "${w}" 누락\n주어 뒤에 be동사 "${w}"가 빠져 있었어요. 영어 문장은 "주어 + 동사"가 기본 골격이라서, 형용사나 명사로 끝나는 서술(예: "행복하다", "학생이다")을 하려면 반드시 be동사가 있어야 해요. 한국어는 "나 행복"처럼 동사 없이도 자연스럽지만, 영어에서는 문법 오류가 됩니다.`;
      }
      if (isAux(w) && MODAL_TO_PHRASES.some(p => p.startsWith(w))) {
        return `📌 조동사/준조동사 "${w}" 누락\n"${w}"가 빠져 있었어요. 이 단어는 뒤에 오는 동사의 의미(의무·필요·경험 등)를 더해주는 조동사 역할을 해서, 빠지면 문장의 의미와 형태가 달라져요.`;
      }
      if (looksLikeVerb(w)) {
        if (prevWord === 'to' || MODAL_TO_PHRASES.some(p => p.endsWith('to'))) {
          return `📌 본동사 "${w}" 누락 (to부정사 구조)\n"to" 뒤에는 반드시 동사원형이 와서 "to ${w}"(부정사) 형태를 만들어야 하는데, 정작 동사 "${w}"가 빠지고 "to" 뒤에 명사(장소·대상 등)만 바로 나와 있었어요. "have to / need to / want to / going to"처럼 "동사 + to" 표현 뒤에는 명사가 아니라 반드시 "동사원형"이 와야 해서, 뜻을 완성하려면 "${w}"와 같은 동사를 넣어줘야 해요. 예: "I have to Seoul"(✗, 동사 없음) → "I have to go to Seoul"(✓, go라는 본동사가 있음).`;
        }
        return `📌 본동사 "${w}" 누락\n문장에 술어 역할을 할 동사 "${w}"가 빠져 있었어요. 영어 문장은 명사(구)만 나열해서는 완전한 문장이 될 수 없고, 반드시 주어의 동작이나 상태를 나타내는 동사가 있어야 해요.`;
      }
      return `📌 단어 "${w}" 추가\n"${w}"가 새로 들어가면서 문장의 의미가 더 정확하고 자연스러워졌어요.`;
    }
    const first = words[0];
    if (looksLikeVerb(first) && (prevWord === 'to' || MODAL_TO_PHRASES.some(p => p.split(' ').includes(prevWord)))) {
      return `📌 본동사 "${first}" 누락 (to부정사 구조)\n"to" 뒤에는 반드시 동사원형이 와서 "to ${first}"(부정사) 형태를 만들어야 하는데, 정작 동사 "${first}"가 빠지고 "to" 뒤에 명사(장소·대상 등)만 바로 나와 있었어요. "have to / need to / want to / going to"처럼 "동사 + to" 표현 뒤에는 명사가 아니라 반드시 "동사원형"이 와야 해서, 뜻을 완성하려면 "${phrase}"처럼 동사를 넣어줘야 해요. 예: "I have to Seoul"(✗, 동사 없음) → "I have to ${phrase} Seoul"(✓, 본동사가 있음).`;
    }
    return `📌 표현 "${phrase}" 추가\n이 부분이 문장에 통째로 추가되면서 의미가 더 분명하고 자연스러워졌어요. 한국어에서는 생략해도 자연스러운 부분이 영어에서는 명시적으로 들어가야 하는 경우가 많아요.`;
  }

  function describeDelete(words) {
    const phrase = words.join(' ');
    return `📌 불필요한 표현 "${phrase}" 삭제\n"${phrase}"는 이 문장에서는 없어도 되거나, 있으면 오히려 어색한 표현이라 빠졌어요. 한국어를 단어 그대로 영어로 옮기는 "직역" 과정에서 이런 군더더기 표현이 자주 생기는데, 영어식으로 더 간결하게 표현하는 연습이 필요해요.`;
  }

  function explainDifference(x, o) {
    if (!x || !x.trim()) return '';
    const xw = normWords(x);
    const ow = normWords(o);
    if (!xw.length) return '';

    const notes = [];

    if (xw.length <= 3 && ow.length >= xw.length * 2) {
      notes.push(`📌 문장 조각(단답형) 오류\n"${x}"처럼 단어 몇 개만으로 대답하면 구어체에서는 통해도 격식 있는 완전한 문장이 아니에요. 영어 문장의 기본 구조는 "주어(Subject) + 동사(Verb) + (목적어/보어)"이므로, "${o}"처럼 주어와 동사를 모두 갖춘 문장으로 말하는 연습이 필요해요.`);
    }

    const ops = diffWordOps(xw, ow);
    ops.forEach(op => {
      if (op.type === 'replace') notes.push(describeReplace(op.from, op.to));
      else if (op.type === 'insert') {
        const idx = ops.indexOf(op);
        const prevSame = [...ops.slice(0, idx)].reverse().find(o2 => o2.type === 'same');
        const nextSame = ops.slice(idx + 1).find(o2 => o2.type === 'same');
        notes.push(describeInsert(op.words, prevSame ? prevSame.words[0] : '', nextSame ? nextSame.words[0] : ''));
      }
      else if (op.type === 'delete') notes.push(describeDelete(op.words));
    });

    if (notes.length === 0) {
      notes.push('📌 문장 구조 분석\n단어 구성은 같지만 어순이나 표현 방식이 더 자연스럽게 다듬어졌어요. 위 취소선(✗) 문장과 비교하며 어순 차이를 확인해보세요.');
    }

    const oHasBe = ow.some(isBe);
    const structureNote = `\n📖 문장 구조 정리: "${o}" 는 ${oHasBe ? '[주어] + [be동사] + [보어/설명]' : '[주어] + [동사] + [목적어/부가어]'} 구조의 완전한 문장입니다.`;

    return notes.join('\n\n') + structureNote;
  }

  /* ===================== 비슷한 표현 4개 (사전 기반) ===================== */
  const PARAPHRASE_DICT = [
    [/\ba lot of\b/gi, ['plenty of', 'lots of', 'a good amount of', 'quite a few']],
    [/\bi think\b/gi, ['I believe', 'I feel like', 'In my opinion,', 'It seems to me']],
    [/\bi want to\b/gi, ["I'd like to", "I'm planning to", 'I hope to', "I'm hoping to"]],
    [/\bi like\b/gi, ['I enjoy', "I'm a fan of", 'I really like', "I'm into"]],
    [/\bi love\b/gi, ['I really love', 'I adore', "I'm crazy about", 'I truly enjoy']],
    [/\bi feel proud of myself\b/gi, ['I feel really proud', "I'm proud of myself", 'It makes me proud', 'I feel a sense of pride']],
    [/\bmakes? me excited\b/gi, ['get me excited', 'make me feel thrilled', 'make me really happy', 'get me pumped']],
    [/\ba perfect score\b/gi, ['a perfect mark', 'full marks', '100 percent', 'top marks']],
    [/\bstayed at home\b/gi, ['stayed home', 'stayed in', 'spent the day at home', "didn't go out"]],
    [/\bwhere can i\b/gi, ["where's the best place to", 'do you know where I can', 'where would I go to', 'is there a place where I can']],
    [/\bwhere do i\b/gi, ["where's the best place to", 'do you know where I should', 'where should I', 'is there a place where I should']],
    [/\bhow can i\b/gi, ["what's the best way to", 'do you know how I can', 'how would I', 'is there a way I can']],
    [/\bhow do i\b/gi, ["what's the best way to", 'do you know how I should', 'how should I', 'is there a way I should']],
    [/\bwhat should i\b/gi, ['what do you think I should', 'any idea what I should', "what's the best thing to", 'what would you suggest I']],
    [/\bwhen can i\b/gi, ['what time can I', 'do you know when I can', 'when would be a good time to', 'is there a time I can']],
    [/\bdo you know\b/gi, ['could you tell me', 'would you happen to know', 'any idea', 'can you tell me']],
    [/\bcan i\b/gi, ['could I', 'may I', 'is it possible for me to', 'would it be okay if I']],
    [/\bcan you\b/gi, ['could you', 'would you', 'is it possible for you to', 'would you mind if you']],
    [/\bis there\b/gi, ['do you know if there is', 'i wonder if there is', 'could there be', 'by any chance, is there']],
    [/\bhow much\b/gi, ["what's the price for", 'what does it cost for', 'roughly how much', 'about how much']],
    [/\bwhat time\b/gi, ['at what time', 'around what time', 'roughly when', 'do you know what time']],
    [/\bdoesn't like\b/gi, ["isn't a fan of", "doesn't really like", "isn't into", "isn't really keen on"]],
    [/\bdoesn't want\b/gi, ["isn't looking to", "doesn't really want", "isn't interested in", "isn't up for"]],
    [/\bdoesn't have\b/gi, ["is without", "doesn't happen to have", "is missing", "doesn't currently have"]],
    [/\bvisited\b/gi, ['went to', 'traveled to', 'made a trip to', 'stopped by']],
    [/\bwent to\b/gi, ['visited', 'traveled to', 'headed to', 'made a trip to']],
    [/\bwatched\b/gi, ['saw', 'checked out', 'caught', 'sat through']],
    [/\bate\b/gi, ['had', 'grabbed', 'enjoyed', 'tried']],
    [/\bbought\b/gi, ['picked up', 'got', 'purchased', 'grabbed']],
    [/\bmet\b/gi, ['ran into', 'got together with', 'caught up with', 'hung out with']],
    [/\bsaw\b/gi, ['spotted', 'noticed', 'caught sight of', 'ran into']],
    [/\bplayed\b/gi, ['took part in', 'joined in on', 'had a go at', 'enjoyed playing']],
    [/\bstudied\b/gi, ['looked into', 'went over', 'reviewed', 'worked through']],
    [/\bfinished\b/gi, ['wrapped up', 'completed', 'got done with', 'wound up']],
    [/\bstarted\b/gi, ['began', 'kicked off', 'got going on', 'set out on']],
    [/\bdecided\b/gi, ['made up my mind', 'chose', 'settled on', 'went with']],
    [/\bforgot\b/gi, ['couldn’t remember', 'slipped my mind (', 'lost track of', 'blanked on']],
    [/\brealized\b/gi, ['noticed', 'figured out', 'came to see', 'discovered']],
    [/\btried\b/gi, ['gave it a shot', 'attempted', 'gave it a try', 'had a go']],
    [/\bwanted\b/gi, ['felt like', 'was hoping', 'was in the mood for', 'really wanted']],
    [/\bneeded\b/gi, ['had to have', 'required', 'was in need of', 'ended up needing']],
    [/\bhelped\b/gi, ['gave a hand with', 'assisted with', 'lent a hand with', 'pitched in on']],
    [/\bfound\b/gi, ['came across', 'discovered', 'spotted', 'ran across']],
    [/\bwrote\b/gi, ['put together', 'drafted', 'jotted down', 'typed up']],
    [/\bread\b/gi, ['went through', 'looked over', 'got through', 'checked out']],
    [/\bcalled\b/gi, ['phoned', 'gave a call to', 'rang up', 'reached out to']],
    [/\basked\b/gi, ['checked with', 'wondered out loud to', 'reached out to', 'put the question to']],
    [/\bcooked\b/gi, ['made', 'whipped up', 'prepared', 'threw together']],
    [/\bspent\b/gi, ['put in', 'used up', 'set aside', 'devoted']],
    [/\bworked on\b/gi, ['put time into', 'focused on', 'spent time on', 'worked away at']],
    [/\btraveled\b/gi, ['went', 'took a trip', 'traveled around', 'made a trip']],
    [/\barrived\b/gi, ['got in', 'showed up', 'landed', 'made it there']],
    [/\bstayed\b/gi, ['remained', 'hung around', 'stuck around', 'kept staying']],
    [/\bhappy\b/gi, ['glad', 'pleased', 'delighted', 'thrilled']],
    [/\bsad\b/gi, ['upset', 'down', 'unhappy', 'blue']],
    [/\bgood\b/gi, ['great', 'nice', 'solid', 'decent']],
    [/\bbad\b/gi, ['not great', 'poor', 'rough', 'unpleasant']],
    [/\bnice\b/gi, ['great', 'lovely', 'pleasant', 'wonderful']],
    [/\bgreat\b/gi, ['awesome', 'fantastic', 'wonderful', 'excellent']],
    [/\binteresting\b/gi, ['fascinating', 'intriguing', 'engaging', 'compelling']],
    [/\bboring\b/gi, ['dull', 'tedious', 'not very interesting', 'a bit flat']],
    [/\bdifficult\b/gi, ['hard', 'challenging', 'tough', 'tricky']],
    [/\beasy\b/gi, ['simple', 'straightforward', 'not hard', 'a breeze']],
    [/\bimportant\b/gi, ['essential', 'crucial', 'key', 'significant']],
    [/\bexcited\b/gi, ['thrilled', 'pumped', 'stoked', 'really looking forward to it']],
    [/\bproud\b/gi, ['pleased with myself', 'satisfied', 'delighted', 'accomplished']],
    [/\btired\b/gi, ['exhausted', 'worn out', 'sleepy', 'beat']],
    [/\bbusy\b/gi, ['swamped', 'tied up', 'occupied', 'slammed']],
    [/\bcomfortable\b/gi, ['cozy', 'relaxed', 'at ease', 'comfy']],
    [/\bbeautiful\b/gi, ['gorgeous', 'lovely', 'stunning', 'pretty']],
    [/\bexpensive\b/gi, ['pricey', 'costly', 'a bit much', 'overpriced']],
    [/\bcheap\b/gi, ['affordable', 'inexpensive', 'budget-friendly', 'a good deal']],
    [/\bfast\b/gi, ['quick', 'speedy', 'rapid', 'swift']],
    [/\bslow\b/gi, ['sluggish', 'unhurried', 'gradual', 'leisurely']],
    [/\bdelicious\b/gi, ['tasty', 'yummy', 'amazing', 'mouthwatering']],
    [/\bfun\b/gi, ['enjoyable', 'entertaining', 'a good time', 'a blast']],
    [/\bscary\b/gi, ['frightening', 'creepy', 'terrifying', 'spooky']],
    [/\bangry\b/gi, ['mad', 'annoyed', 'frustrated', 'upset']],
    [/\bworried\b/gi, ['concerned', 'anxious', 'nervous', 'uneasy']],
    [/\bnervous\b/gi, ['anxious', 'on edge', 'a little worried', 'jittery']],
    [/\bconfident\b/gi, ['sure of myself', 'self-assured', 'certain', 'assured']],
    [/\bconfused\b/gi, ['puzzled', 'lost', 'mixed up', 'unsure']],
    [/\bfamily\b/gi, ['family members', 'loved ones', 'relatives', 'folks']],
    [/\bfriends\b/gi, ['buddies', 'close friends', 'pals', 'people I know']],
  ];

  function toTitleCaseFirst(str) {
    if (!str) return str;
    return str.charAt(0).toUpperCase() + str.slice(1);
  }

  function generateSimilarExpressions(sentence) {
    const base = (sentence || '').trim();
    if (!base) return [];

    const matches = [];
    PARAPHRASE_DICT.forEach(([re, alts]) => {
      const flags = re.flags.includes('g') ? re.flags : re.flags + 'g';
      const globalRe = new RegExp(re.source, flags);
      let m;
      while ((m = globalRe.exec(base)) !== null) {
        const start = m.index;
        const end = start + m[0].length;
        const overlaps = matches.some(mm => start < mm.end && end > mm.start);
        if (!overlaps) matches.push({ start, end, text: m[0], alts });
        if (globalRe.lastIndex === m.index) globalRe.lastIndex++;
      }
    });
    matches.sort((a, b) => a.start - b.start);

    const rawVariants = [];
    if (matches.length) {
      for (let i = 0; i < 4; i++) {
        let out = '';
        let cursor = 0;
        matches.forEach(mm => {
          out += base.slice(cursor, mm.start);
          const alt = mm.alts[i % mm.alts.length];
          const isCapitalized = mm.text.charAt(0) === mm.text.charAt(0).toUpperCase() && mm.text.charAt(0) !== mm.text.charAt(0).toLowerCase();
          out += isCapitalized ? toTitleCaseFirst(alt) : alt;
          cursor = mm.end;
        });
        out += base.slice(cursor);
        rawVariants.push({ text: out, changed: true });
      }
    }

    const starters = ['Actually, ', 'Honestly, ', 'You know, ', 'To be honest, '];
    const lowerBase = base.charAt(0).toLowerCase() + base.slice(1);
    const seen = new Set();
    const result = [];
    for (let i = 0; i < 4; i++) {
      const v = rawVariants[i];
      let text = (v && !seen.has(v.text)) ? v.text : (starters[i] + lowerBase);
      if (!seen.has(text)) { seen.add(text); result.push(text); }
    }
    let si = 0;
    while (result.length < 4 && si < starters.length) {
      const candidate = starters[si] + lowerBase;
      if (!seen.has(candidate)) { seen.add(candidate); result.push(candidate); }
      si++;
    }
    return result.slice(0, 4);
  }

  /* ===================== 비슷한 표현 4개 — AI 우선, 실패시 사전 기반 대체 ===================== */
  const AI_CACHE_KEY = 'bek_ai_paraphrase_cache_v2';
  const AI_ENDPOINT = '/api/similar-expressions';
  const AI_TIMEOUT_MS = 12000;

  function loadAICache() {
    try {
      const raw = localStorage.getItem(AI_CACHE_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch (e) {
      return {};
    }
  }
  function saveAICacheEntry(sentence, variants) {
    try {
      const cache = loadAICache();
      cache[sentence] = variants;
      const keys = Object.keys(cache);
      if (keys.length > 300) delete cache[keys[0]];
      localStorage.setItem(AI_CACHE_KEY, JSON.stringify(cache));
    } catch (e) { /* localStorage 사용 불가 환경이면 그냥 캐싱을 건너뜁니다 */ }
  }
  function getCachedAIVariants(sentence) {
    const v = loadAICache()[sentence];
    return (Array.isArray(v) && v.length === 4) ? v : null;
  }

  async function fetchAIParaphrases(sentence) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), AI_TIMEOUT_MS);
      const res = await fetch(AI_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sentence }),
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) return null;
      const data = await res.json();
      if (Array.isArray(data.variants) && data.variants.length === 4) return data.variants;
    } catch (e) {
      console.warn('[shadowing] AI 비슷한 표현 생성 실패 — 사전 기반으로 대체합니다.', e);
    }
    return null;
  }

  function buildVariantBlock(sentenceText, onAttempt) {
    const dictVariants = generateSimilarExpressions(sentenceText);
    const cached = getCachedAIVariants(sentenceText);
    const initialVariants = cached || dictVariants;
    const initialIsAI = !!cached;
    if (!initialVariants.length) return null;

    const variantWrap = document.createElement('details');
    variantWrap.className = 'variant-details';
    variantWrap.open = false;

    const summary = document.createElement('summary');
    variantWrap.appendChild(summary);

    const body = document.createElement('div');
    variantWrap.appendChild(body);

    function paint(variants, isAI) {
      summary.textContent = `🗣️ 비슷한 표현 ${variants.length}개로 더 연습하기${isAI ? ' (AI)' : ''}`;
      body.innerHTML = '';
      variants.forEach(vText => {
        const vEl = document.createElement('div');
        vEl.className = 'item variant-item';
        const vLine = document.createElement('div');
        vLine.className = 'o-line';
        vLine.textContent = `➜ ${vText}`;
        vEl.appendChild(vLine);
        // 🇰🇷 한글 뜻 (운영자 지시 2026-11-30) — 번역은 펼쳤을 때 불러와요(문장마다 4개씩 한꺼번에 번역하지 않게)
        const kr = document.createElement('div');
        kr.className = 'kr-meaning';
        kr.innerHTML = '🇰🇷 뜻: <span class="kr-text">번역 중...</span>';
        kr.querySelector('.kr-text').dataset.text = vText;
        vEl.appendChild(kr);
        vEl.appendChild(buildShadowingControls(vText, onAttempt));
        body.appendChild(vEl);
      });
      if (variantWrap.open) loadVariantMeanings();
    }
    function loadVariantMeanings() {
      body.querySelectorAll('.kr-text[data-text]').forEach(sp => { const t = sp.dataset.text; delete sp.dataset.text; loadTranslationInto(sp, t); });
    }
    variantWrap.addEventListener('toggle', () => { if (variantWrap.open) loadVariantMeanings(); });

    paint(initialVariants, initialIsAI);

    if (!cached) {
      fetchAIParaphrases(sentenceText).then(aiVariants => {
        if (!aiVariants) return;
        saveAICacheEntry(sentenceText, aiVariants);
        if (!variantWrap.isConnected) return;
        paint(aiVariants, true);
      });
    }

    return variantWrap;
  }

  /* ===================== 전체 요약 텍스트 (복사용) ===================== */
  // 회차의 문장(교정 전/후 + 문법 해석)과 단어를 사람이 읽기 좋은 텍스트로 모아줍니다.
  function buildSummaryText(sentences, words) {
    const lines = [];
    if (sentences && sentences.length) {
      lines.push('=== 문장 ===');
      sentences.forEach((item, idx) => {
        const x = stripLeadingLabel(item.x);
        const o = stripLeadingLabel(item.o);
        lines.push('');
        lines.push(`[${idx + 1}]`);
        if (x) lines.push(`교정 전: ${x}`);
        lines.push(`교정 후: ${o}`);
        if (x) lines.push(`문법 해석: ${explainDifference(x, o)}`);
      });
    }
    if (words && words.length) {
      lines.push('');
      lines.push('=== 단어 ===');
      words.forEach(w => lines.push(stripLeadingLabel(w)));
    }
    return lines.length ? lines.join('\n') : '아직 등록된 내용이 없어요.';
  }

  /* ===================== 연습 화면 전체 렌더링 (문장 카드 + 단어 카드 + 요약) =====================
     member.html(회원 연습 화면)과 admin.html(관리자 미리보기)이 똑같은 화면을 그릴 수 있도록
     공용화했습니다. container 안의 내용을 지우고 다시 그립니다. */
  // options.onAttempt(기록): 연습 반복 한 번마다 { type:'sentence'|'word'|'variant', idx, target, mode, ... } 로 호출됩니다.
  // (관리자 미리보기에서는 넘기지 않으므로 기록되지 않아요.)
  function renderPracticeSet(container, set, options) {
    const log = options && typeof options.onAttempt === 'function' ? options.onAttempt : null;
    // options.sentenceCounts: { [문장 번호]: 연습한 횟수 } 를 주면 (교재 쉐도잉) 문장마다 '✅ 공부했어요 · 연습 N번 · 🎙️ 마이크 M번'을 보여주고,
    // 연습할 때마다 바로 올려요. options.sentenceMicCounts: { [문장 번호]: 마이크로 따라 말한 횟수 }
    const counts = options && options.sentenceCounts ? Object.assign({}, options.sentenceCounts) : null;
    const micCounts = Object.assign({}, (options && options.sentenceMicCounts) || {});
    const micLabel = (options && options.micCountLabel) || '🎙️ 마이크'; // 피드백 쉐도잉은 '🗣️ 따라 말하기'
    const badges = {};
    const showCount = idx => {
      const b = badges[idx], n = counts[idx] || 0;
      if (!b) return;
      b.classList.toggle('done', n > 0);
      b.innerHTML = n > 0 ? `✅ 공부했어요 · 연습 <b>${n}번</b> · ${micLabel} <b>${micCounts[idx] || 0}번</b>` : '⬜ 아직 공부하지 않았어요';
    };
    const tag = (type, idx) => (log || counts ? (rec => {
      if (counts && type === 'sentence') {
        counts[idx] = (counts[idx] || 0) + 1;
        if (rec && rec.mode === 'mic') micCounts[idx] = (micCounts[idx] || 0) + 1;
        showCount(idx);
      }
      if (log) log(Object.assign({}, rec, { type, idx }));
    }) : undefined);
    container.innerHTML = '';
    const sentences = (set && set.sentences) || [];
    const words = (set && set.words) || [];

    if ((sentences.length || words.length) && hasSTT) {
      const picker = buildMicPicker();
      if (picker) container.appendChild(picker);
    }

    if (sentences.length) {
      const card = document.createElement('div');
      card.className = 'card';
      card.innerHTML = `<h2>① 문장 쉐도잉</h2><div class="card-desc">각 문장을 듣고, 마이크로 따라 말해보세요.</div>`;
      const list = document.createElement('div');
      list.className = 'list';
      sentences.forEach((item, idx) => {
        const x = stripLeadingLabel(item.x);
        const o = stripLeadingLabel(item.o);
        const explanation = x ? explainDifference(x, o) : '';
        const el = document.createElement('div');
        el.className = 'item';
        el.innerHTML = `
          <div class="item-top">
            <div style="flex:1;">
              ${x && !item.hideX ? `<div class="x-line">✗ ${escapeHTML(x)}</div>` : ''}
              ${counts ? '<div class="study-count"></div>' : ''}
              <div class="o-line">✓ ${escapeHTML(o)}</div>
              <div class="kr-meaning">🇰🇷 뜻: <span class="kr-text">번역 중...</span></div>
              ${explanation ? `<details class="explain-block explain-fold"><summary>🔎 <b>왜 틀렸을까요?</b> <span class="explain-hint">눌러서 보기 ▾</span></summary><div class="explain-body">${escapeHTML(explanation)}</div></details>` : ''}
            </div>
          </div>
        `;
        loadTranslationInto(el.querySelector('.kr-meaning .kr-text'), o);
        if (counts) { badges[idx] = el.querySelector('.study-count'); showCount(idx); }
        el.appendChild(buildShadowingControls(o, tag('sentence', idx)));
        const variantBlock = buildVariantBlock(o, tag('variant', idx));
        if (variantBlock) el.appendChild(variantBlock);
        list.appendChild(el);
      });
      card.appendChild(list);
      container.appendChild(card);
    }

    if (words.length) {
      const card = document.createElement('div');
      card.className = 'card';
      card.innerHTML = `<h2>② 단어 발음 연습</h2><div class="card-desc">단어를 듣고, 마이크로 따라 말해보세요.</div>`;
      const list = document.createElement('div');
      list.className = 'list';
      words.forEach((rawWord, idx) => {
        const w = stripLeadingLabel(rawWord);
        const el = document.createElement('div');
        el.className = 'item';
        el.innerHTML = `
          <div class="item-top">
            <div style="flex:1;">
              <div class="word-line">${escapeHTML(w)}</div>
              <div class="kr-meaning">🇰🇷 뜻: <span class="kr-text">번역 중...</span></div>
            </div>
          </div>
        `;
        loadTranslationInto(el.querySelector('.kr-meaning .kr-text'), w);
        el.appendChild(buildShadowingControls(w, tag('word', idx)));
        list.appendChild(el);
      });
      card.appendChild(list);
      container.appendChild(card);
    }

    if (!sentences.length && !words.length) {
      container.innerHTML = '<div class="empty">이 회차에는 아직 등록된 문장/단어가 없어요.</div>';
      return;
    }

    const summaryCard = document.createElement('div');
    summaryCard.className = 'card';
    summaryCard.innerHTML = `
      <h2>📋 전체 요약 (복사용)</h2>
      <div class="card-desc">이 회차의 문장 교정 전/후·문법 해석과 단어를 한 번에 모아서 볼 수 있어요. 아래 내용을 복사해서 노트나 문서에 붙여넣을 수 있습니다.</div>
      <textarea readonly class="summary-area" style="min-height:240px; font-family:ui-monospace,Menlo,Consolas,monospace; font-size:0.82rem; white-space:pre-wrap; width:100%; resize:vertical; background:var(--input-bg); border:1px solid var(--border); border-radius:10px; color:var(--text); padding:10px 12px; box-sizing:border-box;"></textarea>
      <div class="row">
        <button class="btn-primary btn-small copy-summary-btn">📋 전체 복사하기</button>
      </div>
      <div class="copy-status" style="font-size:0.82rem; color:var(--muted); margin-top:8px;"></div>
    `;
    const summaryArea = summaryCard.querySelector('.summary-area');
    summaryArea.value = buildSummaryText(sentences, words);
    const copyStatus = summaryCard.querySelector('.copy-status');
    summaryCard.querySelector('.copy-summary-btn').addEventListener('click', async () => {
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(summaryArea.value);
        } else {
          summaryArea.select();
          document.execCommand('copy');
        }
        copyStatus.textContent = '✅ 복사했어요! 원하는 곳에 붙여넣기(Ctrl+V / Cmd+V) 하세요.';
      } catch (err) {
        summaryArea.select();
        copyStatus.textContent = '⚠️ 자동 복사에 실패했어요. 위 텍스트 상자가 선택되어 있으니 Ctrl+C / Cmd+C로 직접 복사해주세요.';
      }
    });
    container.appendChild(summaryCard);
  }

  // ── 따라 말하기 한 번: 회원 쉐도잉(buildShadowingControls)과 똑같은 듣기 방식을 다른 화면에서도 쓰도록 ──
  //   Chrome PC는 브라우저 음성 인식, 그게 안 되는 기기(태블릿·이어폰 마이크 등)는 녹음 → 서버 받아쓰기(무음 자동 종료, 지어낸 말 거르기)
  //   반환: { ok:true, heard, score, html } 또는 { ok:false, error, message }
  let __standaloneRec = null, __standaloneActive = null;
  // opts.beepOnReady: 인식이 시작되는 순간("지금 말하세요") 삐 · opts.silenceMs: 말이 멈추고 그만큼 지나면 바로 끝내고 채점
  function __browserRecognizeOnce(onReady, opts) {
    opts = opts || {};
    return new Promise((resolve) => {
      let settled = false, heard = null, lastError = null;
      const settle = (val) => { if (!settled) { settled = true; clearTimeout(hardStop); __standaloneActive = null; resolve(__attachPron(val, cap, opts.target)); } };
      if (!__standaloneRec) { __standaloneRec = new SpeechRecognitionCtor(); __standaloneRec.lang = 'en-US'; __standaloneRec.maxAlternatives = 1; }
      const recognition = __standaloneRec;
      // 영상 쉐도잉: 말하는 동안 글자를 받아서 문장 끝 단어까지 말했는지 알아봐요
      recognition.interimResults = !!(opts.patient && opts.patient.targetMs);
      if (opts.patient) opts.patient.state = { said: false };
      const cap = opts.target && __pronWanted(opts.target) ? __makeCapture() : null; // 🗣️ 발음 평가용으로 같이 녹음
      const watchOpts = Object.assign({}, opts.patient || {}, { capture: cap });
      if (opts.patient) Object.defineProperty(watchOpts, 'state', { get: () => opts.patient.state }); // 끝 단어 확인 표시는 그대로 공유
      // 끝까지 기다리기(영상 쉐도잉): Chrome이 짧게 쉬는 곳에서 스스로 끝내지 않게 이어 듣고, 끝은 우리 소리 감시가 정해요
      recognition.continuous = !!opts.patient;
      let stopOnSilence = null;
      __standaloneActive = () => { try { recognition.abort(); } catch (e) {} settle({ ok: false, error: 'aborted' }); };
      const hardStop = setTimeout(() => { try { recognition.abort(); } catch (e) {} setTimeout(() => settle(heard ? { ok: true, heard } : { ok: false, error: lastError || 'no-speech' }), 1000); }, opts.patient ? 60000 : 20000);
      recognition.onstart = async () => {
        if (onReady) onReady();
        if (opts.beepOnReady) { try { await ((opts.beepFn) || playBeep)(); } catch (e) {} } // 삐가 끝난 뒤부터 목소리를 재요
        if (!settled) stopOnSilence = __stopRecognitionOnSilence(recognition, opts.silenceMs || SILENCE_MS, opts.patient ? watchOpts : { capture: cap });
      };
      recognition.onresult = (event) => {
        heard = Array.from(event.results).map(r => r[0].transcript).join(' ').replace(/\s+/g, ' ').trim() || heard;
        if (opts.patient && opts.patient.state && heardToEnd(opts.target, heard)) opts.patient.state.said = true;
      };
      recognition.onerror = (event) => { lastError = event.error; };
      recognition.onend = () => { if (stopOnSilence) stopOnSilence(); settle(heard ? { ok: true, heard } : { ok: false, error: lastError || 'no-speech' }); };
      const tryStart = (canRetry) => {
        try { recognition.start(); }
        catch (e) { if (canRetry) { try { recognition.abort(); } catch (_) {} setTimeout(() => tryStart(false), 700); } else settle({ ok: false, error: 'start-failed' }); }
      };
      tryStart(true);
    });
  }
  async function listenAndScore(targetText, opts) {
    opts = opts || {};
    let result;
    if (__sttMode === 'server' || !SpeechRecognitionCtor) {
      result = await recordAndTranscribe(targetText, opts.onReady, { noBeep: !!opts.noBeep, beepOnReady: !!opts.beepOnReady, beepFn: opts.beepFn, silenceMs: opts.silenceMs, patient: opts.patient });
      if (noteServerSTTResult(result)) result.switchedToBrowser = true;
    } else {
      if (!opts.noBeep && !opts.beepOnReady) await playBeep();
      result = await __browserRecognizeOnce(opts.onReady, Object.assign({}, opts, { target: targetText }));
      if (noteBrowserSTTResult(result)) result.switchedToServer = true;
    }
    if (result.ok) {
      const pron = result.pronP ? await __withTimeout(result.pronP, 5000) : result.pron; // 🗣️ 발음 평가
      const { score, html } = __applyPron(compareWords(targetText, result.heard), pron);
      return { ok: true, heard: result.heard, score, html };
    }
    const msg = (result.error === 'not-allowed' || result.error === 'service-not-allowed')
      ? '🎙️ 마이크 권한이 꺼져 있어요. 주소창의 🔒(자물쇠)를 눌러 마이크를 "허용"으로 바꾼 뒤 새로고침해 주세요.'
      : __sttFailTextBase('이번', result).replace('이번번째 시도', '이번 시도').replace('이번번째 시도에서', '이번 시도에서');
    return Object.assign({}, result, { message: msg });
  }
  function stopListening() { try { __standaloneActive && __standaloneActive(); } catch (e) {} try { stopServerSTT(); } catch (e) {} }

  // ── 이미 녹음한 소리로 채점: 영상 쉐도잉처럼 원어민 소리와 '동시에' 말해서 실시간 인식을 할 수 없을 때 ──
  // 녹음 파일 → 서버 받아쓰기(지어낸 말 거르기) → 원문과 단어별 비교
  // 반환: { ok:true, heard, score, html } 또는 { ok:false, error, message }
  async function scoreRecording(blob, targetText) {
    if (!blob || !blob.size) return { ok: false, error: 'no-speech', message: '녹음된 소리가 없어요. 마이크를 확인해 주세요.' };
    const type = (blob.type || 'audio/webm').split(';')[0];
    const result = await __serverTranscribe(blob, type, targetText, '');
    if (result.ok) {
      const { score, html } = __applyPron(compareWords(targetText, result.heard), result.pron); // 🗣️ 발음 평가
      return { ok: true, heard: result.heard, score, html };
    }
    const msg = result.error === 'no-speech'
      ? '🎙️ 목소리가 잘 들리지 않았어요. 원어민 소리와 함께 조금 더 크게 따라 말해 보세요. (이어폰을 끼면 더 정확해요)'
      : '⚠️ 받아쓰기 서버에 연결하지 못했어요. 잠시 뒤 다시 해 주세요.';
    return Object.assign({}, result, { message: msg });
  }

  global.ShadowingEngine = {
    speechText,
    listenAndScore,
    patientFor,
    stopListening,
    scoreRecording,
    VERSION: ENGINE_VERSION,
    isPracticing: () => !!__activeShadowStop, // 연습(반복 재생) 중인지 — 자동 업데이트가 연습 중엔 새로고침하지 않게
    activePracticeElement: () => (__activeShadowStop ? __activePracticeWrap : null), // 연습 중인 카드 요소 (없으면 null)
    escapeHTML,
    translateText,
    loadTranslationInto,
    hasTTS,
    hasSTT,
    isMobileDevice,
    isSecureContextForMic,
    compareWords,
    buildShadowingControls,
    explainDifference,
    generateSimilarExpressions,
    buildVariantBlock,
    parseFeedbackBlock,
    parseWordsBlock,
    stripLeadingLabel,
    buildSummaryText,
    renderPracticeSet,
  };
})(window);
