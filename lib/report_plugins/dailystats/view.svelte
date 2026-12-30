<script>
  import DonutChart from '../../report/donut-chart.svelte';
  import TirBar from '../../report/tir-bar.svelte';

  /**
   * Daily Stats view. Renders the stats table and the per-day distribution
   * chart (donut or bar) purely in Svelte. The presenter computes the per-day
   * rows and hands them over via setStats()/setStyle() on the mounted instance
   * (REPORTS-concept_DE.md, Abschnitt 9.4).
   */
  let {translate = (value) => value, chartStyle = ''} = $props();

  let rows = $state([]);
  let selectedStyle = $state('bar');

  const formatOptions = {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "2-digit",
  }

  export function setStats (nextRows) {
    rows = nextRows;
  }

  export function setStyle (nextStyle) {
    selectedStyle = nextStyle === 'pie' ? 'pie' : 'bar';
  }
</script>

<section class="report" data-report="dailystats">
  <header>
    <h2>{translate('Daily stats report')}</h2>
    {@html chartStyle}
  </header>
  <div class="report-grid">
    <div class="report-card" data-span="full">
      <div class="report-scroll" id="dailystats-report">
        <table class="report-table">
          <thead>
            <tr>
              <th></th>
              <th>{translate('Date')}</th>
              <th>{translate('Low')}</th>
              <th>{translate('Normal')}</th>
              <th>{translate('High')}</th>
              <th>{translate('Readings')}</th>
              <th>{translate('Min')}</th>
              <th>{translate('Max')}</th>
              <th>{translate('Average')}</th>
              <th>{translate('StDev')}</th>
              <th>{translate('25%')}</th>
              <th>{translate('Median')}</th>
              <th>{translate('75%')}</th>
              <th>{@html translate('A1c est* %<sub>DCCT</sub>')}</th>
              <th>{@html translate('A1c est* <sub>IFCC</sub>')}</th>
            </tr>
          </thead>
          <tbody>
            {#each rows as row (row.date)}
              <tr>
                {#if row.noData}
                  <td>{row.date.toLocaleString(undefined, formatOptions)}</td>
                  <td colspan="10">{translate('No data available')}</td>
                {:else}
                  <td>
                    {#if selectedStyle === 'pie'}
                      <div class="dailystats-pie">
                        <DonutChart bands={row.bands} size={64} label={translate('Glucose distribution')} innerRadius={0} />
                      </div>
                    {:else}
                      <TirBar bands={row.bands} />
                    {/if}
                  </td>
                  <td>{new Date(row.date).toLocaleString(undefined, formatOptions)}</td>
                  <td>{row.lowPct}%</td>
                  <td>{row.normalPct}%</td>
                  <td>{row.highPct}%</td>
                  <td>{row.readings.toFixed(0)}</td>
                  <td>{row.min.toFixed(1)}</td>
                  <td>{row.max.toFixed(1)}</td>
                  <td>{row.avg.toFixed(1)}</td>
                  <td>{row.stDev.toFixed(1)}</td>
                  <td>{row.q25.toFixed(1)}</td>
                  <td>{row.median.toFixed(1)}</td>
                  <td>{row.q75.toFixed(1)}</td>
                  <td>{row.a1cDCCT.toFixed(1)}%</td>
                  <td>{Math.round(row.a1cIFCC)}</td>
                {/if}
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    </div>
  </div>
</section>

<style>
  .dailystats-pie {
    min-width: 64px;
  }
</style>
