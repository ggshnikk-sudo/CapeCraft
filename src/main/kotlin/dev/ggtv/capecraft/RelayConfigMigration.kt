package dev.ggtv.capecraft

import dev.ggtv.kjen.Value
import dev.ggtv.koren.KorenConfig
import dev.ggtv.koren.KorenParser
import dev.ggtv.koren.KorenTokenKind
import dev.ggtv.koren.KorenTokenizer
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardCopyOption

/**
 * Разовое дописывание блока `relay` в уже существующий `config/capecraft.kn`.
 *
 * Зачем отдельный механизм: новые ключи появляются в моде быстрее, чем люди
 * переписывают свои конфиги, а шаблон создаётся только на чистой установке.
 * Человек должен видеть `relay` у себя в файле и уметь поменять адрес руками.
 *
 * Почему не сериализация дерева: печать AST стёрла бы комментарии, порядок
 * ключей, форматирование и разницу между блоком и словарём. Поэтому текст
 * остаётся как был, а блок `relay { ... }` вставляется точечно перед `}`
 * единственного блока `capeCraft { ... }`, найденного по токенам парсера.
 *
 * Жёсткие отказы (возвращаем исходную строку байт в байт):
 * - синтаксис файла сломан и парсер падает — чужой ручной конфиг не трогаем;
 * - `capeCraft` встречается ноль или больше одного раза — не угадываем, куда писать;
 * - `capeCraft` задан как словарь (`capeCraft = { ... }`) — у словаря свои запятые
 *   и другой разделитель, вставка блока туда синтаксис сломала бы;
 * - внутри `capeCraft` уже есть любая запись с ключом `relay` (включая закомментированную
 *   она не попадёт в AST, а настоящая — не наша, не переписываем).
 */
object RelayConfigMigration {

    /** Вернуть текст с блоком `relay`, либо исходный [text], если дописывать нельзя. */
    fun migrateIfNeeded(text: String): String {
        val tokens = try {
            KorenTokenizer.tokenizeWithEnv(text, emptyMap(), {})
        } catch (e: Exception) {
            return text
        }
        val root = try {
            KorenParser.parse(tokens)
        } catch (e: Exception) {
            return text
        }

        val nl = if (text.contains("\r\n")) "\r\n" else "\n"
        val matches = root.entries.filter { it.key == "capeCraft" }

        val result = when {
            matches.isEmpty() -> {
                val sep = when {
                    text.isEmpty() -> ""
                    text.endsWith("\n") -> nl
                    else -> "$nl$nl"
                }
                text + sep + topLevelSnippet(nl)
            }
            matches.size != 1 -> return text
            else -> {
                val entry = matches[0]
                val block = entry.value as? Value.VBlock ?: return text
                if (block.block.entries.any { it.key == "relay" }) return text

                val keyTokenIdx = tokens.indices.firstOrNull { idx ->
                    val kind = tokens[idx].kind
                    kind is KorenTokenKind.Word && kind.w == "capeCraft" && tokens[idx].span == entry.span
                } ?: return text

                var openIdx = keyTokenIdx + 1
                // Между ключом и «{» может стоять явный тип: `capeCraft block { ... }`.
                if (tokens.getOrNull(openIdx)?.kind is KorenTokenKind.Word) openIdx += 1
                if (tokens.getOrNull(openIdx)?.kind != KorenTokenKind.LBrace) return text

                var depth = 0
                var closeIdx = -1
                for (i in openIdx until tokens.size) {
                    when (tokens[i].kind) {
                        KorenTokenKind.LBrace -> depth += 1
                        KorenTokenKind.RBrace -> {
                            depth -= 1
                            if (depth == 0) {
                                closeIdx = i
                                break
                            }
                        }
                        else -> Unit
                    }
                }
                if (closeIdx < 0) return text

                val closeOffset = offsetAt(text, tokens[closeIdx].span.line, tokens[closeIdx].span.col)
                    ?: return text
                val keyOffset = offsetAt(text, tokens[keyTokenIdx].span.line, tokens[keyTokenIdx].span.col)
                    ?: return text
                val entryLineStart = lineStartBefore(text, keyOffset)
                val entryIndent = text.substring(entryLineStart, keyOffset).takeWhile { it == ' ' || it == '\t' }
                val snippet = nestedSnippet(entryIndent + "    ", nl)

                val closeLineStart = lineStartBefore(text, closeOffset)
                val beforeCloseOnLine = text.substring(closeLineStart, closeOffset)
                if (beforeCloseOnLine.all { it == ' ' || it == '\t' }) {
                    text.substring(0, closeLineStart) + snippet + text.substring(closeLineStart)
                } else {
                    // Однострочный `capeCraft { ... }`: закрывающую скобку переносим на свою строку.
                    text.substring(0, closeOffset) + nl + snippet + entryIndent + text.substring(closeOffset)
                }
            }
        }

        // Страховка: если вставка почему-то не читается парсером мода — файл остаётся нетронутым.
        return try {
            KorenConfig.fromString(result)
            result
        } catch (e: Exception) {
            text
        }
    }

    /**
     * Дописать блок в файл [file], если его там ещё нет. Возвращает `true`,
     * только если файл реально перезаписан (при `false` и mtime не меняется).
     *
     * Запись идёт через временный файл рядом и атомарный перенос: падение посреди
     * записи не должно оставить человека с обрезанным конфигом.
     */
    fun migrateFileIfNeeded(file: Path): Boolean {
        if (!Files.isRegularFile(file)) return false
        val original = Files.readString(file)
        val updated = migrateIfNeeded(original)
        if (updated == original) return false

        val dir = file.parent ?: return false
        val temp = Files.createTempFile(dir, "capecraft-relay", ".tmp")
        try {
            Files.writeString(temp, updated)
            try {
                Files.move(temp, file, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
            } catch (e: Exception) {
                Files.move(temp, file, StandardCopyOption.REPLACE_EXISTING)
            }
        } finally {
            try {
                Files.deleteIfExists(temp)
            } catch (_: Exception) {
            }
        }
        return true
    }

    private fun topLevelSnippet(nl: String): String =
        "capeCraft {$nl" +
            "    relay {$nl" +
            "        enabled = true$nl" +
            "        url = \"${RelaySettings.DEFAULT_RELAY_URL}\"$nl" +
            "    }$nl" +
            "}$nl"

    private fun nestedSnippet(childIndent: String, nl: String): String =
        "${childIndent}relay {$nl" +
            "${childIndent}    enabled = true$nl" +
            "${childIndent}    url = \"${RelaySettings.DEFAULT_RELAY_URL}\"$nl" +
            "${childIndent}}$nl"

    private fun lineStartBefore(text: String, offset: Int): Int {
        val idx = text.lastIndexOf('\n', (offset - 1).coerceAtLeast(0))
        return if (idx < 0 || offset == 0) 0 else idx + 1
    }

    /** Перевести 1-based [line]/[col] (колонка в кодпоинтах, как в KoreN) в UTF-16 индекс. */
    private fun offsetAt(text: String, line: Int, col: Int): Int? {
        if (line < 1 || col < 1) return null
        var lineStart = 0
        repeat(line - 1) {
            val next = text.indexOf('\n', lineStart)
            if (next < 0) return null
            lineStart = next + 1
        }
        val nlIdx = text.indexOf('\n', lineStart)
        var contentEnd = if (nlIdx < 0) text.length else nlIdx
        if (contentEnd > lineStart && text[contentEnd - 1] == '\r') contentEnd -= 1
        val slice = text.substring(lineStart, contentEnd)
        val cpCount = slice.codePointCount(0, slice.length)
        if (col - 1 > cpCount) return null
        return lineStart + slice.offsetByCodePoints(0, col - 1)
    }
}
