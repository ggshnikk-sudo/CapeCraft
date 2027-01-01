import { test } from "node:test";
import assert from "node:assert/strict";
import { detectSupportedImage } from "../src/image.js";
import {
  animLosslessWebp,
  animLossyWebp,
  gif1x1,
  jpegBytes,
  losslessWebp,
  lossyWebp,
  png1x1,
  rawVp8l,
} from "./helpers.mjs";

test("принимает PNG, GIF, lossless WebP, сырой VP8L и lossless-анимацию WebP", () => {
  assert.deepEqual(detectSupportedImage(png1x1()).format, "png");
  assert.equal(detectSupportedImage(gif1x1()).mime, "image/gif");
  assert.equal(detectSupportedImage(losslessWebp()).mime, "image/webp");
  assert.equal(detectSupportedImage(rawVp8l()).format, "webp");
  assert.equal(detectSupportedImage(animLosslessWebp()).ok, true);
});

test("отклоняет JPEG, HTML, пустой ответ и мусор", () => {
  for (const b of [jpegBytes(), new TextEncoder().encode("<!DOCTYPE html><html></html>"), new Uint8Array(0), new TextEncoder().encode("{}")]) {
    const r = detectSupportedImage(b);
    assert.equal(r.ok, false);
    assert.equal(r.status, 415);
  }
});

test("отклоняет статический и анимированный lossy WebP", () => {
  const s = detectSupportedImage(lossyWebp());
  assert.equal(s.ok, false);
  assert.match(s.message, /lossless|VP8L/i);
  const a = detectSupportedImage(animLossyWebp());
  assert.equal(a.ok, false);
  assert.match(a.message, /lossy/i);
});

test("отклоняет повреждённый VP8L и слишком большие размеры", () => {
  const badVersion = new Uint8Array(rawVp8l());
  badVersion[4] |= 0xe0; // version bits 29..31 != 0
  assert.equal(detectSupportedImage(badVersion).ok, false);

  const hugePng = png1x1(30000, 30000);
  const r = detectSupportedImage(hugePng);
  assert.equal(r.ok, false);
  assert.equal(r.status, 413);
});

test("сырой VP8L короче 12 байт не принимается (мод требует size >= 12)", () => {
  assert.equal(detectSupportedImage(rawVp8l().slice(0, 5)).ok, false);
});
