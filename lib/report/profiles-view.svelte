<script>
  import StepChart from './profiles-step-chart.svelte';

  /**
   * Profiles view. The presenter (lib/report_plugins/profiles.js) computes the
   * timeline geometry and the per-record profile cards ("stats", "metric",
   * "loop") and pushes them here via setData(); this view owns all rendering
   * and interaction — selecting a record, the step-chart cursor and the shared
   * highlight between a chart band and its range-table row (REPORTS-concept_DE.md,
   * Abschnitt 4.2 / 9.4).
   *
   * Styling lives in this component's <style> block (kept :global so existing
   * .profiles-* classes keep applying to the child step chart and the timeline),
   * preserving the responsive layout (auto-fit card grid, flex-wrap metric
   * bodies, horizontally scrollable timeline).
   */
  let {
    translate = (value) => value
    , fixed = (value) => value
    , rounded = (value) => value
  } = $props();

  let options = $state([]);
  let timeline = $state({W: 0, H: 0, dayTicks: [], records: []});
  let records = $state([]);
  let selectedIdx = $state(0);
  // One highlight slot per metric card, bound from the StepChart so the
  // matching range-table row lights up with the hovered chart band (idx/null).
  let highlights = $state({});
  let timelineEl = $state(null);

  // Timeline geometry constants — they mirror the presenter's buildTimeline().
  const Y = 38;
  const BH = 14;
  const LANE_H = BH + 34;

  const selected = $derived(records[selectedIdx] || null);

  export function setData (data) {
    options = data.options || [];
    timeline = data.timeline || {W: 0, H: 0, dayTicks: [], records: []};
    records = data.records || [];
    selectedIdx = Math.min(selectedIdx, Math.max(records.length - 1, 0));
    highlights = buildHighlights();
  }

  function hlKey (cardIdx, subIdx) {
    return 'm' + cardIdx + '-' + subIdx;
  }

  // Pre-seed one null slot per metric card so `bind:highlighted` always binds a
  // defined value ($bindable fallbacks cannot bind to undefined).
  function buildHighlights () {
    const built = {};
    const sel = records[selectedIdx];
    if (sel && Array.isArray(sel.cards)) {
      sel.cards.forEach((card, cardIdx) => {
        if (card.kind === 'loop' || !card.subCards) return;
        card.subCards.forEach((sub, subIdx) => {
          if (sub.kind === 'metric') built[hlKey(cardIdx, subIdx)] = null;
        });
      });
    }
    return built;
  }

  function selectRecord (idx) {
    if (idx === selectedIdx) return;
    selectedIdx = idx;
    highlights = buildHighlights();
  }

  function onSelectChange (event) {
    selectRecord(Number(event.currentTarget.value));
  }

  function onTimelineKeydown (event, idx) {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    selectRecord(idx);
    const target = event.currentTarget;
    if (target && target.focus) target.focus({preventScroll: true});
  }

  // Keep the selected record visible in the horizontally scrollable timeline.
  $effect(() => {
    if (!timelineEl || !timeline.records.length) return;
    const view = timelineEl.clientWidth;
    if (!view) return;
    const rec = timeline.records.find((r) => r.idx === selectedIdx);
    if (!rec) return;
    const selX = rec.x0;
    const prev = timelineEl.scrollLeft;
    if (selX < prev + 10 || selX > prev + view - 140) {
      timelineEl.scrollLeft = Math.max(selX - view / 3, 0);
    } else {
      timelineEl.scrollLeft = prev;
    }
  });
</script>

<section class="report profiles-wrap" data-report="profiles">
  <h2>{translate('Profiles')}</h2>
  <select id="profiles-databaserecords" data-testid="profiles-select" hidden value={selectedIdx} onchange={onSelectChange}>
    {#each options as opt (opt.idx)}
    <option value={opt.idx}>{opt.text}</option>
    {/each}
  </select>
  <div class="report-card profiles-timeline-card">
    <h3>{translate('Timeline')}</h3>
    <div id="profiles-timeline" data-testid="profiles-timeline" bind:this={timelineEl}>
      {#if timeline.records.length}
      <svg class="profiles-timeline" width={timeline.W} height={timeline.H} role="img" aria-label={translate('Timeline')}>
        {#each timeline.dayTicks as tick (tick.x)}
        <line class="profiles-grid-line" x1={tick.x} x2={tick.x} y1={Y - 6} y2={timeline.H - 4}/>
        <text class="profiles-axis" x={tick.x} y={Y - 10} text-anchor="middle">{tick.label}</text>
        {/each}
        {#each timeline.records as rec (rec.idx)}
        {@const ly = Y + rec.lane * LANE_H}
        {@const isSel = rec.idx === selectedIdx}
        <g class="profiles-tl-item" class:profiles-tl-selected={isSel} data-record={rec.idx}
           tabindex="0" role="button" aria-pressed={isSel} aria-label={rec.title}
           onclick={() => selectRecord(rec.idx)} onkeydown={(event) => onTimelineKeydown(event, rec.idx)}>
          <title>{rec.title}</title>
          <rect class="profiles-tl-bar" x={rec.x0.toFixed(1)} y={ly} width={(rec.x1 - rec.x0).toFixed(1)} height={BH}/>
          <circle class="profiles-tl-dot" cx={rec.x0.toFixed(1)} cy={(ly + BH / 2).toFixed(1)} r={isSel ? 7 : 4.5}/>
        </g>
        <text class="profiles-axis" class:profiles-tl-label-sel={isSel}
              x={rec.x0.toFixed(1)} y={(ly + BH + 16).toFixed(1)} text-anchor="start">{rec.full}</text>
        {/each}
      </svg>
      {/if}
    </div>
  </div>
  <div id="profiles-chart" data-testid="profiles-chart">
  {#if selected}
    <div class="profiles-grid">
    {#each selected.cards as card, cardIdx (cardIdx)}
    {#if card.kind === 'loop'}
      <div class="profiles-card report-card profiles-loop" data-testid="loop-card">
        <div class="report-card">
          <h3>{translate('Loop')}</h3>
          {#if card.tiles.length}
            <div class="report-stat-grid">
              {#each card.tiles as tile, ti (ti)}
                <div class="report-stat">
                  <div class="report-stat-value {tile.cls || ''}">{tile.value}{#if tile.unit}<span class="report-stat-unit">{tile.unit}</span>{/if}</div>
                  <div class="report-stat-label">{tile.label}</div>
                </div>
              {/each}
            </div>
          {/if}
          {#if card.presetRows.length}
            <table class="report-table">
              <thead>
                <tr>
                  <th>{translate('Override presets')}</th>
                  <th>{translate('Target')}</th>
                  <th>{translate('Duration')}</th>
                  <th>{translate('Insulin needs')}</th>
                </tr>
              </thead>
              <tbody>
              {#each card.presetRows as row, ri (ri)}
                <tr>
                  <td>{row.name}</td>
                  <td>{row.target}</td>
                  <td>{row.duration}</td>
                  <td>{row.needs}</td>
                </tr>
              {/each}
              </tbody>
            </table>
          {/if}
        </div>
      </div>
    {:else}
      <div class="profiles-card report-card" data-testid="profile-card" data-name={card.name} data-active={card.isActive}>
        <h3 data-testid="profile-card-name">{card.name}{#if card.isActive} ({translate('Active')}){/if}</h3>
        <div class="profiles-cards">
        {#each card.subCards as sub, subIdx (subIdx)}
        {#if sub.kind === 'stats'}
          <div class="report-card">
            <h3>{sub.title}</h3>
            <div class="report-stat-grid">
            {#each sub.tiles as tile, ti (ti)}
              <div class="report-stat">
                <div class="report-stat-value {tile.cls || ''}">{tile.value}{#if tile.unit}<span class="report-stat-unit">{tile.unit}</span>{/if}</div>
                <div class="report-stat-label">{tile.label}</div>
              </div>
            {/each}
            </div>
          </div>
        {:else if sub.kind === 'metric'}
          {@const kl = hlKey(cardIdx, subIdx)}
          <div class="report-card">
            <h3>{sub.title}{#if sub.unit}<span class="profiles-unit">[{sub.unit}]</span>{/if}</h3>
            <div class="profiles-metric-body">
              <table class="profiles-ranges report-table" data-testid="profiles-ranges">
                <thead><tr><th>{translate('Time')}</th><th>{translate('Value')}</th></tr></thead>
                <tbody>
                {#each sub.ranges as range (range.idx)}
                  <tr data-idx={range.idx} class:profiles-hl={highlights[kl] === range.idx}>
                    <td class="profiles-time">{range.time}–{range.to}</td>
                    <td class="profiles-value">{range.value}</td>
                  </tr>
                {/each}
                </tbody>
              </table>
            {#if sub.geom}
              <StepChart geom={sub.geom} cls={sub.cls} unit={sub.unit} label={sub.title}
                         high={sub.high} rounded={rounded} bind:highlighted={highlights[kl]}/>
            {/if}
            </div>
          </div>
        {/if}
        {/each}
        </div>
      </div>
    {/if}
    {/each}
    </div>
  {/if}
  </div>
</section>

<style>
  :global {
    /* Profiles report: responsive cards + basal step chart */
    .profiles-grid { display: flex; flex-direction: column; gap: 24px; }
    .profiles-card { min-width: 0; overflow-wrap: anywhere; margin-bottom: 0; }
    .profiles-cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 420px), 1fr)); gap: 16px; align-items: stretch; }
    .profiles-cards > .report-card { margin: 0; min-width: 0; }

    .profiles-step-chart { display: block; flex: 1 1 260px; min-width: 0; height: auto; max-width: 600px; touch-action: pan-y; cursor: crosshair; }
    .profiles-step-area { fill: var(--profiles-color); fill-opacity: 0.15; stroke: none; }
    .profiles-step-line { fill: none; stroke: var(--profiles-color); stroke-width: 2; stroke-linejoin: miter; vector-effect: non-scaling-stroke; }
    .profiles-grid-line { stroke: currentColor; stroke-opacity: 0.2; stroke-width: 1; vector-effect: non-scaling-stroke; }
    .profiles-axis { fill: currentColor; font-size: 10px; }

    .profiles-cursor-line { stroke: currentColor; stroke-opacity: 0.6; stroke-dasharray: 3 3; vector-effect: non-scaling-stroke; }
    .profiles-cursor { pointer-events: none; }
    .profiles-cursor-dot { fill: var(--profiles-color); stroke: Canvas; stroke-width: 1.5; }
    .profiles-cursor-text { fill: currentColor; font-size: 11px; font-weight: bold; paint-order: stroke; stroke: Canvas; stroke-width: 3px; stroke-linejoin: round; }

    .profiles-step-basal { --profiles-color: var(--profiles-basal); }
    .profiles-step-carbratio { --profiles-color: var(--profiles-carbratio); }
    .profiles-step-isf { --profiles-color: var(--profiles-isf); }
    .profiles-step-label { fill: currentColor; font-size: 9px; }
    .profiles-unit { opacity: 0.7; }
    .profiles-card .profiles-ranges { width: auto; margin: 4px 0 6px; border-collapse: collapse; font-variant-numeric: tabular-nums; }
    .profiles-ranges td { padding: 1px 10px; }
    .profiles-ranges tr:nth-child(even) { background: var(--bg-row-alt); }
    .profiles-ranges .profiles-value { text-align: right; font-weight: 600; }
    .profiles-metric-body { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 4px 16px; }
    .profiles-metric-body > .profiles-ranges { flex: 0 0 auto; }

    .profiles-step-hl { fill: var(--profiles-color); opacity: 0; pointer-events: none; }
    .profiles-step-hl.profiles-hl { opacity: 0.2; }
    .profiles-step-dot { fill: var(--profiles-color); pointer-events: none; }
    .profiles-ranges tr[data-idx] { cursor: default; }
    .profiles-ranges tr.profiles-hl { background: var(--color-alpha-11); }
    .profiles-timeline { display: block; max-width: none; }
    #profiles-timeline { overflow-x: auto; overflow-y: hidden; padding-bottom: 6px; }
    .profiles-tl-item { cursor: pointer; --profiles-color: var(--profiles-basal); }
    .profiles-tl-bar { fill: var(--profiles-color); fill-opacity: 0.18; stroke: var(--profiles-color); stroke-width: 1; vector-effect: non-scaling-stroke; }
    .profiles-tl-dot { fill: var(--profiles-color); stroke: Canvas; stroke-width: 1.5; }
    .profiles-tl-item:hover .profiles-tl-bar { fill-opacity: 0.35; }
    /* Selected record (WCAG 1.4.1 / 1.4.11): not colour alone - thick dark outline, filled bar, larger ring-shaped dot,
       bold underlined label; every cue has at least 3:1 contrast against the background (text colour on card). */
    .profiles-tl-selected .profiles-tl-bar { fill-opacity: 0.55; stroke: currentColor; stroke-width: 3; }
    .profiles-tl-selected .profiles-tl-dot { stroke: currentColor; stroke-width: 3; }
    .profiles-tl-label-sel { font-weight: 700; text-decoration: underline; text-underline-offset: 3px; text-decoration-thickness: 2px; }
    .profiles-timeline-card { margin-top: 16px; margin-bottom: 16px; }
    .modern-ui .report-page { width: 100%; max-width: none; }
    .profiles-cards > .report-card { display: flex; flex-direction: column; }
    .profiles-cards > .report-card > .profiles-metric-body { flex: 1 1 auto; align-content: space-between; }
    .profiles-metric-body > .profiles-step-chart { align-self: flex-end; }
    .profiles-step-target { --profiles-color: var(--profiles-target); }

    /* Keyboard focus: dashed text-colour outline on the bar (outline itself is unreliable on SVG groups) */
    .profiles-tl-item:focus { outline: none; }
    .profiles-tl-item:focus-visible .profiles-tl-bar { stroke: currentColor; stroke-width: 3; stroke-dasharray: 6 3; }
    .profiles-tl-item:focus-visible .profiles-tl-dot { stroke: currentColor; stroke-width: 3; }
    @media (forced-colors: active) {
      .profiles-tl-bar { fill: Canvas; stroke: CanvasText; }
      .profiles-tl-selected .profiles-tl-bar { fill: Highlight; stroke-width: 3; }
      .profiles-tl-dot { fill: CanvasText; stroke: Canvas; }
      .profiles-tl-selected .profiles-tl-dot { fill: Highlight; stroke: CanvasText; }
    }
    /* Dark theme: highlight row follows the dark palette (matches report-dark.css). */
    @media (prefers-color-scheme: dark) {
      .profiles-ranges tr:nth-child(even) { background: var(--bg-row-alt); }
      .profiles-ranges tr.profiles-hl { background: var(--color-neutral-06); }
    }
  }
</style>
