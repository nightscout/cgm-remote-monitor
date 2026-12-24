# Concept: Reports with MVP, a uniform HTML structure and a plug-in mechanism

Status: December 2026. Based on the current code in `lib/report/`, `lib/report_plugins/` and `static/css/report.css`.

## 1. Current situation

What already exists:

- **Plug-in list** in `lib/report_plugins/index.js`. Each plug-in is an object `{name, label, pluginType, html(client), report(datastorage, sorteddaystoshow, options)}`. New plug-ins are added to `allPlugins` by hand.
- **Report client** (`lib/report/reportclient.js`, about 1000 lines) loads the data, manages filters and tabs, and calls `report()` for each plug-in.
- **First MVP split** in the pentagon of the *Glucose distribution* report (`glucosedistribution`):
  - Model: `lib/report/pentagon.js` (pure calculation, no DOM), with `lib/report/agp-data.js` for the data preparation and coverage
  - View: `lib/report/pentagon-view.js` (`render(container, …)`, builds DOM and SVG directly)
  - Presenter: `lib/report_plugins/glucosedistribution.js` (fetches data, calls the view). It is still far from thin (about 640 lines) because the other parts of the report are not split yet.
  - Tests: `tests/pentagon-data.test.js` (model) and `tests/pentagon-report.test.js` (view).
  - Other reports use the same idea in smaller pieces: `agp-data.js`, `basal-adjustments.js`, `daily-distribution.js`.
- **Not split yet**: `hourlystats` is a classic plug-in (HTML as string, jQuery, calculation and DOM in one file).
- **CSS base**: `.report-card`, `.report-scroll`, `.report-bordered-table` (at the end of `report.css`).

Problems:

1. Most plug-ins (`hourlystats`, `dailystats`, `percentile`, `success`, `treatments` …) mix calculation, HTML strings and DOM access in one file.
2. Every report builds its own HTML, mostly with string concatenation and jQuery, the pentagon with DOM/SVG calls. lit-html is not used anywhere yet. The structure is not uniform.
3. Layout rules often hang on IDs (`#daytodaycharts …`, `#profiles …`). This makes `report.css` long, and every new report needs new CSS.
4. A new report needs changes in several places: `index.js` (require and entry) and `reportclient.js`, which contains a hard-coded list for lazy rendering (`dayToDay`, `treatments`, `weekToWeek`, `loopalyzer`).
5. The presenters can only be tested with a browser, jQuery and `window.Nightscout`.

## 2. Target picture: MVP per report

```
            ┌──────────────────────────────────────────────┐
            │ Report client (framework)                    │
            │ load data · filters · tabs · lazy rendering  │
            └───────────────┬──────────────────────────────┘
                            │ report(datastorage, days, options)
                            ▼
┌────────────┐  numbers ┌───────────┐  ViewModel  ┌──────────┐
│   Model    │◄─────────│ Presenter │────────────►│   View   │
│ pure       │          │ (plug-in) │             │ lit-html │
│ no DOM     │          │ thin      │◄────────────│ + D3     │
└────────────┘          └───────────┘   events    └──────────┘
```

| Layer | File (convention) | Responsibility | Must not |
|---|---|---|---|
| **Model** | `lib/report/<name>.js` | Computes the figures from records and profile. Returns plain objects and arrays. | use `document`, `window`, `$`, `translate` |
| **View** | `lib/report/<name>-view.js` | `render(host, viewModel, ctx)` draws table, cards and charts with D3 and, as a target, lit-html (today `pentagon-view.js` builds DOM/SVG by hand). lit-html handles escaping. | calculate, fetch data |
| **Presenter** | `lib/report_plugins/<name>.js` | Connects both: prepares data, calls model and view, reacts to input such as the chart style. | grow beyond about 60 lines |

Rules:

- **The model is pure.** Time zone, units and targets come in as parameters or functions (like `profile` and `now` in `pentagon.calculate(prepared, profile, now)`). This makes the model testable in Mocha without a DOM. The pattern already exists in `tests/pentagon-data.test.js` and `tests/hourly-basal-report.test.js`.
- **The view gets everything it needs as an argument.** Translation, number format and options are passed in a `ctx` object, not through globals.
- **The presenter stays thin.** If there is nothing to calculate (e.g. `calibrations`), it may leave out the model.
- **Re-rendering means redrawing.** `render()` must be callable repeatedly, for example after a filter change or a change of chart style. lit-html remembers the render state per container. So either always use the same container or, as today, create a fresh container each time.

## 3. Plug-in contract

### 3.1 Interface

```js
// lib/report_plugins/<name>.js
module.exports = function init (ctx) {
  return {
    name: 'hourlystats',            // unique, becomes the ID (#hourlystats-placeholder)
    label: 'Hourly stats',          // tab label (translated)
    pluginType: 'report',
    order: 60,                      // position in the tab bar (optional)
    lazy: false,                    // true = render only when the tab is first opened (optional)
    html (client) { … },            // returns the skeleton (section 4)
    report (datastorage, days, options) { … }
  };
};
```

`order` and `lazy` are new compared to today. Both are optional, existing plug-ins keep working unchanged.

### 3.2 Automatic registration instead of manual upkeep

`index.js` loads all files in the directory except `index.js` and `utils.js`:

```js
const fs = require('fs');
const path = require('path');
const SKIP = new Set(['index.js', 'utils.js']);

const allPlugins = fs.readdirSync(__dirname)
  .filter(f => f.endsWith('.js') && !SKIP.has(f))
  .map(f => require(path.join(__dirname, f))(ctx))
  .sort((a, b) => (a.order ?? 100) - (b.order ?? 100) || a.label.localeCompare(b.label));
```

The project is bundled with Webpack. There are two ways to deal with that; the choice is an open question (section 8):

- **`require.context('./', false, /\.js$/)`** keeps automatic registration working inside the bundle.
- **An explicit list** (as today) stays in place. It is complemented by a test that checks that every file in the directory is listed.

### 3.3 Controlling lazy rendering from the plug-in

Today the report client checks hard-coded names (`reportclient.js:655-658`). In future it reads:

```js
const skipRender = plugin.lazy && !$('#' + plugin.name).hasClass('selected');
```

This way `reportclient.js` no longer needs to be touched for a new report.

### 3.4 Checklist: adding a new report

1. Create `lib/report/<name>.js`: model, pure, with a test in `tests/`.
2. Create `lib/report/<name>-view.js`: view with `render(host, vm, ctx)`.
3. Create `lib/report_plugins/<name>.js`: presenter with `html()` and `report()` following the template in section 4.
4. Translate the texts in `lib/language.js`.
5. Done: no entry in `index.js`, no change in `reportclient.js`, no new CSS (if the standard building blocks are enough).

## 4. HTML structure with few CSS classes

### 4.1 Principle

- **Semantic elements carry the structure**: `section`, `header`, `h2`, `h3`, `figure`, `figcaption`, `table`, `dl`. They are styled through the descendant selector `.report …`, not through classes of their own.
- **Four classes are enough** for the normal case:

| Class | Element | Purpose |
|---|---|---|
| `report` | `section` (root of a report) | Scope for all rules; sets spacing and typography |
| `report-grid` | `div` | Responsive grid of cards without media queries |
| `report-card` | `div` or `section` | Card with border, rounding, padding |
| `report-scroll` | `div` | Horizontally scrollable frame for wide tables and charts |

- **Variants through attributes instead of new classes**: `data-span="full"` makes a card span all columns. Further attributes are possible if needed (`data-tone="low|high|inrange"` for colours). They are part of the structure and stay readable in the markup.
- **No IDs for layout.** IDs only serve as anchors for the presenter (`#<name>-chart`), never as CSS selectors.
- The existing class `report-bordered-table` goes away: `.report table` gets the border directly.

### 4.2 Skeleton of a report

```html
<section class="report" data-report="hourlystats">
  <header>
    <h2>Hourly stats</h2>
    <p>Optional explanatory text or filter hint</p>
  </header>

  <div class="report-grid">
    <!-- narrow cards: key figures, arrange themselves -->
    <div class="report-card">
      <h3>Average</h3>
      <p class="…">123 mg/dL</p>
    </div>
    <div class="report-card">
      <h3>Readings</h3>
      <p>8 640</p>
    </div>

    <!-- wide card: chart -->
    <figure class="report-card" data-span="full">
      <figcaption>Per-hour box plot</figcaption>
      <div class="report-scroll"><div id="hourlystats-chart"></div></div>
    </figure>

    <!-- wide card: table -->
    <div class="report-card" data-span="full">
      <h3>Table</h3>
      <div class="report-scroll">
        <table id="hourlystats-table">…</table>
      </div>
    </div>
  </div>
</section>
```

With the presenter's `html()` as a template (lit-html; this would be new, today `html()` returns a string):

```js
html (client) {
  const t = client.translate;
  const fragment = document.createDocumentFragment();
  render(litHtml`
    <section class="report" data-report="hourlystats">
      <header><h2>${t('Hourly stats')}</h2></header>
      <div class="report-grid">
        <figure class="report-card" data-span="full">
          <figcaption>${t('Box plot')}</figcaption>
          <div class="report-scroll"><div id="hourlystats-chart"></div></div>
        </figure>
        <div class="report-card" data-span="full">
          <div class="report-scroll"><div id="hourlystats-table"></div></div>
        </div>
      </div>
    </section>`, fragment);
  return fragment;
}
```

### 4.3 CSS: about 30 lines for all reports

```css
/* Root: scope, spacing, colours from the existing variables */
.report { --gap: 16px; --pad: 14px; --min-card: 320px; color: var(--text-body); }
.report > header { margin-bottom: var(--gap); }
.report :is(h2, h3) { margin: 0 0 .5em; }

/* Grid: as many columns as fit, no media queries needed */
.report-grid {
  display: grid;
  gap: var(--gap);
  grid-template-columns: repeat(auto-fit, minmax(min(var(--min-card), 100%), 1fr));
}
.report-grid > [data-span="full"] { grid-column: 1 / -1; }

/* Card */
.report-card {
  box-sizing: border-box; min-width: 0; margin: 0; padding: var(--pad);
  border: 1px solid var(--border-card); border-radius: 12px;
  background: var(--bg-surface); box-shadow: 0 1px 3px var(--shadow-wtw-card);
}

/* Wide content scrolls inside the card, not the page */
.report-scroll { max-width: 100%; overflow-x: auto; }
.report-scroll > table { min-width: 720px; }

/* Tables */
.report table { border-collapse: collapse; width: 100%; }
.report :is(th, td) { border: 1px solid var(--border-report-bordered-table); padding: 4px 8px; }
.report tr:nth-child(even) > td { background: var(--bg-row-alt); }

/* The little that is needed on small screens */
@media (max-width: 600px) { .report { --pad: 8px; --gap: 8px; } }
@media print { .report-scroll { overflow: visible; } .report-scroll > table { min-width: 0; } }
```

Why this is enough for phones:

- **`auto-fit` + `minmax`** puts cards side by side when there is room and stacks them on narrow screens. `min(var(--min-card), 100%)` prevents overflow below 320 px.
- **`min-width: 0`** on the card lets grid children shrink; otherwise a wide chart widens the column.
- **`.report-scroll`** catches tables and charts that cannot shrink.
- **Charts** use `viewBox` and `width: 100%` (D3 SVG) so they grow with the container without JS measuring.
- **Dark mode and print** stay in the existing files `report-dark.css` and `report-colors.css`, because only variables change there.

### 4.4 One file for report layout

The rules from 4.3 belong in a new file `static/css/report-layout.css` (variables still come from `report-colors.css`). Per report, CSS only remains where it draws something special (e.g. the colours of the box plot ranges).

## 5. Migration plan

The change is done in small steps that can each be verified, so the reports keep working throughout.

| Step | Content | Risk |
|---|---|---|
| 1 | Create `report-layout.css` and define `.report`, `.report-grid`, `.report-card` and `.report-scroll` there. Remove the old rules at the end of `report.css` as soon as they are replaced. | low |
| 2 | Extend the plug-in contract (`order`, `lazy`) and replace the hard-coded name list in `reportclient.js`. | low |
| 3 | Convert `hourlystats` to the structure in 4.2 (serves as the reference report; the pentagon is the model for the model/view split). | low |
| 4 | Convert the simple reports one after another to model, view and presenter: `dailystats`, `percentile`, `success`, `glucosedistribution`, `calibrations`. | medium |
| 5 | Large reports last: `treatments`, `profiles`, `agp`, `dayToDay`, `weekToWeek`, `loopalyzer`. Remove the ID selectors from `report.css` along the way. | high |
| 6 | Automatic registration in `index.js` (section 3.2) and a test that checks all plug-in files. | low |

For every step: existing tests (`tests/*report*.test.js`, `tests/modern-reports.test.js`) stay green, and every new model gets its own test.

## 6. Tests

- **Model**: pure Mocha tests without a DOM, with fixed records. Example: `calculate(prepared, profile, now)` from `pentagon.js` (`tests/pentagon-data.test.js`).
- **View**: a jsdom test that runs `render()` into a container and checks the markup (number of rows, escaping, `data-span`).
- **Plug-in contract**: one test over all plug-ins that checks that `name` is unique, `label` exists, and `html()` returns an element with `.report[data-report="<name>"]`.
- **Layout**: Playwright screenshots at 360, 768 and 1280 px width (`test-results/` already exists). The check is for horizontal scrolling of the page (`document.scrollingElement.scrollWidth <= innerWidth`).

## 7. Non-goals

- No new framework: D3 stays. lit-html is not a dependency yet; as a small template library it would be the only addition (see the View row in section 2).
- The report client is not rewritten, only extended with the plug-in hooks. Splitting the 1000 lines is a separate undertaking.
- No change to report contents or calculations.

## 8. Open questions

1. **Registration**: automatic via `require.context` (no entry needed), or keep an explicit list plus a test? The list is easier to understand and Webpack-safe. `require.context` is more convenient.
2. **Lazy reports**: is a `lazy: true` flag enough, or should the framework decide itself (e.g. by data volume)?
3. **Attributes or classes for variants**: `data-span="full"` is readable but unusual in this project. The alternative would be `report-card--wide`.
4. **External plug-ins**: should reports also be loadable from outside the repository (e.g. via an environment variable with a directory)? This would raise security questions and is not covered in this concept.

## 9. Long-term option: framework island

This section describes how the reports would be built with a component framework on a greenfield. It is an assessment, not tested against the code. It serves as a direction, so that the decisions in sections 2 to 5 do not block a later switch.

### 9.1 Mapping MVP to a framework

A component framework already brings the separation of layers with it. Classic MVP becomes MVVM with unidirectional data flow.

| MVP | With a framework |
|---|---|
| **Model** | Pure TypeScript functions `calculate(records, ctx) → Result`. Unchanged compared to today, testable without a DOM. |
| **View** | A component that only renders props (declarative). No manual `render()` and no container trick as with lit-html. |
| **Presenter** | Disappears as a separate class. A composable, hook or store fetches data, calls the model and provides reactive state. |

Today the presenter does most of the manual work: emptying containers, re-rendering, binding the chart style. The framework's reactivity takes that over.

### 9.2 Choice of framework

| Framework | Assessment |
|---|---|
| **Svelte 5** | First choice: small bundle (important for phones and weak hosting hardware), little boilerplate, runes (`$state`, `$derived`) fit "the result depends on filters", scoped CSS is built in. |
| **Vue 3** | Good alternative if the team knows it: larger ecosystem, similar concepts (`computed`, composables). |
| **React** | Possible, but heavier here: more runtime and boilerplate, and its strength (the ecosystem) is hardly needed. |
| **Lit** | A gentle transition from lit-html (web components), but without built-in state management. |

### 9.3 Structure

```
src/reports/
  hourly-stats/
    model.ts            ← pure functions + types
    model.test.ts       ← Vitest, no DOM
    HourlyStats.svelte  ← view, takes props, nothing else
    index.ts            ← manifest: { id, label, order, component }
  shared/
    ReportCard.svelte, ReportGrid.svelte, ReportTable.svelte
    BoxPlot.svelte, Histogram.svelte …
  registry.ts           ← import.meta.glob('./*/index.ts')
```

- **Plug-in = folder with a manifest.** Vite collects all reports automatically via `import.meta.glob`. Code splitting comes with it, and `lazy` is a dynamic import when the tab is first opened. This answers open questions 1 and 2 from section 8.
- **Types:** TypeScript for record, profile and plug-in manifest. The compiler then checks the plug-in contract that a test secures today.

### 9.4 Data, layout, charts

- **Data flow:** A central store holds filters (date range, options) and loaded records. Each report computes `result = $derived(calculate(records, filters))`; recalculation after a filter change follows by itself. Heavy calculations (AGP, percentiles over months) run in a **Web Worker**.
- **Responsive:** **Container queries** instead of viewport media queries. A card reacts to its own width. `ReportCard` and `ReportGrid` are components with built-in CSS; reports hardly write CSS of their own and need no classes any more.
- **Charts:** D3 only for scales and calculations (`d3-scale`, `d3-array`, `d3-shape`). The component renders the SVG. That way D3 and the framework do not fight over the DOM. For standard cases Observable Plot is enough too.

### 9.5 Tests

- Model: Vitest, pure.
- Components: Vitest with Testing Library.
- Visual and responsive: Storybook or Playwright screenshots at 360, 768 and 1280 px.

### 9.6 Limitation and the way there

For Nightscout the greenfield is hypothetical. There are server-rendered EJS pages, jQuery legacy code, plug-ins by other authors and a Webpack bundle. A framework would only be worthwhile there as an **island** (the reports only), not as a complete rewrite.

What already helps today, without a framework:

1. **Keep the model pure** (section 2): models and their tests survive a switch of the view layer unchanged.
2. **Encapsulate the view behind `render(host, viewModel, ctx)`:** presenter and framework only know each other through this interface, so the view is replaceable.
3. **Think of the layout as component building blocks** (`report`, `report-grid`, `report-card`, `report-scroll` from section 4). They can later become components 1:1.
4. **The plug-in manifest** (`name`, `label`, `order`, `lazy`) stays the same. `html()` and `report()` then become one component.

The migration could then go report by report. The island is mounted in `#<name>-placeholder`, old and new reports live side by side.
