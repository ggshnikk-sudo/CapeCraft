export function png1x1(w = 1, h = 1) {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const ihdrLen = [0, 0, 0, 13];
  const tag = [0x49, 0x48, 0x44, 0x52];
  const dims = [(w >>> 24) & 255, (w >>> 16) & 255, (w >>> 8) & 255, w & 255, (h >>> 24) & 255, (h >>> 16) & 255, (h >>> 8) & 255, h & 255];
  const rest = [8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89];
  const iend = [0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82];
  return new Uint8Array([...sig, ...ihdrLen, ...tag, ...dims, ...rest, ...iend]);
}

export function gif1x1() {
  return new Uint8Array([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00,
    0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0x21, 0xf9, 0x04, 0x01, 0x00, 0x00, 0x00, 0x00,
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x02, 0x44, 0x01, 0x00, 0x3b,
  ]);
}

export function vp8lPayload(w = 4, h = 2) {
  const u32 = (w - 1) | ((h - 1) << 14);
  return new Uint8Array([
    0x2f,
    u32 & 0xff,
    (u32 >>> 8) & 0xff,
    (u32 >>> 16) & 0xff,
    (u32 >>> 24) & 0xff,
    0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77,
  ]);
}

function riffWebp(chunks) {
  let total = 12;
  for (const c of chunks) total += 8 + c.bytes.length;
  const out = new Uint8Array(total);
  out.set([0x52, 0x49, 0x46, 0x46], 0);
  const riffSize = total - 8;
  out[4] = riffSize & 255;
  out[5] = (riffSize >>> 8) & 255;
  out[6] = (riffSize >>> 16) & 255;
  out[7] = (riffSize >>> 24) & 255;
  out.set([0x57, 0x45, 0x42, 0x50], 8);
  let pos = 12;
  for (const c of chunks) {
    for (let i = 0; i < 4; i++) out[pos + i] = c.tag.charCodeAt(i);
    const s = c.bytes.length;
    out[pos + 4] = s & 255;
    out[pos + 5] = (s >>> 8) & 255;
    out[pos + 6] = (s >>> 16) & 255;
    out[pos + 7] = (s >>> 24) & 255;
    out.set(c.bytes, pos + 8);
    pos += 8 + s;
  }
  return out;
}

function vp8lChunkBytes(payload = vp8lPayload()) {
  const nested = new Uint8Array(8 + payload.length);
  nested.set([0x56, 0x50, 0x38, 0x4c], 0);
  const s = payload.length;
  nested[4] = s & 255;
  nested[5] = (s >>> 8) & 255;
  nested[6] = (s >>> 16) & 255;
  nested[7] = (s >>> 24) & 255;
  nested.set(payload, 8);
  return nested;
}

export function losslessWebp() {
  return riffWebp([{ tag: "VP8L", bytes: vp8lPayload() }]);
}

export function rawVp8l() {
  return vp8lPayload();
}

export function lossyWebp() {
  return riffWebp([{ tag: "VP8 ", bytes: new Uint8Array([0x30, 0x01, 0x00, 0x9d, 0x01, 0x2a, 0x04, 0x00, 0x02, 0x00]) }]);
}

export function animLosslessWebp() {
  const vp8x = new Uint8Array(10);
  vp8x[0] = 0x02;
  const frameHeader = new Uint8Array(16);
  frameHeader[6] = 3; // w-1
  frameHeader[9] = 1; // h-1
  const body = vp8lChunkBytes(vp8lPayload(4, 2));
  const anmf = new Uint8Array(16 + body.length);
  anmf.set(frameHeader, 0);
  anmf.set(body, 16);
  return riffWebp([
    { tag: "VP8X", bytes: vp8x },
    { tag: "ANMF", bytes: anmf },
  ]);
}

export function animLossyWebp() {
  const vp8x = new Uint8Array(10);
  vp8x[0] = 0x02;
  const anmf = new Uint8Array(16 + 12);
  anmf[6] = 3;
  anmf[9] = 1;
  anmf[16] = 0x9d;
  anmf[17] = 0x01;
  anmf[18] = 0x2a;
  return riffWebp([
    { tag: "VP8X", bytes: vp8x },
    { tag: "ANMF", bytes: anmf },
  ]);
}

export function jpegBytes() {
  return new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x01]);
}

export function respBytes(bytes, init = {}) {
  const headers = new Headers(init.headers || {});
  return new Response(bytes, { status: init.status || 200, headers });
}

export function makeCacheMock() {
  const map = new Map();
  return {
    map,
    async match(key) {
      const url = typeof key === "string" ? key : key.url;
      const item = map.get(url);
      if (!item) return undefined;
      const cc = item.headers.get("Cache-Control") || "";
      const m = cc.match(/max-age=(\d+)/);
      if (m && Date.now() - item.storedAt > Number(m[1]) * 1000) {
        map.delete(url);
        return undefined;
      }
      return new Response(item.bytes.slice(), { status: 200, headers: new Headers(item.headers) });
    },
    async put(key, resp) {
      const url = typeof key === "string" ? key : key.url;
      const bytes = new Uint8Array(await resp.arrayBuffer());
      map.set(url, { bytes, headers: new Headers(resp.headers), storedAt: Date.now() });
    },
  };
}

export function makeCtx() {
  const pending = [];
  return {
    waitUntil(p) {
      pending.push(Promise.resolve(p));
    },
    async drain() {
      while (pending.length) {
        await Promise.all(pending.splice(0, pending.length));
      }
    },
  };
}
