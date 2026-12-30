<script>

    /**
     * Basal adjustment cell (REPORTS-concept_DE.md, Abschnitt 9.4). Renders one
     * table cell: the reduced basal, additional basal and net adjustment for an
     * hour (or a not-available dash). The cell data is computed by the caller
     * via basalCell(); this component owns the <td> plus its formatting and
     * styling, keeping HTML and unit formatting out of the JS templates.
     *
     * Props:
     *   cell      - { available, cls, net, positive, negative, increases?, reductions? }
     *   average   - true when the cell sits in the average row (adds background)
     *
     * translate/format come from the parent via setContext(basalCellContext).
     */
    let {
        cell
        , average = false
        , translate = (value) => value
        , format = {
            fixed: v => v
        }} = $props();

    function formatUnit(value) {
        return format.fixed(Math.abs(value) < .005 ? 0 : value, 2);
    }

    let cls = $derived(
        cell.available
            ? (Math.abs(cell.net) < .005 ? 'is-neutral' : cell.net < 0 ? 'is-negative' : 'is-positive')
            : ''
    );
</script>

<td class={[cls, { 'is-average': average }]}>
{#if cell.available}
    <span class="basal-reduced" title="{translate('Reduced basal')} / {translate('U')}">{formatUnit(cell.negative)}{cell.reductions !== undefined ? ' (' + cell.reductions + ')' : ''}</span>
    <span class="basal-added" title="{translate('Additional basal')} / {translate('U')}">{formatUnit(cell.positive)}{cell.increases !== undefined ? ' (' + cell.increases + ')' : ''}</span>
    <span class="basal-net" title="{translate('Net adjustment')} / {translate('U')}">{formatUnit(cell.net)}</span>
{:else}
    <span title="{translate('Not available')}">—</span>
{/if}
</td>

<style>
    span {display: block; line-height: 1.6; min-width: 6em;}
    span.basal-net {font-weight: 700;}
    td.is-negative span.basal-net {color: var(--text-basal-net);}
    td.is-positive span.basal-net {color: var(--text-is-positive-basal-net);}
    td.is-average.is-negative {background: var(--bg-is-negative);}
    td.is-average.is-positive {background: var(--bg-is-positive);}
    td.is-average.is-neutral {background: var(--bg-hourly-basal-unavailable);}
</style>
