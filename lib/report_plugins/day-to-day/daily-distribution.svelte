<script>
  /**
   * Insulin-distribution and recorded-carbs cards for one day-to-day chart.
   * The presenter (lib/report_plugins/daytoday.js) computes the per-day basal /
   * bolus doses and nutrition totals and passes them here as plain data. This
   * component replaces the previous jQuery/D3 `daily-distribution.js` renderer
   * while keeping the same `daily-*` classes and DOM so existing rules apply.
   */
  let {
    values = {}
    , translate = (value) => value
    , fixed = (value) => value
  } = $props();

  // All derived values are reactive: recomputed via $derived whenever the
  // `values` prop changes (see svelte.dev/e/state_referenced_locally).
  const basal = $derived(values.basal);
  const bolus = $derived(values.bolus);
  const total = $derived(basal + bolus);
  const validInsulin = $derived(Number.isFinite(basal) && basal >= 0 && Number.isFinite(bolus) && bolus >= 0 && Number.isFinite(total));
  const hasInsulin = $derived(validInsulin && total > 0);
  const basalPct = $derived(hasInsulin ? Math.round(basal / total * 1000) / 10 : 0);
  const bolusPct = $derived(hasInsulin ? Math.round((100 - basalPct) * 10) / 10 : 0);
  const totalText = $derived(validInsulin ? fixed(total, 1) : '—');

  const slices = $derived([
    {label: translate('Basal'), amount: basal, pct: basalPct, color: '#347de1'}
    , {label: translate('Bolus'), amount: bolus, pct: bolusPct, color: '#925bd7'}
  ]);
  const nonzero = $derived(hasInsulin ? slices.filter(slice => slice.amount > 0) : []);

  const grams = (value) => Number.isInteger(value) ? fixed(value, 0) : fixed(value, 1);
  const carbs = $derived(values.carbs);
  const maximum = $derived(values.maxCarbs);
  const validCarbs = $derived(Number.isFinite(carbs) && carbs >= 0);
  const hasMacros = $derived(Number.isFinite(values.protein) && Number.isFinite(values.fat));
  const hasComparison = $derived(validCarbs && Number.isFinite(maximum) && maximum > 0 && maximum >= carbs);
  const showAdjustments = $derived(values.positiveTemps > 0 || values.negativeTemps < 0);

  // Donut geometry (ports the D3 ring drawn by the old renderer).
  const CX = 80, CY = 80, INNER = 49, OUTER = 65, PAD = 0.035;
  function arcPath (startFraction, endFraction) {
    const start = (startFraction + 0.25) * Math.PI * 2;
    const end = (endFraction + 0.25) * Math.PI * 2;
    const x = (r, a) => (CX + r * Math.cos(a)).toFixed(2);
    const y = (r, a) => (CY + r * Math.sin(a)).toFixed(2);
    const large = end - start > Math.PI ? 1 : 0;
    return 'M' + x(OUTER, start) + ',' + y(OUTER, start) +
      'A' + OUTER + ',' + OUTER + ' 0 ' + large + ' 1 ' + x(OUTER, end) + ',' + y(OUTER, end) +
      'L' + x(INNER, end) + ',' + y(INNER, end) +
      'A' + INNER + ',' + INNER + ' 0 ' + large + ' 0 ' + x(INNER, start) + ',' + y(INNER, start) + 'Z';
  }

  // Fractional spans with the small gap d3's padAngle produced for two slices.
  const arcs = $derived.by(() => {
    if (nonzero.length === 0) return [];
    const spans = [basalPct / 100, bolusPct / 100].filter(p => p > 0);
    const gap = nonzero.length > 1 ? PAD / (Math.PI * 2) : 0;
    const totalSpan = spans.reduce((s, p) => s + p, 0);
    const padding = (1 - totalSpan) / 2;
    let cursor = padding;
    return spans.map((span, i) => {
      const start = cursor + gap;
      cursor += span;
      const end = cursor - gap;
      return {d: arcPath(start, end), slice: nonzero[i]};
    });
  });
</script>

<div class="daily-distribution" data-testid="day-distribution" aria-label={translate('Daily insulin and carbohydrate summary')}>
  <section class="report-card daily-insulin-card">
    <h3>{translate('Insulin distribution')}</h3>
    <p class="daily-summary-caption">{translate('Basal and bolus share of daily total')}</p>
    <div class="daily-insulin-body">
      <svg class="daily-insulin-ring" viewBox="0 0 160 160" role="img"
           aria-label={translate('Total daily insulin:') + ' ' + totalText + ' U' + (hasInsulin ? '. ' + slices.map(s => s.label + ': ' + fixed(s.amount, 1) + ' U (' + fixed(s.pct, 1) + '%)').join('. ') : '')}>
        <circle cx="80" cy="80" r="57" fill="none" stroke="#edf1f6" stroke-width="16"/>
        {#each arcs as arc (arc.slice.label)}
          <path d={arc.d} fill={arc.slice.color}>
            <title>{arc.slice.label}: {fixed(arc.slice.amount, 1)} U · {fixed(arc.slice.pct, 1)}%</title>
          </path>
        {/each}
        <text x="80" y="78" class="daily-insulin-total" text-anchor="middle">{totalText}</text>
        <text x="80" y="98" class="daily-insulin-unit" text-anchor="middle">{translate('U total')}</text>
      </svg>
      {#if hasInsulin}
        <div class="daily-insulin-legend">
          {#each slices as slice (slice.label)}
            <div class="daily-insulin-key">
              <span class="daily-summary-swatch" aria-hidden="true" style="background-color:{slice.color}"></span>
              <span class="daily-insulin-name">{slice.label}<small>{fixed(slice.pct, 1)}%</small></span>
              <strong>{fixed(slice.amount, 1)} U</strong>
            </div>
          {/each}
        </div>
      {:else}
        <p class="daily-summary-caption">{translate(validInsulin ? 'No insulin recorded' : 'Insulin breakdown unavailable')}</p>
      {/if}
    </div>
    {#if showAdjustments}
      <details class="daily-basal-adjustments">
        <summary>{translate('Basal adjustments')}</summary>
        <dl>
          <dt>{translate('Base basal insulin:')}</dt><dd>{Number.isFinite(values.baseBasal) ? fixed(values.baseBasal, 1) + ' U' : '—'}</dd>
          <dt>{translate('Positive temp basal insulin:')}</dt><dd>{Number.isFinite(values.positiveTemps) ? fixed(values.positiveTemps, 1) + ' U' : '—'}</dd>
          <dt>{translate('Negative temp basal insulin:')}</dt><dd>{Number.isFinite(values.negativeTemps) ? fixed(values.negativeTemps, 1) + ' U' : '—'}</dd>
        </dl>
      </details>
    {/if}
  </section>

  <section class="report-card daily-carbs-card">
    <h3>{translate('Recorded carbs')}</h3>
    <div class="daily-carbs-total">{validCarbs ? grams(carbs) : '—'}<span> g</span></div>
    <p class="daily-summary-caption">{translate(validCarbs && carbs === 0 ? 'No carbs recorded' : 'Daily carbohydrate total')}</p>
    {#if hasMacros || hasComparison}
      <details class="daily-nutrition-details">
        <summary>{translate('Details')}</summary>
        {#if hasMacros}
          <p class="daily-macro-totals">{translate('Total protein')}: {grams(values.protein)} g · {translate('Total fat')}: {grams(values.fat)} g</p>
        {/if}
        {#if hasComparison}
          <div class="daily-carbs-track" aria-hidden="true"><span style="width:{(carbs / maximum * 100)}%"></span></div>
          <p class="daily-carbs-comparison">{translate('Highest selected day')}: {grams(maximum)} g</p>
        {/if}
      </details>
    {/if}
  </section>
</div>

<style>
  /* Insulin-distribution and recorded-carbs cards (was static/css/report.css). */
  :global(#daytodaycharts .daily-distribution) { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; min-width: 280px; padding-top: 14px; }
  :global(#daytodaycharts .daily-distribution > .report-card) { --report-card-pad: 16px; margin: 0; color: var(--text-body); }
  :global(#daytodaycharts .daily-summary-caption) { margin: 0; color: var(--text-daily-summary-caption); font-size: 11px; line-height: 1.5; }
  :global(#daytodaycharts .daily-insulin-body) { display: grid; grid-template-columns: 128px minmax(0,1fr); align-items: center; gap: 12px; margin-top: 12px; }
  :global(#daytodaycharts .daily-insulin-ring) { display: block; width: 128px; height: 128px; }
  :global(#daytodaycharts .daily-insulin-total) { fill: var(--fill-daily-insulin-total); font-size: 26px; font-weight: 700; letter-spacing: -1px; }
  :global(#daytodaycharts .daily-insulin-unit) { fill: var(--fill-daily-insulin-unit); font-size: 11px; font-weight: 500; }
  :global(#daytodaycharts .daily-insulin-legend) { display: grid; gap: 14px; }
  :global(#daytodaycharts .daily-insulin-key) { display: grid; grid-template-columns: 9px 1fr auto; align-items: center; gap: 8px; text-align: left; font-size: 12px; }
  :global(#daytodaycharts .daily-summary-swatch) { width: 8px; height: 8px; border-radius: 3px; }
  :global(#daytodaycharts .daily-insulin-name) { color: var(--text-daily-insulin-name); font-weight: 600; }
  :global(#daytodaycharts .daily-insulin-name small) { display: block; margin-top: 2px; color: var(--text-caption); font-size: 11px; font-weight: 400; }
  :global(#daytodaycharts .daily-insulin-key strong) { color: var(--text-body); font-weight: 650; font-variant-numeric: tabular-nums; }
  :global(#daytodaycharts .daily-carbs-total) { margin: 10px 0 2px; color: var(--text-daily-carbs-total); font-size: 29px; font-weight: 700; letter-spacing: -.7px; font-variant-numeric: tabular-nums; }
  :global(#daytodaycharts .daily-carbs-total > span) { color: var(--text-daily-carbs-total-span); font-size: 14px; font-weight: 500; letter-spacing: 0; }
  :global(#daytodaycharts .daily-carbs-track) { height: 6px; margin-top: 15px; overflow: hidden; border-radius: 6px; background: var(--bg-daily-carbs-track); }
  :global(#daytodaycharts .daily-carbs-track > span) { display: block; height: 100%; border-radius: inherit; background: var(--bg-daily-carbs-track-span); }
  :global(#daytodaycharts .daily-carbs-comparison) { margin: 7px 0 0; color: var(--text-caption); font-size: 10px; line-height: 1.5; }
  :global(#daytodaycharts .daily-macro-totals) { margin: 8px 0 0; color: var(--text-caption); font-size: 10px; }
  :global(#daytodaycharts .daily-basal-adjustments) { margin-top: 12px; border-top: 1px solid var(--border-daily-basal-adjustments); padding-top: 10px; font-size: 11px; color: var(--text-daily-basal-adjustments); }
  :global(#daytodaycharts .daily-basal-adjustments summary) { cursor: pointer; }
  :global(#daytodaycharts .daily-basal-adjustments dl) { display: grid; grid-template-columns: 1fr auto; gap: 7px; margin: 10px 0 0; }
  :global(#daytodaycharts .daily-basal-adjustments dd) { margin: 0; font-variant-numeric: tabular-nums; }
</style>
