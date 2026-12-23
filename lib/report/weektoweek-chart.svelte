<script>
  import * as d3 from '../d3.mjs';
  import ChartAxes from './chart-axes.svelte';

  /**
   * One week of the Week-to-week report (REPORTS-concept_DE.md, Abschnitt 9.4).
   * The presenter computes a plain view-model; this component renders the whole
   * chart as SVG in the template — D3 supplies only the scales and ticks, the
   * component owns the DOM. Axes + grid come from chart-axes.svelte, the sample
   * circles are plain SVG marks positioned with the D3 scales. Like
   * percentile-view.svelte, the drawing adapts to the card width (figure
   * bind:clientWidth, via ResizeObserver) instead of a fixed pixel size, so the
   * SVG is responsive and no longer has a #wrp_size control.
   */
  let {
    weekLabel = ''
    , sgvData = []
    , options = {}
    , env = {}
    , timeFormat = 24
  } = $props();

  // Derived (not captured once) so the scales, box and ticks update when the
  // presenter pushes new options (scale) via setData(). report_plugins.consts: SCALE_LINEAR 0, SCALE_LOG 1.
  const client = $derived(env.client);
  const tickValues = $derived(env.tickValues || []);

  const isLog = $derived(options.weekscale === 1);

  // Responsive: adapt to the card (figure) width, not a fixed size. The week's
  // 24h-per-day spans the full width, so keep a wide aspect ratio (height ~40%).
  let width = $state(720);
  const height = $derived(width * 0.4);

  function dateFn (d) { return new Date(d.date); }

  const hasData = $derived(!!(sgvData && sgvData.length));
  const dataRange = $derived(d3.extent(sgvData, dateFn));

  const x = $derived(d3.scaleTime().domain(dataRange).range([0, width]));
  const y = $derived((isLog ? d3.scaleLog() : d3.scaleLinear())
      .domain([client.utils.scaleMgdl(36), client.utils.scaleMgdl(420)])
      .range([height, 0]));

  const xTicks = $derived(d3.scaleTime().domain(dataRange).ticks(24));

  function timeText (i) {
    const t12 = [
      '12am', '', '2am', '', '4am', '', '6am', '', '8am', '', '10am', ''
      , '12pm', '', '2pm', '', '4pm', '', '6pm', '', '8pm', '', '10pm', '', '12am'
    ];
    if (timeFormat === 24) return ('00' + i).slice(-2);
    return t12[i];
  }
  function formatHour (date) {
    return timeText(new Date(date).getHours());
  }
  function formatBG (value) {
    return d3.format('d')(value);
  }
</script>

<div class="wtw-chart-date"><b>{weekLabel}</b></div>
<figure bind:clientWidth={width}>
  <svg class="wtw-chart-svg" {width} {height} viewBox="0 0 {width} {height}" role="img">
    <rect class="daily-chart-background" width="100%" height="100%"/>
    {#if hasData}
      <ChartAxes xScale={x} yScale={y} {xTicks} yTicks={tickValues} {width} {height}
        xLabel={formatHour} yLabel={formatBG}/>
      {@const bandX = x(dataRange[0])}
      {@const bandWidth = Math.max(0, x(dataRange[1]) - x(dataRange[0]))}
      <rect class="wtw-target-band" x={bandX} y={y(options.targetHigh)}
        width={bandWidth}
        height={Math.max(0, y(options.targetLow) - y(options.targetHigh))}/>
      {#each sgvData as sample}
        {@const cx = x(new Date(sample.date))}
        {@const cy = isNaN(sample.sgv) ? y(client.utils.scaleMgdl(450)) : y(sample.sgv)}
        <circle class="wtw-sample wtw-day-{sample.weekday}"
          class:is-raw={sample.raw}
          class:is-mbg={sample.type === 'mbg'}
          {cx} {cy}/>
      {/each}
    {/if}
  </svg>
</figure>

<style>
  /* Week-to-week chart styling that used to live in static/css/report.css.
     The per-weekday colours (.wtw-day-0..6) live in weektoweek-view.svelte so
     the legend stays coloured even before any week chart is drawn. */
  :global(#weektoweekcharts figure) { margin: 0; }
  :global(#weektoweekcharts .wtw-sample) { fill-opacity: 100%; stroke: var(--wtw-day); stroke-width: 1; }
  :global(#weektoweekcharts .wtw-sample.is-mbg) { opacity: 100%; stroke: var(--stroke-sample); stroke-width: 2; r: 4px; }
  :global(#weektoweekcharts .wtw-sample.is-raw) { fill: transparent; stroke: none; }
  :global(#weektoweekcharts .wtw-sample) { r: var(--report-sample-r); }
  :global(#weektoweekcharts .wtw-target-band) { fill: var(--fill-target-band); stroke: none; }
  :global(.wtw-combo-hatch) { fill: none; stroke: var(--stroke-wtw-combo-hatch); stroke-width: 2; }
</style>
