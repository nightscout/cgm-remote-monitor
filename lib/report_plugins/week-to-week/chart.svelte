<script>
  import * as d3 from '../../d3.mjs';
  import ChartAxes from '../../report/chart-axes.svelte';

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
    sgvData = []
    , options = {}
    , env = {}
    , timeFormat = 24
    , weekdays
  } = $props();

  // Derived (not captured once) so the scales, box and ticks update when the
  // presenter pushes new options (scale) via setData(). report_plugins.consts: SCALE_LINEAR 0, SCALE_LOG 1.
  const client = $derived(env.client);

  const isLog = $derived(options.weekscale === 1);

  // Responsive: adapt to the card (figure) width, not a fixed size. The week's
  // 24h-per-day spans the full width, so keep a wide aspect ratio (height ~40%).
  let width = $state(720);
  const height = $derived(width * 9 / 16);

  function dateFn (d) { return new Date(d.date); }

  const hasData = $derived(!!(sgvData && sgvData.length));
  const dataRange = $derived(d3.extent(sgvData, dateFn));

  const xScale = $derived(d3.scaleTime()
      .domain(dataRange)
      .rangeRound([0, width]));
  const xTicks = $derived(xScale.ticks(24));

  const yScale = $derived((isLog ? d3.scaleLog() : d3.scaleLinear())
      .domain([isLog ? client.utils.scaleMgdl(40) : 0, client.utils.scaleMgdl(400)])
      .rangeRound([height, 0]));
  const yTicks = $derived(yScale.ticks(8));

  function formatHour (dateString) {
    let date = new Date(dateString);

    if (date.getHours() % 2 === 0) {
      let options = {hour: '2-digit', minute: timeFormat === 12 ? undefined : '2-digit', hour12: timeFormat === 12};
      let timeString = date.toLocaleTimeString(undefined, options);
      console.log(`options: ${JSON.stringify(options)}, timeString: ${timeString}`);

      return timeString;
    }

    return '';
  }
  function formatBG (value) {
    return d3.format('d')(value);
  }
</script>

<div class="report-scroll" >
  <figure bind:clientWidth={width}>
    <svg class="wtw-chart-svg" {width} {height} viewBox="0 0 {width} {height}" role="figure">
      {#if hasData}
        {@const bandX = xScale(dataRange[0])}
        {@const bandWidth = Math.max(0, xScale(dataRange[1]) - xScale(dataRange[0]))}
        {@const bandHeight = Math.max(0, yScale(options.targetLow) - yScale(options.targetHigh))}

        <rect class="target-band" x={bandX} y={yScale(options.targetHigh)} width={bandWidth} height={bandHeight} />
        <line class="target-line target-high" x1={0} x2={width} y1={yScale(options.targetHigh)} y2={yScale(options.targetHigh)} />
        <line class="target-line target-low" x1={0} x2={width} y1={yScale(options.targetLow)} y2={yScale(options.targetLow)} />

        <ChartAxes {xScale} {yScale} {xTicks} {yTicks} {width} {height}
                   xTicksLabel={formatHour} yTicksLabel={formatBG}
                   xLabel={client.translate('Time')}
                   yLabel={client.translate('Blood Glucose') + ' / ' + client.settings.units}
        />
        {#each sgvData as sample}
          {@const cx = xScale(new Date(sample.date))}
          {@const cy = isNaN(sample.sgv) ? yScale(client.utils.scaleMgdl(450)) : yScale(sample.sgv)}
          <circle class="wtw-sample"
                  class:wtw-day-0={sample.weekday === 0}
                  class:wtw-day-1={sample.weekday === 1}
                  class:wtw-day-2={sample.weekday === 2}
                  class:wtw-day-3={sample.weekday === 3}
                  class:wtw-day-4={sample.weekday === 4}
                  class:wtw-day-5={sample.weekday === 5}
                  class:wtw-day-6={sample.weekday === 6}
                  class:is-raw={sample.raw}
                  class:is-mbg={sample.type === 'mbg'}
                  {cx} {cy} />
        {/each}
      {/if}
    </svg>
  </figure>
</div>
<ul class="legend">
  {#each weekdays as name, i}
  <li
      class:wtw-day-0={i === 0}
      class:wtw-day-1={i === 1}
      class:wtw-day-2={i === 2}
      class:wtw-day-3={i === 3}
      class:wtw-day-4={i === 4}
      class:wtw-day-5={i === 5}
      class:wtw-day-6={i === 6}
  >{name}</li>
  {/each}
</ul>

<style>
  /* Week-to-week chart styling that used to live in static/css/report.css.
     The per-weekday colours (.wtw-day-0..6) live in weektoweek-view.svelte so
     the legend stays coloured even before any week chart is drawn. */
  .wtw-sample { fill-opacity: 100%; stroke: var(--wtw-day); stroke-width: 0; }
  .wtw-sample.is-mbg { opacity: 100%; stroke: var(--stroke-sample); stroke-width: 2; r: 4px; }
  .wtw-sample.is-raw { fill: transparent; stroke: none; }
  .wtw-sample { r: 2px; }

  /* Week-to-week styling that used to live in static/css/report.css. */
  svg rect, svg circle { -webkit-print-color-adjust: exact; print-color-adjust: exact; margin: 0}

  .legend li { display: flex; align-items: center; gap: 6px; }
  .legend li::before {
    content: '';
    width: 8px; height: 8px; border-radius: 50%;
    background: var(--wtw-day);
  }

  .wtw-day-0 { --wtw-day: var(--fill-wtw-day-0); fill: var(--wtw-day); }
  .wtw-day-1 { --wtw-day: var(--fill-wtw-day-1); fill: var(--wtw-day); }
  .wtw-day-2 { --wtw-day: var(--fill-wtw-day-2); fill: var(--wtw-day); }
  .wtw-day-3 { --wtw-day: var(--fill-wtw-day-3); fill: var(--wtw-day); }
  .wtw-day-4 { --wtw-day: var(--fill-wtw-day-4); fill: var(--wtw-day); }
  .wtw-day-5 { --wtw-day: var(--fill-wtw-day-5); fill: var(--wtw-day); }
  .wtw-day-6 { --wtw-day: var(--fill-wtw-day-6); fill: var(--wtw-day); }
</style>
