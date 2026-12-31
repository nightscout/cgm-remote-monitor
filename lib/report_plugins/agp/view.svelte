<script>
  import * as d3 from '../../d3.mjs';
  import PercentileChart from '../shared/percentile-chart.svelte';

  /**
   * Ambulatory Glucose Profile view (REPORTS-concept_DE.md, Abschnitt 9.2/9.4).
   * The presenter computes the statistics, TIR bands, AGP percentile series and
   * daily traces and hands them over via setData(). This component renders the
   * stats cards, the Time-in-Ranges bar, the shared percentile chart (reused
   * from the Percentile report) and the daily sparkline grid. D3 supplies only
   * the daily-grid scales and path generators; the main chart is the shared
   * percentile-chart component.
   */
  let {translate = (value) => value, fixed = (value, digits) => value} = $props();

  let empty = $state(true);
  let stats = $state([]);
  let tirBands = $state([]);
  let caption = $state('');
  let chart = $state(null);
  let daily = $state(null);
  let isMmol = $state(false);

  export function setData (payload) {
    empty = !!payload.empty;
    stats = payload.stats || [];
    tirBands = payload.tir ? payload.tir.bands || [] : [];
    caption = payload.caption || '';
    chart = payload.chart || null;
    daily = payload.daily || null;
    isMmol = !!payload.isMmol;
  }

  // Test harness: expose the computed series/traces the same way
  // hourly-stats exposes getRows(), so assertions don't depend on rendered SVG.
  export function getChart () { return chart; }
  export function getDaily () { return daily; }
  export function getStats () { return stats; }

  // ---- Daily grid geometry (fixed cell size) --------------------------------
  const D_CW = 130;
  const D_CH = 70;
  const D_PAD = 4;
  const D_IW = D_CW - 2 * D_PAD;
  const D_IH = D_CH - 2 * D_PAD;
  const dailyXS = $derived(d3.scaleLinear().domain([0, 1440]).rangeRound([0, D_IW]));
  const dailyYS = $derived(daily ? d3.scaleLinear().domain([0, daily.yMaxDisplay]).rangeRound([D_IH, 0]) : null);

  function dailyLine (points) {
    if (!dailyYS) { return ''; }
    return d3.line().digits(0)
      .defined((d) => d.v !== null)
      .curve(d3.curveMonotoneX)
      .x((d) => dailyXS(d.t))
      .y((d) => dailyYS(d.v))(points);
  }

  // Switch to the Day to day tab and scroll to the chart of exactly this day.
  function showInDayToDay (dayKey) {
    window.$('#daytoday').trigger('click');
    let attempts = 0;
    (function scrollWhenDrawn () {
      const target = document.getElementById('daytodaychart-' + dayKey);
      if (target && target.querySelector('svg')) {
        const card = target.closest('.daily-report-card') || target;
        card.scrollIntoView({behavior: 'smooth', block: 'start'});
      } else if (attempts++ < 50) {
        window.setTimeout(scrollWhenDrawn, 100);
      }
    })();
  }
  function onDailyKey (event, dayKey) {
    if (event.key !== 'Enter' && event.key !== ' ') { return; }
    event.preventDefault();
    showInDayToDay(dayKey);
  }
</script>

<section class="report">
  <h2>{translate('Statistics Summary')}</h2>

  <div class="report-grid">
    <div class="report-card">
      <h3>{translate('Glucose Statistics')}</h3>
      <div class="report-stat-grid" data-testid="agp-stats">
        {#each stats as s}
          <div class="report-stat">
            <div class="report-stat-value">{s.value}{#if s.unit}<span class="report-stat-unit">{s.unit}</span>{/if}</div>
            <div class="report-stat-label">{s.label}</div>
            {#if s.hint}<div class="report-stat-hint">{s.hint}</div>{/if}
          </div>
        {/each}
      </div>
    </div>

    <div class="report-card">
      <h3>{translate('Time in Ranges')}</h3>
      <div class="agp-tir" data-testid="agp-tir">
        {#if tirBands.length}
          <div class="agp-tir-bar">
            {#each tirBands as band}
              <div class="agp-tir-seg agp-band-{band.key}" title="{band.name} {fixed(band.pct, 1)}%" style="flex-grow:{Math.max(band.pct, 0)}"></div>
            {/each}
          </div>
          <div class="agp-tir-legend">
            {#each tirBands as band}
              <div class="agp-tir-row{band.target ? ' agp-target' : ''}">
                <span class="agp-tir-swatch agp-band-{band.key}"></span>
                <span class="agp-tir-name">{band.name}</span>
                <span class="agp-tir-range">{band.range}</span>
                <span class="agp-tir-pct">{fixed(band.pct, 1)}%</span>
                <span class="agp-tir-time">{band.hh}{translate('h')} {band.mm}{translate('min')}/{translate('day')} {translate('avg')}</span>
              </div>
            {/each}
          </div>
        {/if}
      </div>
    </div>

    <div class="report-card" data-span="full">
      <h3>{translate('Ambulatory Glucose Profile (AGP)')}</h3>
      <div class="report-note">{translate('AGP is a summary of glucose values from the report period, with median (50%) and other percentiles shown as if they occurred in a single day.')}</div>
      <div class="report-scroll" data-testid="agp-chart">
        {#if chart}
        <PercentileChart
                series={chart.series}
                low={chart.targetLow}
                high={chart.targetHigh}
                yMax={chart.yMaxDisplay}
                isMmol={isMmol}
                {translate}
                format={{fixed}}
                ariaLabel={translate('Ambulatory Glucose Profile')}
        />
        {/if}
      </div>
    </div>

    <div class="report-card" data-span="full">
      <h3>{translate('Daily Glucose Profiles')}</h3>
      <div class="report-note">{caption}</div>
      <div class="agp-daily-grid" data-testid="agp-daily">
        {#if daily}
          {#each daily.cells as cell, cellIndex (cell.dayKey)}
            <div class="agp-daily-cell" role="button" tabindex="0" title={translate('Day to day')} onclick={() => showInDayToDay(cell.dayKey)} onkeydown={(e) => onDailyKey(e, cell.dayKey)}>
              <h3>{cell.label}</h3>
              <div class="agp-daily-svg">
                <svg width="100%" viewBox="0 0 {D_CW} {D_CH}">
                  <g transform="translate({D_PAD},{D_PAD})">
                    <rect class="percentile-target-band" x="0" y={dailyYS(daily.targetHigh)} width={D_IW} height={Math.max(0, dailyYS(daily.targetLow) - dailyYS(daily.targetHigh))} />
                    {#if cell.points.length}
                      <path class="agp-daily-line" d={dailyLine(cell.points)} />
                    {/if}
                    <!--
                    {#each cell.points as point, pointIndex (pointIndex)}
                      {#if point.v !== null}
                        <circle class="agp-daily-point" cx={dailyXS(point.t)} cy={dailyYS(point.v)} />
                      {/if}
                    {/each}
                    -->
                  </g>
                </svg>
              </div>
            </div>
          {/each}
        {/if}
      </div>
    </div>
  </div>
</section>

<style>
  /* AGP plugin styling, colocated with the view. Shared .report-* layout rules
     and the theme variables (--text-agp-*, --bg-agp-*, ...) live in report.css
     / report-dark.css so light/dark theming keeps working; dark- and
     modern-ui-only overrides stay in those stylesheets too. Svelte scopes rules
     to this component's own elements, so only the selectors that reach into
     the shared percentile-chart child component \(its svg/rect/path\) or
     span it (.agp-wrap *) need :global; everything else targets this view's
     own markup and stays scoped. */
  .agp-tir{display:flex;gap:14px;align-items:stretch;}
  .agp-tir-bar{width:46px;min-width:46px;display:flex;flex-direction:column;border-radius:6px;overflow:hidden;height:300px;border:1px solid var(--border-bar);}
  .agp-tir-seg{width:100%;flex:0 1 0;-webkit-print-color-adjust:exact;print-color-adjust:exact;}
  .agp-tir-legend{display:flex;flex-direction:column;justify-content:space-between;flex:1;}
  .agp-tir-row{display:flex;align-items:baseline;gap:6px;padding:2px 0;}
  .agp-tir-swatch{width:12px;height:12px;border-radius:3px;display:inline-block;flex:0 0 auto;-webkit-print-color-adjust:exact;print-color-adjust:exact;box-shadow:inset 0 0 0 1px var(--shadow-agp-tir-swatch);}
  .agp-tir-name{font-weight:700;font-size:13px;}
  .agp-tir-range{font-size:12px;color:var(--text-classic-muted);}
  .agp-tir-pct{font-weight:700;font-size:14px;margin-left:auto;}
  .agp-tir-time{font-size:11px;color:var(--text-agp-faint);width:100%;margin-left:18px;}
  .agp-tir-row.agp-target .agp-tir-name{color:var(--text-agp-tir-name);}

  .agp-daily-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(150px,100%),1fr));gap:10px;}
  .agp-daily-grid svg{display:block;}
  .agp-daily-grid rect{-webkit-print-color-adjust:exact;print-color-adjust:exact;}


  .agp-tir-seg.agp-band-target{box-shadow:inset 0 0 0 2px var(--shadow-agp-tir-seg-agp-band-target);}
  /* Pale band colours need an outline to reach 3:1 against the page (WCAG 1.4.11). */
  .agp-band-vhigh{background:var(--bg-agp-band-vhigh);}
  .agp-band-high{background:var(--bg-agp-band-high);}
  .agp-band-target{background:var(--bg-agp-band-target);}
  .agp-band-low{background:var(--bg-agp-band-low);}
  .agp-band-vlow{background:var(--bg-agp-band-vlow);}

  .agp-daily-line{fill:none;stroke:var(--stroke-basal);stroke-width:1;}
  .percentile-target-band{fill:var(--fill-target-band);}

  .agp-daily-cell{border:1px solid var(--border-agp-daily-cell);border-radius:8px;padding:4px;text-align:center;cursor:pointer;}
  .agp-daily-cell:hover, .agp-daily-cell:focus-visible{border-color:var(--border-agp-daily-cell-hover,#1f6fc4);outline:none;}
  .agp-daily-cell h3 {font-size:11px;color:var(--text-agp-daily-label);margin-bottom:2px;font-weight:600;}

  @media print {.agp-daily-cell{cursor:auto;}}
</style>
