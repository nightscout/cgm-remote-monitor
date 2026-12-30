<script>
  /**
   * Shared axes + grid template (REPORTS-concept_DE.md, Abschnitt 2/9.4).
   * This component emits the axis tick marks, axis labels and grid lines that
   * first took shape in percentile-view.svelte, so every report chart gets the
   * same axis + grid outline. It only outputs SVG markup - the visual style
   * stays with the caller via axisClass/gridClass, which the report's global
   * CSS already targets (e.g. .hs-grid/.hs-axis or .percentile-grid/.axis).
   *
   * Props:
   *   xScale/yScale  - D3 scale (or any mapping) for the tick positions
   *   xTicks/yTicks  - tick values in scale-domain units
   *   width/height   - plot size in px (SVG coordinate space)
   *   axisClass/gridClass   - CSS classes for the axis and grid groups
   *   xTickLabel/yLabel  - (value) => label; return ''/null to skip the label
   */
  let {
    xScale,
    yScale,
    xTicks = [],
    yTicks = [],
    width = 0,
    height = 0,
    xTicksLabel = (value) => value,
    yTicksLabel = (value) => value,
    xLabel = undefined,
    yLabel = undefined
  } = $props();

</script>

<!-- Grid: vertical + horizontal lines spanning the whole plot box -->
<g class="report-chart-grid">
  {#each xTicks as tick (tick)}
    {@const x=xScale(tick)}
    <line x1={x} x2={x} y1={0} y2={height} />
  {/each}
</g>
<g class="report-chart-grid">
  {#each yTicks as tick (tick)}
    {@const y=yScale(tick)}
    <line x1={0} x2={width} y1={y} y2={y}/>
  {/each}
</g>

<!-- Axis: tick marks + labels drawn outside the plot (the SVG is overflow: visible) -->
<g class="report-chart-axis">
  <g>
  {#each xTicks as tick (tick)}
    {@const labelValue = xTicksLabel(tick)}
    {@const x=xScale(tick)}
    <line x1={x} x2={x} y1={height} y2={height + (labelValue ? 6 : 4)}/>
    {#if labelValue !== '' && labelValue !== null && labelValue !== undefined}
    <text x={x} y={height + 14} dy=".8em" text-anchor="middle">{labelValue}</text>
    {/if}
  {/each}
  {#if xLabel}
    <text class="axes-label" x={width / 2} y={height + 32} dy=".8em" text-anchor="middle">{xLabel}</text>
  {/if}
  </g>
  <g>
  {#each yTicks as tick (tick)}
    {@const y=yScale(tick)}
    {@const label=yTicksLabel(tick)}
    <line x1={label ? -8 : -4} x2={0} y1={y} y2={y}/>
    <text x={-21} y={y} dy=".32em" text-anchor="end">{label}</text>
  {/each}
  {#if yLabel}
    <text class="axes-label" text-anchor="middle" transform="translate(-55, {height / 2}) rotate(-90)">{yLabel}</text>
  {/if}
  </g>
</g>
