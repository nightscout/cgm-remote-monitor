<script>
  import DaytodayChart from './daytoday-chart.svelte';
  import DailyDistribution from './daily-distribution.svelte';

  /**
   * Day-to-day report view. The presenter (lib/report_plugins/daytoday.js)
   * computes a per-day view-model and pushes it here via setData(); this view
   * owns the card grid, the daily chart/sub-chart layout and the optional
   * "Total insulin" summary card. Each day is rendered by DaytodayChart (the
   * D3 drawing) and DailyDistribution (the insulin-distribution cards), so the
   * presenter only composes plain data, not DOM (REPORTS-concept_DE.md, 9.x).
   */
  let {
    translate = (value) => value
    , fixed = (value) => value
  } = $props();

  let days = $state.raw([]);
  let total = $state.raw(null);

  export function setData (data) {
    days = data.days || [];
    total = data.total || null;
  }

  const number = (value, digits, unit) => (Number.isFinite(value) ? fixed(value, digits) + unit : '—');

  // Total-card helpers mirror the previous presenter output.
  function totalItems (t) {
    const items = [
      {label: translate('TDD average') + ':', value: number(t.tddAverage, 1, 'U'), cls: 'daily-total-main'}
      , {label: translate('Total insulin') + ':', value: number(t.tddSum, 1, 'U')}
      , {label: translate('Bolus average') + ':', value: number(t.bolusAveragePercent, 0, '%')}
      , {label: translate('Basal average') + ':', value: number(t.basalAveragePercent, 0, '%')
        , hint: translate('Base basal average:') + ' ' + number(t.baseBasalAveragePercent, 0, '%')}
    ];
    const nutrition = [
      {label: translate('Carbs average') + ':', value: number(t.carbsAverage, 0, 'g')}
      , {label: translate('Protein average') + ':', value: number(t.proteinAverage, 0, 'g')}
      , {label: translate('Fat average') + ':', value: number(t.fatAverage, 0, 'g')}
    ];
    return {items, nutrition,
      showBar: Number.isFinite(t.basalAveragePercent) && Number.isFinite(t.bolusAveragePercent) && t.basalAveragePercent + t.bolusAveragePercent > 0};
  }
</script>

<div id="daytodaycharts">
  {#each days as entry (entry.day)}
    <div class="daily-report-card report-card single-page">
      <div class="daily-chart-main">
        <DaytodayChart day={entry.day} data={entry.chart.data} options={entry.chart.options}
          env={entry.chart.env} premium={entry.chart.premium} label={entry.label}/>
      </div>
      {#if entry.distribution}
        <div class="daily-chart-aside">
          <DailyDistribution values={entry.distribution} {translate} {fixed}/>
        </div>
      {/if}
    </div>
  {/each}

  {#if total}
    {@const t = totalItems(total)}
    <div class="no-print report-card daily-total-card">
      <h3>{translate('Total insulin')}</h3>
      <div class="daily-total-grid">
        {#each t.items as item (item.label)}
          <div class="daily-total-item {item.cls ? item.cls : ''}">
            <span class="report-stat-label">{item.label}</span>
            <span class="report-stat-value">{item.value}</span>
            {#if item.hint}<small class="report-stat-hint">{item.hint}</small>{/if}
          </div>
        {/each}
      </div>
      {#if t.showBar}
        <div class="daily-total-bar" aria-hidden="true">
          <span class="daily-total-bar-basal" style="flex-grow:{total.basalAveragePercent}" title={translate('Basal average') + ': ' + total.basalAveragePercent + '%'}></span>
          <span class="daily-total-bar-bolus" style="flex-grow:{total.bolusAveragePercent}" title={translate('Bolus average') + ': ' + total.bolusAveragePercent + '%'}></span>
        </div>
      {/if}
      <div class="daily-total-nutrition">
        {#each t.nutrition as item (item.label)}
          <div class="daily-total-item">
            <span class="report-stat-label">{item.label}</span>
            <span class="report-stat-value">{item.value}</span>
          </div>
        {/each}
      </div>
    </div>
  {/if}
</div>

<style>
  /* Card grid and side-by-side chart layout (was static/css/report.css). */
  :global(#daytodaycharts .daily-report-card) { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: start; }
  :global(#daytodaycharts .daily-chart-main) { min-width: 0; }
  @media screen {
    :global(#daytodaycharts .daily-chart-main) { overflow-x: auto; container-type: inline-size; }
    :global(#daytodaycharts [id^="daytodaychart-"]:has(> svg:not(.is-modern))) { width: max-content; min-width: 100%; }
    :global(#daytodaycharts .daily-chart-date) { position: sticky; left: 0; width: 100cqw; box-sizing: border-box; margin-bottom: 4px; }
  }
  @media (max-width: 1100px) {
    :global(#daytodaycharts .daily-report-card) { grid-template-columns: minmax(0, 1fr); }
    :global(#daytodaycharts .daily-distribution) { grid-template-columns: repeat(2, minmax(0, 1fr)); min-width: 0; }
  }

  /* Total-insulin summary card (was static/css/report.css). */
  :global(.daily-total-card) { --report-card-pad: 18px; max-width: 900px; margin: 20px 0; }
  :global(.daily-total-grid), :global(.daily-total-nutrition) { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px 20px; }
  :global(.daily-total-item) { display: flex; flex-direction: column; min-width: 0; }
  :global(.daily-total-main .report-stat-value) { font-size: 30px; }
  :global(.daily-total-bar) { display: flex; height: 12px; margin: 16px 0 4px; overflow: hidden; border-radius: 6px; background: var(--color-alpha-27); -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  :global(.daily-total-bar-basal) { background: #347de1; }
  :global(.daily-total-bar-bolus) { background: #925bd7; }
  :global(.daily-total-nutrition) { margin-top: 14px; padding-top: 12px; border-top: 1px solid var(--border-agp-card); }
  :global(.daily-total-nutrition .report-stat-value) { font-size: 18px; }
</style>
