// Проверка «мод такое декодирует?» без полного декодирования пикселей.
// Правила сверены с ImageFormat.kt, PngDecoder.kt, GifDecoder.kt и WebpDecoder.kt:
// мод всё равно вызывает ImageDecoder.decode после получения байт, а релей
// отсекает не-картинки, JPEG и lossy WebP, чтобы картинку по ссылке мог
// скачать Cloudflare, а не IP игрока.

export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_PIXELS = 268435456; // 16384 x 16384, как в декодерах мода

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function asciiAt(b, off, s) {
  if (off + s.length > b.length) return false;
  for (let i = 0; i < s.length; i++) {
    if (b[off + i] !== s.charCodeAt(i)) return false;
  }
  return true;
}

function le32(b, off) {
  return (b[off] | (b[off + 1] << 8) | (b[off + 2] << 16) | (b[off + 3] << 24)) >>> 0;
}

function be32(b, off) {
  return ((b[off] << 24) | (b[off + 1] << 16) | (b[off + 2] << 8) | b[off + 3]) >>> 0;
}

function int24(b, off) {
  return b[off] | (b[off + 1] << 8) | (b[off + 2] << 16);
}

function fail(message, code = "unsupported_image", status = 415) {
  return { ok: false, status, code, message };
}

function checkPixels(w, h, label) {
  if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) {
    return fail(`Некорректные размеры ${label}: ${w}x${h}`);
  }
  if (w * h > MAX_PIXELS) {
    return fail(`Изображение ${label} ${w}x${h} слишком большое (больше ${MAX_PIXELS} пикселей)`, "image_too_large", 413);
  }
  return { ok: true };
}

function checkVp8lPayload(data) {
  // WebpDecoder.decodeVp8l читает 8 бит 0x2F + 14+14+1+3 бита заголовка = 5 байт.
  if (data.length < 5) return fail("VP8L заголовок обрезан");
  if (data[0] !== 0x2f) return fail("Не VP8L (сигнатура 0x2F не найдена)");
  const u32 = le32(data, 1);
  const w = (u32 & 0x3fff) + 1;
  const h = ((u32 >>> 14) & 0x3fff) + 1;
  const version = u32 >>> 29;
  if (version !== 0) return fail(`Неверная версия VP8L (${version})`);
  const dims = checkPixels(w, h, "WebP");
  if (!dims.ok) return dims;
  return { ok: true };
}

function checkWebp(bytes) {
  if (bytes.length < 12) return fail("WebP слишком короткий (меньше 12 байт)");
  if (asciiAt(bytes, 0, "RIFF")) {
    if (!asciiAt(bytes, 8, "WEBP")) return fail("RIFF-контейнер не является WebP");
    let pos = 12;
    let canvasW = 0;
    let canvasH = 0;
    const anmfBodies = [];
    while (pos + 8 <= bytes.length) {
      const tag = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]);
      const size = le32(bytes, pos + 4);
      if (pos + 8 + size > bytes.length) {
        return fail(`Чанк ${tag} в WebP обрезан`);
      }
      const payload = bytes.subarray(pos + 8, pos + 8 + size);
      if (tag === "VP8X") {
        if (payload.length < 10) return fail("VP8X в WebP повреждён");
        canvasW = 1 + int24(payload, 4);
        canvasH = 1 + int24(payload, 7);
        if (canvasW <= 0 || canvasH <= 0) return fail("Неверные размеры холста WebP");
      } else if (tag === "VP8L") {
        if (anmfBodies.length === 0) {
          const res = checkVp8lPayload(payload);
          if (!res.ok) return res;
          return { ok: true, format: "webp", mime: "image/webp" };
        }
      } else if (tag === "ANMF") {
        if (payload.length < 16) return fail("ANMF в WebP повреждён");
        anmfBodies.push(payload.subarray(16));
      }
      pos += 8 + size;
    }

    if (anmfBodies.length > 0) {
      if (canvasW === 0 || canvasH === 0) return fail("У анимированного WebP нет размеров холста (VP8X)");
      if (canvasW * canvasH > MAX_PIXELS) {
        return fail(`Холст WebP ${canvasW}x${canvasH} слишком большой`, "image_too_large", 413);
      }
      for (const body of anmfBodies) {
        if (body.length >= 8 && asciiAt(body, 0, "VP8L")) {
          const res = checkVp8lPayload(body.subarray(8));
          if (!res.ok) return res;
        } else if (body.length > 0 && body[0] === 0x2f) {
          const res = checkVp8lPayload(body);
          if (!res.ok) return res;
        } else if (body.length === 0) {
          continue; // пустой кадр мод пропускает
        } else if (body[0] === 0x9d) {
          return fail("WebP-анимация с lossy-кадрами (VP8) не поддерживается модом, нужен lossless VP8L");
        } else {
          return fail("Неизвестное тело кадра WebP (поддерживается только lossless VP8L)");
        }
      }
      return { ok: true, format: "webp", mime: "image/webp" };
    }

    return fail("В WebP нет lossless-изображения VP8L (статический lossy WebP и VP8-only не поддерживаются)");
  }

  if (bytes[0] === 0x2f) {
    const res = checkVp8lPayload(bytes);
    if (!res.ok) return res;
    return { ok: true, format: "webp", mime: "image/webp" };
  }

  return fail("Не WebP (сигнатура не совпадает)");
}

/**
 * @param {Uint8Array} bytes
 * @returns {{ok: true, format: string, mime: string} | {ok: false, status: number, code: string, message: string}}
 */
export function detectSupportedImage(bytes) {
  if (!bytes || bytes.length === 0) return fail("Пустой ответ: картинки в нём нет");
  if (bytes.length > MAX_IMAGE_BYTES) {
    return fail(`Файл больше лимита в ${MAX_IMAGE_BYTES} байт`, "image_too_large", 413);
  }

  let png = bytes.length >= 8;
  if (png) {
    for (let i = 0; i < 8; i++) {
      if (bytes[i] !== PNG_SIG[i]) {
        png = false;
        break;
      }
    }
  }
  if (png) {
    if (bytes.length < 24 || !asciiAt(bytes, 12, "IHDR")) return fail("PNG без корректного заголовка IHDR");
    const w = be32(bytes, 16);
    const h = be32(bytes, 20);
    const dims = checkPixels(w, h, "PNG");
    if (!dims.ok) return dims;
    // Stacked PNG — тоже PNG по сигнатуре (нарезку кадров делает мод по tEXt/iTXt).
    return { ok: true, format: "png", mime: "image/png" };
  }

  if (bytes.length >= 6 && asciiAt(bytes, 0, "GIF")) {
    if (bytes.length < 13) return fail("GIF слишком короткий");
    const w = bytes[6] | (bytes[7] << 8);
    const h = bytes[8] | (bytes[9] << 8);
    const dims = checkPixels(w, h, "GIF");
    if (!dims.ok) return dims;
    return { ok: true, format: "gif", mime: "image/gif" };
  }

  if (asciiAt(bytes, 0, "RIFF") || bytes[0] === 0x2f) {
    return checkWebp(bytes);
  }

  return fail("Содержимое не является поддерживаемой картинкой: нужны PNG (включая Stacked PNG), GIF или lossless WebP");
}
