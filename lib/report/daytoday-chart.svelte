<script>
  import drawDayChart from './daytoday-draw';

  /**
   * Daily glucose / treatment chart. The presenter computes a plain view-model
   * and this component renders the header plus the #daytodaychart-{day} host;
   * the (D3) drawing is done by lib/report/daytoday-draw.js into that host,
   * keeping the established chart DOM, tooltip and hover interactions intact
   * (REPORTS-concept_DE.md, Abschnitt 9.6).
   *
   * Styling lives in the <style> block kept :global so the rules continue to
   * reach the D3-generated SVG, and the dense chart stays horizontally
   * scrollable inside its card on narrow screens.
   */
  let {
    day = ''
    , data = null
    , options = {}
    , env = {}
    , premium = false
    , label = ''
  } = $props();

  let host = $state(null);

  // Draw once the host element exists and the presenter has provided data.
  $effect(() => {
    if (!host || !data) return;
    drawDayChart(host, day, data, options, env);
  });
</script>

{#if premium}
  <div class="daily-chart-header">
    <div><h3>{label}</h3></div>
    <span class="daily-trend-pill">{options.translate ? options.translate('Smoothed trend') : 'Smoothed trend'}</span>
  </div>
{:else}
  <div class="daily-chart-date"><b>{label}</b></div>
{/if}
<div id="daytodaychart-{day}" bind:this={host} data-testid="day-chart"></div>

<style>
  :global(#daytodaycharts [id^="daytodaychart-"]) { position: relative; }
  :global(.daily-chart-header) {
    display: flex; align-items: baseline; justify-content: space-between; gap: 10px; flex-wrap: wrap;
    margin-bottom: 6px;
  }
  :global(.daily-chart-header h3) { margin: 0; }
  :global(.daily-trend-pill) { font-size: 11px; color: var(--text-daily-chart-header-pill, var(--text-muted, #888)); }
  :global(.daily-chart-date) { font-size: 13px; font-weight: 600; color: var(--text-body, #222); margin-bottom: 4px; }
</style>
