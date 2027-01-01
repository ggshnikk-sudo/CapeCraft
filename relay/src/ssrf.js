// Проверка целевых URL против SSRF. Хост проверяется ПОСЛЕ new URL():
// парсер WHATWG приводит 127.1, 0x7f000001, 2130706433 и %2e-точки к одному виду.

export const MAX_URL_LENGTH = 2048;

export function parseIpv4(hostname) {
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(hostname)) return null;
  const parts = hostname.split(".").map((p) => Number(p));
  for (const n of parts) {
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
  }
  return parts;
}

export function isPrivateIpv4(o) {
  const [a, b, c] = o;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF + TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // 6to4 relay anycast
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/3 multicast + reserved + broadcast
  return false;
}

export function parseIpv6(raw) {
  let s = raw.toLowerCase();
  if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1);
  if (!s || s.includes("%")) return null;

  if (s.includes(".")) {
    const colon = s.lastIndexOf(":");
    if (colon < 0) return null;
    const v4 = parseIpv4(s.slice(colon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    s = `${s.slice(0, colon + 1)}${hi}:${lo}`;
  }

  const dc = s.split("::");
  if (dc.length > 2) return null;

  const parseGroups = (part) => {
    if (part === "") return [];
    const toks = part.split(":");
    for (const t of toks) {
      if (!/^[0-9a-f]{1,4}$/.test(t)) return null;
    }
    return toks.map((t) => parseInt(t, 16));
  };

  if (dc.length === 2) {
    const left = parseGroups(dc[0]);
    const right = parseGroups(dc[1]);
    if (left === null || right === null) return null;
    if (left.length + right.length >= 8) return null;
    const zeros = new Array(8 - left.length - right.length).fill(0);
    return [...left, ...zeros, ...right];
  }

  const all = parseGroups(s);
  if (all === null || all.length !== 8) return null;
  return all;
}

export function isPrivateIpv6(g) {
  if (!g || g.length !== 8) return true;
  if (g.every((x) => x === 0)) return true; // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1
  // ::ffff:0:0/96 (IPv4-mapped) и ::/96 (IPv4-compatible)
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) {
    const hi = g[6];
    const lo = g[7];
    return isPrivateIpv4([hi >> 8, hi & 0xff, lo >> 8, lo & 0xff]);
  }
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // 2001:db8::/32 документация
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // 100::/64 discard
  return false;
}

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
]);

export function isBlockedHostname(hostname) {
  const h = hostname.toLowerCase().replace(/\.+$/, "");
  if (!h) return true;
  if (h.startsWith("[")) {
    const g = parseIpv6(h);
    return g === null || isPrivateIpv6(g);
  }
  const v4 = parseIpv4(h);
  if (v4) return isPrivateIpv4(v4);
  // Не-канонический числовой хвост вроде «123» в конце домена уже сведён
  // парсером WHATWG к IPv4, поэтому здесь остаются только доменные имена.
  if (BLOCKED_HOSTNAMES.has(h)) return true;
  if (
    h.endsWith(".localhost") ||
    h.endsWith(".local") ||
    h.endsWith(".internal") ||
    h.endsWith(".home.arpa") ||
    h.endsWith(".lan")
  ) {
    return true;
  }
  return false;
}

/**
 * @returns {{ok: true, url: URL} | {ok: false, status: number, code: string, message: string}}
 */
export function validateTargetUrl(raw) {
  if (typeof raw !== "string" || raw.trim() === "") {
    return { ok: false, status: 400, code: "invalid_url", message: "Параметр url обязателен и не может быть пустым" };
  }
  if (raw.length > MAX_URL_LENGTH) {
    return { ok: false, status: 400, code: "invalid_url", message: `URL слишком длинный (больше ${MAX_URL_LENGTH} символов)` };
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, status: 400, code: "invalid_url", message: `Некорректный URL: ${raw.slice(0, 200)}` };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, status: 400, code: "unsupported_scheme", message: `Разрешены только схемы http и https, а не ${url.protocol}` };
  }
  if (url.username || url.password) {
    return { ok: false, status: 400, code: "credentials_in_url", message: "URL не должен содержать логин и пароль (user:pass@)" };
  }
  if (isBlockedHostname(url.hostname)) {
    return {
      ok: false,
      status: 403,
      code: "ssrf_blocked",
      message: `Адрес «${url.hostname}» ведёт на локальную или закрытую сеть и запрещён`,
    };
  }
  return { ok: true, url };
}

/** Каноническая форма для ключа кэша: убираем только #fragment, порядок query не трогаем. */
export function canonicalTargetUrl(url) {
  const u = new URL(url.toString());
  u.hash = "";
  return u.toString();
}
