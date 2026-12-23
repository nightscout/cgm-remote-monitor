<script>
  /**
   * Percentile report view (REPORTS-concept_DE.md, Abschnitt 2/9.4). The
   * presenter computes the percentile series and fills a view-model, which it
   * pushes via setData(). This component renders the whole D3 chart as SVG in
   * the template — D3 supplies only scales and shape generators, the component
   * owns the DOM. The layout adapts to the card width (component-slot, via a
   * ResizeObserver with a clientWidth fallback) instead of viewport media queries.
   */
  import * as d3 from '../d3.mjs';
  import ChartAxes from './chart-axes.svelte';

  let {translate = (value) => value, format = {fixed: (value) => value}} = $props();

  const TOOLTIP_WIDTH = 120;

  // View-model set by the presenter: {series, high, low, isMmol, hasData, yMax}.
  let data = $state(null);

  let hoverIndex = $state(-1);

  let tooltipStyle = $derived.by(() => {
    if (hoverIndex < 0 || !series) return 'display:none;';

    const rect = chartElement ? chartElement.getBoundingClientRect() : null;
    if (!rect || !rect.width) return 'display:none';
    // The tooltip is HTML and positioned absolutely against the chart
    // container; the SVG sits flush inside it, so derive the offset from
    // the geometry rather than the scale ranges.
    const fig = chartElement ? chartElement.parentElement.getBoundingClientRect() : null;
    if (!fig || !fig.width) return 'display:none';

    const hoverX = x(series.p50[hoverIndex].t);

    const offsetLeft = rect.left - fig.left;
    const offsetTop = rect.top - fig.top;
    const xPx = offsetLeft + (hoverX / width) * rect.width;
    const top = offsetTop + 8;

    return (xPx + 8 + TOOLTIP_WIDTH <= fig.width)
            ? `display:block; left:${xPx + 8}px; top:${top}px; right:auto`
            : `display:block; left:auto; right:${fig.width - (xPx - 8)}px; top:${top}px`;
  })

  const tooltipTimeLabel = $derived.by(() => {
    if (hoverIndex < 0 || !series) return '';
    const t = series.p50[hoverIndex].t;
    const hh = Math.floor(t / 60);
    const mm = Math.round(t % 60);
    return (hh < 10 ? '0' + hh : '' + hh) + ':' + (mm < 10 ? '0' + mm : '' + mm);
  });

  export function setData (viewModel) {
    data = viewModel;
    hoverIndex = -1;
  }

  const ready = $derived(!!(data && data.hasData));
  const series = $derived(data ? data.series : null);
  const high = $derived(data ? data.high : 0);
  const low = $derived(data ? data.low : 0);
  const yMax = $derived(data && data.yMax ? data.yMax : 1);
  const isMmol = $derived(data ? data.isMmol : false);

  // Responsive: adapt to the card width, not the viewport.
  let width = $state(720);
  const height = $derived(width * 9 / 16);

  const x = $derived(d3.scaleLinear().domain([0, 1440]).range([0, width]));
  const xTicks = d3.scaleLinear().domain([0, 24]).ticks(24).map(hour => hour * 60);
  function formatMinutes(minutes) {
    const hour = minutes / 60
    return hour % 2 === 0 ? ('0' + hour).slice(-2) + ':00' : undefined
  }

  const y = $derived(d3.scaleLinear().domain([0, yMax]).range([height, 0]));
  const yTicks = $derived(y.ticks(8));
  function formatBG(value) {
    if (value === null || value === undefined || isNaN(value)) { return undefined; }
    return isMmol ? format.fixed(Number(value), 1) : String(Math.round(value));
  }

  const outerAreaD = $derived.by(() => {
    const lo = series.p10, hi = series.p90;
    return d3.area().digits(0)
      .defined((point, i) => lo[i].v !== null && hi[i].v !== null)
      .curve(d3.curveMonotoneX)
      .x((point, i) => x(lo[i].t))
      .y0((point, i) => y(lo[i].v))
      .y1((point, i) => y(hi[i].v))
      (series.p90);
  });

  const innerAreaD = $derived.by(() => {
    const lo = series.p25, hi = series.p75;
    return d3.area().digits(0)
      .defined((point, i) => lo[i].v !== null && hi[i].v !== null)
      .curve(d3.curveMonotoneX)
      .x((point, i) => x(lo[i].t))
      .y0((point, i) => y(lo[i].v))
      .y1((point, i) => y(hi[i].v))
      (series.p75);
  });

  const medianD = $derived.by(() => d3.line().digits(0)
    .defined((point) => point.v !== null)
    .curve(d3.curveMonotoneX)
    .x((point) => x(point.t))
    .y((point) => y(point.v))
    (series.p50));

  // ---- hover tooltip ----
  let chartElement = $state();

  function nearestIndex (minuteOfDay) {
    let best = 0;
    let bestDist = Infinity;
    const arr = series.p50;
    for (let i = 0; i < arr.length; i++) {
      const dist = Math.abs(arr[i].t - minuteOfDay);
      if (dist < bestDist) { bestDist = dist; best = i; }
    }
    return best;
  }

  function onMove (event) {
    if (!ready || !chartElement) return;
    const rect = chartElement.getBoundingClientRect();
    if (!rect.width) return;
    // Scales live in the SVG coordinate space (0..width); the rendered box can
    // be smaller because the axis margin now lives in CSS.
    const minuteOfDay = x.invert((event.clientX - rect.left) * (width / rect.width));
    const i = nearestIndex(minuteOfDay);
    if (series.p50[i].v === null) {
      hoverIndex = -1;
      return;
    }
    hoverIndex = i;
  }

  function onLeave () {
    hoverIndex = -1;
  }
</script>

<section class="report" data-report="percentile">
  <header>
    <h2>{translate('Glucose Percentile report')}</h2>
  </header>
  <div class="report-grid">
    <div class="report-card" data-span="full">
      {#if ready}
      <div class="report-scroll">
        <figure bind:clientWidth={width}>
          <svg id="percentile-chart" {width} {height} viewBox="0 0 {width} {height}" role="img" aria-label={translate('Glucose Percentile report')}
               bind:this={chartElement} onmousemove={onMove} onmouseleave={onLeave}>

            <ChartAxes
                xScale={x} yScale={y}
                {xTicks} {yTicks}
                {width} {height}
                xLabel={formatMinutes} yLabel={formatBG}
            />

            <rect class="percentile-target-band" x={0} y={y(high)} width={width} height={Math.max(0, y(low) - y(high))} />
            <line class="percentile-target-line percentile-target-high" x1={0} x2={width} y1={y(high)} y2={y(high)} />
            <line class="percentile-target-line percentile-target-low" x1={0} x2={width} y1={y(low)} y2={y(low)} />

            <path class="percentile-band-outer" d={outerAreaD}/>
            <path class="percentile-band-inner" d={innerAreaD}/>
            <path class="percentile-median" d={medianD}/>

            <line class="percentile-hover-line" class:is-visible={hoverIndex >= 0}
                  x1={hoverIndex >= 0 ? x(series.p50[hoverIndex].t) : 0}
                  x2={hoverIndex >= 0 ? x(series.p50[hoverIndex].t) : 0}
                  y1={0}
                  y2={height}/>
          </svg>
          <div class="tooltip" class:is-visible={hoverIndex >= 0} style="{tooltipStyle}">
          {#if hoverIndex>= 0}
          <div class="tooltip-header">{tooltipTimeLabel}</div>
          <div class="tooltip-metrics">
            <dl>
              <dt>{translate('Decile')} 90%</dt><dd>{formatBG(series.p90[hoverIndex].v)}</dd>
              <dt>{translate('Quantile')} 75%</dt><dd>{formatBG(series.p75[hoverIndex].v)}</dd>
              <dt>{translate('Median')}</dt><dd>{formatBG(series.p50[hoverIndex].v)}</dd>
              <dt>{translate('Quantile')} 25%</dt><dd>{formatBG(series.p25[hoverIndex].v)}</dd>
              <dt>{translate('Decile')} 10%</dt><dd>{formatBG(series.p10[hoverIndex].v)}</dd>
            </dl>
          </div>
          {/if}
          </div>
        </figure>
      </div>
      {:else}
      <p class="percentile-no-data">{translate('No data available')}</p>
      {/if}
    </div>
  </div>
</section>

<style>
  :is(.percentile-target-band, .percentile-band-outer, .percentile-band-inner) { -webkit-print-color-adjust: exact; print-color-adjust: exact; }

  .percentile-hover-line { opacity: 0; }
  .percentile-hover-line.is-visible { opacity: 1; }

  :is(.percentile-median, .percentile-target-line, .percentile-hover-line) { fill: none; stroke-width: 1; }
  .percentile-median { stroke: var(--stroke-basal); stroke-width: 2.5; }
  .percentile-band-outer { fill: var(--fill-percentile-band-outer); }
  .percentile-band-inner { fill: var(--fill-percentile-band-inner); }

  .percentile-target-line { stroke-dasharray: 4, 3; }
  .percentile-target-low { stroke: var(--stroke-percentile-target-low); }
  .percentile-target-band { fill: var(--fill-target-band); }
  .percentile-target-high { stroke: var(--stroke-percentile-target-high); }

  .percentile-hover-line { stroke: var(--stroke-percentile-hover-line); stroke-dasharray: 3, 3; }
</style>
