# ADR-0029: Спостереження дослідження — окремий файл можливих багів із severity і repro, не кейси

- **Статус:** Accepted
- **Дата:** 2026-12-02
- **Рішення в коді:** `src/artifacts/observations.ts` (схеми zod, `severityOf`, `collectObservations`, `observationsLine`, `renderObservationsMd`), `src/browser/backends/playwright-lib.ts` (`signals()`, кроки repro), `src/browser/types.ts` (`PageSignal`), `src/agent/index.ts` (запис `observations.json` у `runExploration`), `src/agent/summary.ts` (рядок `Observations:`), `src/artifacts/report.ts` (розділ звіту), `src/mcp/tools.ts` (поле `observations` результату `explore`), `src/index.ts` (публічний експорт)
- **Зв'язок з іншими ADR:** читає те, що вже міряють мертві кліки (#224) і перевірки UI ([ADR-0026](0026-measured-ui-checks-opt-in.md)); `observations.json` — частина публічного контракту артефактів поруч із `report.json` ([ADR-0014](0014-versioned-artifact-contract.md)).

## Контекст

Поки `cairn explore` ходить застосунком, він бачить речі, які не є тест-кейсами: помилку в консолі, запит, що
впав, мертвий клік, обрізаний текст на вузькому екрані, порушення axe. Досі вони або потрапляли в згенеровані
кейси, або губились (у `report.md` був лише список помилок JS без кроків). Платформі, що збирає результати в
чергу на розгляд, потрібен окремий тип елемента: «можливий баг» із тим, наскільки він серйозний і як його
відтворити.

## Рішення

1. **Окремий файл `runs/<id>/observations.json`.** Спостереження ніколи не стає кейсом і ніколи не робить набір
   червоним: воно не потрапляє ні в промпт дизайну, ні в specs, ні в код виходу. Формат:

   ```json
   {
     "schemaVersion": 1,
     "runId": "…",
     "url": "<сторінка, з якої почався прогін>",
     "observations": [
       {
         "kind": "console-error | page-error | request-failed | dead-click | layout-defect | a11y-violation",
         "severity": "low | medium | high",
         "title": "один рядок: що не так",
         "page": "URL сторінки (значення query сховані як ‹v›)",
         "repro": ["Open <url>", "Click button \"Save\""],
         "evidence": "рядок консолі · `GET <url> → 500` · правило axe · дефект верстки"
       }
     ]
   }
   ```

   `evidence` — рядок, а не об'єкт: у кожного джерела один вимір, і так його можна показати як є. Скріншота
   окремого спостереження немає (знімок сторінки вже лежить у `snapshots/`). Схема експортується з пакета
   (`ObservationsFileSchema`, `ExplorationObservationSchema`, типи `ObservationsFile`, `ExplorationObservation`),
   щоб споживач перевіряв файл тією самою схемою.

2. **Джерела — лише те, що Cairn уже міряє.**

   | `kind` | Звідки | Коли |
   |---|---|---|
   | `console-error` | `console.error` сторінки (бекенд lib) | будь-який, крім рядка Chromium «Failed to load resource» — той запит уже записаний як `request-failed` |
   | `page-error` | неперехоплений виняток (`pageerror`) | будь-який |
   | `request-failed` | відповідь зі статусом ≥ 400 або запит без відповіді (`requestfailed`) | будь-який origin; `net::ERR_ABORTED` (скасоване завантаження, запит, який зупинив запобіжник запису) не рахується |
   | `dead-click` | мертві кліки (#224): дія, після якої очікувана зміна стану не настала | як у розділі «Dead clicks» звіту |
   | `layout-defect` | червоний тест `ui-checks · layout defects · <w>px` | кожен пункт його списку |
   | `a11y-violation` | червоний тест `ui-checks · accessibility (axe) · <w>px` | кожне порушення з його списку; вплив (`impact`) із тексту `id (impact): …` |

   Візуальний diff не джерело: це порівняння з еталоном, а не знайдений дефект.

3. **Repro — кроки, які Cairn зробив на сторінці.** Бекенд lib веде слід: навігація починає його заново
   (`Open <url>`), далі кожен клік, заповнення (без значення), натискання клавіші. Сигнал бере копію сліду в мить,
   коли стався. Зберігаються перший крок і дев'ять останніх. Для перевірок UI repro — `Open <url> in a <w>px wide
   viewport`; для мертвого кліку — `Open <page>`, `Click <елемент>`.

4. **Правило severity.**

   | severity | що |
   |---|---|
   | `high` | сторінка зламалась: `page-error`; `request-failed` зі статусом ≥ 500; `a11y-violation` з impact `critical` |
   | `medium` | помилка, яку користувач може помітити: `console-error`; `request-failed` без відповіді; `layout-defect`; `a11y-violation` з impact `serious` |
   | `low` | варто глянути, часто так задумано: `request-failed` 4xx; `dead-click`; `a11y-violation` з impact `moderate` / `minor` |

   Мертвий клік — `low`, бо Cairn бачить не все (зміна в iframe, на canvas, пізніше за вікно очікування).

5. **Один раз кожне.** Те саме спостереження (`kind` + `page` + `evidence`) записується один раз, з repro першої
   появи. Порядок — від `high` до `low`.

6. **Де видно.** Підсумок прогону: `Observations: N (high H · medium M · low L)`. `report.md`: розділ з кожним
   спостереженням і його кроками. MCP `explore`: поле `observations`. Бібліотека: `ExploreResult.observations`.
   Значення текстів проходять ту саму маску секретів середовища й пошти, що й журнал прогону.

## Наслідки

- Платформа читає `observations.json` і кладе кожне спостереження в чергу як окремий тип; кейси й specs від цього
  не змінюються.
- Бекенд cli сигналів не збирає: там лишаються тільки спостереження з перевірок UI.
- `design` спостережень не пише (лише `explore`); провалений прогін (часткові артефакти) — теж.
- Перелік пунктів перевірки UI береться з тексту diff Playwright (`+   "…",`). Якщо формат зміниться, оновлення —
  структуроване вкладення з самого spec.
