# Svelte-Migration der Reports

Dokumentiert die einzelnen Migrationsschritte der bereits auf Svelte 5 umgestellten Reports sowie – besonders wichtig – alle **Referenzen, die dabei in neue Dateien gewandert sind** (IDs, CSS-Klassen, View-Methoden, Modelle, Test-Infrastruktur, CSS und Übersetzungen).

Grundlage ist der Stand im Repo (Commit `d853381da`, „Refactor day-to-day report into Svelte views“, als vorerst letzter Migrationsschritt). Konzeptioneller Rahmen: `REPORTS-concept_DE.md`.

---

## 1. Gemeinsame Basis-Infrastruktur (einmalig angelegt)

Diese Schritte wurden beim ersten Migrations-Commit (`a22f9ae99`, „migrate to svelte“) angelegt und gelten für alle weiteren Reports gleichermaßen. Sie müssen bei einem neuen Report **nicht** wiederholt, aber verstanden werden.

### 1.1 Webpack/Build
- `webpack/webpack.config.js`:
  - Neue Regel für `test: /\.svelte$/` mit `svelte-loader` (dahinter `babel-loader` für die gleichen Browser-Targets wie der Rest des Bundles).
  - `resolve.extensions` um `.svelte` erweitert.
  - `resolve.conditionNames` enthält `svelte` (und `browser`, `import`, `default`), damit aus dem Svelte-Client-Build aufgelöst wird.
- `package.json`: `"svelte": "^5.60.2"` und `"svelte-loader": "^3.2.4"` hinzugefügt (plus Einträge in `package-lock.json`).
- `views/reportindex.html`: eine Zeile für den neuen Report-Einstieg (Svelte-Views werden über den Reportclient geladen, siehe unten).

### 1.2 Mount-Helfer für die Browser-Bundle
- **neu**: `lib/report/svelte-mount.js` – CommonJS-Helfer `mountSvelte(Component, props)`. Er mountet eine kompilierte Svelte-5-Komponente in einen frischen `div` und gibt diesen zurück, damit die bisherigen `html()`-Funktionen der Plug-ins weiterhin etwas an jQuery `.append()` liefern können. Die Instanz wird am DOM-Knoten als `.svelteInstance` exponiert, damit der Presenter später Daten hineinschieben kann (z. B. `setStats()`, `setData()`).

### 1.3 Test-Infrastruktur (Node/jsdom)
- **neu**: `tests/svelte-require-hook.js` – registriert `Module._extensions['.svelte']` und kompiliert `.svelte`-Dateien mit `svelte/compiler` (Client-Generator) zu CommonJS, zwischengespeichert unter `node_modules/.cache/ns-svelte-test`. Rewritet die von Svelte emittierten `import`/`export`-Formen nach CommonJS.
- **neu**: `tests/svelte-mount.js` – jsdom-fähiger Mount der kompilierten Views (nutzt `svelte/src/index-client.js` und kopiert Konstruktor-Globals wie `Element`, `Node`, `MutationObserver` vom aktuellen jsdom-`window` auf `global`).
- `tests/hooks.js`: ruft `require('./svelte-require-hook').install()` auf. Dabei wird `lib/report/svelte-mount` im `require.cache` auf `tests/svelte-mount` umgemappt, damit auch im Test die `html()`-Funktionen mounten können.
- **neu**: `tests/fixtures/dom-globals.js` – gemeinsamer Helfer, der `global.window/document/navigator` und an den jsdom-`window` gebundenes jQuery einrichtet (berücksichtigt den `require`-Reihenfolgen-Quirk des `jquery`-Pakets auf modernem Node).

> **Referenz-Hinweis:** Wann immer ein View-Test auf die kompilierte Komponente zugreifen muss, läuft das über `tests/svelte-require-hook.js` (require) und `tests/svelte-mount.js` (Mount). CSS, das aus `static/css/*` in die `<style>`-Blöcke der Komponenten gewandert ist, wird von Webpack per `css/global`-Regel weiterhin global injiziert, damit existierende Selektoren gelten.

---

## 2. Allgemeines Migrationsmuster (für jeden Report)

1. **Vorhandene Logik im Plug-in identifizieren**: Reporting-`report()`-Funktion in `lib/report_plugins/<name>.js` splittet sich in
   - **Model** (rein, ohne `document`/`window`/`$`/`translate`) → neue `lib/report/<name>.js`,
   - **View** (Svelte-Komponente) → neue `lib/report/<name>-view.svelte`,
   - **Presenter** (Plug-in) bleibt dünn und verbindet beides.
2. **Svelte-View anlegen** unter `lib/report/<name>-view.svelte`. Der `.svelte`-Import wird bewusst erst in `html()` (nicht beim Modul-`require`) aufgelöst, weil nur der Webpack-Build ihn per svelte-loader kompiliert.
3. **HTML-String/Gerüst** aus dem Plug-in in die Komponente verschieben. Falls nur das Gerüst gewandert ist (z. B. `calibrations`), bleiben die vom Presenter befüllten IDs erhalten.
4. **Renderer/Markup** hinter der Instanz-Methode: Plug-in mountet die View einmalig in `html()` via `svelte-mount.js` und merkt sich `node.svelteInstance`. In `report()` werden Daten über exponierte Methoden (`setStats`, `setData`, `setStyle`, …) an die Instanz gepusht.
5. **CSS aus `static/css/*`** in den `<style>`-Block der Komponente verschieben und mit `:global()` versehen (siehe Abschnitt 6).
6. **Modell-Tests** zuordnen: Modell → eigene Mocha-Tests ohne DOM; View → jsdom-Tests über `svelte-mount.js`. Bestehende Report-Tests auf die neuen Selektoren anpassen.
7. **Übersetzungen** für neue Labels in die `translations/*.json` eintragen (siehe Abschnitt 7).

---

## 3. Migrierte Reports im Einzelnen

Für jeden Report sind die **Referenzen markiert**, die aus dem (jetzt stark ausgedünnten) Plug-in in neue Dateien gewandert sind.

### 3.1 Calibrations
- **View**: Neue `lib/report_plugins/calibrations/calibrations-view.svelte` übernimmt das responsive HTML-Gerüst.
- **Im Plug-in verblieben** (`lib/report_plugins/calibrations.js`): Datenaufbereitung, SQL/Listen-Bau und die D3-SVG-Zeichnung (drawmbg etc.).
- **Wanderung der Referenzen** (IDs, die der View anbietet und der Presenter weiterhin befüllt):
  - `#calibrations-list`, `#calibrations-chart`, `#calibrations-status`, `#calibrations-chart-panel` → liegen jetzt in `calibrations-view.svelte`, werden vom Presenter aber unverändert befüllt.
  - Farbpalette `.calibrations-color-0 … 11` → Referenz blieb in `static/css/report.css` (Kommentar im Presenter verweist darauf).
  - `number-format.js` (`fixed`/`rounded`) → neue Referenz für den Presenter.
- Commit: `a22f9ae99`.

### 3.2 Daily Stats
- **View**: `lib/report_plugins/dailystats/dailystats-view.svelte` rendert Tabelle und Donut/Bar komplett.
- **Neue gemeinsame Komponenten**: `lib/report/donut-chart.svelte` (Donut-Kringel), `lib/report/tir-bar.svelte` (Zeit-im-Ziel-Balken).
- **Wanderung der Referenzen**:
  - Tabelle-Zeilen, Donut/Bar → werden von `dailystats-view.svelte` gezeichnet.
  - Chart-Style-Umschalter → **neu** in `lib/report/chart-style.js` (`html()` und `bind()` extrahiert; speichert `reportChartStyle_<name>` im localStorage).
  - Zahlenformatierung → `lib/report/number-format.js`.
  - Der Presenter `lib/report_plugins/dailystats.js` pusht die berechneten Zeilen per `viewInstance.setStats(rows)` und `viewInstance.setStyle(style)`; `setStyle` ist die Schnittstelle der View-Komponente.
- Commits: `a22f9ae99`, `c87a2100d` (Ausbau).

### 3.3 Hourly Stats
- **View**: `lib/report_plugins/hourlystats/hourlystats-view.svelte` (große Komponente, mehrere Karten/Charts).
- **Model**: `lib/report/basal-adjustments.js` (Berechnung der stündlichen Basal-Anpassungen; schon beim Pentagon-Vorläufer eingeführt).
- **Gemeinsame Komponenten**: `donut-chart.svelte`, `tir-bar.svelte`.
- **Wanderung der Referenzen**: Der Großteil des bisherigen `hourlystats.js`-HTML/DOM (rund 300+ Zeilen) ist in die View gewandert; der Presenter `lib/report_plugins/hourlystats.js` wurde stark reduziert (rund 334 Zeilen entfernt).
- **Test**: `tests/hourly-basal-report.test.js` (Modell ohne DOM), Anpassungen in `tests/svelte-mount.js`.
- Commits: `a22f9ae99`, `c87a2100d`.

### 3.4 Glucose Distribution
- **View**: `lib/report_plugins/glucosedistribution/glucosedistribution-view.svelte` – kompletter Report in Svelte (Chart-Style-/Range-/Stunden-Controls, Zusammenfassungs- und Verteilungstabellen, Stabilitäts-Kacheln, Donut/Bar, Glukose-Pentagon). Signalisiert Control-Änderungen über `onChange` an den Presenter.
- **Modelle/Daten**:
  - `lib/report/pentagon.js` – reine Pentagon-Berechnung (`calculate(prepared, profile, now)`), kein DOM.
  - `lib/report/agp-data.js` – Datenaufbereitung und Abdeckung.
- **Wanderung der Referenzen**:
  - Pentagon-Zeichnung/DOM → weg aus dem Presenter, jetzt via `pentagon.js` + View.
  - Chart-Style-Umschalter → `chart-style.js` (gemeinsam mit Daily Stats).
  - Donut-Komponente → `donut-chart.svelte`.
  - Der Presenter `lib/report_plugins/glucosedistribution.js` wurde von rund 640 auf `<300` Zeilen reduziert (Commit `0b7403efc`).
- **Tests**: `tests/pentagon-data.test.js` (Model), `tests/glucosedistribution.test.js` (View/jsdom). `tests/svelte-require-hook.js` wurde um nötige Import-Formen erweitert.
- Commits: `a22f9ae99`, `0b7403efc`, `4f17711f0` (Test-Fixes).

### 3.5 Weekly Distribution (success)
- **View**: `lib/report_plugins/success/success-view.svelte` rendert das Vierteljahres-Raster (`.good`/`.bad`-Zellen).
- **Wanderung der Referenzen**:
  - Tabellen-`<th>`/Zellen → View; `.bad`/`.good`-Stile → `static/css/report-colors.css` (unter `:global`, siehe Abschnitt 6) oder im `<style>`-Block der View (`#success-placeholder .bad` etc.).
  - Zahlenformatierung → `number-format.js`.
  - Der Presenter `lib/report_plugins/success.js` wurde von ~200 Zeilen HTML/DOM auf Berechnung + `setData()` reduziert (Commit `4d3a0f7d2`).
- Commits: `a22f9ae99`, `4d3a0f7d2`.

### 3.6 Percentile
- **View**: `lib/report_plugins/percentile/percentile-view.svelte` zeichnet den kompletten D3-Chart als SVG direkt im Template (D3 nur für Skalen/Shape-Generatoren; responsive über `ResizeObserver`).
- **Model**: `lib/report_plugins/percentile/percentile.js` – reine Perzentil-Serien-Berechnung über 30‑Minuten-Bins (`buildSeries(data, ctx)`), ohne DOM.
- **Wanderung der Referenzen**: Chart-DOM/SVG raus aus `lib/report_plugins/percentile.js`; dieser berechnet nur noch das View-Model und pusht es per `viewInstance.setData()`. Rund 200 Zeilen CSS wurden aus `report.css` entfernt.
- **Tests**: `tests/percentile-data.test.js` (Model), `tests/percentile-report.test.js` (View).
- Commits: `a22f9ae99`, `f4132a53d`.

### 3.7 Profiles
- **Views**: `lib/report_plugins/profiles/profiles-view.svelte` (Hauptansicht) und `lib/report_plugins/profiles/profiles-step-chart.svelte` (Treppendiagramm für Boli).
- **Model**: `lib/report_plugins/profiles/profiles-math.js` – reine Helfer (z. B. `toHours`) für die View, leicht unit-testbar.
- **Wanderung der Referenzen**:
  - Analyten-/Bolus-/Profil-Tabellen und Treppen-Chart → in die Views.
  - Active-Profile-Liste & Zeitbereich-Steuerung → `profiles-view.svelte`.
  - Der Presenter `lib/report_plugins/profiles.js` wurde von ~600 auf rund 100 Zeilen reduziert (Commit `bf9605228`), weitere Test-/View-Fixes in `4f17711f0`.
  - Rund 62 Zeilen aus `static/css/report.css` entfernt.
- **Test**: `tests/profiles-report.test.js`. `tests/svelte-mount.js` um `onChange`/Prop-Handling erweitert.
- Commits: `bf9605228`, `4f17711f0`.

### 3.8 Day-to-day (letzter Schritt)
- **Views**:
  - `lib/report/dayToDay-view.svelte` – Karten-Grid, Tages-Chart-Layout und optionale „Total insulin“-Zusammenfassung. Exponierte `setData({days, total})`.
  - `lib/report/dayToDay-chart.svelte` – D3-Zeichnung pro Tag.
  - `lib/report_plugins/day-to-day/daily-distribution.svelte` – ersetzt den bisherigen jQuery/D3-Renderer `lib/report_plugins/day-to-day/daily-distribution.js` (Insulin-Verteilung + Nährwertkarten).
- **Model/Draw**: `lib/report/dayToDay-draw.js` – der bisher im Presenter verschachtelte D3-Zeichencode ist hierher gewandert.
- **Wanderung der Referenzen**:
  - `#daytodaycharts`-Container, `.daily-report-card`, `.daily-chart-main`, `.daily-chart-aside`, `.daily-distribution`, `.daily-total-card` → liegen jetzt in `dayToDay-view.svelte`.
  - Layout-/Responsive-CSS (u. a. `@media (max-width: 1100px)`) → in den `<style>`-Block von `dayToDay-view.svelte` unter `:global(#daytodaycharts …)`.
  - Der Presenter `lib/report_plugins/dayToDay.js` wurde von ~1073 auf wenige hundert Zeilen reduziert (Commit `d853381da`): er komponiert nur noch das View-Model und ruft `viewInstance.setData()`.
- **Tests**: `tests/report-dayToDay-durations.test.js`, `tests/stored-output-sinks.test.js` und `tests/profiles-report.test.js` wurden angepasst.
- Commits: `a22f9ae99` (Beginn), `d853381da` (Abschluss).

---

## 4. Referenzen, die generell in neue Dateien gewandert sind

Hier sind die **wiederverwendbaren** Verschiebungen zusammengefasst, die bei mehreren Reports vorkommen (nicht Report-spezifisch):

| Alte Referenz / Fundort | Neue Datei | Hinweis |
|---|---|---|
| Chart-Style-Umschalter (radio bar/pie) | `lib/report/chart-style.js` | `html()`, `bind()`, `pie()`; localStorage-Key `reportChartStyle_<report>` |
| Zahlenformatierung (`toFixed` mit Dezimaltrenner) | `lib/report/number-format.js` | `init(client)` liefert `{fixed, rounded}` |
| Reine Berechnung (Pentagon) | `lib/report/pentagon.js` | Modell, testbar ohne DOM |
| AGP-Daten/-Abdeckung | `lib/report/agp-data.js` | Datenaufbereitung |
| Stündliche Basal-Anpassung | `lib/report/basal-adjustments.js` | Modell |
| Perzentil-Serien | `lib/report_plugins/percentile/percentile.js` | Modell, `buildSeries` |
| Profil-Helfer | `lib/report_plugins/profiles/profiles-math.js` | z. B. `toHours` |
| D3-Tageszeichnung (Day-to-day) | `lib/report/dayToDay-draw.js` | aus dem Presenter extrahiert |
| Donut-Grafik | `lib/report/donut-chart.svelte` | gemeinsame Komponente |
| Zeit-im-Ziel-Balken | `lib/report/tir-bar.svelte` | gemeinsame Komponente |
| HTML-Scaffolds/Views | `lib/report/*-view.svelte` | je Report |
| Datumsformatierung (`date-format`) | `lib/report/date-format.js` | wird von `report_plugins/utils.js` und Tests genutzt |
| Achsen-Beschriftung (D3, Loopalyzer/andere Charts) | `lib/report/plain-axis.js` | gemeinsamer Achsen-Helfer |
| Fortschrittsbalken | `lib/report/progress-bar.js` | gemeinsame Komponente/Helfer, Tests in `tests/report-progress-bar.test.js` |
| D3-Loopalyzer-Chart | `lib/report_plugins/loopalyzer/loopalyzer-chart.js` | aus dem Loopalyzer-Presenter extrahiert, Tests in `tests/loopalyzer-chart.test.js` |
| Gemeinsame SVG-Fixture für Chart-Tests | `tests/fixtures/svg-coordinates.js` | geteilter Test-Fixture |
| CSS aus `static/css/report.css` usw. | `<style>`-Blöcke der Komponenten (`:global`) | siehe Abschnitt 6 |
| Report-eigene Farben | `static/css/report-colors.css` | exportiert, von Komponenten importiert |
| Browser-Mount | `lib/report/svelte-mount.js` | `.svelteInstance` |
| jsdom-Mount/Tests | `tests/svelte-mount.js`, `tests/svelte-require-hook.js` | via `tests/hooks.js` aktiviert |
| Übersetzungen neuer Labels | `translations/*.json` | siehe Abschnitt 7 |

---

## 5. Registrierung der Reports (Referenzen, die NICHT gewandert sind)

`lib/report_plugins/index.js` registriert weiterhin alle Plug-ins von Hand in `allPlugins` (`agp`, `dayToDay`, `weekToWeek`, `dailystats`, `glucosedistribution`, `hourlystats`, `percentile`, `success`, `calibrations`, `treatments`, `profiles`, `loopalyzer`). Der Reportclient `lib/report/reportclient.js` ruft `report_plugins.addHtmlFromPlugins(client)` (wodurch u. a. `#<name>-placeholder` und der Tab entstehen) und pro Plug-in `report()` auf. Diese Stellen blieben während der Svelte-Migration unangetastet; nur weil `html()` weiterhin einen mountbaren Knoten zurückgibt, funktioniert der bestehende Lazy-Rendering-/Tab-Mechanismus unverändert.

---

## 6. CSS-Wanderung

- Die meisten Regeln aus `static/css/report.css`, `report-dark.css` und `report-layout.css`, die an Report-IDs/Klassen hingen (`#daytodaycharts …`, `.daily-total-card`, `.report-distribution-pie`, …), sind in die jeweilige Komponenten-`<style>`-Sektion gewandert und wurden mit `:global(...)` gekapselt – die Selektoren bleiben dadurch global gültig.
- Neue gemeinsame Datei `static/css/report-colors.css` (z. B. `.good`/`.bad`-Zellen für „Weekly Distribution“, Report-Farben) wird von Komponenten importiert.
- `static/css/report-layout.css` wurde beim ersten Commit aufgebaut und später abgeschlankt (Layout-Basis).
- **Prüfpunkt nach jeder Migration**: Durchsuchen nach verwaisten Selektoren in `static/css/report.css`/`report-dark.css`, die nur noch in eine Komponente gehören, und ggfs. in den `<style>`-Block verschieben.

---

## 7. Übersetzungen

Jeder Report, der neue sichtbare Strings einführt (z. B. Range-Modi, Chart-Style-Labels, „Time in Range“), erweitert `translations/en/en.json` und alle bestehenden Sprachdateien (`translations/*.json`). Die Views erhalten `translate` als Prop; in den `html()`-Funktionen wird weiterhin `client.translate` verwendet.

---

## 8. Reproduzierbare Befehle / Prüfungen

```bash
# Report-Tests der migrierten Views (basiert auf dem mit-Env-Wrapper und Mocha)
node bin/with-env.js ./my.test.env node_modules/mocha/bin/mocha.js \
  --reporter spec --timeout 5000 --require ./tests/hooks.js --exit \
  ./tests/glucosedistribution.test.js ./tests/profiles-report.test.js \
  ./tests/percentile-report.test.js ./tests/hourly-basal-report.test.js
```

- Vor dem Testlauf den Svelte-Test-Cache bereinigen: `rm -rf node_modules/.cache/ns-svelte-test`.
- **Wichtig:** Die migrierten Report-Tests verwenden `require('should')` als Seiteneffekt. Werden mehrere Testdateien gemeinsam ausgeführt (bzw. lädt zuerst eine Datei wie `tests/timeago.test.js` das `should`-Modul), laufen sie ohne Zusatz; beim Ausführen **einer einzelnen** Testdatei den `--require should`-Schalter ergänzen.
- Die Dateien `tests/svelte-mount.js` und `lib/report/svelte-mount.js` müssen inhaltlich konsistent bleiben (gleiche `.svelteInstance`-Semantik).
- Nach einer Migration die Bundle-Größe prüfen (Budget-Test `tests/page-bundle-budget.test.js`).

---

## 9. Reihenfolge der Migrations-Commits (Referenz)

1. `a22f9ae99` – Grundinfrastruktur + erste Views (calibrations, dailystats, glucosedistribution, hourlystats, percentile, success).
2. `c87a2100d` – Svelte so weit wie möglich: Ausbau dailystats/hourlystats, gemeinsame Komponenten (`donut-chart`, `tir-bar`), `plugins/index.js` bereinigt.
3. `0b7403efc` – glucosedistribution auf Svelte (Presenter stark reduziert, `pentagon.js`/`agp-data.js`).
4. `4d3a0f7d2` – success auf Svelte (`success-view.svelte`, `report-colors.css`).
5. `bf9605228` – profiles auf Svelte (`profiles-view.svelte`, `profiles-step-chart.svelte`, `profiles-math.js`).
6. `f4132a53d` – percentile auf Svelte (`percentile.js`, View + Tests).
7. `4f17711f0` – Tests für die Svelte-Views repariert (jsdom/`svelte-mount`).
8. `d853381da` – day-to-day auf Svelte (`dayToDay-view.svelte`, `dayToDay-chart.svelte`, `daily-distribution.svelte`, `dayToDay-draw.js`).

