package dev.ggtv.capecraft.provider

import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import java.net.InetSocketAddress
import java.net.URLDecoder
import java.nio.charset.StandardCharsets
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

class RelayHttpFetcherTest {

    private lateinit var relayServer: HttpServer
    private lateinit var targetServer: HttpServer
    private var relayBase: String = ""
    private var targetBase: String = ""

    private val targetHits = AtomicInteger(0)
    private val relayHits = AtomicInteger(0)

    @Volatile
    private var lastQueryParams: Map<String, String> = emptyMap()

    @Volatile
    private var lastUserAgent: String? = null

    private val capeBytes = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3)

    @BeforeEach
    fun setUp() {
        targetServer = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        targetServer.createContext("/cape.png") { ex ->
            targetHits.incrementAndGet()
            ex.responseHeaders.add("Content-Type", "image/png")
            ex.sendResponseHeaders(200, capeBytes.size.toLong())
            ex.responseBody.use { it.write(capeBytes) }
        }
        targetServer.start()
        targetBase = "http://127.0.0.1:${targetServer.address.port}"

        relayServer = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        relayServer.createContext("/") { ex -> handleRelay(ex) }
        relayServer.start()
        relayBase = "http://127.0.0.1:${relayServer.address.port}"
    }

    @AfterEach
    fun tearDown() {
        relayServer.stop(0)
        targetServer.stop(0)
    }

    private fun handleRelay(ex: HttpExchange) {
        relayHits.incrementAndGet()
        lastUserAgent = ex.requestHeaders.getFirst("User-Agent")
        lastQueryParams = ex.requestURI.rawQuery
            ?.split('&')
            ?.filter { it.isNotEmpty() }
            ?.associate { part ->
                val idx = part.indexOf('=')
                if (idx < 0) {
                    decode(part) to ""
                } else {
                    decode(part.substring(0, idx)) to decode(part.substring(idx + 1))
                }
            }
            ?: emptyMap()

        val url = lastQueryParams["url"].orEmpty()
        when {
            url.contains("missing") -> respondJson(
                ex,
                415,
                "{\"ok\":false,\"error\":\"unsupported_image\",\"message\":\"Это не картинка, а HTML\"}",
            )
            url.contains("broken-gateway") -> respondText(ex, 502, "Bad Gateway: upstream reset")
            url.contains("oversize") -> {
                val big = ByteArray(128) { 7 }
                ex.sendResponseHeaders(200, big.size.toLong())
                ex.responseBody.use { it.write(big) }
            }
            else -> {
                ex.responseHeaders.add("Content-Type", "image/png")
                ex.sendResponseHeaders(200, capeBytes.size.toLong())
                ex.responseBody.use { it.write(capeBytes) }
            }
        }
    }

    private fun respondJson(ex: HttpExchange, status: Int, json: String) {
        val bytes = json.toByteArray(StandardCharsets.UTF_8)
        ex.responseHeaders.add("Content-Type", "application/json; charset=utf-8")
        ex.sendResponseHeaders(status, bytes.size.toLong())
        ex.responseBody.use { it.write(bytes) }
    }

    private fun respondText(ex: HttpExchange, status: Int, text: String) {
        val bytes = text.toByteArray(StandardCharsets.UTF_8)
        ex.responseHeaders.add("Content-Type", "text/plain")
        ex.sendResponseHeaders(status, bytes.size.toLong())
        ex.responseBody.use { it.write(bytes) }
    }

    private fun decode(s: String): String = URLDecoder.decode(s, StandardCharsets.UTF_8)

    @Test
    fun `url идёт только на релей и параметры экранируются`() {
        val target = "$targetBase/cape.png?player=Иванов&size=64x32 special"
        val fetcher = RelayHttpFetcher({ "$relayBase/" })
        val out = fetcher.fetch(Resolved.Url(target))

        assertContentEquals(capeBytes, out)
        assertEquals(target, lastQueryParams["url"])
        assertEquals(null, lastQueryParams["extract"])
        assertEquals("CapeCraft/1.0.0", lastUserAgent)
        assertEquals(0, targetHits.get(), "целевой хост не должен получить прямой запрос от клиента")
    }

    @Test
    fun `json передаёт extract релею и возвращает готовые байты`() {
        val target = "$targetBase/api/cape.json?nick=Steve"
        val extract = "$.data.cape_url"
        val fetcher = RelayHttpFetcher({ relayBase })
        val out = fetcher.fetch(Resolved.Json(target, extract))

        assertContentEquals(capeBytes, out)
        assertEquals(target, lastQueryParams["url"])
        assertEquals(extract, lastQueryParams["extract"])
        assertEquals(0, targetHits.get())
    }

    @Test
    fun `ошибка релея в JSON попадает в FetchError без прямого отката`() {
        val fetcher = RelayHttpFetcher({ relayBase })
        val target = "$targetBase/missing.png"
        val err = assertFailsWith<FetchError> {
            fetcher.fetch(Resolved.Url(target))
        }
        assertTrue(err.message.orEmpty().contains("unsupported_image"), "нет кода ошибки: ${err.message}")
        assertTrue(err.message.orEmpty().contains("Это не картинка"), "нет текста ошибки: ${err.message}")
        assertEquals(0, targetHits.get(), "при ошибке релея нельзя идти к цели напрямую")
    }

    @Test
    fun `недоступный релей даёт ошибку без прямого отката`() {
        // Порт из закрытого временного сокета: на нём никто не слушает.
        val closedPort = java.net.ServerSocket(0).use { it.localPort }
        val fetcher = RelayHttpFetcher({ "http://127.0.0.1:$closedPort" }, requestTimeout = java.time.Duration.ofSeconds(2))
        val target = "$targetBase/cape.png"

        assertFailsWith<FetchError> { fetcher.fetch(Resolved.Url(target)) }
        assertEquals(0, targetHits.get(), "мёртвый релей не должен приводить к прямому запросу к цели")
    }

    @Test
    fun `не-JSON ошибка релея возвращает статус и сниппет`() {
        val fetcher = RelayHttpFetcher({ relayBase })
        val err = assertFailsWith<FetchError> {
            fetcher.fetch(Resolved.Url("https://example.com/broken-gateway"))
        }
        assertTrue(err.message.orEmpty().contains("502"))
        assertTrue(err.message.orEmpty().contains("Bad Gateway"))
    }

    @Test
    fun `потолок размера ответа соблюдается`() {
        val fetcher = RelayHttpFetcher({ relayBase }, maxCapeBytes = 64)
        val err = assertFailsWith<FetchError> {
            fetcher.fetch(Resolved.Url("https://example.com/oversize.png"))
        }
        assertTrue(err.message.orEmpty().contains("64"))
    }

    @Test
    fun `не-http адрес релея отклоняется без сетевого запроса`() {
        for (bad in listOf("file:///tmp/relay", "jar:file:///tmp/a.jar!/", "ftp://127.0.0.1", "not a url")) {
            val fetcher = RelayHttpFetcher({ bad })
            assertFailsWith<FetchError> { fetcher.fetch(Resolved.Url("https://example.com/cape.png")) }
        }
        assertEquals(0, relayHits.get())
    }

    @Test
    fun `локальные и сетевые источники релей не обслуживает`() {
        val fetcher = RelayHttpFetcher({ relayBase })
        assertFailsWith<FetchError> { fetcher.fetch(Resolved.File("/tmp/cape.png")) }
        assertFailsWith<FetchError> { fetcher.fetch(Resolved.NetImage("ab".repeat(32))) }
        assertEquals(0, relayHits.get())
    }
}
