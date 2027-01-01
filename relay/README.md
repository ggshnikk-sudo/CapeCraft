# capecraft-relay

Чистый API-релей на Cloudflare Workers для **чужих** ссылок на плащи, пришедших по CapeCraft Sync.

Зачем он нужен: когда другой игрок объявил плащ по URL (`type = "url"` или `type = "json"`), качать картинку напрямую с чужого сайта значит показать этому сайту IP-адрес игрока (и доверять его серверу). Релей открывает ссылку **от имени Cloudflare** и отдаёт клиенту **только проверенную картинку**, которую мод умеет декодировать. Клиент вдобавок сам повторно проверяет байты через `ImageDecoder`.

Это не веб-страница и не UI — только HTTP-эндпоинт.

## Адрес по умолчанию

```
https://capecraft-relay.i3667563.workers.dev
```

Прописывается в `config/capecraft.kn` внутри `capeCraft` и создаётся автоматически при обновлении со старого конфига:

```kn
capeCraft {
    relay {
        enabled = true
        url = "https://capecraft-relay.i3667563.workers.dev"
    }
}
```

Переменные окружения / `-D`-свойства: `CAPECRAFT_RELAY_ENABLED`, `CAPECRAFT_RELAY_URL`.

Релей **не используется** для своих локальных провайдеров (`url`/`json` из своего `config/capecraft.kn` качаются напрямую, как раньше). Через релей идут только чужие объявленные URL (`DECLARED` в политике набора). Если релей недоступен или вернул ошибку — мод **не переходит** на прямое скачивание чужого URL (иначе бы утёк IP); падает конкретный провайдер, дальше работает обычная цепочка fallback на следующие провайдеры набора.

## HTTP API

### `GET /?url=<URL>[&extract=<JSONPath>]`

| Параметр | Обязателен | Описание |
|---|---|---|
| `url` | да | Целевой адрес `http`/`https` (до 2048 символов). Без `user:pass@`. |
| `extract` | нет | JSONPath вида `$.cape` или `$.data.items[0].url` — тот же диалект, что в `type = "json"` мода (`JsonPath.kt`). |

Любой путь, кроме `/healthz`, обрабатывается одинаково — можно вешать релей под префиксом пути при self-host (`https://relay.example.workers.dev/mytool/?url=...`).

Ответы:

- `200` — байты картинки.
  - `Content-Type` выставляется **по сигнатуре файла** (`image/png`, `image/gif`, `image/webp`), а не со слов origin.
  - `Cache-Control: public, max-age=<сек>` — свежесть объекта по мнению релея.
  - `X-Cache`: `MISS` (скачано с origin), `HIT` (свежее из кэша), `STALE` (отдано из stale-окна, обновление идёт в фоне), `REVALIDATED` (origin ответил `304 Not Modified`).
  - `X-Relay-Format`: `png` / `gif` / `webp`.
  - `ETag` / `Last-Modified` — пробрасываются от origin, если были.
  - `Access-Control-Allow-Origin: *`, `X-Content-Type-Options: nosniff`.
- Ошибки — всегда JSON с `Cache-Control: no-store` и CORS `*`:

  ```json
  { "ok": false, "error": "unsupported_image", "message": "Содержимое не является поддерживаемой картинкой: ..." }
  ```

  Для ошибок origin (`upstream_http_error`) добавляется числовое поле `upstreamStatus`.

| HTTP | `error` | Когда |
|---|---|---|
| `400` | `invalid_url` | нет `url`, пустой, битый, слишком длинный |
| `400` | `unsupported_scheme` | схема не `http`/`https` (`file:`, `ftp:`, `data:`, `jar:` и т.д.) |
| `400` | `credentials_in_url` | в URL есть логин/пароль |
| `400` | `invalid_extract` | синтаксически неверный `extract` или длиннее 512 символов |
| `403` | `ssrf_blocked` | IP loopback/private/link-local/CGNAT/multicast/reserved, `localhost`, `*.local`, `*.internal` и т.п. — в `url`, в редиректе или в URL, извлечённом из JSON |
| `405` | `method_not_allowed` | метод не `GET`/`HEAD`/`OPTIONS` |
| `413` | `response_too_large` | тело больше 20 МиБ (картинка) или 1 МиБ (JSON) — проверяется и по `Content-Length`, и по фактически прочитанному потоку |
| `413` | `image_too_large` | размеры картинки больше `268 435 456` пикселей (как `MAX_PIXELS` в декодерах мода) |
| `415` | `unsupported_image` | HTML, JSON-страница вместо картинки, JPEG, статический lossy WebP (`VP8 `), WebP-анимация с lossy-кадрами, битый `VP8L` |
| `422` | `invalid_json` | при `extract` origin вернул невалидный JSON |
| `422` | `extract_failed` | по `extract` не нашлось строки с URL |
| `429` | `rate_limited` | больше 120 запросов в минуту с одного IP в пределах одного изолята (+ заголовок `Retry-After`) |
| `502` | `upstream_http_error` | origin ответил не-2xx (поле `upstreamStatus` содержит его статус) |
| `502` | `upstream_unreachable` | сетевая ошибка подключения к origin |
| `502` | `bad_redirect` / `too_many_redirects` | битый `Location` или больше 5 редиректов |
| `502` | `upstream_body_error` | обрыв при чтении тела |
| `502` | `relay_error` | непредвиденная ошибка внутри релея |
| `504` | `upstream_timeout` | origin не ответил за 15 секунд |

### `GET /healthz`

`200 {"ok":true,"service":"capecraft-relay","version":"1","maxImageBytes":20971520,"maxJsonBytes":1048576}`. Лимитом запросов не режется.

### `HEAD`, `OPTIONS`

`HEAD` отдаёт те же заголовки, что `GET`, без тела. `OPTIONS` — `204` с CORS `*`.

## Какие картинки принимаются

Ровно то, что декодирует `ImageDecoder` мода:

- **PNG** — сигнатура `89 50 4E 47 0D 0A 1A 0A`, валидный `IHDR`. Stacked PNG тоже проходит: нарезкой кадров по метаданным занимается мод.
- **GIF** — сигнатура `GIF`, ненулевые размеры из заголовка.
- **WebP lossless (`VP8L`)** — и в контейнере `RIFF....WEBP` (включая `VP8X` + `ANIM`/`ANMF`, где все кадры `VP8L`), и сырой поток `VP8L` с первым байтом `0x2F` (ровно как `WebpDecoder`).
- **JPEG и lossy WebP отвергаются.** Мод не декодирует `VP8 `.

## Кэширование (без KV, бесплатный тариф)

Используется только `caches.default` (Cache API) — бесплатно и без внешних хранилищ. Плюс внутриизолятная склейка одновременных одинаковых запросов (`single-flight`) и 15-секундный negative-кэш на ошибки `4xx`/`5xx`, чтобы один битый адрес не создавал шторм обращений к origin.

- **Картинки** ключуются каноническим URL (убирается только `#fragment`, порядок query сохраняется для подписанных ссылок). Картинка из `extract` и та же картинка по прямой ссылке делят один кэш.
  - `Cache-Control: no-store` / `no-cache` / `max-age=0` у origin → свежесть 30 с.
  - `max-age=N` → зажимается в диапазон `60 с … 7 дней`.
  - нет `Cache-Control` → 24 часа (у ссылок на id файла содержимое неизменно).
  - после истечения свежести открывается **stale-окно** `min(freshSec, 24 ч)`: клиент мгновенно получает прошлые байты (`X-Cache: STALE`), а релей через `ctx.waitUntil` фоном перепроверяет origin (`If-None-Match`/`If-Modified-Since` → `304` продлевает срок без перекачивания байт). Ошибка фонового обновления не затирает хороший кэш.
- **JSON-дескрипторы** при `extract` хранятся отдельно (ключ = `url` + `extract`) и кэшируются **коротко**, потому что смена плаща меняет id внутри `cape.json`:
  - `no-store` / `no-cache` / `max-age=0` → 10 с;
  - `max-age=N` → `5 … 3600 с`;
  - по умолчанию → 30 с.
  - по истечении TTL `cape.json` запрашивается **синхронно**, поэтому новый плащ виден сразу, а не из старого JSON-кэша. Если origin временно упал — до 60 с подаётся последний известный URL из stale-JSON (картинка по нему, скорее всего, уже в кэше).
- В кэше хранятся только байты картинки и её URL из JSON. Заголовки клиента (`Cookie`, `Authorization`, `Referer`, IP) в origin **не передаются**, `Set-Cookie` от origin клиенту **не возвращаются**, `User-Agent` нейтральный (`CapeCraft-Relay/1.0`).

### Честно про бесплатный тариф Cloudflare

- Лимит **100 000 запросов к воркеру в сутки** `caches.default` **не снимает**: вызов воркера происходит до кода релея. Кэш экономит **исходящие subrequests к origin**, трафик origin и время ответа клиенту (HIT без похода на сайт), а также снижает всплески на бесплатном тарифе за счёт `single-flight` и negative-кэша.
- `caches.default` живёт **per-PoP / per-data-center**, а не глобально и не вечно: Cloudflare может вытеснить объект раньше `max-age`, а разные дата-центры кэшируют независимо. Поэтому `X-Cache: MISS` при живом origin — нормальное явление, а не ошибка кэша.
- Rate-limit 120/мин тоже внутри изолята: в сумме по всем PoP мира у одного IP может пройти больше. Для публичного плащевого релея это защита от локальных всплесков, а не строгий биллинг.

## Границы SSRF-защиты

Проверяются: схема, логин/пароль, литеральные IPv4/IPv6 (включая формы `127.1`, `0x7f000001`, `%2e`-точки — их нормализует WHATWG `URL`), IPv4-mapped IPv6, `localhost` и приватные суффиксы доменов, каждый hop редиректа (`redirect: "manual"`) и ссылка из JSON. Собственные пулы адресов Cloudflare Workers (fetch идёт через egress-инфраструктуру Cloudflare, а не из вашей домашней сети) изолируют внутренние адреса Cloudflare. Чего релей **не делает**: закрепления результата DNS-резолва за IP (`DNS pinning`) — доменное имя, которое резолвится в приватный IP на стороне апстрима, ограничивается средой исполнения Workers, а не резолвером воркера.

## Self-host и разработка

Зависимостей нет, сборки нет — чистый ESM JavaScript. Нужен только аккаунт Cloudflare и `wrangler`:

```bash
cd relay
npx wrangler deploy
```

`wrangler.toml` по умолчанию:

```toml
name = "capecraft-relay"
main = "src/index.js"
workers_dev = true
compatibility_date = "2026-10-01"
```

После деплоя `wrangler` напечатает URL `https://<name>.<subdomain>.workers.dev`. Впишите его в `capeCraft.relay.url` (или поставьте `enabled = false`, если релей не нужен — тогда чужие `url`/`json` работают по старому правилу `allowForeignUrls`).

Локальные тесты (нужен Node 18+, никаких `npm install`):

```bash
cd relay
node --test
```
