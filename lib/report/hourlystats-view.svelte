<script>
    /**
     * Hourly stats view (REPORTS-concept_DE.md, Abschnitt 9.2/9.4). The presenter
     * computes the per-hour rows and the basal adjustments and hands them over
     * via setStats()/setBasal() on the mounted instance. The per-hour box plot is
     * drawn as SVG inside this component; D3 supplies only the scales and axes
     * (d3-scale/d3-axis), the same division of labour as in
     * datavisualizationwithsvelte.com/basics/svelte-5-d3-example.
     */
    import * as d3 from '../d3.mjs';
    import ChartAxes from './chart-axes.svelte';

    let {translate = (value) => value, format = {fixed: v => v, rounded: v => v}} = $props();

    let rows = $state([]);
    let units = $state('mg/dl');
    let targetLow = $state(null);
    let targetHigh = $state(null);

    let basalRows = $state([]);
    let hasTempBasals = $state(false);
    let localeDate = $state(day => day);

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

    export function setBasal(data) {
        basalRows = data.rows || [];
        hasTempBasals = !!data.hasTempBasals;
        if (data.localeDate) localeDate = data.localeDate;
    }

    const padding = {top: 30, left: 42, bottom: 42, right: 30};

    let width = $state(720);
    let height = $derived(width * 9 / 16);
    let isMmol = $derived(String(units).toLowerCase() === 'mmol')

    let xScale = $derived(d3.scaleLinear()
        .domain([0, 24])
        .range([padding.left, width - padding.right]));
    let xTicks = $derived(xScale.ticks(24));
    function formatHour(hour) {
        return hour % 2 === 0 ? ('0' + hour).slice(-2) + ':00' : undefined
    }

    let yMax = $derived(isMmol ? 22 : 400);
    let yScale = $derived(d3.scaleLinear()
        .domain([0, yMax])
        .range([height - padding.bottom, padding.top]));
    let yTicks = $derived(yScale.ticks(8));
    function formatBG(value) {
        if (value === null || value === undefined || isNaN(value)) { return undefined; }
        return isMmol ? format.fixed(Number(value), 1) : String(Math.round(value));
    }

    let barWidth = $derived((width - (padding.left + padding.right)) / xTicks.length);

    function rangeFor(median) {
        if (targetLow === null || targetLow === undefined || targetHigh === null || targetHigh === undefined
            || median === null || median === undefined || isNaN(median)) return 'neutral';
        if (median < targetLow) return 'low';
        if (median >= targetHigh) return 'high';
        return 'inrange';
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

    const tooltipHtml = $derived(
        hover ?
            (`<strong>${hover.hour}:00</strong><br/>
              ${translate('Max')}: ${formatBG(hover.max)}<br/>
              90%: ${formatBG(hover.wHigh)}<br/>
              ${translate('Quartile')} 75: ${formatBG(hover.q3)}<br/>
              ${translate('Median')}: ${formatBG(hover.median)}<br/>
              ${translate('Quartile')} 25: ${formatBG(hover.q1)}<br/>
              10%: ${formatBG(hover.wLow)}<br/>
              ${translate('Min')}: ${formatBG(hover.min)}`)
            : ''
    );

    const hoverX = $derived(hover ? xScale(hover.hour) : null);
    const tooltipStyle = $derived(
        hoverX === null
            ? 'display:none'
            : (hoverX + 8 + TOOLTIP_WIDTH <= width
                ? `display:block; left:${hoverX + 8}px; top:${padding.top + 8}px`
                : `display:block; right:${width - (hoverX - 8)}px; top:${padding.top + 8}px`)
    );

    function timeLabel(hour) {
        return new Date(0, 0, 1, hour, 0, 0, 0).toLocaleTimeString(
            undefined,
            {
                hour: "2-digit"
                , minute: "2-digit"
            }
        );
    }

    // --- basal adjustments ---
    const usableDays = $derived(basalRows.filter(row => row.stats && row.stats.positive.some(Number.isFinite)).length);

    function fmtUnit(value) {
        return format.fixed(Math.abs(value) < .005 ? 0 : value, 2);
    }

    function basalCell(positive, negative, counts) {
        if (!Number.isFinite(positive) || !Number.isFinite(negative)) {
            return {
                cls: ''
                , html: '<span title="' + translate('Not available') + '">—</span>'
            };
        }
        const net = positive + negative;
        const cls = Math.abs(net) < .005 ? 'is-neutral' : net < 0 ? 'is-negative' : 'is-positive';
        const span = (className, label, value, cnt) =>
            `<span class="${className}" title="${label} (U)">${fmtUnit(value)}${cnt !== undefined ? ' (' + cnt + ')' : ''}</span>`;
        return {
            cls: cls
            , html:
                span('basal-reduced', translate('Reduced basal'), negative, counts && counts.reductions) +
                span('basal-added', translate('Additional basal'), positive, counts && counts.increases) +
                span('basal-net', translate('Net adjustment'), net)
        };
    }

    const averageCells = $derived.by(() => {
        const totals = Array.from({length: 24}, () => ({
            positive: 0,
            negative: 0,
            count: 0,
            increases: 0,
            reductions: 0
        }));
        basalRows.forEach(function ({stats}) {
            if (!stats) return;
            for (let hour = 0; hour < 24; hour++) {
                const positive = stats.positive[hour], negative = stats.negative[hour];
                if (!Number.isFinite(positive) || !Number.isFinite(negative)) continue;
                const total = totals[hour], net = positive + negative;
                total.positive += positive;
                total.negative += negative;
                total.count++;
                if (net > 1e-9) total.increases++;
                if (net < -1e-9) total.reductions++;
            }
        });
        return totals.map(total => basalCell(
            total.count ? total.positive / total.count : null,
            total.count ? total.negative / total.count : null,
            total));
    });
</script>

<section class="report" data-report="hourlystats">
    <header>
        <h2>{translate('Hourly stats')}</h2>
    </header>
    <div class="report-grid">
        <div class="report-card" data-span="full">
            <div id="hourlystats-overviewchart" class="report-scroll" >
                <figure bind:clientWidth={width}>
                    <svg {width} {height}>
                        <ChartAxes
                            {xScale} {yScale}
                            {xTicks} {yTicks}
                            {width} {height}
                            xLabel={formatHour} yLabel={formatBG}
                            {padding}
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
                                <g class="hs-hour hs-range-{rangeFor(row.median)}">
                                    <line class="hs-whisker" x1="{cx}" x2="{cx}" y1="{yScale(row.whiskerHigh)}" y2="{yScale(row.whiskerLow)}"/>
                                    <line class="hs-whisker" x1="{cx - capHalf}" x2="{cx + capHalf}" y1="{yScale(row.whiskerHigh)}" y2="{yScale(row.whiskerHigh)}"/>
                                    <line class="hs-whisker" x1="{cx - capHalf}" x2="{cx + capHalf}" y1="{yScale(row.whiskerLow)}" y2="{yScale(row.whiskerLow)}"/>
                                    <rect class="hs-box" x="{bx}" y="{boxTop}" width="{boxWidth}" height="{boxHeight}"/>
                                    {#if row.median !== null && !isNaN(row.median)}
                                    <line class="hs-median" x1="{bx}" x2="{bx + boxWidth}" y1="{yScale(row.median)}" y2="{yScale(row.median)}"/>
                                    {/if}
                                    <rect
                                        class="percentile-hover-target"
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
                        <line class="hourlystats-hover-line" class:is-visible={hover !== null}
                              x1="{hoverX ?? 0}" x2="{hoverX ?? 0}"
                              y1="{padding.top}" y2="{height - padding.bottom}"/>
                    </svg>
                    <div class="hourlystats-tooltip" role="tooltip"
                         style="{tooltipStyle}">{@html tooltipHtml}</div>
                </figure>
            </div>
        </div>

        <div class="report-card" data-span="full">
            <h3>{translate('Data')}</h3>
            <div class="report-scroll">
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
            <h3>{translate('Hourly basal adjustments (U)')}</h3>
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
                            {#each xTicks as hour}
                                <th scope="col">{hour}</th>
                            {/each}
                        </tr>
                        </thead>
                        <tbody>
                        {#each basalRows as row (row.day)}
                            <tr>
                                <th scope="row">{localeDate(row.day)}</th>
                                {#each xTicks as hour}
                                    {@const
                                        cell = row.stats ? basalCell(row.stats.positive[hour], row.stats.negative[hour]) : null}
                                    <td class="{cell ? cell.cls : ''}">{@html cell ? cell.html : '<span title="' + translate('Not available') + '">—</span>'}</td>
                                {/each}
                            </tr>
                        {/each}
                        </tbody>
                        <tfoot>
                        <tr class="hourly-basal-average">
                            <th scope="row">{translate('Average')} {usableDays} {translate('days')}</th>
                            {#each averageCells as cell}
                                <td class="{cell.cls}">{@html cell.html}</td>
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
    :global {
        #hourlystats-overviewchart {position: relative;}

        #hourlystats-overviewchart figure {position: relative;}

        .hourlystats-hover-line {opacity: 0;fill: none;stroke-width: 1;stroke: var(--stroke-percentile-hover-line);stroke-dasharray: 3, 3;}
        .hourlystats-hover-line.is-visible {opacity: 1;}

        .hs-box {-webkit-print-color-adjust: exact;print-color-adjust: exact;}
        .hs-hour :is(.hs-whisker, .hs-box, .hs-median) {stroke: var(--hs-stroke);stroke-width: 1.25;}
        .hs-hour .hs-median {stroke-width: 2;}
        .hs-hour .hs-box {fill: var(--hs-fill);}
        .hs-range-neutral {--hs-stroke: var(--series-basal);--hs-fill: var(--series-hs-fill-neutral);}
        .hs-range-low {--hs-stroke: var(--series-hs-stroke-low);--hs-fill: var(--series-hs-fill-low);}
        .hs-range-high {--hs-stroke: var(--series-hs-stroke-high);--hs-fill: var(--series-hs-fill-high);}
        .hs-range-inrange {--hs-stroke: var(--series-hs-stroke-inrange);--hs-fill: var(--series-hs-fill-inrange);}

        /* tooltip */
        .hourlystats-tooltip {position: absolute;pointer-events: none;background: var(--bg-surface);border: 1px solid var(--border-hourlystats-tooltip);border-radius: 4px;box-shadow: 0 2px 6px var(--shadow-hourlystats-tooltip);padding: 6px 8px;font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;font-size: 11px;color: var(--text-hourlystats-tooltip);white-space: nowrap;z-index: 1000;display: none;}

        /* basal adjustments */
        .hourly-basal-table td span {display: block;line-height: 1.6; min-width: 6em;}
        .hourly-basal-table .basal-net {font-weight: 700;}
        .hourly-basal-table .is-negative .basal-net {color: var(--text-basal-net);}
        .hourly-basal-table .is-positive .basal-net {color: var(--text-is-positive-basal-net);}
        .hourly-basal-average .is-negative {background: var(--bg-is-negative);}
        .hourly-basal-average .is-positive {background: var(--bg-is-positive);}
        .hourly-basal-average .is-neutral {background: var(--bg-hourly-basal-unavailable);}
    }
</style>
