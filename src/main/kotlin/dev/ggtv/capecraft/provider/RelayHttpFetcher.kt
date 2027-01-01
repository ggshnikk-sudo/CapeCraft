package dev.ggtv.capecraft.provider

import dev.ggtv.capecraft.schema.J
import dev.ggtv.capecraft.schema.Json
import java.net.URI
import java.net.URLEncoder
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.charset.StandardCharsets
import java.time.Duration

/**
 * Загрузка чужих `url`/`json` через релей Cloudflare Workers вместо прямого запроса.
 *
 * Релей сам скачивает адрес со своего IP, проверяет, что внутри картинка
 * поддерживаемого модом формата (для `json` — сам проходит `extract` и проверяет
 * конечную картинку), и возвращает только её байты. Поэтому при любой ошибке
 * релея или отказе валидации здесь **нет** отката на прямой запрос к цели:
 * откат мгновенно раскрыл бы IP владельцу чужого URL, ради защиты от которого
 * релей и нужен.
 *
 * Проверка байтов [dev.ggtv.capecraft.image.ImageDecoder]'ом всё равно остаётся
 * дальше в `CapeRegistry.loadInBackground` — доверять одному `Content-Type`
 * нельзя даже от своего релея.
 */
class RelayHttpFetcher(
    private val baseUrlProvider: () -> String,
    client: HttpClient? = null,
    private val connectTimeout: Duration = Duration.ofSeconds(5),
    private val requestTimeout: Duration = Duration.ofSeconds(25),
    private val maxCapeBytes: Int = HttpFetcher.MAX_CAPE_BYTES,
) : CapeFetcher {

    private val client: HttpClient = client ?: HttpFetcher.defaultClient(connectTimeout)

    override fun fetch(r: Resolved): ByteArray = when (r) {
        is Resolved.Url -> viaRelay(r.url, null)
        is Resolved.Json -> viaRelay(r.url, r.extract)
        is Resolved.Addon -> r.source.fetch(r.values)
        is Resolved.File -> throw FetchError("релей не используется для локальных файлов: ${r.path}")
        is Resolved.NetImage -> throw FetchError("релей не используется для сетевой картинки: ${r.hash.take(12)}")
    }

    private fun viaRelay(targetUrl: String, extract: String?): ByteArray {
        val relayEndpoint = relayEndpoint()
        val query = buildString {
            append("?url=").append(encode(targetUrl))
            if (extract != null) append("&extract=").append(encode(extract))
        }
        val fullUrl = relayEndpoint + query

        val req = try {
            HttpRequest.newBuilder(URI.create(fullUrl))
                .timeout(requestTimeout)
                .header("User-Agent", "CapeCraft/1.0.0")
                .GET()
                .build()
        } catch (e: Exception) {
            throw FetchError("не удалось собрать запрос к релею: ${e.message.orEmpty()}", e)
        }

        val resp = try {
            client.send(req, HttpResponse.BodyHandlers.ofInputStream())
        } catch (e: Exception) {
            throw FetchError("сетевая ошибка при запросе к релею: ${e.message.orEmpty()}", e)
        }

        // Тело закрываем на всех путях: и на успехе, и на JSON-ошибке релея,
        // и при превышении лимита, иначе HTTP-соединение утекает.
        resp.body().use { body ->
            val status = resp.statusCode()
            if (status !in 200..299) {
                val errBytes = body.readNBytes(MAX_ERROR_BODY + 1)
                val errText = String(errBytes, 0, minOf(errBytes.size, MAX_ERROR_BODY), StandardCharsets.UTF_8)
                throw FetchError(describeRelayError(status, errText))
            }
            val bytes = body.readNBytes(maxCapeBytes + 1)
            if (bytes.size > maxCapeBytes) {
                throw FetchError(
                    "ответ релея больше лимита в $maxCapeBytes байт (пришло не меньше ${bytes.size}) для «$targetUrl»",
                )
            }
            return bytes
        }
    }

    private fun relayEndpoint(): String {
        val raw = baseUrlProvider().trim().trimEnd('/')
        val uri = try {
            URI.create(raw)
        } catch (e: Exception) {
            throw FetchError("неверный адрес релея «$raw»: ${e.message.orEmpty()}", e)
        }
        val scheme = uri.scheme?.lowercase()
        if ((scheme != "http" && scheme != "https") || uri.host.isNullOrBlank()) {
            throw FetchError("адрес релея «$raw» должен начинаться с http:// или https:// и содержать хост")
        }
        return "$raw/"
    }

    private fun encode(value: String): String = URLEncoder.encode(value, StandardCharsets.UTF_8)

    private fun describeRelayError(status: Int, body: String): String {
        val parsed = try {
            Json.parse(body)
        } catch (e: Exception) {
            null
        }
        if (parsed is J.JObj) {
            var code: String? = null
            var message: String? = null
            for ((key, value) in parsed.fields) {
                if (key == "error" && value is J.JStr) code = value.s
                if (key == "message" && value is J.JStr) message = value.s
            }
            if (code != null || message != null) {
                return buildString {
                    append("релей HTTP ").append(status)
                    if (code != null) append(" (").append(code).append(')')
                    if (message != null) append(": ").append(message)
                }
            }
        }
        val snippet = body.take(200).trim()
        return if (snippet.isEmpty()) "релей HTTP $status" else "релей HTTP $status: $snippet"
    }

    private companion object {
        const val MAX_ERROR_BODY: Int = 64 * 1024
    }
}
