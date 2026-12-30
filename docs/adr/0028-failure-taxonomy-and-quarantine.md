# ADR-0028: Причина кожного червоного тесту, коротке замикання при ≥ 50 % червоних, карантин невиліковних

- **Статус:** Accepted
- **Дата:** 2026-12-02
- **Рішення в коді:** `src/agent/failure-cause.ts` (`causeFromError`, `labelFailures`, `suiteFailure`, `nextQuarantine`, `readQuarantine` / `writeQuarantine` / `clearQuarantine`), `src/agent/diff-repair.ts` (поле `cause` у `DiagnosisSchema` і `DiffVerdict`), `src/agent/existing-suite.ts` (`repairExistingSuite`), `src/agent/index.ts` (`causes` у гілці `--diff` відданих specs), `src/agent/summary.ts` (рядок `Repair:`), `src/cli/index.ts` (`--clear-quarantine`, рядки `Causes:` / `Quarantined`), `src/config/index.ts` (`QUARANTINE_AFTER`)
- **Зв'язок з іншими ADR:** доповнює K2 з [ADR-0025](0025-diff-aware-repair.md) і [ADR-0027](0027-ingest-existing-suite.md) (вердикт drift / intent-change / unclear лишається як є); відповідь моделі недовірена ([ADR-0020](0020-untrusted-llm-verdicts-and-data-protection.md)).

## Контекст

K2 каже, **що робити** з червоним тестом: лагодити (drift) чи позначити `test.fixme` (intent-change, unclear).
Він не каже, **чому** тест червоний: зламаний застосунок, локатор, таймінг, дані, середовище чи залежність. Без
цього людина, що читає звіт, не відрізнить «впав сервер» від «змінилась кнопка», а ремонт витрачає виклик моделі
на набір, де червоне все, бо застосунок лежить. І тест, який K2 щоразу пропонує в fixme з тим самим діагнозом,
щоразу знову йде в модель.

## Рішення

1. **Таксономія (K3).** Кожен червоний тест отримує мітку причини поруч із вердиктом:
   `app-bug` · `selector` · `timing` · `data` · `environment` · `dependency`, або `unknown`.
   Спершу вирішує текст помилки Playwright, перше правило, що збіглося:

   | Сигнал у помилці | Причина |
   |---|---|
   | `Cannot find module` / `ERR_MODULE_NOT_FOUND` | dependency |
   | `Executable doesn't exist` / `playwright install` | dependency |
   | `net::ERR_CONNECTION_REFUSED` (`_RESET`, `NAME_NOT_RESOLVED`, …), `ECONNREFUSED`, `ENOTFOUND` | environment |
   | HTTP 502 / 503 / 504 (`Received: 503`, `Bad Gateway`, …) | environment |
   | `storage state`, `ENOENT`, `browserType.launch`, закритий браузер | environment |
   | HTTP 500 / `Internal Server Error` | app-bug |
   | `already exists`, `duplicate key`, `unique constraint`, HTTP 409 | data |
   | `strict mode violation` | selector |
   | `element(s) not found` | selector |
   | `element is not visible / stable / enabled / editable / attached`, `intercepts pointer events`, поза viewport | timing |
   | `timeout` будь-яким регістром (`Timeout …ms exceeded`, `Test timeout of …ms exceeded`) + `waiting for getBy…/locator(…)` без рядка `resolved to` (локатор нічого не знайшов) | selector |
   | `Test timeout of …ms exceeded`, `page.goto/waitFor…: Timeout`, інший `Timeout …ms exceeded` | timing |

   Тест, про який помилка не каже нічого певного (типово — `toHaveText` з іншим значенням), бере причину з того
   самого виклику діагнозу K2: у запиті біля тесту стоїть `Cause: give one` (або `Cause: selector (from the
   error; answer null)`), у схемі відповіді — `cause` (одна з шести або `null`). Окремого виклику немає. Сигнал
   помилки завжди старший за відповідь моделі; відповідь поза шістьма мітками відкидається. Без diff або коли
   діагноз упав, такий тест — `unknown`.
   Вивід: блок `Causes:`, по рядку `<тест> — <причина> (<сигнал> | diagnosis)` на тест; `repair.json` → `causes: [{ test, cause, by, signal? }]`,
   `by` = `signal` | `model` | `none`.

   **Доповнення (#386).** Ще три причини: `guard-blocked` (текст самого write guard; правило стоїть першим, бо
   зупинений запит дає далі й таймаут), `expectation` (лише відповідь діагнозу: продукт поводиться послідовно,
   відрізняється очікуване значення) і `incomplete` (тест не дійшов до останнього `test.step()` свого коду або не
   відзвітував у прогоні, а ні сигнал, ні діагноз причини не дали). Для всього набору `incomplete`, як і `unknown`,
   причиною не є. Кожен запис `causes` має `evidence`: останній пройдений крок, крок, що впав, перший рядок
   помилки і `tried` — що зробив ремонт. Ключі карантину шести перших причин не змінились.

   **Зміна (30.12.2026).** Модель може відповісти `unknown`. `expectation` приймається лише з вердиктом, що спирається на
   фрагмент diff: з `unclear` причина лишається `unknown`. На живих прогонах модель писала «з diff причини не видно» і все
   одно ставила `expectation`, тож справжня помилка продукту виглядала б як застарілий тест.
2. **Коротке замикання.** Набір з 4 і більше тестів, де червоних ≥ 50 %: діагнозу немає, пропозицій немає, бюджет
   не витрачається; одна причина на весь набір — найчастіша мітка з сигналів, інакше `environment`.
   `repair.json` → `suiteFailure: { failed, total, cause, reason }`, у виводі `⚠ <reason> — cause: <cause>`.
3. **Карантин (K4).** Ключ — лише те, що задає вхід прогону: причина з сигналу помилки Playwright (ті самі правила,
   що в п. 1, або `no signal`) і хеш усього diff застосунку; тест задає сам запис у файлі. Відповіді моделі —
   вердикт, причина, обраний hunk, речення — у ключ не входять: на тому самому вході вони від прогону до прогону
   різні, і ключ із ними не повторювався (#374). Тест із вердиктом intent-change / unclear з тим самим ключем
   N прогонів поспіль потрапляє в `runs/<id>/quarantine.json`:
   ```json
   { "schemaVersion": 1, "tests": { "shows the total": { "key": "no signal · diff 3f9c0a1b2d4e",
       "streak": 3, "quarantined": true, "verdict": { "test": "shows the total", "verdict": "intent-change", "hunk": "…", "diagnosis": "…", "cause": "app-bug" } } } }
   ```
   На наступних прогонах такий тест не йде в модель: його збережений вердикт знову дає пропозицію `test.fixme`, а
   вивід перелічує його (`Quarantined (no calls; --clear-quarantine to retry)`). N — `QUARANTINE_AFTER`,
   типово 3, `0` вимикає. `--clear-quarantine` (або видалити файл) забуває всіх. Тест, що став зеленим, пропущеним
   чи drift, або з іншим ключем (інший сигнал помилки, новий коміт у діапазоні diff), виходить із файлу / починає
   серію заново сам. Без diff, при короткому замиканні або
   коли діагноз упав, файл не змінюється: це не доказ ні в той, ні в інший бік.
4. **Бюджет ремонту (K8).** Рядок підсумку: `Repair: <used> / <max> LLM calls (diff diagnosis + repair attempts) ·
   <left> left · <n> quarantined (no calls)`; `repair.json` → `budget: { used, max }`.

Коротке замикання і карантин діють на наборі людини (`cairn ingest`); причини — і там, і на `--diff` відданих
Cairn specs.

## Чому так

- **Сигнал раніше за модель.** Тексти помилок Playwright стабільні й однозначні для більшості причин; детерміноване
  правило не коштує нічого, однаково відповідає щоразу і перевіряється тестом. Модель потрібна лише там, де
  відповідь залежить від змісту diff.
- **Не окремий виклик.** Діагноз K2 уже бачить diff і код тесту; одне поле в його схемі дешевше за другий запит.
- **Поріг 50 % і мінімум 4 тести.** Коли падає половина набору, причина спільна; на наборі з 1–3 тестів один
  червоний — вже третина чи половина, і коротке замикання там нічого не означало б.
- **Карантин у теці прогону.** `automate --run <id>` повторно запускає саме цей прогін; файл у наборі людини
  змінював би її репозиторій без `--apply-repair`.

## Межі

- Правила — англійські тексти Playwright; локалізоване повідомлення застосунку в помилці не допоможе і не завадить.
- `ENOENT` будь-де в помилці вважається середовищем, навіть якщо файлу бракує через дані тесту.
- Коротке замикання і карантин не діють на `--diff` відданих Cairn specs: там ремонт перегенеровує набір із кейсів,
  і тест між прогонами може змінитися.
- Мінімум 4 тести і 50 % — константи в коді, не в конфігу.

## Відхилено

- *Класифікувати все моделлю.* Дорожче, непослідовно між прогонами, і для «застосунок лежить» модель не потрібна.
- *Замінити вердикт K2 причиною.* Вердикт каже, що робити, причина — чому; одне не виводиться з другого
  (drift буває і selector, і timing).
- *Ключ карантину з тексту діагнозу.* Модель щоразу формулює інакше, і серія ніколи б не набиралась.
