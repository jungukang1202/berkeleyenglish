// 🔐 인증서 중간 고리가 빠진 사이트도 안전하게 접속하기 (2026-12-11)
// ---------------------------------------------------------------------------
// 엔보임(nvoimp.com) 서버가 인증서를 새로 바꾸면서 '중간 인증서'를 같이 보내지 않으면,
// 브라우저(크롬)는 알아서 받아 오지만 서버(Node)는 못 받아서
//   UNABLE_TO_VERIFY_LEAF_SIGNATURE 오류로 접속이 안 돼요.
// 그래서 그 오류가 나면:
//   1) 그 사이트 인증서에 적힌 '발급자 인증서 주소(AIA)'에서 중간 인증서를 받아요.
//   2) 받은 중간 인증서가 정말 믿을 수 있는 루트 인증서(Node에 들어 있는 목록)로 이어지는지 직접 서명을 확인해요.
//      → 이어지지 않으면 쓰지 않아요(가짜 인증서로 속이는 것을 막아요).
//   3) 확인된 중간 인증서를 더해서 보통처럼 인증서·주소를 모두 검사하며 다시 접속해요.
// 인증서 검사를 끄지 않아요. 받은 중간 인증서는 함수가 살아 있는 동안 사이트마다 기억해요.
import tls from 'node:tls';
import http from 'node:http';
import https from 'node:https';
import { X509Certificate } from 'node:crypto';
import { Readable } from 'node:stream';

const CERT_ERRORS = new Set(['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_GET_ISSUER_CERT']);
const extraByHost = new Map(); // host → [PEM 중간 인증서…]
let rootsCache = null;

export function isChainError(e) {
  const code = (e && ((e.cause && e.cause.code) || e.code)) || '';
  return CERT_ERRORS.has(code);
}

function rootList(opts) {
  if (opts.roots) return opts.roots;
  if (!rootsCache) rootsCache = tls.rootCertificates.map(p => { try { return new X509Certificate(p); } catch (e) { return null; } }).filter(Boolean);
  return rootsCache;
}
const aiaUrl = x => { const m = /CA Issuers - URI:(\S+)/.exec(x.infoAccess || ''); return m ? m[1] : ''; };
const issuedBy = (child, parent) => { try { return child.checkIssued(parent) && child.verify(parent.publicKey); } catch (e) { return false; } };

// 사이트가 보여 주는 인증서 (검사 없이 '읽기만' — 이 연결로는 아무것도 보내지 않아요)
function presentedCerts(host, port) {
  return new Promise((resolve, reject) => {
    const sock = tls.connect({ host, port, servername: host, rejectUnauthorized: false, timeout: 8000 }, () => {
      const out = [], seen = new Set();
      let c = sock.getPeerCertificate(true);
      while (c && c.raw && !seen.has(c.fingerprint256)) { seen.add(c.fingerprint256); out.push(new X509Certificate(c.raw)); c = c.issuerCertificate; }
      sock.end();
      resolve(out);
    });
    sock.on('timeout', () => { sock.destroy(); reject(new Error('인증서 확인 시간 초과')); });
    sock.on('error', reject);
  });
}
async function download(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`중간 인증서를 받지 못했어요 (HTTP ${r.status})`);
  const buf = Buffer.from(await r.arrayBuffer());
  return new X509Certificate(/-----BEGIN CERTIFICATE-----/.test(buf.toString('latin1')) ? buf.toString('latin1') : buf);
}

// 빠진 중간 인증서를 찾아서, 믿을 수 있는 루트까지 이어지는 것만 돌려줘요
export async function findIntermediates(host, port = 443, opts = {}) {
  const roots = rootList(opts);
  const presented = await presentedCerts(host, port);
  if (!presented.length) throw new Error('사이트 인증서를 읽지 못했어요');
  const chain = [presented[0]];
  const pool = presented.slice(1);
  for (let i = 0; i < 4; i++) {
    const cur = chain[chain.length - 1];
    if (roots.some(r => issuedBy(cur, r))) {
      const mids = chain.slice(1);
      if (!mids.length) throw new Error('빠진 중간 인증서가 없어요');
      return mids.map(x => x.toString());
    }
    let next = pool.find(p => issuedBy(cur, p));
    if (!next) {
      const url = aiaUrl(cur);
      if (!url) break;
      next = await download(url);
      if (!issuedBy(cur, next)) throw new Error('받은 중간 인증서가 사이트 인증서와 맞지 않아요');
    }
    if (next.subject === next.issuer) break; // 루트 목록에 없는 자체 서명 → 믿지 않아요
    chain.push(next);
  }
  throw new Error('믿을 수 있는 인증서로 이어지지 않아요');
}

// fetch와 같은 모양으로 돌려주는 https 요청 (ca = 루트 + 확인된 중간 인증서, 검사는 그대로)
function requestWithCa(url, { method = 'GET', headers = {}, body, signal } = {}, ca) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'http:' ? http : https;
    const req = lib.request(u, { method, headers, ca: u.protocol === 'https:' ? ca : undefined, signal }, res => {
      const h = new Headers();
      for (let i = 0; i < res.rawHeaders.length; i += 2) { try { h.append(res.rawHeaders[i], res.rawHeaders[i + 1]); } catch (e) {} }
      const noBody = method === 'HEAD' || [204, 205, 304].includes(res.statusCode);
      if (noBody) res.resume();
      const resp = new Response(noBody ? null : Readable.toWeb(res), { status: res.statusCode, statusText: res.statusMessage || '', headers: h });
      Object.defineProperty(resp, 'url', { value: url });
      resolve(resp);
    });
    req.on('error', e => reject(Object.assign(new Error(e.message), { cause: e })));
    if (body != null) req.write(typeof body === 'string' || Buffer.isBuffer(body) ? body : String(body));
    req.end();
  });
}

async function fetchWithCa(url, opts, ca) {
  let cur = url, method = opts.method || 'GET', body = opts.body;
  for (let hop = 0; hop < 6; hop++) {
    const r = await requestWithCa(cur, Object.assign({}, opts, { method, body }), ca);
    const loc = r.headers.get('location');
    if (opts.redirect === 'manual' || !loc || r.status < 300 || r.status >= 400) return r;
    try { await r.body?.cancel(); } catch (e) {}
    cur = new URL(loc, cur).toString();
    if (r.status === 303 || ((r.status === 301 || r.status === 302) && method === 'POST')) { method = 'GET'; body = undefined; }
  }
  throw new Error('주소 이동이 너무 많아요');
}

// 보통은 그냥 fetch, 중간 인증서가 빠진 오류일 때만 위 방법으로 다시 접속해요
export async function safeFetch(url, opts = {}, testOpts = {}) {
  const u = new URL(url);
  const host = u.hostname, port = Number(u.port) || 443;
  const known = u.protocol === 'https:' && extraByHost.get(host);
  if (!known) {
    try { return await fetch(url, opts); }
    catch (e) {
      if (u.protocol !== 'https:' || !isChainError(e)) throw e;
      let mids;
      try { mids = await findIntermediates(host, port, testOpts); }
      catch (e2) { console.log(`[tls-fetch] ${host} 중간 인증서 보충 실패: ${e2.message}`); throw e; }
      extraByHost.set(host, mids);
      console.log(`[tls-fetch] ${host} 중간 인증서 ${mids.length}개 보충해서 다시 접속해요`);
    }
  }
  const ca = (testOpts.rootPems || tls.rootCertificates).concat(extraByHost.get(host));
  try { return await fetchWithCa(url, opts, ca); }
  catch (e) { if (isChainError(e)) extraByHost.delete(host); throw e; } // 인증서가 또 바뀌었으면 다음에 다시 찾아요
}
export const _forTest = { extraByHost };
