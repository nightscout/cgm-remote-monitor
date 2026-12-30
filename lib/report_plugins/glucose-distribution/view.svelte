<script>
  import DonutChart from '../shared/donut-chart.svelte';

  /**
   * Glucose distribution view (REPORTS-concept_DE.md, Abschnitt 4.2,
   * Migrationsschritt 4). The report is rendered entirely in Svelte: the
   * chart-style/range-mode/hour controls, the summary and distribution tables,
   * the stability tiles, the overview chart (donut or vertical bar) and the
   * glucose pentagon. The presenter only computes data and pushes it here via
   * setData(); the view signals control changes through the onChange callback.
   */
  let {
    translate = (value) => value,
    units = 'mg/dl',
    onChange = () => {}
  } = $props();

  const RANGE_MODES = [
    { value: 'tir', label: 'Time in Range' }
    , { value: 'tight', label: 'Time in Tight Range' }
    , { value: 'tinr', label: 'Time in Normal Range' }
    , { value: 'custom', label: 'Custom (report targets)' }
  ];

  let selectedStyle = $state();
  let rangeMode = $state('tir');
  let enabledHours = $state(Array.from({length: 24}, () => true));

  let empty = $state(false);
  let summary = $state([]);
  let distRows = $state([]);
  let overall = $state(null);
  let stability = $state([]);
  let overviewBands = $state([]);
  let pentagon = $state({allHours: false, available: false});

  export function setData (data) {
    empty = data.empty;
    summary = data.summary || [];
    distRows = data.distRows || [];
    overall = data.overall || null;
    stability = data.stability || [];
    overviewBands = data.overviewBands || [];
    pentagon = data.pentagon || {allHours: false, available: false};
  }

  export function getControlState () {
    return {selectedStyle, rangeMode, enabledHours};
  }

  export function setStyle (value) {
    selectedStyle = value === 'pie' ? 'pie' : 'bar';
  }

  export function setRangeMode (value) {
    rangeMode = value;
  }

  export function setEnabledHours (hours) {
    enabledHours = Array.from({length: 24}, (_, hour) => !!hours[hour]);
  }

  export function toggleHour (hour) {
    enabledHours[hour] = !enabledHours[hour];
    notify();
  }

  function notify () { onChange(); }

  const CENTER = [150, 150];
  const RADIUS = 140;
  const CHORD = 76;
  const OUTLINE = Array(5).fill(CHORD);
  const INLINE = Array(5).fill(CHORD / 2);
  const INNER_LINE = Array(5).fill(CHORD / 4);

  function pentPoint (index, distance) {
    const angle = index * Math.PI * 2 / 5;
    return [CENTER[0] + Math.sin(angle) * distance, CENTER[1] - Math.cos(angle) * distance];
  }

  function pentPolygon (axes) {
    return axes.map((value, index) =>
      pentPoint(index, RADIUS * Math.min(76, value) / 76).map(n => n.toFixed(2)).join(',')).join(' ');
  }

  const pentOutline = $derived(pentPolygon(OUTLINE));
  const pentInline = $derived(pentPolygon(INLINE));
  const pentInnerLine = $derived(pentPolygon(INNER_LINE));
  const pentReference = $derived(pentagon.reference ? pentPolygon(pentagon.reference) : '');
  const pentPatient = $derived(pentagon.axes ? pentPolygon(pentagon.axes) : '');
  const pentAxisEnd = $derived(Array.from({length: 5}, (_, index) => pentPoint(index, RADIUS)));
</script>

<section class="report" data-report="glucose-distribution">
  <header>
    <h2>{translate('Glucose distribution')}</h2>
  </header>
  <div class="gd-wrap">
    {#if empty}
      <div id="glucose-distribution-days">{translate('Result is empty')}</div>
    {:else }
      <div class="report-card">
        <h3>{translate('Time in Ranges')}</h3>
          <div id="glucose-distribution-summary" class="gd-summary">
          {#each summary as metric}
            <div class="report-stat">
              <div class="report-stat-value">{metric.value}<span class="report-stat-unit">{metric.unit}</span></div>
              <div class="report-stat-label">{@html metric.label}</div>
            </div>
          {/each}
        </div>
        <fieldset class="report-chart-style">
          <legend>{translate('Chart style')}</legend>
          <label for="glucose-distribution-chartstyle-bar">
            <input type="radio" id="glucose-distribution-chartstyle-bar" name="glucose-distribution-chartstyle"
                   value="bar" bind:group={selectedStyle} onchange={notify}/> {translate('Bar')}
          </label>
          <label for="glucose-distribution-chartstyle-pie">
            <input type="radio" id="glucose-distribution-chartstyle-pie" name="glucose-distribution-chartstyle"
                   value="pie" bind:group={selectedStyle} onchange={notify}/> {translate('Pie')}
          </label>
        </fieldset>
        <fieldset id="glucose-distribution-rangeselect" class="report-chart-style">
          <legend>{translate('Range metrics')}</legend>
          {#each RANGE_MODES as mode}
            <label>
              <input type="radio" name="glucose-distribution-rangemode" value="{mode.value}" bind:group={rangeMode} onchange={notify} />
              {translate(mode.label)}</label>
          {/each}
        </fieldset>
        <div class="gd-main">
          <div id="glucose-distribution-overviewchart" class="gd-tirchart">
            {#if selectedStyle === 'pie'}
              <DonutChart bands={overviewBands} size={260} label={translate('Glucose distribution')} innerRadius={80} showLabels />
            {:else}
              <div class="gd-vbar">
                {#each overviewBands as band}
                  <div class="gd-vseg" style="flex:{band.flex};background-color:{band.color};color:{band.textColor}" title="{band.title}">
                    {#if band.showLabel}{band.percent}{/if}
                  </div>
                {/each}
              </div>
            {/if}
          </div>
          <div class="report-card gd-card gd-reportcard">
            <div id="glucose-distribution-report">
              <table class="centeraligned report-table">
                <thead>
                <tr>
                  <th>{translate('Range')}</th>
                  <th>{translate('% of Readings')}</th>
                  <th>{translate('# of Readings')}</th>
                  <th>{translate('Average')}</th>
                  <th>{translate('Median')}</th>
                  <th>{translate('Standard Deviation')}</th>
                  <th>{translate('A1c estimation*')}</th>
                </tr>
                </thead>
                <tbody>
                {#each distRows as row}
                  <tr>
                    <td style="background-color:{row.color};color:{row.textColor}"><strong>{row.label}: </strong></td>
                    <td>{row.readingspct}%</td>
                    <td>{row.count}</td>
                    {#if row.available}
                      <td>{row.mean}</td>
                      <td>{row.median}</td>
                      <td>{row.stddev}</td>
                      <td></td>
                    {:else}
                      <td>N/A</td>
                      <td>N/A</td>
                      <td>N/A</td>
                      <td></td>
                    {/if}
                  </tr>
                {/each}
                {#if overall}
                  <tr>
                    <td><strong>{translate('Overall')}: </strong></td>
                    <td></td>
                    <td>{overall.count}</td>
                    <td>{overall.mean}</td>
                    <td>{overall.median}</td>
                    <td>{overall.stddev}</td>
                    <td>{@html overall.a1c}</td>
                  </tr>
                {/if}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>

      <div class="report-card" id="glucose-distribution-stability">
        <div class="report-stat-grid">
          {#each stability as stat}
            <div class="report-stat">
              <div class="report-stat-value">{stat.value}{#if stat.unit}<span class="report-stat-unit">{stat.unit}</span>{/if}</div>
              <div class="report-stat-label">{stat.label}</div>
              {#if stat.hint}<div class="report-stat-hint">{stat.hint}</div>{/if}
            </div>
          {/each}
        </div>
      </div>
    {/if}

    <section id="glucose-distribution-pentagon" class="report-card gd-card gd-pentagon" aria-live="polite">
      <h3>{translate('Comprehensive Glucose Pentagon')}</h3>
      {#if !pentagon.allHours}
        <p class="gd-pentagon-message">{translate('Select all 24 hours to calculate the glucose pentagon.')}</p>
      {:else}
        <p class="report-note">{pentagon.note}</p>
        {#if !pentagon.available}
          <p class="gd-pentagon-message">{pentagon.message}</p>
        {:else}
          <div class="gd-pentagon-body">
            <div class="gd-pentagon-chart">
              {#each pentagon.names as name, index}
                <div class="gd-pentagon-label" dir="auto" data-axis={index}>{name}</div>
              {/each}
              <svg viewBox="0 0 300 280" role="img" aria-labelledby="gd-pentagon-title gd-pentagon-description">
                <title id="gd-pentagon-title">{translate('Comprehensive Glucose Pentagon')}</title>
                <desc id="gd-pentagon-description">{translate('A five-axis comparison with the reference pentagon. Values are listed beside the chart.')}</desc>
                {#if pentagon.axes}
                  <polygon class="gd-pentagon-patient" points={pentPatient} />
                {/if}
                <g class="gd-pentagon-axis" >
                  <polygon points={pentOutline} />
                  <polygon points={pentInline} />
                  <polygon points={pentInnerLine} />
                  {#each pentagon.names as name, index}
                    <line x1={CENTER[0]} y1={CENTER[1]} x2={pentAxisEnd[index][0]} y2={pentAxisEnd[index][1]} />
                  {/each}
                </g>
                {#if pentagon.reference}
                  <polygon class="gd-pentagon-reference" points={pentReference} />
                {/if}
                {#each pentagon.overflow as index}
                  <circle class="gd-pentagon-overflow" cx={pentAxisEnd[index][0]} cy={pentAxisEnd[index][1]} r="5" />
                {/each}
              </svg>
            </div>
            <div class="gd-pentagon-details">
              <p class="gd-pentagon-score" dir="auto">{pentagon.score}</p>
              <dl class="gd-pentagon-values report-stat-grid">
                {#each pentagon.names as name, index}
                  {@const entry = pentagon.values[index]}
                  <div class="report-stat">
                    <dt class="report-stat-label" dir="auto">{name}</dt>
                    <dd class="report-stat-value" dir="ltr">{entry.value}{entry.sep}<span class="report-stat-unit">{entry.unit}</span></dd>
                  </div>
                {/each}
              </dl>
              <p class="report-note">{translate('Dashed green: reference · Solid yellow: selected data · Dots: values beyond chart scale')}</p>
            </div>
          </div>
          <p class="report-note">{translate('Estimated from observed readings using fixed thresholds:')} {pentagon.thresholdText} {pentagon.thresholdUnit}. {translate('Minutes per day and glucose intensities extrapolate observed readings to a 24-hour day.')} {translate('Missing data may bias these estimates and PGR; coverage today excludes future hours.')} {translate('The minimum-data guard does not guarantee a representative result.')} {translate('PGR is a research metric and is not a validated prediction of individual complications.')}</p>
          <p class="report-note"><a href={pentagon.studyUrl} target="_blank" rel="noopener noreferrer">{translate('Glucose Pentagon: original study')}</a></p>
        {/if}
      {/if}
    </section>

    <div class="gd-hours">
      <div>{translate('Filter by hours')}:</div>
      <div class="gd-hours-list">
        {#each enabledHours as checked, hour}
          <label class="gd-hour">
            {hour}
            <input type="checkbox" id="glucose-distribution-{hour}" checked={checked} onchange={() => toggleHour(hour)} />
          </label>
        {/each}
      </div>
    </div>

    <div id="explanation" class="gd-explanation">
      <ol>
        <li>
          * {translate('This is only a rough estimation that can be very inaccurate and does not replace actual blood testing. The formula used is taken from:')}
          Nathan, David M., et al. "Translating the A1C assay into estimated average glucose values." <i>Diabetes
          care</i> 31.8 (2008): 1473-1478.
        </li>
        <li>
          ** {translate('GMI (Glucose Management Indicator) estimates the laboratory A1c from the mean glucose. Time in Range is the percentage of readings between 70-180 mg/dL (3.9-10.0 mmol/L), Time in Tight Range between 70-140 mg/dL (3.9-7.8 mmol/L), and Time in Normal Range between 63-140 mg/dL (3.5-7.8 mmol/L); higher is better. CV (coefficient of variation) reflects glucose variability; 36% or lower is commonly considered stable.')}
        </li>
        <li>
          {translate('GVI (Glycemic Variability Index) and PGS (Patient Glycemic Status) are measures developed by Dexcom, detailed')}
          <a href="https://web.archive.org/web/20160523152519/http://www.healthline.com/diabetesmine/a-new-view-of-glycemic-variability-how-long-is-your-line">{translate('can be found here')}</a>.
        </li>
        <li>
          {translate('Time in fluctuation and Time in rapid fluctuation measure the % of time during the examined period, during which the blood glucose has been changing relatively fast or rapidly. Lower values are better.')}
        </li>
        <li>
          {translate('Mean Total Daily Change is a sum of the absolute value of all glucose excursions for the examined period, divided by the number of days. Lower is better.')}
        </li>
        <li>
          {translate('Mean Hourly Change is a sum of the absolute value of all glucose excursions for the examined period, divided by the number of hours in the period. Lower is better.')}
        </li>
        <li>
          {translate('Out of Range RMS is calculated by squaring the distance out of range for all glucose readings for the examined period, summing them, dividing by the count and taking the square root. This metric is similar to in-range percentage but weights readings far out of range higher. Lower values are better.')}
        </li>
        <li>
          {translate('Revised GMI provides an improvement on the estimate of HbA1c for those with tightly controlled diabetes, details ')}
          <a href="https://web.archive.org/web/20250210181811/https://pmc.ncbi.nlm.nih.gov/articles/PMC11571357/">{translate('can be found here')}</a>
        </li>
      </ol>
    </div>
  </div>
</section>
<style>
  :global {
    /* glucose-distribution report */
    .gd-wrap { color: var(--text-agp-wrap); font-family: -apple-system, BlinkMacSystemFont, "SF Pro Rounded", system-ui, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; }
    .gd-summary { margin: 6px 0 16px 0; }

    .gd-main { display: flex; gap: 18px; align-items: stretch; margin: 8px 0 18px 0; flex-wrap: wrap; }
    #glucose-distribution-overviewchart { flex: 0 0 auto; display: flex; align-items: stretch; }
    .gd-vbar { width: 66px; min-height: 340px; display: flex; flex-direction: column; border-radius: 8px; overflow: hidden; border: 1px solid var(--border-bar); -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .gd-vseg { width: 100%; display: flex; align-items: center; justify-content: center; color: var(--text-inverse); font-weight: bold; font-size: 11px; line-height: 1; overflow: hidden; text-shadow: 0 1px 1px var(--shadow-gd-vseg); -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .gd-reportcard { flex: 1 1 360px; min-width: 300px; }

    .gd-card { margin: 0; }
    #glucose-distribution-report table, #glucose-distribution-stability table { width: 100%; }
    .gd-hours { margin: 18px 0; }
    .gd-explanation { margin-top: 12px; }

    #glucose-distribution-stability .report-stat-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }
    #glucose-distribution-stability { margin: 16px 0 }
    @media (max-width: 700px) { #glucose-distribution-stability .report-stat-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
    @media (max-width: 360px) { #glucose-distribution-stability .report-stat-grid { grid-template-columns: minmax(0, 1fr); } }

    .gd-hours-list { display: flex; flex-wrap: wrap; gap: 4px 10px; margin-top: 6px; }
    .gd-hour { display: inline-flex; align-items: center; gap: 2px; min-width: 2.6em; min-height: 28px; }
    .gd-vseg { flex: 1 1 0; width: auto; }
    #glucose-distribution-report { overflow-x: auto; }
    #glucose-distribution-summary {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(min(150px, 100%), 1fr));
      gap: 4px 20px;
      align-items: start;
    }
    #glucose-distribution-summary .report-stat { min-width: 0; }
    #glucose-distribution-report table { min-width: 520px; }
    @media (max-width: 700px) {
      .gd-card { padding: 10px; }
      .gd-main { gap: 12px; }
      #glucose-distribution-overviewchart { flex: 1 1 100%; }
      .gd-vbar { width: 100%; min-height: 0; height: 48px; flex-direction: row; }
      .gd-vseg { height: 100%; }
      .gd-reportcard { flex: 1 1 100%; min-width: 0; }
      .gd-rangeselect > b { flex: 1 0 100%; }
    }

    /* Glucose pentagon: scalable SVG with text values retained for print and AT. */
    .gd-pentagon { margin: 4px 0 18px; color: var(--text-body); }
    .gd-pentagon-body { display: flex; flex-wrap: wrap; gap: 14px; align-items: center; }
    .gd-pentagon-chart { flex: 1 1 390px; min-width: 0; max-width: 600px; display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; align-items: center; direction: ltr; }
    .gd-pentagon-chart svg { grid-column: 2 / 4; grid-row: 2; display: block; width: 100%; height: auto; }
    .gd-pentagon-details { flex: 1 1 250px; min-width: 0; }
    .gd-pentagon-score { margin: 0 0 12px; font-size: 24px; font-weight: 700; line-height: 1.1; color: var(--text-agp-stat-value); }
    .gd-pentagon-values { margin: 0; }
    .gd-pentagon-values .report-stat { display: flex; flex-direction: column-reverse; justify-content: flex-end; min-width: 0; overflow-wrap: anywhere; }
    .gd-pentagon-values dt, .gd-pentagon-values dd { margin: 0; }
    .gd-pentagon-values dd { font-variant-numeric: tabular-nums; }
    .gd-pentagon-axis { stroke: var(--stroke-gd-pentagon-axis); stroke-width: 1; fill: none; }
    .gd-pentagon-reference { fill: var(--fill-gd-pentagon-reference); fill-opacity: .35; stroke: var(--stroke-gd-pentagon-reference); stroke-width: 2; stroke-dasharray: 5 3; }
    .gd-pentagon-patient { fill: var(--fill-gd-pentagon-patient); fill-opacity: .45; stroke: var(--stroke-gd-pentagon-patient); stroke-width: 2; }
    .gd-pentagon-overflow { fill: var(--fill-gd-pentagon-overflow); }
    .gd-pentagon-label { min-width: 0; color: var(--text-body); font-size: 12px; line-height: 1.4; text-align: center; overflow-wrap: anywhere; }
    .gd-pentagon-label[data-axis="0"] { grid-column: 1 / 5; grid-row: 1; }
    .gd-pentagon-label[data-axis="1"] { grid-column: 4; grid-row: 2; }
    .gd-pentagon-label[data-axis="2"] { grid-column: 3 / 5; grid-row: 3; }
    .gd-pentagon-label[data-axis="3"] { grid-column: 1 / 3; grid-row: 3; }
    .gd-pentagon-label[data-axis="4"] { grid-column: 1; grid-row: 2; }
    .gd-pentagon svg polygon, .gd-pentagon svg circle { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    @media print { .gd-pentagon { break-inside: avoid; } }
  }

</style>

