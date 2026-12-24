<script>
  /**
   * Static HTML scaffold for "Calibrations" (REPORTS-concept_DE.md, Abschnitt 4.2,
   * Migrationsschritt 4). The presenter (`lib/report_plugins/calibrations.js`)
   * still fills #calibrations-list, #calibrations-chart and #calibrations-status;
   * this component only owns the responsive markup.
   */
  let {translate = (value) => value} = $props();
</script>

<section class="report" data-report="calibrations">
  <header>
    <h2>{translate('Calibrations')}</h2>
  </header>
  <p class="calibrations-help">{translate('Compare meter glucose with uploaded raw sensor signals and calibration curves. Colours link rows to the chart.')}</p>
  <p class="calibrations-help">{translate('The latest three meter readings are selected automatically. Use Show in chart to compare other readings. Selections only change this display.')}</p>
  <div class="report-grid">
    <div class="report-card" data-span="full">
      <div class="calibrations-layout">
        <div id="calibrations-list"></div>
        <div id="calibrations-chart-panel">
          <div id="calibrations-chart"></div>
          <p id="calibrations-status" role="status"></p>
        </div>
      </div>
    </div>
  </div>
</section>
