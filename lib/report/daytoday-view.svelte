<script>
  import daytodayStore from './daytoday-store';
  import DaytodayChart from './daytoday-chart.svelte';
  import DailyDistribution from './daily-distribution.svelte';

  /**
   * Day-to-day report view. The presenter (lib/report_plugins/daytoday.js)
   * computes a per-day view-model and pushes it here via setData(); this view
   * owns the card grid, the daily chart/sub-chart layout, the optional
   * "Total insulin" summary card and the static "Display" option panel that
   * precedes them. Each day is rendered by DaytodayChart (the D3 drawing) and
   * DailyDistribution (the insulin-distribution cards), so the presenter only
   * composes plain data, not DOM (REPORTS-concept_DE.md, 9.x).
   */
  let {
    translate = (value) => value
    , fixed = (value) => value
  } = $props();

  let days = $state.raw([]);
  let total = $state.raw(null);

  // The option panel is owned by this view and backed by the shared
  // daytoday-store (a svelte/store writable). Checkbox/select state lives in
  // the store, which persists through reportstorage; the presenter and
  // reportclient read the same store instead of scraping the DOM.
  let opts = $state({ ...daytodayStore.snapshot() });
  daytodayStore.store.subscribe((value) => { opts = value; });
  const toggle = (key) => (e) => daytodayStore.set(key, !!e.currentTarget.checked);
  const setSize = (e) => {
    const [w, h] = e.currentTarget.value.split('x').map(Number);
    daytodayStore.set('width', w);
    daytodayStore.set('height', h);
  };
  const setScale = (e) => daytodayStore.set('scale', e.currentTarget.value);
  const isNarrowScreen = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 600px)').matches;

  let optionsOpen = $state(!isNarrowScreen());

  export function setData (data) {
    days = data.days || [];
    total = data.total || null;
  }

  const number = (value, digits, unit) => (Number.isFinite(value) ? fixed(value, digits) + unit : '—');

  // Total-card helpers mirror the previous presenter output.
  function totalItems (t) {
    const items = [
      {label: translate('TDD average') + ':', value: number(t.tddAverage, 1, 'U'), cls: 'daily-total-main'}
      , {label: translate('Total insulin') + ':', value: number(t.tddSum, 1, 'U')}
      , {label: translate('Bolus average') + ':', value: number(t.bolusAveragePercent, 0, '%')}
      , {label: translate('Basal average') + ':', value: number(t.basalAveragePercent, 0, '%')
        , hint: translate('Base basal average:') + ' ' + number(t.baseBasalAveragePercent, 0, '%')}
    ];
    const nutrition = [
      {label: translate('Carbs average') + ':', value: number(t.carbsAverage, 0, 'g')}
      , {label: translate('Protein average') + ':', value: number(t.proteinAverage, 0, 'g')}
      , {label: translate('Fat average') + ':', value: number(t.fatAverage, 0, 'g')}
    ];
    return {items, nutrition,
      showBar: Number.isFinite(t.basalAveragePercent) && Number.isFinite(t.bolusAveragePercent) && t.basalAveragePercent + t.bolusAveragePercent > 0};
  }
</script>

<section class="report" data-report="daytoday">
  <h2 class="no-print">{translate('Day to day')}</h2>
  <details class="daily-display-controls no-print" open={optionsOpen}>
    <summary>{translate('Display')}</summary>
    <div class="daily-option-groups">
      <fieldset class="daily-option-group">
        <legend>{translate('Glucose')}</legend>
        <label><input type="checkbox" id="rp_optionsraw" checked={opts.raw} onchange={toggle('raw')}><span class="daily-option-raw">{translate('Raw')}</span></label>
        <label><input type="checkbox" id="rp_optionspredicted" checked={opts.predicted} onchange={toggle('predicted')}><span class="daily-option-predicted">{translate('Predictions')}</span></label>
        <label><input type="checkbox" id="rp_optionsopenaps" checked={opts.openAps} onchange={toggle('openAps')}><span class="daily-option-predicted">{translate('OpenAPS')}</span></label>
      </fieldset>
      <fieldset class="daily-option-group">
        <legend>{translate('Insulin')}</legend>
        <label><input type="checkbox" id="rp_optionsinsulin" checked={opts.insulin} onchange={toggle('insulin')}><span class="daily-option-insulin">{translate('Insulin')}</span></label>
        <label><input type="checkbox" id="rp_optionsiob" checked={opts.iob} onchange={toggle('iob')}><span class="daily-option-insulin">{translate('IOB')}</span></label>
        <label><input type="checkbox" id="rp_optionsbasal" checked={opts.basal} onchange={toggle('basal')}><span class="daily-option-basal">{translate('Basal rate')}</span></label>
        <label><input type="checkbox" id="rp_optionsdistribution" checked={opts.insulindistribution} onchange={toggle('insulindistribution')}><span class="daily-option-insulin">{translate('Insulin distribution')}</span></label>
      </fieldset>
      <fieldset class="daily-option-group">
        <legend>{translate('Carbs')}</legend>
        <label><input type="checkbox" id="rp_optionscarbs" checked={opts.carbs} onchange={toggle('carbs')}><span class="daily-option-carbs">{translate('Carbs')}</span></label>
        <label><input type="checkbox" id="rp_optionscob" checked={opts.cob} onchange={toggle('cob')}><span class="daily-option-carbs">{translate('COB')}</span></label>
        <label><input type="checkbox" id="rp_optionsfood" checked={opts.food} onchange={toggle('food')}><span>{translate('Food')}</span></label>
      </fieldset>
      <fieldset class="daily-option-group">
        <legend>{translate('Events')}</legend>
        <label><input type="checkbox" id="rp_optionsnotes" checked={opts.notes} onchange={toggle('notes')}><span>{translate('Notes')}</span></label>
        <label><input type="checkbox" id="rp_optionsbgcheck" checked={opts.bgcheck} onchange={toggle('bgcheck')}><span class="daily-option-bgcheck">{translate('BG Check')}</span></label>
        <label><input type="checkbox" id="rp_optionsothertreatments" checked={opts.othertreatments} onchange={toggle('othertreatments')}><span>{translate('View all treatments')}</span></label>
      </fieldset>
      <fieldset class="daily-option-group daily-option-appearance">
        <legend>{translate('Appearance')}</legend>
        <label for="rp_size">{translate('Size')}</label>
        <select id="rp_size" value={`${opts.width}x${opts.height}`} onchange={setSize}>
          <option value="800x250">800x250px</option>
          <option value="1000x300">1000x300px</option>
          <option value="1200x400">1200x400px</option>
          <option value="1550x600">1550x600px</option>
          <option value="2400x800">2400x800px</option>
        </select>
        <label for="rp_scale">{translate('Scale')}</label>
        <select id="rp_scale" value={opts.scale} onchange={setScale}>
          <option value="linear">{translate('Linear')}</option>
          <option value="log">{translate('Logarithmic')}</option>
        </select>
      </fieldset>
    </div>

    <div id="rp_predictedSettings" class="daily-predicted-settings" hidden={!opts.predicted}>
      <label>{translate('Truncate predictions: ')}
        <input type="checkbox" id="rp_optionsPredictedTruncate" checked={opts.predictedTruncate} onchange={toggle('predictedTruncate')}>
      </label>
      <span>{translate('Predictions offset')}: <b><span id="rp_predictedOffset"></span> minutes</b></span>
      <span class="daily-predicted-buttons">
        <input type="button" onclick={() => window.Nightscout.predictions.moreBackward()} value={translate('-30 min')}>
        <input type="button" onclick={() => window.Nightscout.predictions.backward()} value={translate('-5 min')}>
        <input type="button" onclick={() => window.Nightscout.predictions.reset()} value={translate('Zero')}>
        <input type="button" onclick={() => window.Nightscout.predictions.forward()} value={translate('+5 min')}>
        <input type="button" onclick={() => window.Nightscout.predictions.moreForward()} value={translate('+30 min')}>
      </span>
    </div>
  </details>

  <div id="daytodaycharts" class="report-grid">
    {#each days as entry (entry.day)}
    <div class="report-card single-page" data-span="full">
      <h3>{entry.label}</h3>
      <div class="report-scroll">
        <figure class="daily-chart-main">
          <DaytodayChart day={entry.day} data={entry.chart.data} options={entry.chart.options}
            env={entry.chart.env} premium={entry.chart.premium}/>
        </figure>
      </div>
      {#if entry.distribution}
      <DailyDistribution values={entry.distribution} {translate} {fixed}/>
      {/if}
    </div>
    {/each}

    {#if total}
      {@const t = totalItems(total)}
      <div class="no-print report-card">
        <h3>{translate('Total insulin')}</h3>
        {#each t.items as item (item.label)}
        <div class="daily-total-item {item.cls ? item.cls : ''}">
          <dd class="report-stat-value">{item.value}</dd>
          <dl class="report-stat-label">{item.label}</dl>
          {#if item.hint}<small class="report-stat-hint">{item.hint}</small>{/if}
        </div>
        {/each}
        {#if t.showBar}
        <div class="daily-total-bar" aria-hidden="true">
          <span class="daily-total-bar-basal" style="flex-grow:{total.basalAveragePercent}" title={translate('Basal average') + ': ' + total.basalAveragePercent + '%'}></span>
          <span class="daily-total-bar-bolus" style="flex-grow:{total.bolusAveragePercent}" title={translate('Bolus average') + ': ' + total.bolusAveragePercent + '%'}></span>
        </div>
        {/if}
      </div>
      <div class="report-card">
        <h3>{translate('Total nutrition')}</h3>
        {#each t.nutrition as item (item.label)}
        <div class="daily-total-item">
          <dd class="report-stat-value">{item.value}</dd>
          <dl class="report-stat-label">{item.label}</dl>
        </div>
        {/each}
      </div>
    {/if}
  </div>
</section>

<style>
  /* Total-insulin summary card (was static/css/report.css). */
  :global(.daily-total-item) { display: flex; flex-direction: column; min-width: 0; }
  :global(.daily-total-main .report-stat-value) { font-size: 30px; }
  :global(.daily-total-bar) { display: flex; height: 12px; margin: 16px 0 4px; overflow: hidden; border-radius: 6px; background: var(--color-alpha-27); -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  :global(.daily-total-bar-basal) { background: #347de1; }
  :global(.daily-total-bar-bolus) { background: #925bd7; }
</style>
