# Konzept: Reports mit MVP, einheitlicher HTML-Struktur und Plug-in-Mechanismus

Stand: Dezember 2026. Grundlage ist der aktuelle Code in `lib/report/`, `lib/report_plugins/` und `static/css/report.css`.

## 1. Ausgangslage

Was schon da ist:

- **Plug-in-Liste** in `lib/report_plugins/index.js`. Jedes Plug-in ist ein Objekt `{name, label, pluginType, html(client), report(datastorage, sorteddaystoshow, options)}`. Neue Plug-ins werden von Hand in `allPlugins` eingetragen.
- **Reportclient** (`lib/report/reportclient.js`, rund 1000 Zeilen) lädt die Daten, verwaltet Filter und Tabs und ruft pro Plug-in `report()` auf.
- **Erste MVP-Aufteilung** beim Pentagon im Report *Glucose distribution* (`glucosedistribution`):
  - Model: `lib/report/pentagon.js` (reine Berechnung, kein DOM), dazu `lib/report/agp-data.js` für Datenaufbereitung und Abdeckung
  - View: `lib/report/pentagon-view.js` (`render(container, …)`, baut DOM und SVG direkt)
  - Presenter: `lib/report_plugins/glucosedistribution.js` (holt Daten, ruft die View auf). Er ist noch lange nicht dünn (rund 640 Zeilen), weil die übrigen Teile des Reports noch nicht aufgeteilt sind.
  - Tests: `tests/pentagon-data.test.js` (Model) und `tests/pentagon-report.test.js` (View).
  - Andere Reports nutzen die Idee in kleinerem Umfang: `agp-data.js`, `basal-adjustments.js`, `daily-distribution.js`.
- **Noch nicht aufgeteilt**: `hourlystats` ist ein klassisches Plug-in (HTML als String, jQuery, Berechnung und DOM in einer Datei).
- **CSS-Basis**: `.report-card`, `.report-scroll`, `.report-bordered-table` (am Ende von `report.css`).

Probleme:

1. Die meisten Plug-ins (`hourlystats`, `dailystats`, `percentile`, `success`, `treatments` …) mischen Berechnung, HTML-Strings und DOM-Zugriffe in einer Datei.
2. Jeder Report baut sein HTML selbst, meist mit String-Konkatenation und jQuery, das Pentagon mit DOM/SVG-Aufrufen. lit-html wird bisher nirgends verwendet. Die Struktur ist nicht einheitlich.
3. Layout-Regeln hängen oft an IDs (`#daytodaycharts …`, `#profiles …`). Das macht `report.css` lang, und für neue Reports muss immer neues CSS her.
4. Ein neuer Report braucht Änderungen an mehreren Stellen: `index.js` (require und Eintrag) und `reportclient.js`. Dort steht eine hartcodierte Liste für das Lazy-Rendering (`daytoday`, `treatments`, `weektoweek`, `loopalyzer`).
5. Die Presenter sind nur mit Browser, jQuery und `window.Nightscout` testbar.

## 2. Zielbild: MVP pro Report

```
            ┌──────────────────────────────────────────────┐
            │ Reportclient (Framework)                     │
            │ Daten laden · Filter · Tabs · Lazy-Rendering │
            └───────────────┬──────────────────────────────┘
                            │ report(datastorage, days, options)
                            ▼
┌────────────┐  Zahlen  ┌───────────┐  ViewModel  ┌──────────┐
│   Model    │◄─────────│ Presenter │────────────►│   View   │
│ rein, pure │          │ (Plug-in) │             │ lit-html │
│ kein DOM   │          │ dünn      │◄────────────│ + D3     │
└────────────┘          └───────────┘  Events     └──────────┘
```

| Schicht | Datei (Konvention) | Aufgabe | Darf nicht |
|---|---|---|---|
| **Model** | `lib/report/<name>.js` | Berechnet aus Records und Profil die Kennzahlen. Gibt einfache Objekte und Arrays zurück. | `document`, `window`, `$`, `translate` benutzen |
| **View** | `lib/report/<name>-view.js` | `render(host, viewModel, ctx)` zeichnet Tabelle, Karten und Charts mit D3 und, als Ziel, lit-html (heute baut `pentagon-view.js` DOM/SVG von Hand). Escaping übernimmt lit-html. | rechnen, Daten holen |
| **Presenter** | `lib/report_plugins/<name>.js` | Verbindet beides: bereitet Daten auf, ruft Model und View auf, reagiert auf Eingaben wie den Chart-Stil. | länger als etwa 60 Zeilen werden |

Regeln:

- **Model ist rein.** Zeitzone, Einheiten und Targets kommen als Parameter oder Funktion herein (wie `profile` und `now` in `pentagon.calculate(prepared, profile, now)`). So lässt sich das Model in Mocha-Tests ohne DOM prüfen. Das Muster gibt es schon in `tests/pentagon-data.test.js` und `tests/hourly-basal-report.test.js`.
- **View bekommt alles Nötige als Argument.** Übersetzung, Zahlenformat und Optionen stehen in einem `ctx`-Objekt, nicht in Globals.
- **Presenter bleibt dünn.** Gibt es nichts zu berechnen (z. B. `calibrations`), darf er das Model weglassen.
- **Neu rendern heißt neu zeichnen.** `render()` muss mehrfach aufrufbar sein, etwa nach Filterwechsel oder Wechsel des Chart-Stils. lit-html merkt sich den Render-Zustand pro Container. Deshalb entweder immer denselben Container verwenden oder, wie heute, einen frischen Container anlegen.

## 3. Plug-in-Vertrag

### 3.1 Schnittstelle

```js
// lib/report_plugins/<name>.js
module.exports = function init (ctx) {
  return {
    name: 'hourlystats',            // eindeutig, wird zur ID (#hourlystats-placeholder)
    label: 'Hourly stats',          // Tab-Beschriftung (wird übersetzt)
    pluginType: 'report',
    order: 60,                      // Position in der Tab-Leiste (optional)
    lazy: false,                    // true = erst beim ersten Öffnen des Tabs rendern (optional)
    html (client) { … },            // liefert das Gerüst (Abschnitt 4)
    report (datastorage, days, options) { … }
  };
};
```

Neu gegenüber heute sind `order` und `lazy`. Beide sind optional, bestehende Plug-ins laufen unverändert weiter.

### 3.2 Automatische Registrierung statt Handpflege

`index.js` lädt alle Dateien im Verzeichnis, außer `index.js` und `utils.js`:

```js
const fs = require('fs');
const path = require('path');
const SKIP = new Set(['index.js', 'utils.js']);

const allPlugins = fs.readdirSync(__dirname)
  .filter(f => f.endsWith('.js') && !SKIP.has(f))
  .map(f => require(path.join(__dirname, f))(ctx))
  .sort((a, b) => (a.order ?? 100) - (b.order ?? 100) || a.label.localeCompare(b.label));
```

Das Projekt wird mit Webpack gebündelt. Dafür gibt es zwei Wege, die Wahl ist eine offene Frage (Abschnitt 8):

- **`require.context('./', false, /\.js$/)`** hält die automatische Registrierung auch im Bundle.
- **Eine explizite Liste** (wie heute) bleibt erhalten. Sie wird um einen Test ergänzt, der prüft, ob jede Datei im Verzeichnis eingetragen ist.

### 3.3 Lazy-Rendering aus dem Plug-in steuern

Der Reportclient prüft die Liste heute mit hartcodierten Namen (`reportclient.js:655-658`). Künftig steht dort:

```js
const skipRender = plugin.lazy && !$('#' + plugin.name).hasClass('selected');
```

Damit muss `reportclient.js` für einen neuen Report nicht mehr angefasst werden.

### 3.4 Checkliste: neuen Report ergänzen

1. `lib/report/<name>.js` anlegen: Model, rein, mit Test in `tests/`.
2. `lib/report/<name>-view.js` anlegen: View mit `render(host, vm, ctx)`.
3. `lib/report_plugins/<name>.js` anlegen: Presenter mit `html()` und `report()` nach der Vorlage in Abschnitt 4.
4. Texte in `lib/language.js` übersetzen.
5. Fertig: kein Eintrag in `index.js`, kein Eingriff in `reportclient.js`, kein neues CSS (wenn die Standard-Bausteine reichen).

## 4. HTML-Struktur mit wenigen CSS-Klassen

### 4.1 Prinzip

- **Semantische Elemente tragen die Struktur**: `section`, `header`, `h2`, `h3`, `figure`, `figcaption`, `table`, `dl`. Gestylt werden sie über den Nachfahren-Selektor `.report …`, nicht über eigene Klassen.
- **Vier Klassen reichen** für den Normalfall:

| Klasse | Element | Zweck |
|---|---|---|
| `report` | `section` (Wurzel eines Reports) | Scope für alle Regeln; setzt Abstände und Schrift |
| `report-grid` | `div` | Responsives Raster aus Karten ohne Media Queries |
| `report-card` | `div` oder `section` | Karte mit Rand, Rundung, Padding |
| `report-scroll` | `div` | Horizontal scrollbarer Rahmen für breite Tabellen und Charts |

- **Varianten per Attribut statt neuer Klassen**: `data-span="full"` lässt eine Karte alle Spalten belegen. Bei Bedarf sind weitere Attribute möglich (`data-tone="low|high|inrange"` für Farben). Das ist Teil der Struktur und bleibt im Markup lesbar.
- **Keine IDs für Layout.** IDs dienen nur als Anker für den Presenter (`#<name>-chart`), nie als CSS-Selektor.
- Die bestehende Klasse `report-bordered-table` entfällt: `.report table` bekommt den Rahmen direkt.

### 4.2 Gerüst für einen Report

```html
<section class="report" data-report="hourlystats">
  <header>
    <h2>Hourly stats</h2>
    <p>Optionaler Erklärtext oder Filterhinweis</p>
  </header>

  <div class="report-grid">
    <!-- schmale Karten: Kennzahlen, ordnen sich selbst an -->
    <div class="report-card">
      <h3>Average</h3>
      <p class="…">123 mg/dL</p>
    </div>
    <div class="report-card">
      <h3>Readings</h3>
      <p>8 640</p>
    </div>

    <!-- breite Karte: Chart -->
    <figure class="report-card" data-span="full">
      <figcaption>Per-hour box plot</figcaption>
      <div class="report-scroll"><div id="hourlystats-chart"></div></div>
    </figure>

    <!-- breite Karte: Tabelle -->
    <div class="report-card" data-span="full">
      <h3>Table</h3>
      <div class="report-scroll">
        <table id="hourlystats-table">…</table>
      </div>
    </div>
  </div>
</section>
```

Mit `html()` des Presenters als Vorlage (lit-html; das wäre neu, heute liefert `html()` einen String):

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

### 4.3 CSS: etwa 30 Zeilen für alle Reports

```css
/* Wurzel: Scope, Abstände, Farben aus den bestehenden Variablen */
.report { --gap: 16px; --pad: 14px; --min-card: 320px; color: var(--text-body); }
.report > header { margin-bottom: var(--gap); }
.report :is(h2, h3) { margin: 0 0 .5em; }

/* Raster: so viele Spalten wie passen, keine Media Queries nötig */
.report-grid {
  display: grid;
  gap: var(--gap);
  grid-template-columns: repeat(auto-fit, minmax(min(var(--min-card), 100%), 1fr));
}
.report-grid > [data-span="full"] { grid-column: 1 / -1; }

/* Karte */
.report-card {
  box-sizing: border-box; min-width: 0; margin: 0; padding: var(--pad);
  border: 1px solid var(--border-card); border-radius: 12px;
  background: var(--bg-surface); box-shadow: 0 1px 3px var(--shadow-wtw-card);
}

/* Breite Inhalte scrollen in der Karte, nicht die Seite */
.report-scroll { max-width: 100%; overflow-x: auto; }
.report-scroll > table { min-width: 720px; }

/* Tabellen */
.report table { border-collapse: collapse; width: 100%; }
.report :is(th, td) { border: 1px solid var(--border-report-bordered-table); padding: 4px 8px; }
.report tr:nth-child(even) > td { background: var(--bg-row-alt); }

/* Das Wenige an kleinen Bildschirmen */
@media (max-width: 600px) { .report { --pad: 8px; --gap: 8px; } }
@media print { .report-scroll { overflow: visible; } .report-scroll > table { min-width: 0; } }
```

Warum das für Telefone reicht:

- **`auto-fit` + `minmax`** legt Karten bei Platz nebeneinander und stapelt sie auf schmalen Bildschirmen. `min(var(--min-card), 100%)` verhindert Überlauf unter 320 px.
- **`min-width: 0`** an der Karte lässt Grid-Kinder schrumpfen; sonst weitet ein breiter Chart die Spalte.
- **`.report-scroll`** fängt Tabellen und Charts ab, die nicht schrumpfen können.
- **Charts** nutzen `viewBox` und `width: 100%` (D3-SVG), damit sie ohne JS-Messung mitwachsen.
- **Dark Mode und Print** bleiben in den bestehenden Dateien `report-dark.css` und `report-colors.css`, weil dort nur Variablen wechseln.

### 4.4 Eine Datei für Report-Layout

Die Regeln aus 4.3 gehören in eine neue Datei `static/css/report-layout.css` (Variablen weiter aus `report-colors.css`). Pro Report bleibt nur CSS übrig, wenn es etwas Besonderes zeichnet (z. B. Farben der Box-Plot-Bereiche).

## 5. Migrationsplan

Die Umstellung geschieht in kleinen, einzeln prüfbaren Schritten, damit die Reports die ganze Zeit funktionieren.

| Schritt | Inhalt | Risiko |
|---|---|---|
| 1 | `report-layout.css` anlegen, `.report`, `.report-grid`, `.report-card` und `.report-scroll` dort definieren. Alte Regeln am Ende von `report.css` entfernen, sobald sie ersetzt sind. | gering |
| 2 | Plug-in-Vertrag erweitern (`order`, `lazy`) und die hartcodierte Namensliste in `reportclient.js` ersetzen. | gering |
| 3 | `hourlystats` auf die Struktur 4.2 umstellen (dient als Referenz-Report; für die Trennung von Model und View ist das Pentagon das Vorbild). | gering |
| 4 | Einfache Reports nacheinander auf Model, View und Presenter umbauen: `dailystats`, `percentile`, `success`, `glucosedistribution`, `calibrations`. | mittel |
| 5 | Große Reports zuletzt: `treatments`, `profiles`, `agp`, `daytoday`, `weektoweek`, `loopalyzer`. Dabei die ID-Selektoren aus `report.css` abbauen. | hoch |
| 6 | Automatische Registrierung in `index.js` (Abschnitt 3.2) und Test, der alle Plug-in-Dateien prüft. | gering |

Pro Schritt gilt: vorhandene Tests (`tests/*report*.test.js`, `tests/modern-reports.test.js`) laufen grün, und für jedes neue Model gibt es einen eigenen Test.

## 6. Tests

- **Model**: reine Mocha-Tests ohne DOM, mit festen Records. Beispiel: `calculate(prepared, profile, now)` aus `pentagon.js` (`tests/pentagon-data.test.js`).
- **View**: Test mit jsdom, der `render()` in einen Container laufen lässt und das Markup prüft (Anzahl Zeilen, Escaping, `data-span`).
- **Plug-in-Vertrag**: ein Test über alle Plug-ins, der prüft, dass `name` eindeutig ist, `label` existiert und `html()` ein Element mit `.report[data-report="<name>"]` liefert.
- **Layout**: Playwright-Screenshots bei 360, 768 und 1280 px Breite (`test-results/` ist schon vorhanden). Geprüft wird auf horizontales Scrollen der Seite (`document.scrollingElement.scrollWidth <= innerWidth`).

## 7. Nicht-Ziele

- Kein neues Framework: D3 bleibt. lit-html ist noch keine Abhängigkeit; als kleine Template-Bibliothek wäre es die einzige Ergänzung (siehe Zeile View in Abschnitt 2).
- Der Reportclient wird nicht umgeschrieben, nur um die Plug-in-Hooks ergänzt. Das Aufteilen der 1000 Zeilen ist ein eigenes Vorhaben.
- Keine Änderung der Reportinhalte oder Berechnungen.

## 8. Offene Fragen

1. **Registrierung**: automatisch über `require.context` (kein Eintrag nötig) oder weiter mit expliziter Liste plus Test? Die Liste ist einfacher zu verstehen und Webpack-sicher. `require.context` ist bequemer.
2. **Lazy-Reports**: reicht ein Flag `lazy: true`, oder soll das Framework selbst entscheiden (z. B. nach Datenmenge)?
3. **Attribute oder Klassen für Varianten**: `data-span="full"` ist lesbar, aber ungewohnt im Projekt. Die Alternative wäre `report-card--wide`.
4. **Externe Plug-ins**: Sollen Reports auch von außerhalb des Repos geladen werden können (z. B. über eine Umgebungsvariable mit Verzeichnis)? Das würde Sicherheitsfragen aufwerfen und wird in diesem Konzept nicht behandelt.

## 9. Langfristige Option: Framework-Insel

Dieser Abschnitt beschreibt, wie man die Reports auf der grünen Wiese mit einem Komponenten-Framework umsetzen würde. Er ist eine Einschätzung und nicht am Code erprobt. Er dient als Zielrichtung, damit die Entscheidungen aus den Abschnitten 2 bis 5 einen späteren Wechsel nicht verbauen.

### 9.1 MVP-Mapping auf ein Framework

Ein Komponenten-Framework bringt die Trennung der Schichten schon mit. Das klassische MVP wird dabei zu einem MVVM mit unidirektionalem Datenfluss.

| MVP | Mit Framework |
|---|---|
| **Model** | Reine TypeScript-Funktionen `calculate(records, ctx) → Result`. Unverändert gegenüber heute, ohne DOM testbar. |
| **View** | Eine Komponente, die nur Props rendert (deklarativ). Kein manuelles `render()` und kein Container-Trick wie bei lit-html. |
| **Presenter** | Entfällt als eigene Klasse. Ein Composable, Hook oder Store holt Daten, ruft das Model auf und liefert reaktiven Zustand. |

Der Presenter macht heute die meiste Handarbeit: Container leeren, neu rendern, Chart-Stil binden. Das übernimmt dann die Reaktivität des Frameworks.

### 9.2 Wahl des Frameworks

| Framework | Einschätzung |
|---|---|
| **Svelte 5** | Erste Wahl: kleines Bundle (wichtig für Telefone und schwache Hosting-Hardware), wenig Boilerplate, Runes (`$state`, `$derived`) passen zu „Ergebnis hängt von Filtern ab", Scoped CSS ist eingebaut. |
| **Vue 3** | Gute Alternative, wenn das Team es kennt: größeres Ökosystem, ähnliche Konzepte (`computed`, Composables). |
| **React** | Möglich, aber hier schwerer: mehr Laufzeit und Boilerplate, die Stärke (Ökosystem) wird kaum gebraucht. |
| **Lit** | Sanfter Übergang von lit-html (Web Components), aber ohne eingebautes State-Management. |

### 9.3 Struktur

```
src/reports/
  hourly-stats/
    model.ts            ← pure Funktionen + Typen
    model.test.ts       ← Vitest, ohne DOM
    HourlyStats.svelte  ← View, nimmt Props, sonst nichts
    index.ts            ← Manifest: { id, label, order, component }
  shared/
    ReportCard.svelte, ReportGrid.svelte, ReportTable.svelte
    BoxPlot.svelte, Histogram.svelte …
  registry.ts           ← import.meta.glob('./*/index.ts')
```

- **Plug-in = Ordner mit Manifest.** Vite sammelt per `import.meta.glob` alle Reports automatisch. Code-Splitting kommt dabei mit, und `lazy` ist ein dynamischer Import beim ersten Öffnen des Tabs. Das beantwortet die offenen Fragen 1 und 2 aus Abschnitt 8.
- **Typen:** TypeScript für Record, Profil und Plug-in-Manifest. Der Compiler prüft dann den Plug-in-Vertrag, den heute ein Test absichert.

### 9.4 Daten, Layout, Charts

- **Datenfluss:** Ein zentraler Store hält Filter (Zeitraum, Optionen) und geladene Records. Jeder Report berechnet `result = $derived(calculate(records, filters))`, die Neuberechnung nach Filterwechsel ergibt sich von selbst. Schwere Berechnungen (AGP, Perzentile über Monate) laufen in einem **Web Worker**.
- **Responsive:** **Container Queries** statt Viewport-Media-Queries. Eine Karte reagiert auf ihre eigene Breite. `ReportCard` und `ReportGrid` sind Komponenten mit eingebautem CSS, Reports schreiben kaum noch eigenes CSS und brauchen keine Klassen mehr.
- **Charts:** D3 nur für Skalen und Berechnungen (`d3-scale`, `d3-array`, `d3-shape`). Das SVG rendert die Komponente. Damit streiten D3 und Framework nicht um das DOM. Für Standardfälle genügt auch Observable Plot.

### 9.5 Tests

- Model: Vitest, rein.
- Komponenten: Vitest mit Testing Library.
- Visuell und responsiv: Storybook oder Playwright-Screenshots bei 360, 768 und 1280 px.

### 9.6 Einschränkung und Weg dorthin

Für Nightscout ist die grüne Wiese hypothetisch. Es gibt Server-gerenderte EJS-Seiten, jQuery-Altlasten, Plug-ins anderer Autoren und ein Webpack-Bundle. Ein Framework lohnt sich dort höchstens als **Insel** (nur die Reports), nicht als Komplettumbau.

Was heute schon hilft, ohne Framework:

1. **Model rein halten** (Abschnitt 2): Modelle und ihre Tests überleben einen Wechsel der View-Schicht unverändert.
2. **View hinter `render(host, viewModel, ctx)` kapseln:** Presenter und Framework kennen sich nur über diese Schnittstelle, die View ist austauschbar.
3. **Layout über Komponenten-Bausteine denken** (`report`, `report-grid`, `report-card`, `report-scroll` aus Abschnitt 4). Sie lassen sich später 1:1 zu Komponenten machen.
4. **Plug-in-Manifest** (`name`, `label`, `order`, `lazy`) bleibt gleich. Aus `html()` und `report()` wird dann eine Komponente.

Die Migration könnte danach Report für Report laufen. Die Insel wird in `#<name>-placeholder` eingehängt, alte und neue Reports leben nebeneinander.
