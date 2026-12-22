// netlify/functions/stt.mjs
//
// 쉐도잉 연습장의 "서버 받아쓰기" 대체 기능용 서버리스 함수입니다.
// 태블릿에 USB(충전 단자) 이어폰을 꽂으면 Chrome 내장 음성 인식이 이어폰 마이크를 못 써서
// no-speech만 나오는 경우가 있어요. 그럴 때 브라우저가 직접 녹음한 음성 파일을
// POST /api/stt 로 보내면, 여기서 Whisper 음성 인식으로 받아써서 { text } 를 돌려줍니다.
//
// 🆓 받아쓰기 길 (운영자 지시 2026-12-16 — Groq 무료 한도가 하루 100번으로 줄어서 무료로 더 쓰는 길을 더함)
//   1) Cloudflare Workers AI whisper-large-v3-turbo — 무료로 하루 10,000 Neurons(약 210분 분량, 한국 시간 오전 9시에 새로 채워짐)
//      환경 변수 CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_AI_TOKEN 이 있을 때만.
//   2) Groq whisper-large-v3-turbo → whisper-large-v3 (무료로 모델마다 하루 100번) — GROQ_API_KEY
//   앞 길이 한도·장애로 실패하면 다음 길로 넘어가요. 실패 이유는 함수 기록([stt])에 남겨요.

const GROQ_STT_ENDPOINT = 'https://api.groq.com/openai/v1/audio/transcriptions';
const GROQ_STT_MODEL = 'whisper-large-v3-turbo';
const GROQ_STT_MODELS = [GROQ_STT_MODEL, 'whisper-large-v3']; // Groq은 모델마다 한도가 따로
const CF_STT_MODEL = '@cf/openai/whisper-large-v3-turbo';
const MAX_BYTES = 4 * 1024 * 1024; // 4MB (약 1분 이상 분량이라 문장 하나에는 충분)
const TIMEOUT_MS = 15000;
const NO_SPEECH_PROB = 0.6;     // 이보다 높고 받아쓴 내용에 자신이 없으면 '말 없음'
const NO_SPEECH_STRONG = 0.85;  // 이보다 높으면 무조건 '말 없음'

export default async (req) => {
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405);

  const groqKey = process.env.GROQ_API_KEY;
  const cfAccount = process.env.CLOUDFLARE_ACCOUNT_ID, cfToken = process.env.CLOUDFLARE_AI_TOKEN;
  const useCf = !!(cfAccount && cfToken);
  if (!useCf) console.log(`[stt] cloudflare 열쇠 없음 (${cfAccount ? '' : 'CLOUDFLARE_ACCOUNT_ID '}${cfToken ? '' : 'CLOUDFLARE_AI_TOKEN'}) → Groq만 써요`);
  if (!groqKey && !useCf) return json({ error: 'GROQ_API_KEY not configured' }, 500);

  const contentType = (req.headers.get('content-type') || 'audio/webm').split(';')[0].trim();
  if (!contentType.startsWith('audio/') && contentType !== 'video/webm' && contentType !== 'video/mp4') {
    return json({ error: 'unsupported content type' }, 400);
  }
  const buf = await req.arrayBuffer();
  if (!buf.byteLength) return json({ error: 'empty audio' }, 400);
  if (buf.byteLength > MAX_BYTES) return json({ error: 'audio too large' }, 413);

  const ext = contentType.includes('mp4') || contentType.includes('m4a') ? 'mp4'
    : contentType.includes('ogg') ? 'ogg'
    : contentType.includes('wav') ? 'wav'
    : 'webm';

  // 받아쓰기 길 목록 — 각 길은 성공하면 Whisper 결과({ text, segments })를, 실패하면 { status }를 돌려줘요
  const routes = [];
  if (useCf) routes.push({
    name: 'cloudflare',
    run: async signal => {
      const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfAccount)}/ai/run/${CF_STT_MODEL}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cfToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ audio: Buffer.from(buf).toString('base64'), language: 'en', task: 'transcribe' }),
        signal,
      });
      if (!r.ok) return { status: r.status, why: await r.text().catch(() => '') };
      const d = await r.json().catch(() => null);
      if (!d || d.success === false || !d.result) return { status: 502, why: JSON.stringify(d && d.errors || d).slice(0, 200) };
      return { data: d.result };
    },
  });
  if (groqKey) for (const model of GROQ_STT_MODELS) routes.push({
    name: 'groq ' + model,
    run: async signal => {
      const form = new FormData();
      form.append('file', new Blob([buf], { type: contentType }), `speech.${ext}`);
      form.append('model', model);
      form.append('language', 'en');
      form.append('response_format', 'verbose_json');
      form.append('temperature', '0');
      const r = await fetch(GROQ_STT_ENDPOINT, { method: 'POST', headers: { Authorization: `Bearer ${groqKey}` }, body: form, signal });
      if (!r.ok) return { status: r.status, why: `retry-after=${r.headers.get('retry-after') || '-'} ` + await r.text().catch(() => '') };
      return { data: await r.json() };
    },
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let lastStatus = 0, data = null, allLimited = routes.length > 0;
  try {
    for (const route of routes) {
      let out;
      try { out = await route.run(controller.signal); }
      catch (e) {
        if (e && e.name === 'AbortError') return json({ error: 'stt timeout' }, 502);
        out = { status: 0, why: e && e.message };
      }
      if (out.data) { data = out.data; break; }
      lastStatus = out.status;
      if (out.status !== 429) allLimited = false;
      console.log(`[stt] ${route.name} HTTP ${out.status} ${String(out.why || '').replace(/\s+/g, ' ').slice(0, 200)}`);
    }
    // 모든 길이 사용량 한도(429)면 503 + busy — 화면은 같은 녹음을 다시 보내지 않고, PC Chrome이면 브라우저 음성 인식으로 바꿔요(2026-12-22)
    if (!data && allLimited) return json({ error: 'stt busy', busy: true }, 503);
    if (!data) return json({ error: 'stt error ' + lastStatus }, 502);
    // Whisper는 아무 말도 없는 녹음에서 "Thank you." 같은 문장을 지어내는 경우가 있어서,
    // "말소리가 없을 확률"이 높은 구간은 버립니다. 단, 멀리서 작게 말한 목소리도 이 확률이 꽤 높게 나와서,
    // Whisper 원래 기준처럼 '받아쓴 내용에 자신이 없을 때(avg_logprob < -1)'만 버리고, 아주 높으면(0.85↑) 그냥 버려요.
    const segs = Array.isArray(data.segments) && data.segments.length ? data.segments : null;
    const silent = s => typeof s.no_speech_prob === 'number'
      && (s.no_speech_prob > NO_SPEECH_STRONG || (s.no_speech_prob > NO_SPEECH_PROB && (typeof s.avg_logprob !== 'number' || s.avg_logprob < -1)));
    const text = segs
      ? segs.filter(s => !silent(s)).map(s => s.text).join(' ')
      : (data.text || '');
    return json({
      text: String(text).replace(/\s+/g, ' ').trim(),
      // 진단용(?debug=1): 걸러내기 전 원문과 구간별 "말소리 없음 확률"
      raw: String(data.text || '').trim(),
      noSpeechProb: segs ? segs.map(s => Math.round((s.no_speech_prob || 0) * 100) / 100) : null,
    });
  } finally {
    clearTimeout(timer);
  }
};

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });
}

// 이 사이트는 netlify.toml에 /api/* 연결 설정이 없어서, 함수마다 주소를 직접 지정합니다.
export const config = { path: '/api/stt' };
