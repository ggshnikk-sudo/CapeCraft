import { test } from "node:test";
import assert from "node:assert/strict";
import { extractJsonPathString } from "../src/jsonpath.js";

test("извлекает вложенные поля и индексы массивов", () => {
  const doc = { data: { capes: [{ url: "https://a.example/1.png" }, { url: "https://a.example/2.png" }] }, cape: "https://a.example/root.png" };
  assert.equal(extractJsonPathString(doc, "$.cape"), "https://a.example/root.png");
  assert.equal(extractJsonPathString(doc, "$.data.capes[1].url"), "https://a.example/2.png");
  assert.equal(extractJsonPathString(doc, '$.data.capes[ 0 ].url'), "https://a.example/1.png");
});

test("поддерживает корень-строку по $ и необычные имена полей до скобки", () => {
  assert.equal(extractJsonPathString("https://example.com/a.png", "$"), "https://example.com/a.png");
  assert.equal(extractJsonPathString({ "a]b": "https://example.com/x.png" }, "$.a]b"), "https://example.com/x.png");
});

test("не берёт свойства прототипа JS как поля JSON", () => {
  assert.throws(() => extractJsonPathString({}, "$.constructor"), /поле «constructor» не найдено/);
  assert.throws(() => extractJsonPathString({}, "$.toString"), /поле «toString» не найдено/);
});

test("ошибки совпадают по смыслу с модом (JsonPath.kt)", () => {
  assert.throws(() => extractJsonPathString({}, "cape"), /путь должен начинаться с «\$»/);
  assert.throws(() => extractJsonPathString({}, "$."), /пустой сегмент поля/);
  assert.throws(() => extractJsonPathString({}, "$[abc]"), /неверный индекс/);
  assert.throws(() => extractJsonPathString({}, "$[-1]"), /отрицательный индекс/);
  assert.throws(() => extractJsonPathString({}, "$x"), /неожиданный символ/);
  assert.throws(() => extractJsonPathString({ a: 1 }, "$.a.b"), /число — это не объект/);
  assert.throws(() => extractJsonPathString({ a: 1 }, "$.a[0]"), /число — это не массив/);
  assert.throws(() => extractJsonPathString({ a: [] }, "$.a[2]"), /за пределами массива/);
  assert.throws(() => extractJsonPathString({ cape: 42 }, "$.cape"), /число — ожидалась строка/);
});
