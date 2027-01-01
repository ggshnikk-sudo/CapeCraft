import { test } from "node:test";
import assert from "node:assert/strict";
import { isBlockedHostname, parseIpv6, validateTargetUrl } from "../src/ssrf.js";

test("разрешает обычные http и https адреса", () => {
  for (const u of [
    "https://skins.ggshnikk.online/api/v3/skins/a/cape.png",
    "http://example.com:8080/cape.png?x=1#frag",
    "https://cdn.discordapp.com/attachments/1/2/cape.webp",
  ]) {
    const r = validateTargetUrl(u);
    assert.equal(r.ok, true, u);
  }
});

test("блокирует IPv4 loopback, private, link-local, CGNAT и non-canonical формы", () => {
  const blocked = [
    "http://127.0.0.1/",
    "http://127.1/",
    "http://2130706433/",
    "http://0x7f000001/",
    "http://0177.0.0.1/",
    "http://127%2e0%2e0%2e1/",
    "http://10.1.2.3/",
    "http://172.16.0.1/",
    "http://172.31.255.255/",
    "http://192.168.1.1/",
    "http://169.254.169.254/latest/meta-data/",
    "http://100.64.1.1/",
    "http://100.127.255.255/",
    "http://0.0.0.0/",
    "http://192.0.2.10/",
    "http://198.51.100.1/",
    "http://203.0.113.5/",
    "http://224.0.0.1/",
    "http://255.255.255.255/",
  ];
  for (const u of blocked) {
    const r = validateTargetUrl(u);
    assert.equal(r.ok, false, u);
    assert.equal(r.status, 403, u);
  }
  // Границы соседних сетей, которые НЕ закрыты.
  for (const u of ["http://172.32.0.1/", "http://100.63.0.1/", "http://100.128.0.1/", "http://172.15.0.1/"]) {
    assert.equal(validateTargetUrl(u).ok, true, u);
  }
});

test("блокирует IPv6 loopback, ULA, link-local, multicast и IPv4-mapped", () => {
  const blocked = [
    "http://[::1]/",
    "http://[0:0:0:0:0:0:0:1]/",
    "http://[::]/",
    "http://[fd00::1234]/",
    "http://[fc00::1]/",
    "http://[fe80::1]/",
    "http://[ff02::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:7f00:1]/",
    "http://[::ffff:10.0.0.1]/",
    "http://[::127.0.0.1]/",
    "http://[2001:db8::1]/",
  ];
  for (const u of blocked) {
    const r = validateTargetUrl(u);
    assert.equal(r.ok, false, u);
    assert.equal(r.status, 403, u);
  }
  assert.equal(validateTargetUrl("http://[2001:4860:4860::8888]/").ok, true);
  assert.equal(validateTargetUrl("http://[::ffff:8.8.8.8]/").ok, true);
  assert.deepEqual(parseIpv6("[::1]"), [0, 0, 0, 0, 0, 0, 0, 1]);
  assert.equal(parseIpv6("[1::2::3]"), null);
});

test("блокирует localhost и суффиксы приватных зон с учётом точки в конце и регистра", () => {
  for (const h of ["localhost", "LOCALHOST.", "foo.localhost", "printer.local", "nas.internal", "router.home.arpa", "gw.lan", "x.local."]) {
    assert.equal(isBlockedHostname(h), true, h);
  }
  for (const h of ["example.com", "local.example.com", "internal.io", "notlocalhost.com"]) {
    assert.equal(isBlockedHostname(h), false, h);
  }
});

test("отвергает не-http схемы, креды в URL и слишком длинные URL", () => {
  for (const u of ["file:///etc/passwd", "ftp://example.com/a", "data:image/png;base64,aaaa", "gopher://example.com/", "javascript:alert(1)", "не url"]) {
    const r = validateTargetUrl(u);
    assert.equal(r.ok, false, u);
    assert.equal(r.status, 400, u);
  }
  assert.equal(validateTargetUrl("https://user:pass@example.com/a.png").code, "credentials_in_url");
  assert.equal(validateTargetUrl("https://example.com/" + "a".repeat(2100)).status, 400);
});
