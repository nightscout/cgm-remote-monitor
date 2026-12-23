<script>
  import weektoweekStore from './weektoweek-store';
  import WeekToWeekChart from './weektoweek-chart.svelte';

  /**
   * Week-to-week report view (REPORTS-concept_DE.md, Abschnitt 4.2 / 9.4).
   * The presenter (lib/report_plugins/weektoweek.js) computes a plain view-model
   * and pushes it here via setData(); this view owns the option panel, the
   * weekday legend and the per-week chart cards. Each week is rendered by
   * WeekToWeekChart (the D3-scaled SVG drawing on chart-axes.svelte), so the
   * presenter only composes data, not DOM.
   */
  let { translate = (value) => value } = $props();

  let view = $state(null); // {weeks, options, env, weekdays, timeFormat}

  // The option panel (scale only; the chart width is responsive like percentile-view) is
  // owned by this view and backed by the shared store.
  let opts = $state({ ...weektoweekStore.snapshot() });
  weektoweekStore.store.subscribe((value) => { opts = value; });
  const setScale = (e) => weektoweekStore.set('scale', e.currentTarget.value);

  export function setData (viewModel) {
    view = viewModel;
  }
</script>

<section class="report" data-report="weektoweek">
  <h2>{translate('Week to week')}</h2>
  <p class="no-print weektoweek-hint">{translate('To see this report, press SHOW while in this view')}</p>

  <details class="daily-display-controls no-print">
    <summary>{translate('Display')}</summary>
    <div class="daily-option-groups">
      <fieldset class="daily-option-group daily-option-appearance">
        <legend>{translate('Appearance')}</legend>
        <label for="wrp_scale">{translate('Scale')}</label>
        <select id="wrp_scale" value={opts.scale} onchange={setScale}>
          <option value="linear">{translate('Linear')}</option>
          <option value="log">{translate('Logarithmic')}</option>
        </select>
      </fieldset>
    </div>
  </details>

  {#if view}
  <div id="weektoweekcharts" class="report-grid">
    <div class="report-card" data-span="full">
      <table class="wtw-legend" role="presentation">
        <tbody>
          <tr>
            {#each view.weekdays.slice(0, 4) as name, i}
              <td><svg class="wtw-legend-swatch" width="16" height="16"><circle class="wtw-day-{i}" cx="8" cy="8" r="7"></circle></svg></td>
              <td>{name}</td>
            {/each}
          </tr>
          <tr>
            {#each view.weekdays.slice(4) as name, i}
              <td><svg class="wtw-legend-swatch" width="16" height="16"><circle class="wtw-day-{i + 4}" cx="8" cy="8" r="7"></circle></svg></td>
              <td>{name}</td>
            {/each}
          </tr>
        </tbody>
      </table>
    </div>

    {#each view.weeks as week (week.key)}
      <div class="wtw-card report-card report-scroll" data-span="full">
        <WeekToWeekChart weekLabel={week.label} sgvData={week.sgvData}
          options={view.options} env={view.env} timeFormat={view.timeFormat}/>
      </div>
    {/each}
  </div>
  {/if}
</section>

<style>
  /* Week-to-week styling that used to live in static/css/report.css. */
  :global(#weektoweekcharts) { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
  :global(#weektoweekcharts svg) { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
  :global(#weektoweekcharts svg text) { fill: var(--fill-axis-text); }
  :global(#weektoweekcharts svg rect), :global(#weektoweekcharts svg circle), :global(#weektoweekcharts svg path) { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  :global(#weektoweekcharts .wtw-card) { container-type: inline-size; }
  :global(#weektoweekcharts .wtw-chart-date) { position: sticky; left: 0; width: 100cqw; box-sizing: border-box; margin-bottom: 4px; }
  @media print { :global(#weektoweekcharts .wtw-chart-date) { position: static; width: auto; } }
  :global(.wtw-legend) { border-collapse: collapse; }
  :global(.wtw-legend td) { padding: 2px 8px 2px 0; white-space: nowrap; }
  :global(.wtw-legend-swatch circle) { r: 7px; }
  /* One colour per weekday, shared by the samples and the legend (0 = Sunday). */
  :global(.wtw-day-0) { --wtw-day: var(--fill-wtw-day-0); fill: var(--wtw-day); }
  :global(.wtw-day-1) { --wtw-day: var(--fill-wtw-day-1); fill: var(--wtw-day); }
  :global(.wtw-day-2) { --wtw-day: var(--fill-wtw-day-2); fill: var(--wtw-day); }
  :global(.wtw-day-3) { --wtw-day: var(--fill-wtw-day-3); fill: var(--wtw-day); }
  :global(.wtw-day-4) { --wtw-day: var(--fill-wtw-day-4); fill: var(--wtw-day); }
  :global(.wtw-day-5) { --wtw-day: var(--fill-wtw-day-5); fill: var(--wtw-day); }
  :global(.wtw-day-6) { --wtw-day: var(--fill-wtw-day-6); fill: var(--wtw-day); }
  :global(#weektoweek-placeholder .daily-option-appearance select) {
    background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='8' viewBox='0 0 12 8'%3E%3Cpath d='M1 1.5l5 5 5-5' fill='none' stroke='%23667' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
    background-repeat: no-repeat; background-position: right 12px center;
  }
</style>
