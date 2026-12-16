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

  let {translate = (value) => value, format = {fixed: (value) => value}} = $props();

  // View-model set by the presenter: {series, high, low, isMmol, hasData, yMax}.
  let data = $state(null);
  let tooltip = $state(null);   // {left, top, html}
  let hoverIndex = $state(-1);

  export function setData (viewModel) {
    data = viewModel;
    tooltip = null;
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
  let height = $derived(width * 9 / 16);
  const margin = { top: 30, left: 30, bottom: 30, right: 30 };

  const x = $derived(d3.scaleLinear().domain([0, 1440]).range([margin.left, width - margin.right]));
  const xTicks = d3.scaleLinear().domain([0, 24]).ticks(12);

  const y = $derived(d3.scaleLinear().domain([0, yMax]).range([height - margin.bottom, margin.top]));
  const yTicks = $derived(y.ticks(6));

  function fmtVal (value) {
    if (value === null || value === undefined || isNaN(value)) { return ''; }
    return isMmol ? format.fixed(Number(value), 1) : String(Math.round(value));
  }

  function hourLabel (hour) {
    return (hour < 10 ? '0' + hour : '' + hour) + ':00';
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
  let plotEl = $state();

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
    if (!ready || !plotEl) return;
    const rect = plotEl.getBoundingClientRect();
    const minuteOfDay = x.invert(event.clientX - rect.left);
    const i = nearestIndex(minuteOfDay);
    if (series.p50[i].v === null) {
      tooltip = null;
      hoverIndex = -1;
      return;
    }
    const t = series.p50[i].t;
    const hh = Math.floor(t / 60);
    const mm = Math.round(t % 60);
    const hhLabel = (hh < 10 ? '0' + hh : '' + hh) + ':' + (mm < 10 ? '0' + mm : '' + mm);
    const html = '<div class="percentile-tt-h">' + hhLabel + '</div>'
      + '90%: ' + fmtVal(series.p90[i].v) + '<br/>'
      + '75%: ' + fmtVal(series.p75[i].v) + '<br/>'
      + translate('Median') + ': ' + fmtVal(series.p50[i].v) + '<br/>'
      + '25%: ' + fmtVal(series.p25[i].v) + '<br/>'
      + '10%: ' + fmtVal(series.p10[i].v);

    const tooltipWidth = 120;
    let ttLeft = margin.left + x(t) + 12;
    if (ttLeft + tooltipWidth > width) { ttLeft = margin.left + x(t) - tooltipWidth - 12; }
    tooltip = {left: ttLeft, top: margin.top + 8, html: html};
    hoverIndex = i;
  }

  function onLeave () {
    tooltip = null;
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
          <figure bind:clientWidth={width} >
            <svg id="percentile-chart" width={width} height={height} role="img" aria-label={translate('Glucose Percentile report')}>
              <g class="axis">
              {#each xTicks as t}
                {@const bottom=height - margin.top}
                {@const bottomLabel=bottom + margin.bottom / 2}
                <line x1={x(t * 60)} x2={x(t * 60)} y1={bottom} y2={bottom + 6} />
                <text x="{x(t * 60)}" y={bottomLabel} dy=".71em" text-anchor="middle">{hourLabel(t)}</text>
              {/each}
              {#each yTicks as t}
                <line x1={margin.left - 6} x2={margin.left} y1={y(t)} y2={y(t)}/>
                <text x={margin.left - 9} y={y(t)} dy=".32em" text-anchor="end">{fmtVal(t)}</text>
              {/each}
              </g>
              <g class="percentile-grid">
                {#each xTicks as t}
                  <line class="vgrid" x1={x(t * 60)} x2={x(t * 60)} y1={margin.top} y2={height - margin.bottom}/>
                {/each}
              </g>
              <g class="percentile-grid">
                {#each yTicks as t}
                  <line class="hgrid" x1={margin.left} x2={width - margin.right} y1={y(t)} y2={y(t)}/>
                {/each}
              </g>
              <rect class="percentile-target-band" x={margin.left} y={y(high)} width={width - (margin.right + margin.left)} height={Math.max(0, y(low) - y(high))}/>
              <path class="percentile-band-outer" d={outerAreaD}/>
              <path class="percentile-band-inner" d={innerAreaD}/>
              <path class="percentile-median" d={medianD}/>
              <line class="percentile-target-line percentile-target-low" x1={margin.left} x2={width - margin.right} y1={y(low)} y2={y(low)}/>
              <line class="percentile-target-line percentile-target-high" x1={margin.left} x2={width - margin.right} y1={y(high)} y2={y(high)}/>
              <line class="percentile-hover-line" class:is-visible={hoverIndex >= 0}
                    x1={hoverIndex >= 0 ? x(series.p50[hoverIndex].t) : 0}
                    x2={hoverIndex >= 0 ? x(series.p50[hoverIndex].t) : 0}
                    y1={margin.top}
                    y2={height - margin.bottom}/>
            </svg>
            {#if tooltip}
              <div id="percentile-tooltip" class:is-visible={true} style="left:{tooltip.left}px;top:{tooltip.top}px">{@html tooltip.html}</div>
            {/if}
          </figure>
        </div>
      {:else}
        <p class="percentile-no-data">{translate('No data available')}</p>
      {/if}
    </div>
  </div>
</section>

<style>
  :global {
    #percentile-chart { width: 100%; position: relative; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
    #percentile-chart svg { display: block; }
    #percentile-chart svg text { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
    #percentile-chart :is(.percentile-target-band, .percentile-band-outer, .percentile-band-inner) { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    #percentile-tooltip { position: absolute; pointer-events: none; background: var(--bg-percentile-tooltip); color: var(--text-inverse); font-size: 11px; line-height: 1.4; padding: 6px 8px; border-radius: 6px; white-space: nowrap; box-shadow: 0 1px 4px var(--shadow-percentile-tooltip); opacity: 0; transition: opacity 0.08s; z-index: 10; }
    #percentile-tooltip.is-visible { opacity: 1; }
    #percentile-chart .percentile-hover-line { opacity: 0; }
    #percentile-chart .percentile-hover-line.is-visible { opacity: 1; }
    #percentile-chart .percentile-grid line:first-child { stroke: var(--stroke-axis); stroke-width: 1; }
    #percentile-chart .percentile-grid line { stroke: var(--stroke-grid); stroke-width: 1; }
    #percentile-chart :is(.percentile-median, .percentile-target-line, .percentile-hover-line) { fill: none; stroke-width: 1; }
    #percentile-chart .percentile-median { stroke: var(--stroke-basal); stroke-width: 2.5; }
    #percentile-chart .percentile-target-line { stroke-dasharray: 4, 3; }
    #percentile-chart .percentile-target-low { stroke: var(--stroke-percentile-target-low); }
    #percentile-chart .percentile-target-high { stroke: var(--stroke-percentile-target-high); }
    #percentile-chart .percentile-hover-line { stroke: var(--stroke-percentile-hover-line); stroke-dasharray: 3, 3; }
    #percentile-chart .percentile-target-band { fill: var(--fill-target-band); }
    #percentile-chart .percentile-band-outer { fill: var(--fill-percentile-band-outer); }
    #percentile-chart .percentile-band-inner { fill: var(--fill-percentile-band-inner); }
  }
  .percentile-no-data { margin: 0; padding: 24px 0; color: var(--text-body); }
</style>
