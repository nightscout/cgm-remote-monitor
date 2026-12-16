<script>
  /**
   * Step chart for a single profiles metric (basal / insulin-to-carb ratio /
   * ISF / target range). The presenter computes the geometry (`buildGeom`) and
   * the view only draws it. Pointer movement reveals a cursor and — together
   * with the sibling range table — highlights the matching row/band via the
   * shared `highlighted` state (REPORTS-concept_DE.md, Abschnitt 9.4).
   */
  let {
    geom = null
    , cls = ''
    , unit = ''
    , label = ''
    , high = false
    , rounded = (value) => value
    , highlighted = $bindable(null)
  } = $props();

  const R = $derived(geom ? geom.W - geom.L - geom.pw : 8);

  function px (h) { return geom.L + (h / 24) * geom.pw; }
  function py (v) { return geom.T + geom.ph - (v / geom.max) * geom.ph; }

  // Each rate is held until the next entry starts (the last one until 24:00).
  const ends = $derived(geom.steps.map((s, i) => i + 1 < geom.steps.length ? geom.steps[i + 1].h : 24));

  const line = $derived(geom.steps.map((s, i) =>
    (i ? 'L' : 'M') + px(s.h).toFixed(1) + ',' + py(s.v).toFixed(1) +
    'L' + px(ends[i]).toFixed(1) + ',' + py(s.v).toFixed(1)).join(''));

  const lineHigh = $derived(high ? geom.steps.map((s, i) =>
    (i ? 'L' : 'M') + px(s.h).toFixed(1) + ',' + py(s.v2).toFixed(1) +
    'L' + px(ends[i]).toFixed(1) + ',' + py(s.v2).toFixed(1)).join('') : '');

  const area = $derived.by(() => {
    if (!high) {
      let a = 'M' + px(0).toFixed(1) + ',' + py(0).toFixed(1);
      geom.steps.forEach((s, i) => {
        a += 'L' + px(s.h).toFixed(1) + ',' + py(s.v).toFixed(1) +
          'L' + px(ends[i]).toFixed(1) + ',' + py(s.v).toFixed(1);
      });
      return a + 'L' + px(24).toFixed(1) + ',' + py(0).toFixed(1) + 'Z';
    }
    let top = '';
    let bottom = '';
    geom.steps.forEach((s, i) => {
      top += (i ? 'L' : 'M') + px(s.h).toFixed(1) + ',' + py(s.v2).toFixed(1) +
        'L' + px(ends[i]).toFixed(1) + ',' + py(s.v2).toFixed(1);
      bottom = 'L' + px(ends[i]).toFixed(1) + ',' + py(s.v).toFixed(1) +
        'L' + px(s.h).toFixed(1) + ',' + py(s.v).toFixed(1) + bottom;
    });
    return top + bottom + 'Z';
  });

  const gridV = $derived(Array.from({length: 5}, (_, i) => i * 6).map((h) => ({
    x: px(h).toFixed(1)
    , text: h + ':00'
  })));

  const gridH = $derived([0, geom.max / 2, geom.max].map((v) => ({
    y: py(v).toFixed(1)
    , text: rounded(v, 2)
  })));

  const labels = $derived(geom.steps.map((s, i) => {
    const cx = (px(s.h) + px(ends[i])) / 2;
    const txt = rounded(s.v, 3) + (high ? '–' + rounded(s.v2, 3) : '');
    if (px(ends[i]) - px(s.h) < 6 * txt.length + 6) return null;
    return {x: cx.toFixed(1), y: (py(high ? s.v2 : s.v) - 4).toFixed(1), text: txt};
  }).filter(Boolean));

  let cursor = $state({visible: false, x: 0, y: 0, textX: 0, textY: 0, anchor: 'end', text: ''});

  function pad (n) { return (n < 10 ? '0' : '') + n; }

  function onPointerMove (event) {
    const rect = event.currentTarget.getBoundingClientRect();
    if (!rect.width) return;
    const vx = (event.clientX - rect.left) / rect.width * geom.W;
    const h = Math.min(Math.max(Math.round((vx - geom.L) / geom.pw * 48) / 2, 0), 24);
    let step = geom.steps[0];
    const limit = Math.min(h, 24 - 1e-9);
    geom.steps.forEach((st) => { if (st.h <= limit) step = st; });
    const cx = geom.L + (h / 24) * geom.pw;
    const cy = geom.T + geom.ph - ((typeof step.v2 === 'number' ? step.v2 : step.v) / geom.max) * geom.ph;
    const mins = Math.floor(h * 60);
    const right = cx > geom.L + geom.pw / 2;
    cursor = {
      visible: true
      , x: cx
      , y: cy
      , textX: cx + (right ? -8 : 8)
      , textY: Math.max(cy - 8, geom.T + 10)
      , anchor: right ? 'end' : 'start'
      , text: pad(Math.floor(mins / 60)) + ':' + pad(mins % 60) + '  ' + rounded(step.v, 3) +
          (typeof step.v2 === 'number' ? ' – ' + rounded(step.v2, 3) : '')
    };
    highlighted = step.i;
  }

  function onPointerLeave () {
    cursor.visible = false;
    highlighted = null;
  }
</script>

{#if geom}
  <svg class="profiles-step-chart profiles-step-{cls}" data-testid="profiles-step-chart" viewBox="0 0 {geom.W} {geom.H}"
       role="img" aria-label={label} data-geom={JSON.stringify(geom)}
       onpointermove={onPointerMove} onpointerleave={onPointerLeave}>
    {#each gridV as gv (gv.x)}
      <line class="profiles-grid-line" x1={gv.x} x2={gv.x} y1={geom.T} y2={geom.T + geom.ph}/>
      <text class="profiles-axis" x={gv.x} y={geom.H - 6} text-anchor="middle">{gv.text}</text>
    {/each}
    {#each gridH as gh (gh.y)}
      <line class="profiles-grid-line" x1={geom.L} x2={geom.W - R} y1={gh.y} y2={gh.y}/>
      <text class="profiles-axis" x={geom.L - 4} y={Number(gh.y) + 3} text-anchor="end">{gh.text}</text>
    {/each}
    <text class="profiles-axis" x={geom.L} y="10">{unit}</text>
    <path class="profiles-step-area" d={area}/>
    <path class="profiles-step-line" d={line}/>
    {#if high}
      <path class="profiles-step-line" d={lineHigh}/>
    {/if}
    {#each geom.steps as s, i (i)}
      <rect class="profiles-step-hl" class:profiles-hl={highlighted === s.i} data-idx={s.i}
            x={px(s.h).toFixed(1)} y={geom.T}
            width={(px(ends[i]) - px(s.h)).toFixed(1)} height={geom.ph}/>
    {/each}
    {#each geom.steps as s, i (i)}
      {#if !s.syn}
        <circle class="profiles-step-dot" cx={px(s.h).toFixed(1)} cy={py(s.v).toFixed(1)} r="2.5"/>
      {/if}
    {/each}
    {#each labels as lb, i (i)}
      <text class="profiles-step-label" x={lb.x} y={lb.y} text-anchor="middle">{lb.text}</text>
    {/each}
    <g class="profiles-cursor" visibility={cursor.visible ? 'visible' : 'hidden'}>
      <line class="profiles-cursor-line" x1={cursor.x} x2={cursor.x} y1={geom.T} y2={geom.T + geom.ph}/>
      <circle class="profiles-cursor-dot" cx={cursor.x} cy={cursor.y} r="4"/>
      <text class="profiles-cursor-text" x={cursor.textX} y={cursor.textY} text-anchor={cursor.anchor}>{cursor.text}</text>
    </g>
  </svg>
{/if}
