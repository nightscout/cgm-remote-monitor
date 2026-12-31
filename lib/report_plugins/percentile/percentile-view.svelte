<script>
  /**
   * Percentile report view (REPORTS-concept_DE.md, Abschnitt 2/9.4). The
   * presenter computes the percentile series and fills a view-model, which it
   * pushes via setData(). This component renders the card and the shared
   * percentile-chart (bands, median, target range, hover tooltip and legend),
   * which the AGP report reuses as well.
   */
  import PercentileChart from '../shared/percentile-chart.svelte';

  let {translate = (value) => value, format = {fixed: (value) => value}} = $props();

  // View-model set by the presenter: {series, high, low, isMmol, hasData, yMax}.
  let data = $state(null);

  export function setData (viewModel) {
    data = viewModel;
  }

  // Lets the test harness read back the same percentile series that are
  // currently rendered, without depending on D3 __data__.
  export function getSeries () {
    return data ? data.series : null;
  }

  const hasData = $derived(!!(data && data.hasData));
</script>

<section class="report" data-report="percentile">
  <h2>{translate('Glucose Percentile report')}</h2>
  <div class="report-grid">
    <div class="report-card" data-span="full">
      <h3>{translate('Percentile Chart')}</h3>
      {#if hasData && data.series}
        <div class="report-scroll">
          <PercentileChart
              series={data.series}
              low={data.low}
              high={data.high}
              yMax={data.yMax}
              isMmol={data.isMmol}
              {translate}
              {format}
              ariaLabel={translate('Glucose Percentile report')}
          />
        </div>
      {:else}
        <p class="no-data">{translate('No data available')}</p>
      {/if}
    </div>
  </div>
</section>
