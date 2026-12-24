<script>
  import WeekToWeekChart from './chart.svelte';

  /**
   * Week-to-week report view (REPORTS-concept_DE.md, Abschnitt 4.2 / 9.4).
   * The presenter (lib/report_plugins/week-to-week.js) computes a plain view-model
   * and pushes it here via setData(); this view owns the weekday legend and the
   * per-week chart cards. The chart scale comes from the main view's general
   * settings, so there is no per-report option panel. Each week is rendered by
   * WeekToWeekChart (the D3-scaled SVG drawing on chart-axes.svelte), so the
   * presenter only composes data, not DOM.
   */
  let { translate = (value) => value } = $props();

  let view = $state(null); // {weeks, options, env, weekdays, timeFormat}

  export function setData (viewModel) {
    view = viewModel;
  }
</script>

<section class="report" data-report="week-to-week">
  <h2>{translate('Week to week')}</h2>

  {#if view}
  <div id="weektoweekcharts" class="report-grid">
    {#each view.weeks as week (week.key)}
    <div class="report-card" data-span="full">
      <h3>{week.label}</h3>
      <WeekToWeekChart weekLabel={week.label} sgvData={week.sgvData} options={view.options} env={view.env} timeFormat={view.timeFormat} weekdays={view.weekdays} />
    </div>
    {/each}
  </div>
  {/if}
</section>
