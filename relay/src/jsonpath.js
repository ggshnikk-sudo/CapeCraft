// Точный порт src/main/kotlin/dev/ggtv/capecraft/schema/JsonPath.kt.
// Формат: $, .поле, [индекс]. Никаких * / .. / фильтров — мод их не понимает.

export class JsonPathError extends Error {}

export function parseJsonPath(path) {
  if (typeof path !== "string" || !path.startsWith("$")) {
    throw new JsonPathError(`путь должен начинаться с «$»: «${path}»`);
  }
  const steps = [];
  let i = 1;
  const n = path.length;
  while (i < n) {
    const c = path[i];
    if (c === ".") {
      const start = i + 1;
      let j = start;
      while (j < n && path[j] !== "." && path[j] !== "[") j++;
      if (j === start) throw new JsonPathError(`пустой сегмент поля в «${path}»`);
      steps.push({ type: "field", name: path.slice(start, j) });
      i = j;
    } else if (c === "[") {
      const close = path.indexOf("]", i);
      if (close < 0) throw new JsonPathError(`незакрытый «[» в «${path}»`);
      const idxStr = path.slice(i + 1, close).trim();
      if (!/^[+-]?\d+$/.test(idxStr)) {
        throw new JsonPathError(`неверный индекс «${idxStr}» в «${path}» (ожидалось число)`);
      }
      const idx = Number(idxStr);
      if (!Number.isInteger(idx) || idx < -2147483648 || idx > 2147483647) {
        throw new JsonPathError(`неверный индекс «${idxStr}» в «${path}» (ожидалось число)`);
      }
      if (idx < 0) throw new JsonPathError(`отрицательный индекс [${idx}] в «${path}»`);
      steps.push({ type: "index", index: idx });
      i = close + 1;
    } else {
      throw new JsonPathError(`неожиданный символ '${c}' в «${path}» (ожидался «.» или «[»)`);
    }
  }
  return steps;
}

function kindOf(v) {
  if (v === null || v === undefined) return "null";
  if (Array.isArray(v)) return "массив";
  switch (typeof v) {
    case "object":
      return "объект";
    case "string":
      return "строка";
    case "number":
      return "число";
    case "boolean":
      return "булево";
    default:
      return "значение";
  }
}

export function extractJsonPath(value, path) {
  const steps = parseJsonPath(path);
  let cur = value;
  for (const step of steps) {
    if (step.type === "field") {
      if (cur === null || typeof cur !== "object" || Array.isArray(cur)) {
        throw new JsonPathError(
          `по пути «${path}»: ${kindOf(cur)} — это не объект, нельзя взять поле «${step.name}»`,
        );
      }
      if (!Object.prototype.hasOwnProperty.call(cur, step.name)) {
        throw new JsonPathError(`по пути «${path}»: поле «${step.name}» не найдено`);
      }
      cur = cur[step.name];
    } else {
      if (!Array.isArray(cur)) {
        throw new JsonPathError(
          `по пути «${path}»: ${kindOf(cur)} — это не массив, нельзя взять элемент [${step.index}]`,
        );
      }
      if (step.index >= cur.length) {
        throw new JsonPathError(
          `по пути «${path}»: индекс [${step.index}] за пределами массива (длина ${cur.length})`,
        );
      }
      cur = cur[step.index];
    }
  }
  return cur;
}

export function extractJsonPathString(value, path) {
  const v = extractJsonPath(value, path);
  if (typeof v !== "string") {
    throw new JsonPathError(`по пути «${path}»: ${kindOf(v)} — ожидалась строка (URL)`);
  }
  return v;
}
