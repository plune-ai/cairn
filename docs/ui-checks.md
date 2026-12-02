# Перевірки UI: доступність, дефекти верстки, візуальний diff

Дизайн — [ADR-0026](adr/0026-measured-ui-checks-opt-in.md). Можливість **вимкнена за замовчуванням**: без прапорця
`--ui-checks` (чи ключа `UI_CHECKS=on`) набір той самий, що й раніше.

Перевірки **міряють** і нічого не оцінюють. Чи сторінка виглядає як слід — це й далі ручний кейс (MTC) для людини.

## Увімкнення

| Що | Де діє | Значення |
|---|---|---|
| `--ui-checks` | один запуск `cairn explore` або `cairn automate` | додає перевірки UI до набору |
| `UI_CHECKS` (або `CAIRN_UI_CHECKS`) у середовищі чи `.env` | кожен запуск, що читає конфіг (CLI, MCP-сервер, CI action) | `off` (типово) або `on`; інше значення — помилка на старті |

Проєкт, у якому запускаються тести, потребує axe:

```bash
npm i -D @axe-core/playwright
```

Без нього падає лише тест axe з повідомленням, що встановити; решта перевірок працює.

## Що з'являється в наборі

Поруч зі spec моделі — два файли, які пише Cairn (не модель):

- `ui-checks.spec.ts` — для кожної ширини `1440`, `768`, `375` px три тести:
  - `ui-checks · accessibility (axe) · <w>px` — правила WCAG 2.0 / 2.1 / 2.2 рівнів A і AA;
  - `ui-checks · layout defects · <w>px` — дефекти верстки (нижче);
  - `ui-checks · visual diff · <w>px` — знімок повної сторінки проти еталона.
- `layout-checks.ts` — помічник `findLayoutDefects(page)`, який spec імпортує. Від `@plune-ai/cairn` у проєкті він не залежить.

Зразок рядків spec (адреса — сторінка запуску):

```ts
const URL = "https://app.example/settings";
const BREAKPOINTS = [1440,768,375];

for (const width of BREAKPOINTS) {
  test.describe(`${width}px`, () => {
    test.use({ viewport: { width, height: 900 } });
    test(`ui-checks · layout defects · ${width}px`, async ({ page }) => {
      await page.goto(URL);
      const defects = await findLayoutDefects(page);
      expect(defects.map((d) => `${d.kind} ${d.selector}: ${d.detail}`)).toEqual([]);
    });
```

## Дефекти верстки

| Вид | Коли |
|---|---|
| `clipped-text` | рядок тексту обрізаний рамкою з `overflow: hidden` / `clip` більше ніж на чверть розміру шрифту (мінімум 2 px) |
| `overlap` | середину рядка тексту у видимій частині закриває інший елемент |
| `horizontal-scroll` | сторінка ширша за вікно; названо до п'яти найзовнішніх елементів за правим краєм |

Не дефект: `text-overflow: ellipsis`, `line-clamp`, рядок цілком поза рамкою (карусель, згорнута панель), текст «лише для читачів екрана» в рамці 1 px. Перекриття перевіряється лише у видимій частині, без прокрутки.

Повідомлення падіння виглядає так:

```
clipped-text #plan-name: text cut by 14px at the right by its own box
overlap #price: text covered by #promo-badge at 412,233
horizontal-scroll main > div:nth-of-type(2): right edge at 612px, past the 375px viewport (page is 616px wide)
```

Помічник доступний і з бібліотеки: `import { findLayoutDefects } from "@plune-ai/cairn"` — на будь-якій сторінці Playwright.

## Візуальний еталон

- Перший запуск без еталона записує його (`ui-checks.spec.ts-snapshots/page-<w>-<платформа>.png`) і лишає анотацію `visual-baseline`; тест зелений.
- Наступні запуски порівнюють без допуску. Допуск (`maxDiffPixelRatio`) чи маски для динамічних частин сторінки додає власник проєкту в spec.
- Оновити еталон після навмисної зміни: `npx playwright test --update-snapshots`.
- Еталон залежить від платформи: знятий на Windows не використовується в CI на Linux.

## Ремонт і звіт

Червона перевірка UI — це знахідка про сторінку, а не зламаний код. Тому:

- вона не потрапляє в підказку ремонту; якщо червоні лише перевірки UI, ремонт не запускається;
- діагноз за `git diff` (`automate --diff`) її не розглядає;
- у звіті вона рахується серед тестів, як і решта.
