<script>
  /**
   * Donut/pie chart drawn with plain SVG (no D3), following the approach of
   * datavisualizationwithsvelte.com/basics/donut-chart. The measured bands are
   * passed in as props, so a presenter can feed yearly stats straight into the
   * Svelte view. Bands with a key are coloured by the .report-band-<key> CSS
   * classes; others fall back to their own `color`.
   */
  let {
    bands = [],
    size = 52,
    innerRadius = null,
    label = '',
    showLabels = false
  } = $props();

  const cx = $derived(size / 2);
  const cy = $derived(size / 2);
  const outerRadius = $derived(size / 2 - 2);
  const innerR = $derived(innerRadius === null ? outerRadius * 0.55 : innerRadius);

  const visible = $derived(bands.filter(band => band.value > 0));
  const total = $derived(visible.reduce((sum, band) => sum + band.value, 0));
  const description = $derived(bands.map(b => b.label + ': ' + b.percent + '%').join(', '));

  function point (radius, angle) {
    return {x: cx + radius * Math.cos(angle), y: cy + radius * Math.sin(angle)};
  }

  function slicePath (start, end) {
    const span = end - start;
    if (span >= Math.PI * 2 - 1e-6) {
      return fullRingPath();
    }
    const outerStart = point(outerRadius, start);
    const outerEnd = point(outerRadius, end);
    const innerEnd = point(innerR, end);
    const innerStart = point(innerR, start);
    const large = span > Math.PI ? 1 : 0;
    return [
      'M', outerStart.x, outerStart.y,
      'A', outerRadius, outerRadius, 0, large, 1, outerEnd.x, outerEnd.y,
      'L', innerEnd.x, innerEnd.y,
      'A', innerR, innerR, 0, large, 0, innerStart.x, innerStart.y,
      'Z'
    ].join(' ');
  }

  // A single band spanning the full circle cannot be drawn as one arc; render a full ring instead.
  function fullRingPath () {
    const outer = point(outerRadius, 0);
    const inner = point(innerR, 0);
    return [
      'M', outer.x, outer.y,
      'A', outerRadius, outerRadius, 0, 1, 1, cx - outerRadius, cy,
      'A', outerRadius, outerRadius, 0, 1, 1, outer.x, outer.y,
      'L', inner.x, inner.y,
      'A', innerR, innerR, 0, 1, 0, cx - innerR, cy,
      'A', innerR, innerR, 0, 1, 0, inner.x, inner.y,
      'Z'
    ].join(' ');
  }

  const segments = $derived.by(() => {
    const segs = [];
    let angle = -Math.PI / 2;
    for (const band of visible) {
      const span = total ? (band.value / total) * Math.PI * 2 : 0;
      const end = angle + span;
      segs.push({d: slicePath(angle, end), mid: angle + span / 2, band});
      angle = end;
    }
    return segs;
  });
</script>

<svg
  class="report-distribution-pie"
  viewBox="0 0 {size} {size}"
  width="{size}"
  height="{size}"
  role="img"
  aria-label="{label}{description ? '. ' + description : ''}"
>
  {#each segments as segment}
    <path
      d="{segment.d}"
      class="report-band{segment.band.key ? ' report-band-' + segment.band.key : ''}"
      fill="{segment.band.key ? null : segment.band.color}"
    >
      <title>{segment.band.label}: {segment.band.percent}%</title>
    </path>
  {/each}
  {#if showLabels}
    {#each segments.filter(s => (s.band.share !== undefined ? s.band.share : Number(s.band.percent)) >= 5) as segment}
      {@const midR = (outerRadius + innerR) / 2}
      {@const pos = point(midR, segment.mid)}
      <text x="{pos.x}" y="{pos.y}" text-anchor="middle" dy=".35em">{segment.band.percent}%</text>
    {/each}
  {/if}
</svg>
