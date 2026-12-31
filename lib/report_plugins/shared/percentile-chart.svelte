<script>
  import * as d3 from '../../d3.mjs';
  import ChartAxes from './chart-axes.svelte';

  /**
   * Shared percentile chart (REPORTS-concept_DE.md, Abschnitt 2/9.4), extracted
   * from the Percentile report view so the AGP report can reuse the exact same
   * chart. Renders the percentile bands (p10-p90, p25-p75), the median line and
   * the consensus target range as SVG; D3 supplies only scales and shape
   * generators, the component owns the DOM. Also handles the hover tooltip and
   * the legend. The layout adapts to the card width (bind:clientWidth).
   *
   * Props:
   *   series   - {p10,p25,p50,p75,p90}, each an array of {t, v} over 0..1440
   *   low/high - y positions of the target range (display units)
   *   yMax     - top of the y scale
   *   isMmol   - format the y labels in mmol
   *   translate/format - i18n + number formatting
   */
  let {
    series = null,
    low = 0,
    high = 0,
    yMax = 1,
    isMmol = false,
    translate = (value) => value,
    format = {fixed: (value) => value},
    ariaLabel = translate('Glucose Percentile report')
  } = $props();

  const TOOLTIP_WIDTH = 120;
  let hoverIndex = $state(-1);
  let chartElement = $state();
  let width = $state(720);
  const height = $derived(width * 9 / 16);

  const ready = $derived(!!(series && series.p50 && series.p50.some(point => point.v !== null)));

  const x = $derived(d3.scaleLinear().domain([0, 1440]).rangeRound([0, width]));
  const xTicks = d3.scaleLinear().domain([0, 24]).ticks(24).map(hour => hour * 60);
  function formatMinutes (minutes) {
    const hour = minutes / 60;
    return hour % 2 === 0 ? ('0' + hour).slice(-2) + ':00' : undefined;
  }

  const y = $derived(d3.scaleLinear().domain([0, yMax]).nice().rangeRound([height, 0]));
  const yTicks = $derived(y.ticks(8));
  function formatBG (value) {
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

  const tooltipStyle = $derived.by(() => {
    if (hoverIndex < 0 || !series) return 'display:none;';
    const rect = chartElement ? chartElement.getBoundingClientRect() : null;
    if (!rect || !rect.width) return 'display:none';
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
  });

  const tooltipTimeLabel = $derived.by(() => {
    if (hoverIndex < 0 || !series) return '';
    const t = series.p50[hoverIndex].t;
    const hh = Math.floor(t / 60);
    const mm = Math.round(t % 60);
    return (hh < 10 ? '0' + hh : '' + hh) + ':' + (mm < 10 ? '0' + mm : '' + mm);
  });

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
    const minuteOfDay = x.invert((event.clientX - rect.left) * (width / rect.width));
    const i = nearestIndex(minuteOfDay);
    if (series.p50[i].v === null) { hoverIndex = -1; return; }
    hoverIndex = i;
  }

  function onLeave () {
    hoverIndex = -1;
  }
</script>

<figure bind:clientWidth={width}>
  <svg id="chart" {width} {height} viewBox="0 0 {width} {height}" role="figure" aria-label={ariaLabel}
       bind:this={chartElement} onmousemove={onMove} onmouseleave={onLeave}>
    {#if Number.isFinite(low) && Number.isFinite(high)}
      <rect class="target-band" x={0} y={y(high)} width={width} height={Math.max(0, y(low) - y(high))} />
      <line class="target-line target-high" x1={0} x2={width} y1={y(high)} y2={y(high)} />
      <line class="target-line target-low" x1={0} x2={width} y1={y(low)} y2={y(low)} />
    {/if}

    <ChartAxes
        xScale={x} yScale={y}
        {xTicks} {yTicks}
        {width} {height}
        xTicksLabel={formatMinutes} yTicksLabel={formatBG}
    />

    <path class="band-outer" d={outerAreaD}/>
    <path class="band-inner" d={innerAreaD}/>
    <path class="median" d={medianD}/>

    <line class="hover-line" class:is-visible={hoverIndex >= 0}
          x1={hoverIndex >= 0 ? x(series.p50[hoverIndex].t) : 0}
          x2={hoverIndex >= 0 ? x(series.p50[hoverIndex].t) : 0}
          y1={0} y2={height}/>
  </svg>
  <div class="tooltip" class:is-visible={hoverIndex >= 0} style="{tooltipStyle}">
    {#if hoverIndex >= 0}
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

<ul class="legend">
  <li class="band-inner">{translate('Quantile') + ' 25% - 75%'}</li>
  <li class="band-outer">{translate('Decile') + ' 10% - 90%'}</li>
  <li class="median">{translate('Median')}</li>
</ul>

<style>
  :is(.target-band, .band-outer, .band-inner) { -webkit-print-color-adjust: exact; print-color-adjust: exact; }

  .hover-line { opacity: 0; }
  .hover-line.is-visible { opacity: 1; }

  :is(.median, .target-line, .hover-line) { fill: none; stroke-width: 1; }
  .median { stroke: var(--stroke-basal); stroke-width: 2.5; }
  .band-outer { fill: var(--fill-percentile-band-outer); }
  .band-inner { fill: var(--fill-percentile-band-inner); }

  .hover-line { stroke: var(--stroke-hover-line); stroke-dasharray: 3, 3; }

  .legend li { display: flex; align-items: center; gap: 6px; }
  .legend li::before {
    content: '';
    width: 8px; height: 8px; border-radius: 50%;
    background: var(--legend-background);
  }

  .legend li.median { --legend-background: var(--stroke-basal); }
  .legend li.band-outer { --legend-background: var(--fill-percentile-band-outer); }
  .legend li.band-inner { --legend-background: var(--fill-percentile-band-inner); }
</style>
