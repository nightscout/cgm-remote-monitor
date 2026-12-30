<script module>
  let barUid = 0;
</script>

<script>
  /**
   * Horizontal distribution bar drawn as SVG (no D3), the bar-style counterpart
   * to donut-chart.svelte. The measured bands are passed in as props; each
   * segment is coloured by its .report-band-<key> class. The bar keeps the size
   * and rounded look of the classic .tir-bar.
   */
  let {bands = [], width = 140, height = 16, radius = 4} = $props();

  const clipId = 'tirbar-' + (barUid += 1);

  const total = $derived(bands.reduce((sum, band) => sum + band.value, 0));
  const description = $derived(bands.map(b => b.label + ': ' + b.percent + '%').join(', '));
  const segments = $derived.by(() => {
    const segs = [];
    let x = 0;
    for (const band of bands.filter(b => b.value > 0)) {
      const w = total ? (band.value / total) * width : 0;
      segs.push({key: band.key, label: band.label, percent: band.percent, color: band.color, x, w});
      x += w;
    }
    return segs;
  });
</script>

<svg
  class="tir-bar-svg"
  viewBox="0 0 {width} {height}"
  width="{width}"
  height="{height}"
  role="img"
  aria-label="{description}"
>
  <defs>
    <clipPath id="{clipId}">
      <rect width="{width}" height="{height}" rx="{radius}" />
    </clipPath>
  </defs>
  <rect class="tir-bar-bg" width="{width}" height="{height}" rx="{radius}" />
  <g clip-path="url(#{clipId})">
    {#each segments as seg}
      <rect
        x="{seg.x}"
        width="{seg.w}"
        height="{height}"
        class="report-band{seg.key ? ' report-band-' + seg.key : ''}"
        fill="{seg.key ? null : seg.color}"
      >
        <title>{seg.label}: {seg.percent}%</title>
      </rect>
    {/each}
  </g>
</svg>

<style>
  svg { display: block; }
  rect { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  rect.tir-bar-bg { fill: var(--bg-surface); stroke: var(--border-bar); }
  rect.report-band[class*="report-band-"] { fill: var(--band-color); }
</style>
