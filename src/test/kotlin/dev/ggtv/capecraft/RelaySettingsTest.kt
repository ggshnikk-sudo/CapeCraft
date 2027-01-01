package dev.ggtv.capecraft

import dev.ggtv.koren.KorenConfig
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class RelaySettingsTest {

    @AfterEach
    fun tearDown() = CapeConfigEnv.resetSources()

    private fun env(vararg pairs: Pair<String, String>) = CapeConfigEnv.overrideSourcesForTest(
        env = pairs.toMap(),
        properties = emptyMap(),
    )

    @Test
    fun `по умолчанию релей включён с публичным адресом`() {
        env()
        val s = RelaySettings.parse(KorenConfig.fromString("capeCraft { limits { maxFrames = 10 } }"))
        assertTrue(s.enabled)
        assertEquals(RelaySettings.DEFAULT_RELAY_URL, s.url)
    }

    @Test
    fun `читает блок relay внутри capeCraft`() {
        env()
        val cfg = KorenConfig.fromString(
            """
            capeCraft {
                relay {
                    enabled = false
                    url = "https://relay.example.com"
                }
            }
            """.trimIndent(),
        )
        val s = RelaySettings.parse(cfg)
        assertFalse(s.enabled)
        assertEquals("https://relay.example.com", s.url)
    }

    @Test
    fun `читает форму словаря capeCraft = relay =`() {
        env()
        val cfg = KorenConfig.fromString(
            """
            capeCraft = {
                limits = { maxFrames: 20 },
                relay = { enabled: false, url: "http://127.0.0.1:8787" }
            }
            """.trimIndent(),
        )
        val s = RelaySettings.parse(cfg)
        assertFalse(s.enabled)
        assertEquals("http://127.0.0.1:8787", s.url)
    }

    @Test
    fun `битый адрес релея заменяется дефолтом`() {
        env()
        for (bad in listOf("file:///tmp/relay", "not-a-url", "ftp://relay.example.com", "http://")) {
            val cfg = KorenConfig.fromString(
                """
                capeCraft {
                    relay {
                        url = "$bad"
                    }
                }
                """.trimIndent(),
            )
            val s = RelaySettings.parse(cfg)
            assertEquals(RelaySettings.DEFAULT_RELAY_URL, s.url, "адрес «$bad» обязан отклоняться")
        }
    }

    @Test
    fun `переменные окружения переопределяют файл`() {
        assertEquals("CAPECRAFT_RELAY_ENABLED", CapeConfigEnv.variableFor("capeCraft.relay.enabled"))
        assertEquals("CAPECRAFT_RELAY_URL", CapeConfigEnv.variableFor("capeCraft.relay.url"))
        env(
            "CAPECRAFT_RELAY_ENABLED" to "false",
            "CAPECRAFT_RELAY_URL" to "https://env-relay.example.com/base",
        )
        val cfg = KorenConfig.fromString(
            """
            capeCraft {
                relay {
                    enabled = true
                    url = "https://file-relay.example.com"
                }
            }
            """.trimIndent(),
        )
        val s = RelaySettings.parse(cfg)
        assertFalse(s.enabled)
        assertEquals("https://env-relay.example.com/base", s.url)
    }

    @Test
    fun `битое значение enabled в окружении не ломает файл`() {
        env("CAPECRAFT_RELAY_ENABLED" to "maybe")
        val cfg = KorenConfig.fromString("capeCraft { relay { enabled = false } }")
        assertFalse(RelaySettings.parse(cfg).enabled)
    }
}
