<script>
  /**
   * Weekly Distribution ("success") view (REPORTS-concept_DE.md, Abschnitt 4.2,
   * Migrationsschritt 4). The report is rendered entirely in Svelte: the
   * presenter only computes the weekly quarters and pushes them here via
   * setData(), and this view draws the quarter grid table.
   */
  let {translate = (value) => value} = $props();

  let empty = $state(true);
  let rows = $state([]);

  export function setData (data) {
    empty = !!data.empty;
    rows = data.rows || [];
  }
</script>

<style>
  :global {
    /* Weekly Distribution: tint cells that are noticeably better or worse than average. */
    #success-placeholder .bad { background-color: var(--bg-bad); }
    #success-placeholder .good { background-color: var(--bg-good); }
    #success-placeholder th { width: 12%; }
  }
</style>

<section class="report" data-report="success">
  <header>
    <h2>{translate('Weekly Distribution')}</h2>
  </header>
  <div class="report-grid">
    <div class="report-card" data-span="full">
      <div class="report-scroll" id="success-grid">
        {#if empty}
          <p>{translate('There is not sufficient data to run this report. Select more days.')}</p>
        {:else}
          <table class="report-table">
            <thead>
              <tr>
                <th>{translate('Period')}</th>
                <th>{translate('Low')}</th>
                <th>{translate('In Range')}</th>
                <th>{translate('High')}</th>
                <th>{translate('Standard Deviation')}</th>
                <th>{translate('Low Quartile')}</th>
                <th>{translate('Average')}</th>
                <th>{translate('Upper Quartile')}</th>
              </tr>
            </thead>
            <tbody>
                {#each rows as row (row.starting)}
                <tr>
                  <th>{row.period}</th>
                  {#each row.cells as cell, cellIndex (cellIndex)}
                    <td class="{cell.cls}">{cell.text}</td>
                  {/each}
                </tr>
              {/each}
            </tbody>
          </table>
        {/if}
      </div>
    </div>
  </div>
</section>
