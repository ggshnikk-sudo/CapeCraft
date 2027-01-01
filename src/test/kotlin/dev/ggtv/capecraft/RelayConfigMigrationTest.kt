package dev.ggtv.capecraft

import dev.ggtv.koren.KorenConfig
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Files
import java.nio.file.Path
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class RelayConfigMigrationTest {

    @TempDir
    lateinit var dir: Path

    private val relayUrl: String = RelaySettings.DEFAULT_RELAY_URL

    private val snippetLf =
        "    relay {\n" +
            "        enabled = true\n" +
            "        url = \"$relayUrl\"\n" +
            "    }\n"

    private fun withoutRelayTemplate(): String {
        val stripped = DEFAULT_KN_TEXT.replace(Regex("(?s)\n {4}relay \\{.*?\\n {4}\\}"), "")
        assertFalse(stripped.contains("relay {"), "из шаблона должен быть убран блок relay для теста")
        KorenConfig.fromString(stripped)
        return stripped
    }

    @Test
    fun `новый шаблон уже содержит relay и не меняется байт в байт`() {
        assertEquals(DEFAULT_KN_TEXT, RelayConfigMigration.migrateIfNeeded(DEFAULT_KN_TEXT))
    }

    @Test
    fun `старый шаблон получает relay с сохранением всех строк`() {
        val old = withoutRelayTemplate()
        val migrated = RelayConfigMigration.migrateIfNeeded(old)

        assertEquals(old, migrated.replace(snippetLf, ""), "вне вставки текст обязан совпадать байт в байт")
        val cfg = KorenConfig.fromString(migrated)
        assertEquals(100L, cfg.getInt("capeCraft.limits.maxFrames"))
        assertTrue(RelaySettings.parse(cfg).enabled)
        assertEquals(relayUrl, RelaySettings.parse(cfg).url)
        assertEquals(migrated, RelayConfigMigration.migrateIfNeeded(migrated), "повтор не должен ничего менять")
    }

    @Test
    fun `комментарии строки со скобками и эмодзи сохраняются`() {
        val original =
            "# Верхний комментарий с {скобкой}\n" +
                "capeCraft {\n" +
                "    # комментарий про релей в будущем\n" +
                "    providers [\n" +
                "        { name = \"x\", type = \"url\", url = \"https://example.com/{username}.png?a={b}\" },\n" +
                "    ]\n" +
                "    note = \"текст с } скобкой 🧪\"\n" +
                "}\n" +
                "# Хвостовой комментарий\n"
        val migrated = RelayConfigMigration.migrateIfNeeded(original)
        assertEquals(original, migrated.replace(snippetLf, ""))
        val cfg = KorenConfig.fromString(migrated)
        assertEquals("текст с } скобкой 🧪", cfg.getStr("capeCraft.note"))
        assertTrue(RelaySettings.parse(cfg).enabled)
    }

    @Test
    fun `однострочный и пустой блок capeCraft разбираются после вставки`() {
        for (original in listOf("capeCraft { x = 1 }", "capeCraft {}", "capeCraft block { x = 1 }")) {
            val migrated = RelayConfigMigration.migrateIfNeeded(original)
            val cfg = KorenConfig.fromString(migrated)
            assertEquals(relayUrl, RelaySettings.parse(cfg).url, "не сработало для «$original»")
        }
        val single = KorenConfig.fromString(RelayConfigMigration.migrateIfNeeded("capeCraft { x = 1 }"))
        assertEquals(1L, single.getInt("capeCraft.x"))
    }

    @Test
    fun `запись эмодзи перед закрывающей скобкой не сдвигает позицию вставки`() {
        val original = "capeCraft { label = \"🧪🎨\" }"
        val migrated = RelayConfigMigration.migrateIfNeeded(original)
        val cfg = KorenConfig.fromString(migrated)
        assertEquals("🧪🎨", cfg.getStr("capeCraft.label"))
        assertTrue(RelaySettings.parse(cfg).enabled)
    }

    @Test
    fun `существующий relay не трогается даже с нестандартным адресом`() {
        val original =
            "capeCraft {\n" +
                "    relay {\n" +
                "        enabled = false\n" +
                "        url = \"https://my-own.example.com\"\n" +
                "    }\n" +
                "}\n"
        assertEquals(original, RelayConfigMigration.migrateIfNeeded(original))
    }

    @Test
    fun `словарь capeCraft пропускается без повреждения запятых`() {
        val original = "capeCraft = { limits = { maxFrames: 5 }, providers: [] }\n"
        assertEquals(original, RelayConfigMigration.migrateIfNeeded(original))
    }

    @Test
    fun `дубликаты capeCraft и битый синтаксис пропускаются без изменений`() {
        val duplicate = "capeCraft { a = 1 }\ncapeCraft { b = 2 }\n"
        assertEquals(duplicate, RelayConfigMigration.migrateIfNeeded(duplicate))

        val broken = "capeCraft {\n    providers [\n        { name = \"x\"\n"
        assertEquals(broken, RelayConfigMigration.migrateIfNeeded(broken))
    }

    @Test
    fun `отсутствующий capeCraft дописывается в конец файла`() {
        val original = "other {\n    a = 1\n}\n"
        val migrated = RelayConfigMigration.migrateIfNeeded(original)
        assertTrue(migrated.startsWith(original))
        val cfg = KorenConfig.fromString(migrated)
        assertEquals(1L, cfg.getInt("other.a"))
        assertEquals(relayUrl, RelaySettings.parse(cfg).url)
    }

    @Test
    fun `окружение с незаданной переменной не мешает миграции`() {
        val original = "capeCraft {\n    token = \"\${CAPECRAFT_TEST_UNSET_TOKEN}\"\n}\n"
        val migrated = RelayConfigMigration.migrateIfNeeded(original)
        assertTrue(migrated.contains("relay {"))
        assertEquals(original, migrated.replace(snippetLf, ""))
    }

    @Test
    fun `переводы строк CRLF сохраняются в новых строках`() {
        val original = "capeCraft {\r\n    a = 1\r\n}\r\n"
        val migrated = RelayConfigMigration.migrateIfNeeded(original)
        assertFalse(migrated.replace("\r\n", "").contains("\n"), "в CRLF-файле не должно быть голых LF")
        assertEquals(original, migrated.replace(snippetLf.replace("\n", "\r\n"), ""))
    }

    @Test
    fun `файл перезаписывается один раз и временные файлы не остаются`() {
        val file = dir.resolve("capecraft.kn")
        Files.writeString(file, withoutRelayTemplate())

        assertTrue(RelayConfigMigration.migrateFileIfNeeded(file))
        val afterFirst = Files.readString(file)
        val mtimeAfterFirst = Files.getLastModifiedTime(file)

        Thread.sleep(30)
        assertFalse(RelayConfigMigration.migrateFileIfNeeded(file))
        assertEquals(afterFirst, Files.readString(file))
        assertEquals(mtimeAfterFirst, Files.getLastModifiedTime(file))

        val leftovers = Files.list(dir).use { stream ->
            stream.filter { it.fileName.toString().endsWith(".tmp") }.toList()
        }
        assertTrue(leftovers.isEmpty(), "временные файлы должны быть удалены: $leftovers")
    }
}
