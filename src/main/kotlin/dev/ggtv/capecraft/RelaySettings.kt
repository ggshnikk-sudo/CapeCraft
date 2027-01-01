package dev.ggtv.capecraft

import dev.ggtv.kjen.Value
import dev.ggtv.koren.KorenConfig
import java.net.URI

/**
 * Настройки релея чужих URL (блок `capeCraft.relay`).
 *
 * Зачем: чужой `url`/`json` из Sync-роустера — это адрес, придуманный другим
 * игроком. Прямой запрос к нему с моего клиента сразу выдаёт мой IP владельцу
 * этого адреса (и работает как маячок «на меня смотрят»). Через релей запрос к
 * исходному хосту делает Cloudflare, а клиент получает от него только проверенные
 * байты картинки.
 *
 * Свои локальные провайдеры (`SELF`, `FORCED_LOCAL`) релей не трогает никогда:
 * настройки релея относятся только к наборам `DECLARED` чужих игроков.
 */
data class RelaySettings(
    val enabled: Boolean = true,
    val url: String = DEFAULT_RELAY_URL,
) {
    fun describe(): String = "enabled=$enabled, url=$url"

    companion object {
        const val DEFAULT_RELAY_URL: String = "https://capecraft-relay.i3667563.workers.dev"
        const val ROOT: String = "capeCraft.relay"

        /**
         * Прочитать блок `relay`; любой промах (нет блока, битый URL) — дефолт.
         *
         * Идём по значению [Value], а не через `cfg.getBool`, потому что
         * последний спускается только в `VBlock` и не видит `capeCraft = { ... }`
         * и `relay = { ... }` в форме словаря.
         */
        fun parse(cfg: KorenConfig): RelaySettings {
            val d = RelaySettings()
            val relayValue: Value? = try {
                val rootValue = cfg.get("capeCraft")
                val blockValue = when (rootValue) {
                    is Value.VBlock, is Value.VDict -> child(rootValue, "relay")
                    else -> null
                }
                blockValue?.let { if (it is Value.VBlock || it is Value.VDict) it else null }
            } catch (e: Exception) {
                CapeCraftLog.LOGGER.warn("CapeCraft: блок {} не разобран ({}), беру дефолт", ROOT, e.message)
                null
            }

            val enabledFromFile = (childOrNull(relayValue, "enabled") as? Value.VBool)?.b ?: d.enabled
            val urlFromFile = (childOrNull(relayValue, "url") as? Value.VStr)?.s?.trim()
                ?.takeIf { it.isNotEmpty() } ?: d.url

            val enabled = CapeConfigEnv.booleanOr("$ROOT.enabled", enabledFromFile)
            val rawUrl = CapeConfigEnv.stringOr("$ROOT.url", urlFromFile)
            val url = if (isValidHttpBase(rawUrl)) rawUrl else {
                CapeCraftLog.LOGGER.warn(
                    "CapeCraft: адрес релея «{}» некорректен (нужен http/https с хостом), беру {}",
                    rawUrl,
                    d.url,
                )
                d.url
            }
            return RelaySettings(enabled = enabled, url = url)
        }

        private fun childOrNull(parent: Value?, key: String): Value? {
            if (parent == null) return null
            return child(parent, key)
        }

        private fun child(parent: Value, key: String): Value? = when (parent) {
            is Value.VBlock -> parent.block.entries.filter { it.key == key }
                .singleOrNull()?.value

            is Value.VDict -> parent.pairs.filter { it.first == key }
                .singleOrNull()?.second

            else -> null
        }

        /** Схема только `http`/`https` и непустой хост — `file:`/`jar:` сюда не пройдут. */
        fun isValidHttpBase(raw: String): Boolean {
            val uri = try {
                URI.create(raw.trim())
            } catch (e: Exception) {
                return false
            }
            val scheme = uri.scheme?.lowercase()
            return (scheme == "http" || scheme == "https") && !uri.host.isNullOrBlank()
        }
    }
}
