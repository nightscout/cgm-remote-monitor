<script>
    /**
     * Hourly stats view (REPORTS-concept_DE.md, Abschnitt 9.2/9.4). The presenter
     * computes the per-hour rows and the basal adjustments and hands them over
     * via setStats()/setBasal() on the mounted instance. The per-hour box plot is
     * drawn as SVG inside this component; D3 supplies only the scales and axes
     * (d3-scale/d3-axis), the same division of labour as in
     * datavisualizationwithsvelte.com/basics/svelte-5-d3-example.
     */
    import * as d3 from '../../d3.mjs';
    import ChartAxes from '../../report/chart-axes.svelte';
    import BasalCell from './basal-cell.svelte';

    let {translate = (value) => value, format = {fixed: v => v, rounded: v => v}} = $props();

    let rows = $state([]);
    let units = $state('mg/dl');
    let targetLow = $state(null);
    let targetHigh = $state(null);

    let basalRows = $state([]);
    let hasTempBasals = $state(false);
    let localeDate = $state(day => day);
    let usableDays = $state(0);
    let averageCells = $state([]);

    // Box-plot tooltip (single, sticks to the hovered value, emptied on each run).
    let hover = $state(null);

    const TOOLTIP_WIDTH = 120;

    export function setStats(nextRows, cfg) {
        rows = nextRows;
        if (cfg) {
            if (cfg.units !== undefined) units = cfg.units;
            if (cfg.targetLow !== undefined) targetLow = cfg.targetLow;
            if (cfg.targetHigh !== undefined) targetHigh = cfg.targetHigh;
        }
    }

    // Lets the test harness read back the computed per-hour rows so it can
    // assert the box-plot data without depending on the rendered HTML.
    export function getRows() {
        return rows;
    }

    export function setBasal(data) {
        basalRows = data.rows || [];
        hasTempBasals = !!data.hasTempBasals;
        if (data.localeDate) localeDate = data.localeDate;
        if (data.usableDays !== undefined) usableDays = data.usableDays;
        averageCells = data.averageCells || [];
    }

    let width = $state(720);
    let height = $derived(width * 9 / 16);
    let isMmol = $derived(String(units).toLowerCase() === 'mmol')
    let chartElement = $state();

    let xScale = $derived(d3.scaleLinear()
        .domain([0, 24])
        .rangeRound([0, width]));
    let xTicks = $derived(xScale.ticks(24));
    let basalHours = $derived(xTicks.filter(hour => hour < 24));

    function formatHour(hour) {
        return hour % 2 === 0 ? ('0' + hour).slice(-2) + ':00' : undefined
    }

    let yMax = $derived(isMmol ? 22 : 400);
    let yScale = $derived(d3.scaleLinear()
        .domain([0, yMax])
        .rangeRound([height, 0]));
    let yTicks = $derived(yScale.ticks(8));

    function formatBG(value) {
        if (value === null || value === undefined || isNaN(value)) {
            return undefined;
        }
        return isMmol ? format.fixed(Number(value), 1) : String(Math.round(value));
    }

    let barWidth = $derived(width / xTicks.length);

    function rangeFor(median) {
        if (targetLow === null || targetLow === undefined || targetHigh === null || targetHigh === undefined
            || median === null || median === undefined || isNaN(median)) return 'neutral';
        if (median < targetLow) return 'low';
        if (median >= targetHigh) return 'high';
        return 'in-range';
    }

    function showTooltip(row) {
        hover = {
            hour: row.hour,
            q1: row.q25,
            q3: row.q75,
            wLow: row.whiskerLow,
            wHigh: row.whiskerHigh,
            median: row.median,
            min: row.min,
            max: row.max
        };
    }

    function hideTooltip() {
        hover = null;
    }

    const hoverX = $derived(hover ? xScale(hover.hour) : null);
    const tooltipStyle = $derived.by(() => {
        if (hoverX === null) return 'display:none';
        const rect = chartElement ? chartElement.getBoundingClientRect() : null;
        if (!rect || !rect.width) return 'display:none';
        // The tooltip is HTML and positioned absolutely against the chart
        // container; the SVG sits flush inside it, so derive the offset from
        // the geometry rather than the scale ranges.
        const fig = chartElement ? chartElement.parentElement.getBoundingClientRect() : null;
        if (!fig || !fig.width) return 'display:none';
        const offsetLeft = rect.left - fig.left;
        const offsetTop = rect.top - fig.top;
        const xPx = offsetLeft + (hoverX / width) * rect.width;
        const top = offsetTop + 8;
        return (xPx + 8 + TOOLTIP_WIDTH <= fig.width)
            ? `display:block; left:${xPx + 8}px; top:${top}px; right:auto`
            : `display:block; left:auto; right:${fig.width - (xPx - 8)}px; top:${top}px`;
    });

    function timeLabel(hour) {
        return new Date(0, 0, 1, hour, 0, 0, 0).toLocaleTimeString(
            undefined,
            {
                hour: "2-digit"
                , minute: "2-digit"
            }
        );
    }

    function dayLabel(day) {
        return new Date(day).toLocaleDateString(
            undefined,
            {
                weekday: "long",
                day: "2-digit",
                month: "2-digit",
                year: "numeric",
            }
        );
    }

    // --- basal adjustments ---
    function basalCell(stats, hour) {
        const positive = stats ? stats.positive[hour] : NaN;
        const negative = stats ? stats.negative[hour] : NaN;
        if (!Number.isFinite(positive) || !Number.isFinite(negative)) {
            return {available: false};
        }

        return {
            available: true
            , net: positive + negative
            , positive: positive
            , negative: negative
        };
    }
</script>

<section class="report" data-report="hourlystats">
    <header>
        <h2>{translate('Hourly stats')}</h2>
    </header>
    <div class="report-grid">
        <div class="report-card" data-span="full">
            <h3>{translate('Candlestick Chart')}</h3>
            <div id="hourlystats-overviewchart" class="report-scroll">
                <figure bind:clientWidth={width}>
                    <svg {width} {height} viewBox="0 0 {width} {height}" bind:this={chartElement} role="figure">

                        {#if Number.isFinite(targetLow) && Number.isFinite(targetHigh)}
                        <rect class="target-band" x={0} y={yScale(targetHigh)} {width} height={Math.max(0, yScale(targetLow) - yScale(targetHigh))} />
                        <line class="target-line target-high" x1={0} x2={width} y1={yScale(targetHigh)} y2={yScale(targetHigh)} />
                        <line class="target-line target-low" x1={0} x2={width} y1={yScale(targetLow)} y2={yScale(targetLow)} />
                        {/if}

                        <ChartAxes
                                {xScale} {yScale}
                                {xTicks} {yTicks}
                                {width} {height}
                                xTicksLabel={formatHour} yTicksLabel={formatBG}
                                xLabel={translate('Time')}
                                yLabel={translate('Blood Glucose')}
                        />
                        {#each rows as row}
                        {#if row.count > 0}
                        {@const boxWidth = barWidth * 0.75}
                        {@const start = xScale(row.hour)}
                        {@const bx = start + (barWidth - boxWidth) / 2}
                        {@const cx = bx + Math.round(boxWidth / 2)}
                        {@const capHalf = Math.round(boxWidth / 4)}
                        {@const boxTop = Math.min(yScale(row.q25), yScale(row.q75))}
                        {@const boxHeight = Math.max(1, Math.abs(yScale(row.q25) - yScale(row.q75)))}
                        <g class="hour {rangeFor(row.median)}">
                            <line class="whisker" x1="{cx}" x2="{cx}" y1="{yScale(row.whiskerHigh)}" y2="{yScale(row.whiskerLow)}"/>
                            <line class="whisker" x1="{cx - capHalf}" x2="{cx + capHalf}" y1="{yScale(row.whiskerHigh)}" y2="{yScale(row.whiskerHigh)}"/>
                            <line class="whisker" x1="{cx - capHalf}" x2="{cx + capHalf}" y1="{yScale(row.whiskerLow)}" y2="{yScale(row.whiskerLow)}"/>
                            <rect class="box" x="{bx}" y="{boxTop}" width="{boxWidth}" height="{boxHeight}"/>
                            {#if row.median !== null && !isNaN(row.median)}
                            <line class="median" x1="{bx}" x2="{bx + boxWidth}" y1="{yScale(row.median)}" y2="{yScale(row.median)}"/>
                            {/if}
                            <rect class="hover-target"
                                  x="{start}"
                                  y="0"
                                  width="{barWidth}"
                                  height="100%"
                                  tabindex="0"
                                  role="button"
                                  aria-label="{row.hour}:00"
                                  onmouseover={() => showTooltip(row)}
                                  onfocus={() => showTooltip(row)}
                                  onkeydown={() => showTooltip(row)}
                                  onmouseout={hideTooltip}
                                  onblur={hideTooltip}
                            />
                        </g>
                        {/if}
                        {/each}
                        <line class="hover-line"
                              class:is-visible={hover !== null}
                              x1="{hoverX ?? 0}" x2="{hoverX ?? 0}"
                              y1="0" y2="{height}" />
                    </svg>
                <div class="tooltip" role="tooltip" style="{tooltipStyle}">
                {#if hover}
                    <div class="tooltip-header">{('0' + hover.hour).slice(-2)}:00</div>
                    <div class="tooltip-metrics">
                        <dl>
                            <dt>{translate('Max')}</dt><dd>{formatBG(hover.max)}</dd>
                            <dt>{translate('Decile')} 90%</dt><dd>{formatBG(hover.wHigh)}</dd>
                            <dt>{translate('Quartile')} 75%</dt><dd>{formatBG(hover.q3)} </dd>
                            <dt>{translate('Median')} 50%</dt><dd>{formatBG(hover.median)}</dd>
                            <dt>{translate('Quartile')} 25%</dt><dd>{formatBG(hover.q1)} </dd>
                            <dt>{translate('Decile')} 10%</dt><dd>{formatBG(hover.wLow)}</dd>
                            <dt>{translate('Min')}</dt><dd>{formatBG(hover.min)}</dd>
                        </dl>
                    </div>
                {/if}
                </div>
            </figure>
        </div>
    </div>

        <div class="report-card" data-span="full">
            <h3>{translate('Data')}</h3>
            <div class="report-scroll" id="hourlystats-report">
                <table class="report-table">
                    <thead>
                    <tr>
                        <th>{translate('Time')}</th>
                        <th>{translate('Readings')}</th>
                        <th>{translate('Average')}</th>
                        <th>{translate('Min')}</th>
                        <th>{translate('Quartile')} 25</th>
                        <th>{translate('Median')}</th>
                        <th>{translate('Quartile')} 75</th>
                        <th>{translate('Max')}</th>
                        <th>{translate('Standard Deviation')}</th>
                    </tr>
                    </thead>
                    <tbody>
                    {#each rows as row (row.hour)}
                        <tr>
                            <th>{timeLabel(row.hour)}</th>
                            <td>{row.count} ({row.pct}%)</td>
                            <td>{row.avg}</td>
                            <td>{row.min}</td>
                            <td>{row.q25 ? format.fixed(row.q25, 1) : 0}</td>
                            <td>{row.median ? format.fixed(row.median, 1) : 0}</td>
                            <td>{row.q75 ? format.fixed(row.q75, 1) : 0}</td>
                            <td>{row.max}</td>
                            <td>{format.rounded(Math.floor(row.stDev * 10) / 10, 1)}</td>
                        </tr>
                    {/each}
                    </tbody>
                </table>
            </div>
        </div>

        <div class="report-card" data-span="full" id="hourly-basal-adjustments">
            <h3>{translate('Hourly basal adjustments')}</h3>
            <p>{translate('Each hour shows reduced basal, additional basal and the net adjustment, in units (U), calculated from uploaded temporary basals and the basal profile.')}</p>
            <p class="hourly-basal-legend">{translate('Averages use available days for each hour. Counts in parentheses show days with a net reduction or increase. A dash means unavailable data or an hour skipped by daylight saving; repeated hours are combined. Hours follow the report timezone.')}</p>
            {#if usableDays === 0}
            <p class="hourly-basal-unavailable" role="status">{basalRows.length
                ? translate('Basal profile data is unavailable for this period. Hourly basal adjustments cannot be calculated.')
                : translate('No report data is available for this period.')}</p>
            {:else}
            <div class="report-scroll" role="region" aria-label="{translate('Hourly basal adjustments')}">
                <table class="report-table hourly-basal-table">
                    <thead>
                    <tr>
                        <th scope="col">{translate('Date')}</th>
                        {#each basalHours as hour}
                        <th scope="col">{hour}</th>
                        {/each}
                    </tr>
                    </thead>
                    <tbody>
                    {#each basalRows as row (row.day)}
                    <tr>
                        <th scope="row">{dayLabel(row.day)}</th>
                        {#each basalHours as hour}
                        <BasalCell cell={basalCell(row.stats, hour)} {translate} {format}/>
                        {/each}
                    </tr>
                    {/each}
                    </tbody>
                    <tfoot>
                    <tr class="hourly-basal-average">
                        <th scope="row">{translate('Average')} {usableDays} {translate('days')}</th>
                        {#each averageCells as cell}
                        <BasalCell {cell} average {translate} {format}/>
                        {/each}
                    </tr>
                    </tfoot>
                </table>
            </div>
            {/if}
            {#if !hasTempBasals}
            <p class="hourly-basal-unavailable">{translate('No temporary basal records were loaded for this period; no basal adjustments were recorded.')}</p>
            {/if}
        </div>
    </div>
</section>

<style>
    .hover-line {opacity: 0;fill: none;stroke-width: 1;stroke: var(--stroke-hover-line);stroke-dasharray: 3, 3;}
    .hover-line.is-visible {opacity: 1;}

    .box {-webkit-print-color-adjust: exact;print-color-adjust: exact;}
    .hour :is(.whisker, .box, .median) {stroke: var(--hs-stroke);stroke-width: 1.25;}
    .hour .median {stroke-width: 2;}
    .hour .box {fill: var(--hs-fill);}

    .hour.neutral {--hs-stroke: var(--series-basal);--hs-fill: var(--series-hs-fill-neutral);}
    .hour.low {--hs-stroke: var(--series-hs-stroke-low);--hs-fill: var(--series-hs-fill-low);}
    .hour.high {--hs-stroke: var(--series-hs-stroke-high);--hs-fill: var(--series-hs-fill-high);}
    .hour.in-range {--hs-stroke: var(--series-hs-stroke-inrange);--hs-fill: var(--series-hs-fill-inrange);}
</style>
