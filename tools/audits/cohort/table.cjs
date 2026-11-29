'use strict';
// Pages per operation (warm run; statements summed, and each statement shown) against N, from one or more sweep JSON files.
//   node tools/audits/cohort/table.cjs sweep-freeze.json [...]
const fs = require('node:fs');
for (const file of process.argv.slice(2)) {
  const r = JSON.parse(fs.readFileSync(file, 'utf8'));
  const ns = r.points.map(p => p.n);
  console.log(`\n### ${r.meta.probe}${r.meta.clinical ? ' + clinical ' + r.meta.clinical : ''} (PostgreSQL ${r.meta.server})\n`);
  console.log('| operation | ' + ns.map(n => 'N=' + n.toLocaleString('en')).join(' | ') + ' |');
  console.log('|---|' + ns.map(() => '---:').join('|') + '|');
  for (const op of Object.keys(r.points[0].ops)) {
    const cells = r.points.map(p => {
      const s = p.ops[op] || [];
      if (s.some(x => x.error || x.explainError)) return 'ERR';
      return s.length > 1 ? s.reduce((a, x) => a + x.pages, 0) + ' (' + s.map(x => x.pages).join('+') + ')' : String(s[0]?.pages ?? '');
    });
    const shas = [...new Set(r.points.flatMap(p => (p.ops[op] || []).map(x => x.sha)))].join(',');
    console.log(`| ${op} [${shas}] | ${cells.join(' | ')} |`);
  }
  console.log('| *storage_labels heap pages / labels* | ' + r.points.map(p => p.sizes.label_pages + ' / ' + p.sizes.labels).join(' | ') + ' |');
  console.log('| *controls (target sees, cross and unbound see nothing)* | ' + r.points.map(p => p.controls.pass ? 'pass' : 'FAIL ' + JSON.stringify(p.controls)).join(' | ') + ' |');
}
