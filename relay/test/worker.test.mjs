import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { _resetModuleStateForTests, handleRequest } from "../src/index.js";
import {
  animLosslessWebp,
  gif1x1,
  jpegBytes,
  losslessWebp,
  lossyWebp,
  makeCacheMock,
  makeCtx,
  png1x1,
  rawVp8l,
  respBytes,
} from "./helpers.mjs";

let realFetch;
let realCaches;
let realNow;
let nowMs;
let fetchCalls;
let fetchImpl;

beforeEach(() => {
  realFetch = globalThis.fetch;
  realCaches = globalThis.caches;
  realNow = Date.now;
  nowMs = realNow();
  Date.now = () => nowMs;
  _resetModuleStateForTests();
  globalThis.caches = { default: makeCacheMock() };
  fetchCalls = [];
  fetchImpl = null;
  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url: String(url), init });
    if (!fetchImpl) throw new Error(`неожиданный fetch: ${url}`);
    return fetchImpl(String(url), init);
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
  if (realCaches === undefined) delete globalThis.caches;
  else globalThis.caches = realCaches;
  Date.now = realNow;
});

async function call(params = {}, { method = "GET", headers = {}, path = "/" } = {}) {
  const qs = new URLSearchParams(params);
  const u = `https://relay.test${path}${[...qs.keys()].length ? `?${qs}` : ""}`;
  const ctx = makeCtx();
  const res = await handleRequest(new Request(u, { method, headers }), ctx);
  return { res, ctx };
}

function advance(ms) {
  nowMs += ms;
}

test("healthz отдаёт JSON и не требует url", async () => {
  const { res } = await call({}, { path: "/healthz" });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(fetchCalls.length, 0);
});

test("PNG отдаётся с сигнатурным Content-Type и 1:1 байтами, X-Cache MISS -> HIT без лишних походов", async () => {
  const png = png1x1(16, 16);
  fetchImpl = async () => respBytes(png, { headers: { "Content-Type": "text/html", "Set-Cookie": "secret=1" } });

  const r1 = await call({ url: "https://example.com/cape.png" });
  assert.equal(r1.res.status, 200);
  assert.equal(r1.res.headers.get("Content-Type"), "image/png");
  assert.equal(r1.res.headers.get("X-Cache"), "MISS");
  assert.equal(r1.res.headers.get("Set-Cookie"), null);
  assert.equal(r1.res.headers.get("Access-Control-Allow-Origin"), "*");
  assert.deepEqual(new Uint8Array(await r1.res.arrayBuffer()), png);

  const r2 = await call({ url: "https://example.com/cape.png#fragment" });
  assert.equal(r2.res.status, 200);
  assert.equal(r2.res.headers.get("X-Cache"), "HIT");
  assert.deepEqual(new Uint8Array(await r2.res.arrayBuffer()), png);
  assert.equal(fetchCalls.length, 1);
});

test("GIF, lossless WebP и сырой VP8L проходят со своими MIME", async () => {
  fetchImpl = async (u) => {
    if (u.endsWith("a.gif")) return respBytes(gif1x1(), { headers: { "Content-Type": "application/octet-stream" } });
    if (u.endsWith("b.webp")) return respBytes(losslessWebp());
    return respBytes(rawVp8l());
  };
  for (const [u, mime] of [
    ["https://example.com/a.gif", "image/gif"],
    ["https://example.com/b.webp", "image/webp"],
    ["https://example.com/c.vp8l", "image/webp"],
  ]) {
    const { res } = await call({ url: u });
    assert.equal(res.status, 200, u);
    assert.equal(res.headers.get("Content-Type"), mime);
    await res.arrayBuffer();
  }
});

test("клиентские Cookie/Authorization/Referer и IP-заголовки не уходят upstream", async () => {
  const png = png1x1();
  fetchImpl = async () => respBytes(png);
  const { res } = await call(
    { url: "https://example.com/cape.png" },
    {
      headers: {
        Cookie: "session=abc",
        Authorization: "Bearer tok",
        Referer: "https://minecraft.local/",
        "X-Forwarded-For": "1.2.3.4",
        "CF-Connecting-IP": "5.6.7.8",
      },
    },
  );
  assert.equal(res.status, 200);
  await res.arrayBuffer();
  const sent = fetchCalls[0].init.headers;
  assert.equal(sent.get("Cookie"), null);
  assert.equal(sent.get("Authorization"), null);
  assert.equal(sent.get("Referer"), null);
  assert.equal(sent.get("X-Forwarded-For"), null);
  assert.equal(sent.get("CF-Connecting-IP"), null);
  assert.match(sent.get("User-Agent"), /CapeCraft-Relay/);
});

test("одновременные запросы склеиваются в один upstream fetch (single-flight)", async () => {
  const png = png1x1();
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  fetchImpl = async () => {
    await gate;
    return respBytes(png);
  };
  const p1 = call({ url: "https://example.com/slow.png" });
  const p2 = call({ url: "https://example.com/slow.png" });
  await new Promise((r) => setTimeout(r, 10));
  release();
  const [a, b] = await Promise.all([p1, p2]);
  assert.equal(a.res.status, 200);
  assert.equal(b.res.status, 200);
  await a.res.arrayBuffer();
  await b.res.arrayBuffer();
  assert.equal(fetchCalls.length, 1);
});

test("ETag-ревалидация: 304 обновляет сроки, отдаёт те же 1:1 байты и If-None-Match уходит", async () => {
  const png = png1x1(8, 8);
  fetchImpl = async (u, init) => {
    const inm = init.headers.get("If-None-Match");
    if (inm === '"v1"') return new Response(null, { status: 304, headers: { ETag: '"v1"' } });
    return respBytes(png, { headers: { ETag: '"v1"', "Cache-Control": "public, max-age=60" } });
  };

  const r1 = await call({ url: "https://example.com/etag.png" });
  assert.equal(r1.res.headers.get("X-Cache"), "MISS");
  await r1.res.arrayBuffer();

  // max-age=60 зажимается в [60..7d]; уводим часы за свежесть, но внутрь stale-окна.
  advance(61 * 1000);
  const r2 = await call({ url: "https://example.com/etag.png" });
  assert.equal(r2.res.status, 200);
  // Либо фон уже обновил (если успел), либо STALE — проверяем исход после drain.
  await r2.res.arrayBuffer();
  await r2.ctx.drain();
  assert.equal(fetchCalls.length, 2);
  assert.equal(fetchCalls[1].init.headers.get("If-None-Match"), '"v1"');

  const r3 = await call({ url: "https://example.com/etag.png" });
  assert.equal(r3.res.status, 200);
  assert.equal(r3.res.headers.get("X-Cache"), "HIT");
  assert.deepEqual(new Uint8Array(await r3.res.arrayBuffer()), png);
  assert.equal(fetchCalls.length, 2);
});

test("STALE отдаётся мгновенно, фоновое обновление подменяет байты в кэше", async () => {
  const pngA = png1x1(4, 4);
  const pngB = png1x1(32, 32);
  let current = pngA;
  fetchImpl = async () => respBytes(current, { headers: { "Cache-Control": "public, max-age=60" } });

  const r1 = await call({ url: "https://example.com/live.png" });
  assert.equal(r1.res.headers.get("X-Cache"), "MISS");
  await r1.res.arrayBuffer();

  advance(120 * 1000); // fresh=60s, stale window=60s -> истекло всё? нет: staleUntil = 120s ровно
  advance(-10 * 1000); // 110s — ещё внутри stale-окна [60s..120s]
  current = pngB;
  const r2 = await call({ url: "https://example.com/live.png" });
  assert.equal(r2.res.headers.get("X-Cache"), "STALE");
  assert.deepEqual(new Uint8Array(await r2.res.arrayBuffer()), pngA);
  await r2.ctx.drain();

  const r3 = await call({ url: "https://example.com/live.png" });
  assert.equal(r3.res.headers.get("X-Cache"), "HIT");
  assert.deepEqual(new Uint8Array(await r3.res.arrayBuffer()), pngB);
});

test("extract: качает JSON на стороне Cloudflare, извлекает URL и картинку, картинка кэшируется общим ключом", async () => {
  const png = png1x1(10, 10);
  let capeId = "first";
  fetchImpl = async (u) => {
    if (u.includes("cape.json")) {
      return respBytes(new TextEncoder().encode(JSON.stringify({ cape: `https://cdn.example.com/${capeId}.png`, animated: true })), {
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }
    if (u === `https://cdn.example.com/${capeId}.png`) {
      return respBytes(png, { headers: { "Cache-Control": "public, max-age=3600" } });
    }
    throw new Error(`неожиданный URL: ${u}`);
  };

  const params = { url: "https://api.example.com/cape.json", extract: "$.cape" };
  const r1 = await call(params);
  assert.equal(r1.res.status, 200);
  assert.deepEqual(new Uint8Array(await r1.res.arrayBuffer()), png);
  assert.equal(fetchCalls.length, 2);

  // JSON с no-store кэшируется 10 с — повтор сразу не дёргает ни JSON, ни картинку.
  const r2 = await call(params);
  assert.equal(r2.res.status, 200);
  await r2.res.arrayBuffer();
  assert.equal(fetchCalls.length, 2);

  // Смена id через 11 с подхватывается сразу (inline-обновление JSON).
  capeId = "second";
  fetchImpl = async (u) => {
    if (u.includes("cape.json")) {
      return respBytes(new TextEncoder().encode(JSON.stringify({ cape: `https://cdn.example.com/${capeId}.png` })));
    }
    return respBytes(png1x1(20, 20));
  };
  advance(11000);
  const r3 = await call(params);
  assert.equal(r3.res.status, 200);
  const body3 = new Uint8Array(await r3.res.arrayBuffer());
  assert.equal(body3[16 + 3], 20); // ширина нового PNG (байт 19 в big-endian w=20)
  assert.ok(fetchCalls.some((c) => c.url === "https://cdn.example.com/second.png"));
});

test("extract: синхронный fallback на устаревший JSON, если origin недоступен в пределах stale-if-error", async () => {
  const png = png1x1();
  let failJson = false;
  fetchImpl = async (u) => {
    if (u.includes("cape.json")) {
      if (failJson) return respBytes("boom", { status: 500 });
      return respBytes(new TextEncoder().encode(JSON.stringify({ cape: "https://cdn.example.com/a.png" })));
    }
    return respBytes(png);
  };
  const params = { url: "https://api.example.com/cape.json", extract: "$.cape" };
  assert.equal((await call(params)).res.status, 200);
  failJson = true;
  advance(31 * 1000); // default json TTL 30s, stale-if-error +60s
  const { res } = await call(params);
  assert.equal(res.status, 200);
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), png);
});

test("415 на HTML, JSON без картинки (как картинка), JPEG и lossy WebP; ошибка кэшируется на 15 с", async () => {
  let body = new TextEncoder().encode("<html>not a cape</html>");
  fetchImpl = async () => respBytes(body, { headers: { "Content-Type": "image/png" } });

  const badBodies = [
    new TextEncoder().encode("<html>not a cape</html>"),
    new TextEncoder().encode('{"cape":"https://x/y.png"}'),
    jpegBytes(),
    lossyWebp(),
  ];
  for (const b of badBodies) {
    body = b;
    _resetModuleStateForTests();
    const { res } = await call({ url: "https://example.com/bad" });
    assert.equal(res.status, 415);
    assert.equal(res.headers.get("Cache-Control"), "no-store");
    const j = await res.json();
    assert.equal(j.ok, false);
    assert.equal(j.error, "unsupported_image");
    assert.ok(j.message.length > 0);
  }

  _resetModuleStateForTests();
  body = jpegBytes();
  await call({ url: "https://example.com/neg" });
  const before = fetchCalls.length;
  await call({ url: "https://example.com/neg" });
  assert.equal(fetchCalls.length, before, "negative cache не должен дёргать origin повторно");
});

test("422 на битом JSON и на extract с отсутствующим/не-строковым полем", async () => {
  let payload = "{broken";
  fetchImpl = async () => respBytes(new TextEncoder().encode(payload));
  const r1 = await call({ url: "https://example.com/a.json", extract: "$.cape" });
  assert.equal(r1.res.status, 422);
  assert.equal((await r1.res.json()).error, "invalid_json");

  _resetModuleStateForTests();
  payload = JSON.stringify({ cape: 123 });
  const r2 = await call({ url: "https://example.com/b.json", extract: "$.cape" });
  assert.equal(r2.res.status, 422);
  assert.equal((await r2.res.json()).error, "extract_failed");

  _resetModuleStateForTests();
  const r3 = await call({ url: "https://example.com/c.json", extract: "не-json-path" });
  assert.equal(r3.res.status, 400);
  assert.equal((await r3.res.json()).error, "invalid_extract");
  assert.equal(fetchCalls.length, 2, "невалидный extract не должен идти в сеть");
});

test("403 SSRF: прямой IP, редирект на приватный IP, ссылка из JSON на localhost", async () => {
  fetchImpl = async () => respBytes(png1x1());
  for (const u of ["http://127.0.0.1/x.png", "http://169.254.169.254/", "http://[::1]/", "https://localhost/a.png", "file:///etc/passwd"]) {
    const { res } = await call({ url: u });
    assert.ok(res.status === 403 || res.status === 400, `${u} -> ${res.status}`);
    await res.json();
  }
  assert.equal(fetchCalls.length, 0);

  fetchImpl = async () =>
    new Response(null, { status: 302, headers: { Location: "http://127.0.0.1/internal.png" } });
  const redir = await call({ url: "https://example.com/redirect" });
  assert.equal(redir.res.status, 403);
  assert.equal(fetchCalls.length, 1);

  _resetModuleStateForTests();
  fetchCalls.length = 0;
  fetchImpl = async () => respBytes(new TextEncoder().encode(JSON.stringify({ cape: "http://192.168.0.5/secret.png" })));
  const fromJson = await call({ url: "https://example.com/c.json", extract: "$.cape" });
  assert.equal(fromJson.res.status, 403);
  assert.equal(fetchCalls.length, 1, "за ссылкой на приватный IP из JSON идти нельзя");
});

test("редиректы идут с redirect: manual, относительный Location резолвится, лимит 5 редиректов", async () => {
  fetchImpl = async (u, init) => {
    assert.equal(init.redirect, "manual");
    if (u === "https://example.com/step0") return new Response(null, { status: 302, headers: { Location: "/step1" } });
    if (u === "https://example.com/step1") return new Response(null, { status: 307, headers: { Location: "https://cdn.example.com/final.png" } });
    return respBytes(png1x1());
  };
  const { res } = await call({ url: "https://example.com/step0" });
  assert.equal(res.status, 200);
  await res.arrayBuffer();
  assert.deepEqual(fetchCalls.map((c) => c.url), [
    "https://example.com/step0",
    "https://example.com/step1",
    "https://cdn.example.com/final.png",
  ]);

  _resetModuleStateForTests();
  fetchCalls.length = 0;
  fetchImpl = async (u) => new Response(null, { status: 302, headers: { Location: `${u}x` } });
  const loop = await call({ url: "https://example.com/a" });
  assert.equal(loop.res.status, 502);
  assert.equal((await loop.res.json()).error, "too_many_redirects");
  assert.equal(fetchCalls.length, 6);
});

test("лимит размера: 413 и по Content-Length, и по фактическому потоку без заголовка", async () => {
  fetchImpl = async () => respBytes(new Uint8Array(100), { headers: { "Content-Length": String(21 * 1024 * 1024) } });
  const r1 = await call({ url: "https://example.com/big.png" });
  assert.equal(r1.res.status, 413);

  _resetModuleStateForTests();
  fetchImpl = async () =>
    new Response(
      new ReadableStream({
        start(controller) {
          const chunk = new Uint8Array(1024 * 1024).fill(0x89);
          for (let i = 0; i < 22; i++) controller.enqueue(chunk);
          controller.close();
        },
      }),
    );
  const r2 = await call({ url: "https://example.com/stream-big.png" });
  assert.equal(r2.res.status, 413);
});

test("502 с upstreamStatus при ошибке origin, 504 при таймауте, 502 при обрыве сети", async () => {
  fetchImpl = async () => respBytes("nf", { status: 404 });
  const r1 = await call({ url: "https://example.com/missing.png" });
  assert.equal(r1.res.status, 502);
  const j1 = await r1.res.json();
  assert.equal(j1.error, "upstream_http_error");
  assert.equal(j1.upstreamStatus, 404);

  _resetModuleStateForTests();
  fetchImpl = async () => {
    const e = new Error("timed out");
    e.name = "TimeoutError";
    throw e;
  };
  const r2 = await call({ url: "https://example.com/slow-origin.png" });
  assert.equal(r2.res.status, 504);
  assert.equal((await r2.res.json()).error, "upstream_timeout");
  _resetModuleStateForTests();
  fetchImpl = async () => {
    throw new TypeError("fetch failed");
  };
  const r3 = await call({ url: "https://example.com/dead.png" });
  assert.equal(r3.res.status, 502);
  assert.equal((await r3.res.json()).error, "upstream_unreachable");
});

test("rate limit 120/мин на IP, /healthz и OPTIONS не тратят лимит, после окна лимит сбрасывается", async () => {
  fetchImpl = async () => respBytes(png1x1());
  const h = { "CF-Connecting-IP": "203.0.113.50" };
  // 203.0.113.0/24 — TEST-NET-3, но это только CF-Connecting-IP клиента, не target URL.
  for (let i = 0; i < 120; i++) {
    const { res } = await call({ url: `https://example.com/${i}.png` }, { headers: h });
    assert.equal(res.status, 200, `req ${i}`);
    await res.arrayBuffer();
  }
  const blocked = await call({ url: "https://example.com/over.png" }, { headers: h });
  assert.equal(blocked.res.status, 429);
  assert.ok(Number(blocked.res.headers.get("Retry-After")) >= 1);
  await blocked.res.json();

  const health = await call({}, { path: "/healthz", headers: h });
  assert.equal(health.res.status, 200);
  await health.res.json();

  const pre = await call({}, { method: "OPTIONS", headers: h });
  assert.equal(pre.res.status, 204);
  await pre.res.text();

  advance(61 * 1000);
  const okAgain = await call({ url: "https://example.com/after.png" }, { headers: h });
  assert.equal(okAgain.res.status, 200);
  await okAgain.res.arrayBuffer();

  // Другой IP не страдает от соседа.
  const other = await call({ url: "https://example.com/other.png" }, { headers: { "CF-Connecting-IP": "198.51.100.7" } });
  assert.equal(other.res.status, 200);
  await other.res.arrayBuffer();
});

test("методы, HEAD, CORS, подпуть для self-host и отсутствующий url", async () => {
  fetchImpl = async () => respBytes(png1x1());
  const post = await call({ url: "https://example.com/a.png" }, { method: "POST" });
  assert.equal(post.res.status, 405);
  assert.ok(post.res.headers.get("Allow"));
  await post.res.json();

  const opt = await call({}, { method: "OPTIONS", path: "/relay/" });
  assert.equal(opt.res.status, 204);
  assert.equal(opt.res.headers.get("Access-Control-Allow-Origin"), "*");

  const head = await call({ url: "https://example.com/a.png" }, { method: "HEAD", path: "/relay/" });
  assert.equal(head.res.status, 200);
  assert.equal(head.res.headers.get("Content-Type"), "image/png");
  assert.equal(await head.res.text(), "");

  const missing = await call({});
  assert.equal(missing.res.status, 400);
  await missing.res.json();

  const badMethodHealth = await call({}, { method: "POST", path: "/healthz" });
  assert.equal(badMethodHealth.res.status, 405);
  await badMethodHealth.res.json();
});
