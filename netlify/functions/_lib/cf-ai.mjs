// ☁️ Cloudflare Workers AI 글쓰기 모델 부르기 (2026-12-24) — 받아쓰기(stt.mjs)와 같은 열쇠 CLOUDFLARE_ACCOUNT_ID · CLOUDFLARE_AI_TOKEN
// 무료 하루 10,000 Neurons를 받아쓰기와 나눠 써요(번역 30문장 ≈ 80~100 Neurons).
// 쓸 만한 답이면 { ok:true, value, model }, 아니면 { ok:false } — 부르는 쪽이 다음 길(Groq)로 넘어가요.
export const CF_CHAT_MODEL = '@cf/openai/gpt-oss-120b';

export async function cfChat({ prompt, outTokens, temperature = 0.2, timeoutMs = 14000, accept, effort = 'low' }) {
  const account = process.env.CLOUDFLARE_ACCOUNT_ID, token = process.env.CLOUDFLARE_AI_TOKEN;
  if (!account || !token) return { ok: false };
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/ai/v1/chat/completions`, {
      method: 'POST', signal: ctl.signal,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: CF_CHAT_MODEL, temperature, reasoning_effort: effort, messages: [{ role: 'user', content: prompt }], max_tokens: Math.min(8000, Math.ceil(outTokens * 1.5) + 1200) }),
    });
    if (!r.ok) { console.log(`[cf-ai] HTTP ${r.status} ${(await r.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 200)}`); return { ok: false }; }
    const d = await r.json();
    const m = ((d.choices || (d.result && d.result.choices) || [])[0] || {}).message || {};
    const content = String(m.content || '').trim();
    const value = content ? accept(content) : null;
    if (value != null) return { ok: true, value, model: CF_CHAT_MODEL };
    console.log('[cf-ai] 쓸 수 없는 답 ' + content.slice(0, 120));
  } catch (e) { console.log(`[cf-ai] ${e.name === 'AbortError' ? 'timeout' : e.message}`); }
  finally { clearTimeout(timer); }
  return { ok: false };
}
