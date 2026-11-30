// 🗣️ 발음 평가 (운영자 지시 2026-11-30) — Azure AI Speech 「Pronunciation Assessment」
//
// 받아쓰기(구글·Whisper)는 '말이 되는 문장'으로 알아서 고쳐 적어서, I eat lice → rice 처럼 R/L · P/B 실수를 숨겨요.
// 그래서 정답 문장과 학생 목소리를 Azure에 보내 '소리 하나하나(음소)' 점수를 받아,
// R/L · P/B · F/V · W · TH 같은 한국 학생이 자주 틀리는 소리가 정답과 다르게 들린 단어를 찾아 돌려줘요.
//
// POST /api/pron   본문: 16kHz 모노 WAV (엔진이 만들어 보내요) · 헤더 X-Ref-Text: 정답 문장(encodeURIComponent)
//   인증: 회원 또는 관리자 토큰(Authorization: Bearer …) — 돈이 드는 기능이라 로그인한 사람만
//   → { ok, issues:[{ word, sound, heardAs, score }], accuracy, pron }   (issues: 점수를 깎을 단어)
//
// 사이트 설정(Netlify 환경 변수): AZURE_SPEECH_KEY, AZURE_SPEECH_REGION(예: koreacentral)
//   또는 AZURE_SPEECH_ENDPOINT(예: https://내리소스.cognitiveservices.azure.com) — 없으면 { ok:false, error:'not_configured' }
// 비용을 묶어 두려고 학생 한 명이 하루 PRON_DAILY_LIMIT(기본 80)번까지만 평가해요(넘으면 평가 없이 예전처럼 채점).
import { getStore } from '@netlify/blobs';
import { requireAuth, jsonResponse } from './_lib/auth.mjs';

const MAX_BYTES = 1.2 * 1024 * 1024; // 16kHz WAV 약 35초 (발음 평가는 30초까지)
const TIMEOUT_MS = 9000;
const DAILY_LIMIT = Number(process.env.PRON_DAILY_LIMIT) || 80;

// 한국 학생이 자주 헷갈리는 소리와, 그 소리 대신 들리기 쉬운 소리 (IPA)
const FOCUS = {
  'ɹ': ['l', 'w'], 'r': ['l', 'w'], 'l': ['ɹ', 'r'],
  'p': ['b', 'f'], 'b': ['p', 'v'],
  'f': ['p', 'h'], 'v': ['b'],
  'w': ['u', 'h', 'v'],
  'θ': ['s', 't'], 'ð': ['d', 'z'],
};
const LABEL = { 'ɹ': 'r', 'r': 'r', 'l': 'l', 'p': 'p', 'b': 'b', 'f': 'f', 'v': 'v', 'w': 'w', 'θ': 'th', 'ð': 'th', 'u': 'u', 'h': 'h', 's': 's', 't': 't', 'd': 'd', 'z': 'z' };
// 이 점수보다 낮으면 '틀리게 들렸다'고 봐요 (Azure 음소 정확도 0~100). 실제 학생 목소리로 맞춰 가며 조정해요.
const BAD = Number(process.env.PRON_PHONEME_BAD) || 55;

const norm = u => String(u || '').trim().toLowerCase();
const kstDate = () => new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);

function endpoint() {
  const base = process.env.AZURE_SPEECH_ENDPOINT;
  const q = 'speech/recognition/conversation/cognitiveservices/v1?language=en-US&format=detailed';
  if (base) return base.replace(/\/+$/, '') + (/cognitiveservices\.azure\.com/.test(base) ? '/stt/' : '/') + q;
  const region = process.env.AZURE_SPEECH_REGION;
  return region ? `https://${region}.stt.speech.microsoft.com/${q}` : '';
}

const pa = x => (x && x.PronunciationAssessment) || x || {};

// Azure 결과 → 점수를 깎을 단어 목록
export function findIssues(result) {
  const nb = result && Array.isArray(result.NBest) && result.NBest[0];
  if (!nb) return { issues: [], accuracy: null, pron: null };
  const issues = [];
  for (const w of nb.Words || []) {
    const wa = pa(w);
    if (wa.ErrorType === 'Omission' || wa.ErrorType === 'Insertion') continue; // 빠뜨리거나 더 말한 단어는 받아쓰기 채점이 이미 봐요
    const word = String(w.Word || '').toLowerCase();
    let worst = null;
    for (const p of w.Phonemes || []) {
      const ph = String(p.Phoneme || '');
      if (!FOCUS[ph]) continue;
      const a = pa(p);
      const score = typeof a.AccuracyScore === 'number' ? a.AccuracyScore : 100;
      const nbest = Array.isArray(a.NBestPhonemes) ? a.NBestPhonemes : [];
      const top = nbest[0] && nbest[0].Phoneme;
      // 틀린 것으로 보는 경우: 정확도가 낮고, 가장 그럴듯하게 들린 소리가 정답 소리가 아님
      if (score >= BAD || (top && top === ph)) continue;
      const heardAs = top && top !== ph ? top : '';
      if (!worst || score < worst.score) worst = { word, sound: LABEL[ph] || ph, heardAs: heardAs ? (LABEL[heardAs] || heardAs) : '', confusable: !!(heardAs && FOCUS[ph].includes(heardAs)), score: Math.round(score) };
    }
    if (worst) issues.push(worst);
  }
  return { issues, accuracy: typeof pa(nb).AccuracyScore === 'number' ? Math.round(pa(nb).AccuracyScore) : null, pron: typeof pa(nb).PronScore === 'number' ? Math.round(pa(nb).PronScore) : null };
}

async function underLimit(user) {
  if (!user) return true;
  try {
    const s = getStore({ name: 'pron-usage', consistency: 'strong' });
    const key = `${kstDate()}/${norm(user)}`;
    const n = Number(await s.get(key)) || 0;
    if (n >= DAILY_LIMIT) return false;
    await s.set(key, String(n + 1));
    return true;
  } catch (e) { return true; }
}

export default async (req) => {
  if (req.method !== 'POST') return jsonResponse({ ok: false, error: 'method_not_allowed' }, 405);
  const who = requireAuth(req, 'member') || requireAuth(req, 'admin');
  if (!who) return jsonResponse({ ok: false, error: 'unauthorized' }, 401);
  const key = process.env.AZURE_SPEECH_KEY, url = endpoint();
  if (!key || !url) return jsonResponse({ ok: false, error: 'not_configured' });

  let ref = '';
  try { ref = decodeURIComponent(req.headers.get('x-ref-text') || ''); } catch (e) {}
  ref = ref.replace(/\s+/g, ' ').trim().slice(0, 400);
  if (!ref || !/[a-z]/i.test(ref)) return jsonResponse({ ok: false, error: 'no_reference' }, 400);

  const buf = await req.arrayBuffer();
  if (!buf.byteLength) return jsonResponse({ ok: false, error: 'empty_audio' }, 400);
  if (buf.byteLength > MAX_BYTES) return jsonResponse({ ok: false, error: 'too_long' });
  if (!(await underLimit(who.role === 'member' ? who.username : ''))) return jsonResponse({ ok: false, error: 'daily_limit' });

  const params = {
    ReferenceText: ref, GradingSystem: 'HundredMark', Granularity: 'Phoneme', Dimension: 'Comprehensive',
    EnableMiscue: true, PhonemeAlphabet: 'IPA', NBestPhonemeCount: 5,
  };
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(url, {
      method: 'POST', signal: ctl.signal, body: buf,
      headers: {
        'Ocp-Apim-Subscription-Key': key,
        'Content-Type': 'audio/wav; codecs=audio/pcm; samplerate=16000',
        Accept: 'application/json',
        'Pronunciation-Assessment': Buffer.from(JSON.stringify(params), 'utf8').toString('base64'),
      },
    });
    if (!r.ok) { console.log('[pron] azure', r.status, (await r.text().catch(() => '')).slice(0, 200)); return jsonResponse({ ok: false, error: 'azure_' + r.status }); }
    const data = await r.json();
    if (data.RecognitionStatus && data.RecognitionStatus !== 'Success') return jsonResponse({ ok: false, error: 'no_speech' });
    return jsonResponse(Object.assign({ ok: true }, findIssues(data)));
  } catch (e) {
    return jsonResponse({ ok: false, error: e && e.name === 'AbortError' ? 'timeout' : 'failed' });
  } finally { clearTimeout(t); }
};

export const config = { path: '/api/pron' };
