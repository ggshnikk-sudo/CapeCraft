import { canonicalTargetUrl, validateTargetUrl } from "./ssrf.js";
import { JsonPathError, extractJsonPathString, parseJsonPath } from "./jsonpath.js";
import { MAX_IMAGE_BYTES, detectSupportedImage } from "./image.js";

const MAX_JSON_BYTES = 1024 * 1024;
const MAX_EXTRACT_LENGTH = 512;
const MAX_REDIRECTS = 5;
const UPSTREAM_TIMEOUT_MS = 15000;
const USER_AGENT = "CapeCraft-Relay/1.0 (+https://github.com/ggshnikk-sudo/CapeCraft)";
const CACHE_KEY_ORIGIN = "https://capecraft-relay.cache";

// Модульное состояние живёт внутри одного изолята Cloudflare и может исчезнуть
// в любой момент. Это бесплатно (без KV/Durable Objects) и служит только для
// склейки одновременных запросов и короткой защиты от шторма ошибок.
const inflight = new Map();
const negativeCache = new Map();
const rateBuckets = new Map();

const NEGATIVE_TTL_MS = 15000;
const NEGATIVE_MAX_ENTRIES = 512;
const RATE_WINDOW_MS = 60000;
const RATE_LIMIT_MAX = 120;
const RATE_MAX_BUCKETS = 10000;

export function _resetModuleStateForTests() {
  inflight.clear();
  negativeCache.clear();
  rateBuckets.clear();
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
  };
}

function jsonError(status, code, message, extra = {}) {
  const { upstreamStatus, headers, ...rest } = extra;
  const payload = { ok: false, error: code, message, ...rest };
  if (upstreamStatus !== undefined && upstreamStatus !== null) payload.upstreamStatus = upstreamStatus;
  const h = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...corsHeaders(),
  });
  if (headers) {
    for (const [k, v] of Object.entries(headers)) h.set(k, v);
  }
  return new Response(JSON.stringify(payload), { status, headers: h });
}

function errResult(status, code, message, upstreamStatus) {
  return { ok: false, status, code, message, upstreamStatus };
}

function toHttpError(r) {
  return jsonError(r.status, r.code, r.message, { upstreamStatus: r.upstreamStatus, headers: r.headers });
}

function getCache() {
  try {
    return caches.default;
  } catch {
    return undefined;
  }
}

async function cacheMatch(keyUrl) {
  const cache = getCache();
  if (!cache) return null;
  try {
    const req = new Request(keyUrl, { method: "GET" });
    const res = await cache.match(req);
    if (!res) return null;
    const bytes = new Uint8Array(await res.arrayBuffer());
    return {
      bytes,
      expiresAt: Number(res.headers.get("X-Relay-Expires-At")) || 0,
      staleUntil: Number(res.headers.get("X-Relay-Stale-Until")) || 0,
      freshSec: Number(res.headers.get("X-Relay-Fresh-Sec")) || 0,
      etag: res.headers.get("ETag"),
      lastModified: res.headers.get("Last-Modified"),
      mime: res.headers.get("Content-Type") || "application/octet-stream",
      format: res.headers.get("X-Relay-Format") || "",
    };
  } catch {
    return null;
  }
}

async function cacheStore(keyUrl, entry) {
  const cache = getCache();
  if (!cache) return;
  const now = Date.now();
  const freshSec = entry.freshSec;
  const storageSec = Math.max(1, Math.ceil((entry.staleUntil - now) / 1000));
  const headers = new Headers({
    "Content-Type": entry.mime,
    "Cache-Control": `public, max-age=${storageSec}`,
    "X-Relay-Expires-At": String(entry.expiresAt),
    "X-Relay-Stale-Until": String(entry.staleUntil),
    "X-Relay-Fresh-Sec": String(freshSec),
  });
  if (entry.format) headers.set("X-Relay-Format", entry.format);
  if (entry.etag) headers.set("ETag", entry.etag);
  if (entry.lastModified) headers.set("Last-Modified", entry.lastModified);
  try {
    await cache.put(keyUrl, new Response(entry.bytes, { status: 200, headers }));
  } catch {
    // Кэш недоступен или объект слишком велик — картинку всё равно отдаём.
  }
}

function imageCacheKey(canonicalImgUrl) {
  return `${CACHE_KEY_ORIGIN}/img?u=${encodeURIComponent(canonicalImgUrl)}`;
}

function jsonCacheKey(docUrl, extract) {
  return `${CACHE_KEY_ORIGIN}/json?u=${encodeURIComponent(docUrl)}&e=${encodeURIComponent(extract)}`;
}

function runSingleFlight(key, factory) {
  const existing = inflight.get(key);
  if (existing) return existing;
  const p = (async () => {
    try {
      return await factory();
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, p);
  return p;
}

function scheduleBackground(ctx, promise) {
  const safe = promise.catch(() => undefined);
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(safe);
  }
}

function negativeGet(key) {
  const hit = negativeCache.get(key);
  if (!hit) return null;
  if (Date.now() >= hit.expiresAt) {
    negativeCache.delete(key);
    return null;
  }
  return hit.result;
}

function negativeSet(key, result) {
  if (negativeCache.size >= NEGATIVE_MAX_ENTRIES) {
    const now = Date.now();
    for (const [k, v] of negativeCache) {
      if (v.expiresAt <= now) negativeCache.delete(k);
    }
    if (negativeCache.size >= NEGATIVE_MAX_ENTRIES) negativeCache.clear();
  }
  negativeCache.set(key, { expiresAt: Date.now() + NEGATIVE_TTL_MS, result });
}

function parseCacheControl(cc) {
  const out = { maxAge: null, noStore: false, noCache: false };
  if (!cc) return out;
  for (const rawPart of cc.split(",")) {
    const part = rawPart.trim().toLowerCase();
    if (!part) continue;
    if (part === "no-store") out.noStore = true;
    else if (part === "no-cache" || part.startsWith("no-cache=")) out.noCache = true;
    else if (part.startsWith("max-age=")) {
      const v = part.slice(8).trim().replace(/^"|"$/g, "");
      if (/^\d+$/.test(v)) out.maxAge = Number(v);
    }
  }
  return out;
}

function clamp(n, lo, hi) {
  return Math.min(Math.max(n, lo), hi);
}

function jsonFreshSec(cc) {
  const { maxAge, noStore, noCache } = parseCacheControl(cc);
  if (noStore || noCache || maxAge === 0) return 10;
  if (maxAge !== null) return clamp(maxAge, 5, 3600);
  return 30;
}

function imageFreshSec(cc) {
  const { maxAge, noStore, noCache } = parseCacheControl(cc);
  if (noStore || noCache || maxAge === 0) return 30;
  if (maxAge !== null) return clamp(maxAge, 60, 7 * 86400);
  return 86400;
}

function makeTimings(freshSec, staleWindowSec, now = Date.now()) {
  return {
    freshSec,
    expiresAt: now + freshSec * 1000,
    staleUntil: now + (freshSec + staleWindowSec) * 1000,
  };
}

async function readBodyLimited(resp, limit) {
  if (resp.headers) {
    const clRaw = resp.headers.get("Content-Length");
    const cl = clRaw !== null ? Number(clRaw) : NaN;
    if (Number.isFinite(cl) && cl > limit) {
      try {
        await resp.body?.cancel();
      } catch {
        // ignore
      }
      return { tooLarge: true, length: cl };
    }
  }
  if (!resp.body) return { bytes: new Uint8Array(0) };
  const reader = resp.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength) {
        total += value.byteLength;
        if (total > limit) {
          try {
            await reader.cancel();
          } catch {
            // ignore
          }
          return { tooLarge: true, length: total };
        }
        chunks.push(value);
      }
    }
  } catch (e) {
    try {
      await reader.cancel();
    } catch {
      // ignore
    }
    return { readError: e };
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return { bytes: out };
}

function shortUrl(u) {
  const s = u.toString();
  return s.length > 300 ? `${s.slice(0, 300)}…` : s;
}

async function fetchUpstreamBytes(initialUrl, limit, etag, lastModified, kind) {
  let current = new URL(initialUrl);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const v = validateTargetUrl(current.toString());
    if (!v.ok) {
      const msg = hop === 0 ? v.message : `Редирект ведёт на запрещённый адрес: ${v.message}`;
      return errResult(v.status, v.code, msg);
    }
    current = v.url;

    const headers = new Headers({
      "User-Agent": USER_AGENT,
      Accept: kind === "json" ? "application/json, */*;q=0.8" : "image/png, image/gif, image/webp, */*;q=0.5",
    });
    if (etag) headers.set("If-None-Match", etag);
    if (lastModified) headers.set("If-Modified-Since", lastModified);

    let resp;
    try {
      resp = await fetch(current.toString(), {
        method: "GET",
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        cf: { cacheEverything: false },
      });
    } catch (e) {
      const name = e && e.name ? String(e.name) : "";
      if (name === "TimeoutError" || name === "AbortError") {
        return errResult(504, "upstream_timeout", `Сервер не ответил за ${UPSTREAM_TIMEOUT_MS / 1000} секунд: ${shortUrl(current)}`);
      }
      return errResult(502, "upstream_unreachable", `Не удалось подключиться к серверу (${current.hostname}): сетевая ошибка`);
    }

    if (resp.status === 301 || resp.status === 302 || resp.status === 303 || resp.status === 307 || resp.status === 308) {
      try {
        await resp.body?.cancel();
      } catch {
        // ignore
      }
      const loc = resp.headers.get("Location");
      if (!loc) return errResult(502, "bad_redirect", `Редирект HTTP ${resp.status} без заголовка Location`);
      if (hop === MAX_REDIRECTS) {
        return errResult(502, "too_many_redirects", `Слишком много редиректов (больше ${MAX_REDIRECTS})`);
      }
      try {
        current = new URL(loc, current);
      } catch {
        return errResult(502, "bad_redirect", "Некорректный адрес Location в редиректе");
      }
      continue;
    }

    if (resp.status === 304) {
      try {
        await resp.body?.cancel();
      } catch {
        // ignore
      }
      return {
        kind: "not_modified",
        cacheControl: resp.headers.get("Cache-Control"),
        etag: resp.headers.get("ETag"),
        lastModified: resp.headers.get("Last-Modified"),
      };
    }

    if (resp.status < 200 || resp.status >= 300) {
      try {
        await resp.body?.cancel();
      } catch {
        // ignore
      }
      return errResult(
        502,
        "upstream_http_error",
        `Удалённый сервер ответил HTTP ${resp.status} для ${shortUrl(current)}`,
        resp.status,
      );
    }

    const body = await readBodyLimited(resp, limit);
    if (body.tooLarge) {
      return errResult(413, "response_too_large", `Ответ сервера больше лимита ${limit} байт (прочитано не меньше ${body.length})`);
    }
    if (body.readError) {
      return errResult(502, "upstream_body_error", "Обрыв соединения при чтении ответа от сервера");
    }
    return {
      kind: "ok",
      bytes: body.bytes,
      cacheControl: resp.headers.get("Cache-Control"),
      etag: resp.headers.get("ETag"),
      lastModified: resp.headers.get("Last-Modified"),
    };
  }
  return errResult(502, "too_many_redirects", `Слишком много редиректов (больше ${MAX_REDIRECTS})`);
}

async function loadImageFromUpstream(canonicalImgUrl, cached) {
  const fetched = await fetchUpstreamBytes(canonicalImgUrl, MAX_IMAGE_BYTES, cached?.etag || null, cached?.lastModified || null, "image");

  if (fetched.kind === "not_modified" && cached) {
    const freshSec = fetched.cacheControl ? imageFreshSec(fetched.cacheControl) : cached.freshSec || 86400;
    const timings = makeTimings(freshSec, Math.min(freshSec, 86400));
    const entry = {
      bytes: cached.bytes,
      mime: cached.mime,
      format: cached.format,
      etag: fetched.etag || cached.etag || null,
      lastModified: fetched.lastModified || cached.lastModified || null,
      ...timings,
    };
    await cacheStore(imageCacheKey(canonicalImgUrl), entry);
    return { ok: true, ...entry, xCache: "REVALIDATED" };
  }

  if (fetched.kind === "ok") {
    const check = detectSupportedImage(fetched.bytes);
    if (!check.ok) {
      const err = errResult(check.status, check.code, check.message);
      negativeSet(`img:${canonicalImgUrl}`, err);
      return err;
    }
    const freshSec = imageFreshSec(fetched.cacheControl);
    const timings = makeTimings(freshSec, Math.min(freshSec, 86400));
    const entry = {
      bytes: fetched.bytes,
      mime: check.mime,
      format: check.format,
      etag: fetched.etag || null,
      lastModified: fetched.lastModified || null,
      ...timings,
    };
    await cacheStore(imageCacheKey(canonicalImgUrl), entry);
    return { ok: true, ...entry, xCache: "MISS" };
  }

  negativeSet(`img:${canonicalImgUrl}`, fetched);
  return fetched;
}

async function getImageCached(canonicalImgUrl, ctx) {
  const neg = negativeGet(`img:${canonicalImgUrl}`);
  if (neg) return neg;

  const cached = await cacheMatch(imageCacheKey(canonicalImgUrl));
  const now = Date.now();

  if (cached && cached.expiresAt > now) {
    return { ok: true, ...cached, xCache: "HIT" };
  }

  if (cached && cached.staleUntil > now) {
    // Плащ по id-ссылке не меняется, а старый лучше минутного молчания CDN:
    // отдаём прошлые байты сразу, обновление уходит в фон.
    const refresh = runSingleFlight(`img:${canonicalImgUrl}`, () => loadImageFromUpstream(canonicalImgUrl, cached));
    scheduleBackground(ctx, refresh);
    return { ok: true, ...cached, xCache: "STALE" };
  }

  const res = await runSingleFlight(`img:${canonicalImgUrl}`, () => loadImageFromUpstream(canonicalImgUrl, cached));
  if (!res.ok) return res;
  return res;
}

async function loadJsonExtractFromUpstream(docUrl, extract, cached) {
  const fetched = await fetchUpstreamBytes(docUrl, MAX_JSON_BYTES, cached?.etag || null, cached?.lastModified || null, "json");

  if (fetched.kind === "not_modified" && cached) {
    const freshSec = fetched.cacheControl ? jsonFreshSec(fetched.cacheControl) : cached.freshSec || 30;
    const timings = makeTimings(freshSec, 60);
    const imageUrl = new TextDecoder().decode(cached.bytes);
    const entry = {
      bytes: cached.bytes,
      mime: "text/plain; charset=utf-8",
      format: "",
      etag: fetched.etag || cached.etag || null,
      lastModified: fetched.lastModified || cached.lastModified || null,
      ...timings,
    };
    await cacheStore(jsonCacheKey(docUrl, extract), entry);
    return { ok: true, imageUrl, freshSec, xCache: "REVALIDATED" };
  }

  if (fetched.kind === "ok") {
    let text = new TextDecoder("utf-8").decode(fetched.bytes);
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      const err = errResult(422, "invalid_json", `Сервер вернул невалидный JSON: ${docUrl}`);
      negativeSet(`json:${docUrl}\n${extract}`, err);
      return err;
    }

    let extracted;
    try {
      extracted = extractJsonPathString(parsed, extract);
    } catch (e) {
      const msg = e instanceof JsonPathError ? e.message : "не удалось извлечь строку по пути";
      const err = errResult(422, "extract_failed", `Извлечение URL из JSON не удалось (${extract}): ${msg}`);
      negativeSet(`json:${docUrl}\n${extract}`, err);
      return err;
    }

    const v = validateTargetUrl(extracted);
    if (!v.ok) {
      const err = errResult(v.status, v.code, `Ссылка на картинку из JSON не прошла проверку: ${v.message}`);
      negativeSet(`json:${docUrl}\n${extract}`, err);
      return err;
    }
    const canonicalImgUrl = canonicalTargetUrl(v.url);
    const freshSec = jsonFreshSec(fetched.cacheControl);
    const timings = makeTimings(freshSec, 60);
    const body = new TextEncoder().encode(canonicalImgUrl);
    const entry = {
      bytes: body,
      mime: "text/plain; charset=utf-8",
      format: "",
      etag: fetched.etag || null,
      lastModified: fetched.lastModified || null,
      ...timings,
    };
    await cacheStore(jsonCacheKey(docUrl, extract), entry);
    return { ok: true, imageUrl: canonicalImgUrl, freshSec, xCache: "MISS" };
  }

  negativeSet(`json:${docUrl}\n${extract}`, fetched);
  return fetched;
}

async function getJsonExtractCached(docUrl, extract, ctx) {
  const negKey = `json:${docUrl}\n${extract}`;
  const neg = negativeGet(negKey);
  if (neg) return neg;

  const cached = await cacheMatch(jsonCacheKey(docUrl, extract));
  const now = Date.now();
  if (cached && cached.expiresAt > now) {
    return { ok: true, imageUrl: new TextDecoder().decode(cached.bytes), xCache: "HIT" };
  }

  // JSON дескриптор (cape.json) обновляем синхронно после короткого TTL:
  // смена плаща меняет id внутри него, и отдавать старый id подолгу нельзя.
  const res = await runSingleFlight(`json:${docUrl}\n${extract}`, () => loadJsonExtractFromUpstream(docUrl, extract, cached));
  if (!res.ok) {
    if (cached && cached.staleUntil > Date.now()) {
      return { ok: true, imageUrl: new TextDecoder().decode(cached.bytes), xCache: "STALE" };
    }
    return res;
  }
  return res;
}

function checkRateLimit(request) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const now = Date.now();
  if (rateBuckets.size > RATE_MAX_BUCKETS) {
    for (const [k, b] of rateBuckets) {
      if (b.resetAt <= now) rateBuckets.delete(k);
    }
  }
  let b = rateBuckets.get(ip);
  if (!b || b.resetAt <= now) {
    b = { count: 0, resetAt: now + RATE_WINDOW_MS };
    rateBuckets.set(ip, b);
  }
  b.count++;
  if (b.count > RATE_LIMIT_MAX) {
    const retryAfter = Math.max(1, Math.ceil((b.resetAt - now) / 1000));
    return { ok: false, retryAfter };
  }
  return { ok: true };
}

function imageHttpResponse(r, method, extractDocMeta) {
  const headers = new Headers({
    "Content-Type": r.mime,
    "Cache-Control": `public, max-age=${r.freshSec}`,
    "X-Cache": r.xCache || "MISS",
    "X-Relay-Format": r.format || "",
    "X-Content-Type-Options": "nosniff",
    ...corsHeaders(),
  });
  if (r.etag) headers.set("ETag", r.etag);
  if (r.lastModified) headers.set("Last-Modified", r.lastModified);
  if (extractDocMeta && extractDocMeta.xCache && r.xCache === "MISS" && extractDocMeta.xCache === "STALE") {
    headers.set("X-Relay-Descriptor", "STALE");
  }
  const body = method === "HEAD" ? null : r.bytes;
  return new Response(body, { status: 200, headers });
}

export async function handleRequest(request, ctx) {
  const url = new URL(request.url);

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }

  const isHealth = url.pathname === "/healthz";

  if (isHealth) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return jsonError(405, "method_not_allowed", "Разрешены только GET и HEAD", { headers: { Allow: "GET, HEAD" } });
    }
    const body = JSON.stringify({
      ok: true,
      service: "capecraft-relay",
      version: "1",
      maxImageBytes: MAX_IMAGE_BYTES,
      maxJsonBytes: MAX_JSON_BYTES,
    });
    return new Response(request.method === "HEAD" ? null : body, {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        ...corsHeaders(),
      },
    });
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    return jsonError(405, "method_not_allowed", "Разрешены только GET, HEAD и OPTIONS", { headers: { Allow: "GET, HEAD, OPTIONS" } });
  }

  const rate = checkRateLimit(request);
  if (!rate.ok) {
    return jsonError(429, "rate_limited", "Слишком много запросов с этого адреса, повтори позже", {
      headers: { "Retry-After": String(rate.retryAfter) },
    });
  }

  const targetRaw = url.searchParams.get("url");
  if (!targetRaw) {
    return jsonError(400, "invalid_url", "Укажи параметр url, например /?url=https://example.com/cape.png");
  }
  const v = validateTargetUrl(targetRaw);
  if (!v.ok) return jsonError(v.status, v.code, v.message);

  const docUrl = canonicalTargetUrl(v.url);

  if (url.searchParams.has("extract")) {
    const extract = url.searchParams.get("extract") ?? "";
    if (extract.length > MAX_EXTRACT_LENGTH) {
      return jsonError(400, "invalid_extract", `Параметр extract слишком длинный (больше ${MAX_EXTRACT_LENGTH} символов)`);
    }
    try {
      parseJsonPath(extract);
    } catch (e) {
      return jsonError(400, "invalid_extract", e instanceof JsonPathError ? e.message : "Неверный extract");
    }

    const docRes = await getJsonExtractCached(docUrl, extract, ctx);
    if (!docRes.ok) return toHttpError(docRes);

    const imgV = validateTargetUrl(docRes.imageUrl);
    if (!imgV.ok) return jsonError(imgV.status, imgV.code, imgV.message);
    const canonicalImgUrl = canonicalTargetUrl(imgV.url);

    const imgRes = await getImageCached(canonicalImgUrl, ctx);
    if (!imgRes.ok) return toHttpError(imgRes);
    return imageHttpResponse(imgRes, request.method, docRes);
  }

  const imgRes = await getImageCached(docUrl, ctx);
  if (!imgRes.ok) return toHttpError(imgRes);
  return imageHttpResponse(imgRes, request.method, null);
}

export default {
  async fetch(request, env, ctx) {
    try {
      return await handleRequest(request, ctx);
    } catch {
      return jsonError(502, "relay_error", "Релей не смог обработать запрос");
    }
  },
};
