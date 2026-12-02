# Спостереження дослідження (`observations.json`)

Дизайн — [ADR-0029](adr/0029-exploration-observations.md).

Поки `cairn explore` ходить застосунком, він записує те, що пішло не так, в окремий файл
`runs/<id>/observations.json`: помилки в консолі, запити, що впали, мертві кліки, а з `--ui-checks` ще дефекти
верстки й порушення axe. Це **можливі баги, а не тест-кейси**: вони не потрапляють у згенеровані specs і не роблять
набір червоним. Перевірити їх — справа людини.

## Де видно

- Підсумок прогону: `Observations: 3 (high 1 · medium 1 · low 1)`.
- `report.md`: розділ `## Observations: …` — кожне спостереження з доказом і кроками.
- MCP-інструмент `explore`: поле `observations` результату.
- Бібліотека: `runExploration(…)` повертає `observations`.

## Формат файлу

```json
{
  "schemaVersion": 1,
  "runId": "8c1f…",
  "url": "http://localhost:3000/",
  "observations": [
    {
      "kind": "request-failed",
      "severity": "high",
      "title": "Request failed: GET http://localhost:3000/api/items?page=‹v› → 500",
      "page": "http://localhost:3000/",
      "repro": ["Open http://localhost:3000/"],
      "evidence": "GET http://localhost:3000/api/items?page=‹v› → 500"
    },
    {
      "kind": "page-error",
      "severity": "high",
      "title": "Uncaught error: Cannot read properties of null (reading 'id')",
      "page": "http://localhost:3000/",
      "repro": ["Open http://localhost:3000/", "Click button \"Save\""],
      "evidence": "Cannot read properties of null (reading 'id')"
    }
  ]
}
```

| Поле | Значення |
|---|---|
| `kind` | `console-error` · `page-error` (неперехоплений виняток) · `request-failed` · `dead-click` · `layout-defect` · `a11y-violation` |
| `severity` | `low` · `medium` · `high` — правило нижче |
| `title` | один рядок для списку |
| `page` | URL сторінки; значення параметрів query замінені на `‹v›` |
| `repro` | кроки Cairn від відкриття сторінки: `Open …`, `Click …`, `Fill …` (без значення), `Press …` |
| `evidence` | що виміряно: рядок консолі, `GET <url> → 500` чи `GET <url> — net::ERR_…`, правило axe, дефект верстки |

Перевірити файл у своєму коді:

```ts
import { ObservationsFileSchema, type ObservationsFile } from "@plune-ai/cairn";

const file: ObservationsFile = ObservationsFileSchema.parse(JSON.parse(text));
```

## Severity

| severity | що |
|---|---|
| `high` | неперехоплений виняток; відповідь 5xx; порушення axe з impact `critical` |
| `medium` | `console.error`; запит без відповіді (мережа); дефект верстки; порушення axe з impact `serious` |
| `low` | відповідь 4xx; мертвий клік; порушення axe з impact `moderate` чи `minor` |

## Що не записується

- Рядок Chromium «Failed to load resource» — той самий запит уже є як `request-failed`.
- Скасовані запити (`net::ERR_ABORTED`): перехід на іншу сторінку, запит, який зупинив запобіжник запису.
- Візуальний diff перевірок UI: це порівняння з еталоном, а не дефект.
- Однакові спостереження (той самий `kind`, `page`, `evidence`) — лише раз, з кроками першої появи.
- Бекенд cli помилок консолі й запитів не збирає. `cairn design` і провалений прогін файлу не пишуть.
