#!/usr/bin/env node
/**
 * Generate the test procedure.
 *
 * `docs/verification-matrix.json` is the authoritative source; this renders it two ways. The HTML
 * procedure is the controlled artifact that ships with a release: a tester opens it on the machine
 * under test, loads the automated results produced there, works through the manual steps, and
 * exports a completed report with every result mapped back to a requirement.
 *
 * The page is self-contained — the design tokens, the requirements, the steps, and all its
 * behaviour are inlined — because it has to open from a filesystem on a machine with no network
 * and no server, and because a procedure that depends on fetching something is a procedure that
 * fails an audit.
 *
 * Usage:
 *   node tools/build-test-procedure.mjs [--out dist]
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');


async function main() {
  const args = process.argv.slice(2);
  const outDir = resolve(ROOT, valueOf(args, '--out') || 'dist');

  const requirements = JSON.parse(await readFile(join(ROOT, 'docs/requirements.json'), 'utf8'));
  const matrix = JSON.parse(await readFile(join(ROOT, 'docs/verification-matrix.json'), 'utf8'));
  const manifest = JSON.parse(await readFile(join(ROOT, 'src/manifest.json'), 'utf8'));

  const tokens = [
    await readFile(join(ROOT, 'src/vendor/hfe/colors.css'), 'utf8'),
    await readFile(join(ROOT, 'src/vendor/hfe/typography.css'), 'utf8'),
  ].join('\n');

  const build = {
    version: manifest.version,
    commit: (await git('rev-parse', '--short', 'HEAD')).trim(),
    date: (await git('log', '-1', '--format=%cI')).trim(),
  };

  await mkdir(outDir, { recursive: true });

  const html = renderProcedure({ requirements, matrix, build, tokens });
  await writeFile(join(outDir, 'test-procedure.html'), html);
  console.log(`${join(outDir, 'test-procedure.html')}  ${(html.length / 1024).toFixed(0)} KB`);

  const markdown = renderChecklist({ requirements, matrix, build });
  await writeFile(join(ROOT, 'docs/MANUAL-TESTS.md'), markdown);
  console.log(`${join(ROOT, 'docs/MANUAL-TESTS.md')}  regenerated from the matrix`);
}

/* ================================================================ the HTML procedure */

function renderProcedure({ requirements, matrix, build, tokens }) {
  const data = JSON.stringify({ requirements, matrix, build })
    // Keep a literal </script> inside the data from ending the element early.
    .replace(/<\//g, '<\\/');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>SnipCite ${escapeHtml(build.version)} — Test Procedure</title>
<style>
${tokens}
${PROCEDURE_CSS}
</style>
</head>
<body>
<script id="procedure-data" type="application/json">${data}</script>

<main id="app">
  <noscript>
    <p class="warn">This procedure needs scripting enabled to record results. The steps themselves
    are listed in docs/MANUAL-TESTS.md, which is plain text and needs nothing.</p>
  </noscript>
</main>

<script>
${PROCEDURE_JS}
</script>
</body>
</html>
`;
}

const PROCEDURE_CSS = `
:root { color-scheme: light dark; }
* { box-sizing: border-box; }

body {
  margin: 0;
  padding: 0 0 80px;
  background: var(--bg);
  color: var(--text);
  font-family: var(--font-sans);
  font-size: var(--text-base);
  line-height: var(--line-height);
}

main { max-width: 1000px; margin: 0 auto; padding: 28px 20px; }

h1 { margin: 0 0 4px; font-size: var(--text-2xl); font-weight: var(--font-weight-bold);
     letter-spacing: var(--letter-spacing-tight); }
h2 { margin: 36px 0 10px; font-size: var(--text-xl); font-weight: var(--font-weight-semibold);
     padding-bottom: 6px; border-bottom: 1px solid var(--border); }
h3 { margin: 22px 0 8px; font-size: var(--text-lg); font-weight: var(--font-weight-semibold); }

p { margin: 8px 0; }
.muted { color: var(--text-muted); }
.small { font-size: var(--text-sm); }
.mono { font-family: var(--font-mono); font-size: var(--text-sm); }

.subtitle { margin: 0 0 20px; color: var(--text-muted); font-family: var(--font-mono);
            font-size: var(--text-xs); }

.panel { background: var(--bg-card); border: 1px solid var(--border); border-radius: 6px;
         padding: 14px 16px; margin: 14px 0; }

.warn { color: var(--warn); }

/* --- identification --- */
.fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 10px 14px; }
.field label { display: block; font-size: var(--text-xs); font-weight: var(--font-weight-semibold);
               text-transform: uppercase; letter-spacing: var(--letter-spacing-wide);
               color: var(--text-muted); margin-bottom: 3px; }
input[type="text"], input[type="date"], select, textarea {
  width: 100%; background: var(--bg); color: var(--text); border: 1px solid var(--border);
  border-radius: 4px; padding: 6px 8px; font-family: inherit; font-size: var(--text-base);
}
textarea { resize: vertical; min-height: 48px; }
input:focus-visible, select:focus-visible, textarea:focus-visible, button:focus-visible {
  outline: 2px solid var(--border-accent); outline-offset: 1px;
}

button {
  background: var(--bg-card-alt); color: var(--text); border: 1px solid var(--border);
  border-radius: 4px; padding: 7px 13px; font-family: inherit; font-size: var(--text-base);
  font-weight: var(--font-weight-medium); cursor: pointer;
}
button:hover { background: var(--hover-bg); }
button.primary { border-color: var(--border-accent); }

/* --- steps --- */
.step { border: 1px solid var(--border); border-left-width: 4px; border-radius: 6px;
        background: var(--bg-card); padding: 12px 14px; margin: 10px 0; }
.step.pass { border-left-color: var(--ok); }
.step.fail { border-left-color: var(--err); }
.step.notrun { border-left-color: var(--text-muted); }
.step.pending { border-left-color: var(--border-accent); }

.step-head { display: flex; flex-wrap: wrap; gap: 8px; align-items: baseline; }
.step-id { font-family: var(--font-mono); font-size: var(--text-sm); color: var(--info);
           font-weight: var(--font-weight-semibold); }
.step-title { font-weight: var(--font-weight-semibold); flex: 1 1 260px; }

.tag { font-size: var(--text-xs); padding: 1px 6px; border-radius: 3px;
       background: var(--badge-info-bg); color: var(--badge-info-fg); }
.tag.manual { background: var(--badge-warn-bg); color: var(--badge-warn-fg); }

.step dl { display: grid; grid-template-columns: max-content 1fr; gap: 3px 12px; margin: 10px 0 0; }
.step dt { font-size: var(--text-xs); font-weight: var(--font-weight-semibold);
           text-transform: uppercase; letter-spacing: var(--letter-spacing-wide);
           color: var(--text-muted); }
.step dd { margin: 0; }

.covers { margin-top: 8px; display: flex; flex-wrap: wrap; gap: 4px; }
.req-chip { font-family: var(--font-mono); font-size: var(--text-xs); padding: 1px 6px;
            border-radius: 3px; background: var(--bg-card-alt); color: var(--text-muted);
            border: 1px solid var(--border); }

.result-row { margin-top: 12px; display: flex; flex-wrap: wrap; gap: 14px; align-items: center;
              padding-top: 10px; border-top: 1px solid var(--border); }
.choices { display: flex; gap: 12px; }
.choices label { display: flex; align-items: center; gap: 5px; font-size: var(--text-sm); cursor: pointer; }
.evidence { margin-top: 8px; }
.evidence label { display: block; font-size: var(--text-xs); color: var(--text-muted); margin-bottom: 3px; }

.auto-detail { margin-top: 10px; padding: 8px 10px; background: var(--bg); border: 1px solid var(--border);
               border-radius: 4px; font-family: var(--font-mono); font-size: var(--text-xs);
               color: var(--text-muted); white-space: pre-wrap; overflow-x: auto; }

/* --- matrix --- */
table { width: 100%; border-collapse: collapse; font-size: var(--text-sm); }
th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--border);
         vertical-align: top; }
th { background: var(--th-bg); font-size: var(--text-xs); font-weight: var(--font-weight-semibold);
     text-transform: uppercase; letter-spacing: var(--letter-spacing-wide); color: var(--text-muted); }
td.id { font-family: var(--font-mono); white-space: nowrap; }
.status { font-weight: var(--font-weight-semibold); white-space: nowrap; }
.status.pass { color: var(--ok); }
.status.fail { color: var(--err); }
.status.notrun { color: var(--text-muted); }
.status.pending { color: var(--info); }

/* --- summary bar --- */
.summary { position: sticky; bottom: 0; background: var(--bg-card); border-top: 1px solid var(--border);
           padding: 10px 20px; display: flex; flex-wrap: wrap; gap: 16px; align-items: center;
           font-size: var(--text-sm); }
.summary .spacer { flex: 1 1 auto; }
.count { font-weight: var(--font-weight-semibold); }

@media print {
  .summary, .no-print { display: none; }
  .step { break-inside: avoid; }
  body { padding-bottom: 0; }
}
`;

const PROCEDURE_JS = String.raw`
(() => {
  const DATA = JSON.parse(document.getElementById('procedure-data').textContent);
  const STEPS = DATA.matrix.steps;
  const REQUIREMENTS = DATA.requirements.requirements;
  const STORAGE_KEY = 'snipcite-test-procedure/' + DATA.build.commit;

  const STATUSES = ['Pending', 'Pass', 'Fail', 'Not Run'];
  const CLASS = { Pending: 'pending', Pass: 'pass', Fail: 'fail', 'Not Run': 'notrun' };

  /** Everything a tester enters, plus anything imported from an automated run. */
  const state = load() || {
    tester: '', date: today(), environment: DATA.matrix.environments[0].id,
    machine: '', chrome: '', node: '', notes: '',
    steps: {},
    imported: null,
  };

  for (const step of STEPS) {
    if (!state.steps[step.id]) state.steps[step.id] = { status: 'Pending', evidence: '' };
  }

  const app = document.getElementById('app');
  render();

  /* ------------------------------------------------------------ rendering */

  function render() {
    app.replaceChildren();
    app.append(header(), identification(), instructions(), environments(), stepSections(), matrixSection());
    document.body.append(summaryBar());
    save();
  }

  function header() {
    const wrap = el('div');
    wrap.append(
      h('h1', 'SnipCite — Test Procedure'),
      el('p', 'subtitle',
        'version ' + DATA.build.version + '  ·  commit ' + DATA.build.commit +
        '  ·  built ' + DATA.build.date.slice(0, 10) +
        '  ·  ' + DATA.matrix.matrix_info.id + ' v' + DATA.matrix.matrix_info.version)
    );
    return wrap;
  }

  function identification() {
    const section = el('section');
    section.append(h('h2', '1. Test article and conditions'));

    const panel = el('div', 'panel');
    const fields = el('div', 'fields');

    fields.append(
      textField('Tester', 'tester'),
      dateField('Date', 'date'),
      selectField('Environment', 'environment',
        DATA.matrix.environments.map((e) => ({ value: e.id, label: e.name }))),
      textField('Machine', 'machine', 'make, model, operating system'),
      textField('Chrome version', 'chrome'),
      textField('Node version', 'node')
    );
    panel.append(fields);

    const row = el('div', 'result-row no-print');

    const importLabel = el('label', 'small');
    importLabel.htmlFor = 'import-results';
    importLabel.textContent = 'Load automated results:';

    const importInput = el('input');
    importInput.type = 'file';
    importInput.id = 'import-results';
    importInput.accept = '.json,application/json';
    importInput.addEventListener('change', async () => {
      const file = importInput.files && importInput.files[0];
      if (!file) return;
      try {
        applyResults(JSON.parse(await file.text()));
      } catch (err) {
        alert('That file could not be read as automated results.\n\n' + err.message);
      }
    });

    const status = el('span', 'small muted');
    status.textContent = state.imported
      ? 'Loaded ' + state.imported.count + ' automated results from ' + state.imported.finishedAt
      : 'None loaded. Run tools/run-suite.mjs on this machine first.';

    row.append(importLabel, importInput, status);
    panel.append(row);
    section.append(panel);
    return section;
  }

  function instructions() {
    const section = el('section');
    section.append(h('h2', '2. How to run this procedure'));

    const panel = el('div', 'panel');
    panel.append(
      el('p', '',
        'Run the automated steps first, on this machine, then load their results above. ' +
        'Automated results are evidence about the machine that produced them, so results from a ' +
        'developer\'s computer do not satisfy the production-like campaign.'),
      pre(
        '  node tools/run-suite.mjs --environment ' + state.environment + ' --out test-results.json'
      ),
      el('p', '',
        'Then work through the manual steps below, recording a result and what you observed for ' +
        'each. A step that could not be run — no second display, no Node on this machine — is ' +
        'Not Run with the reason, never Pass.'),
      el('p', 'small muted',
        'Progress is saved in this browser as you go, and the page needs no network. ' +
        'Export the report when finished; that file is the deliverable record.')
    );
    section.append(panel);
    return section;
  }

  function environments() {
    const section = el('section');
    section.append(h('h2', '3. Environments'));

    for (const env of DATA.matrix.environments) {
      const panel = el('div', 'panel');
      panel.append(h('h3', env.name), el('p', 'muted', env.description));

      const list = el('ul');
      for (const condition of env.preconditions) list.append(h('li', condition));
      panel.append(h('p', 'Preconditions:'), list);
      section.append(panel);
    }
    return section;
  }

  function stepSections() {
    const section = el('section');
    section.append(h('h2', '4. Test steps'));

    for (const env of DATA.matrix.environments) {
      const steps = STEPS.filter((s) => s.environment === env.id);
      if (!steps.length) continue;

      section.append(h('h3', env.name + ' — ' + steps.length + ' steps'));
      for (const step of steps) section.append(stepCard(step));
    }
    return section;
  }

  function stepCard(step) {
    const result = state.steps[step.id];
    const card = el('article', 'step ' + CLASS[result.status]);

    const head = el('div', 'step-head');
    head.append(
      el('span', 'step-id', step.id),
      el('span', 'step-title', step.title),
      el('span', 'tag' + (step.method === 'Manual' ? ' manual' : ''), step.method)
    );
    card.append(head);

    const dl = el('dl');
    dl.append(h('dt', 'Action'), h('dd', step.action));
    dl.append(h('dt', 'Expected'), h('dd', step.expected));
    if (step.command) {
      dl.append(h('dt', 'Command'), dd(pre('  ' + renderCommand(step.command))));
    }
    if (step.evidence) dl.append(h('dt', 'Record'), h('dd', step.evidence));
    card.append(dl);

    const covers = el('div', 'covers');
    covers.append(el('span', 'small muted', 'Verifies:'));
    for (const id of step.requirements) covers.append(el('span', 'req-chip', id));
    card.append(covers);

    const row = el('div', 'result-row');
    row.append(el('span', 'small muted', 'Result:'), choices(step.id));
    card.append(row);

    const evidence = el('div', 'evidence');
    const label = el('label', '', 'Observed');
    const area = el('textarea');
    area.value = result.evidence;
    area.placeholder = step.evidence || 'What was observed';
    area.addEventListener('input', () => { result.evidence = area.value; save(); });
    evidence.append(label, area);
    card.append(evidence);

    if (result.auto) {
      const detail = el('div', 'auto-detail');
      detail.textContent = result.auto;
      card.append(detail);
    }

    return card;
  }

  function choices(stepId) {
    const wrap = el('div', 'choices');
    for (const status of STATUSES) {
      const label = el('label');
      const radio = el('input');
      radio.type = 'radio';
      radio.name = 'status-' + stepId;
      radio.value = status;
      radio.checked = state.steps[stepId].status === status;
      radio.addEventListener('change', () => {
        state.steps[stepId].status = status;
        render();
      });
      label.append(radio, document.createTextNode(status));
      wrap.append(label);
    }
    return wrap;
  }

  function matrixSection() {
    const section = el('section');
    section.append(h('h2', '5. Verification cross-reference'));
    section.append(el('p', 'muted',
      'Every requirement, the steps that verify it, and the result those steps produced. A ' +
      'requirement is Pass only when every step covering it passed.'));

    const table = el('table');
    const thead = el('thead');
    const headRow = el('tr');
    for (const name of ['Requirement', 'Category', 'Method', 'Verified by', 'Status']) {
      headRow.append(h('th', name));
    }
    thead.append(headRow);
    table.append(thead);

    const tbody = el('tbody');
    for (const req of REQUIREMENTS) {
      const steps = STEPS.filter((s) => s.requirements.includes(req.id));
      const status = rollUp(steps.map((s) => state.steps[s.id].status));

      const row = el('tr');
      const idCell = el('td', 'id');
      idCell.append(el('div', '', req.id), el('div', 'small muted', req.priority));
      row.append(idCell);
      row.append(h('td', req.category));
      row.append(h('td', req.verification));

      const stepsCell = el('td', 'id small');
      stepsCell.textContent = steps.map((s) => s.id).join(', ');
      row.append(stepsCell);

      row.append(el('td', 'status ' + CLASS[status], status));
      tbody.append(row);
    }
    table.append(tbody);
    section.append(table);

    const notes = el('div', 'panel');
    const label = el('label', '', 'Overall remarks');
    const area = el('textarea');
    area.value = state.notes;
    area.placeholder = 'Deviations, limitations, anything a reader of this report should know';
    area.addEventListener('input', () => { state.notes = area.value; save(); });
    notes.append(h('h3', 'Remarks'), label, area);
    section.append(notes);

    return section;
  }

  /**
   * A requirement is only as verified as its weakest covering step. Any failure fails it; any
   * step still pending or not run leaves it short of Pass.
   */
  function rollUp(statuses) {
    if (!statuses.length) return 'Pending';
    if (statuses.includes('Fail')) return 'Fail';
    if (statuses.includes('Pending')) return 'Pending';
    if (statuses.includes('Not Run')) return 'Not Run';
    return 'Pass';
  }

  function summaryBar() {
    const existing = document.querySelector('.summary');
    if (existing) existing.remove();

    const bar = el('div', 'summary no-print');
    const counts = { Pass: 0, Fail: 0, 'Not Run': 0, Pending: 0 };
    for (const step of STEPS) counts[state.steps[step.id].status] += 1;

    const reqCounts = { Pass: 0, Fail: 0, 'Not Run': 0, Pending: 0 };
    for (const req of REQUIREMENTS) {
      const steps = STEPS.filter((s) => s.requirements.includes(req.id));
      reqCounts[rollUp(steps.map((s) => state.steps[s.id].status))] += 1;
    }

    bar.append(
      el('span', '', 'Steps: ' + summaryText(counts, STEPS.length)),
      el('span', '', 'Requirements: ' + summaryText(reqCounts, REQUIREMENTS.length)),
      el('span', 'spacer')
    );

    const exportHtml = el('button');
    exportHtml.type = 'button';
    exportHtml.className = 'primary';
    exportHtml.textContent = 'Export report';
    exportHtml.addEventListener('click', exportReport);

    const exportJson = el('button');
    exportJson.type = 'button';
    exportJson.textContent = 'Export JSON';
    exportJson.addEventListener('click', exportJsonReport);

    bar.append(exportJson, exportHtml);
    return bar;
  }

  function summaryText(counts, total) {
    return '<span>'.replace('<span>', '') +
      counts.Pass + ' pass, ' + counts.Fail + ' fail, ' +
      counts['Not Run'] + ' not run, ' + counts.Pending + ' pending of ' + total;
  }

  /* ------------------------------------------------------------ importing and exporting */

  function applyResults(report) {
    if (report.schema !== 'snipcite-test-results/1') {
      alert('That file is not a SnipCite automated results file.');
      return;
    }

    let applied = 0;
    for (const result of report.results || []) {
      const step = state.steps[result.id];
      if (!step) continue;
      step.status = result.status;
      step.evidence = result.detail || '';
      step.auto = (result.output || '').split('\n').slice(-12).join('\n');
      applied += 1;
    }

    state.environment = report.environment || state.environment;
    if (report.host) {
      state.machine = state.machine || (report.host.platform + ' (' + report.host.arch + ')');
      state.chrome = state.chrome || report.host.chrome;
      state.node = state.node || report.host.node;
    }
    state.imported = { count: applied, finishedAt: report.finishedAt };
    render();
  }

  function reportObject() {
    return {
      schema: 'snipcite-test-report/1',
      article: { product: 'SnipCite', version: DATA.build.version, commit: DATA.build.commit },
      matrix: DATA.matrix.matrix_info,
      conditions: {
        tester: state.tester, date: state.date, environment: state.environment,
        machine: state.machine, chrome: state.chrome, node: state.node,
      },
      steps: STEPS.map((step) => ({
        id: step.id, title: step.title, environment: step.environment, method: step.method,
        requirements: step.requirements,
        status: state.steps[step.id].status,
        evidence: state.steps[step.id].evidence,
      })),
      requirements: REQUIREMENTS.map((req) => {
        const steps = STEPS.filter((s) => s.requirements.includes(req.id));
        return {
          id: req.id, category: req.category, priority: req.priority,
          verification: req.verification, description: req.description,
          verifiedBy: steps.map((s) => s.id),
          status: rollUp(steps.map((s) => state.steps[s.id].status)),
        };
      }),
      remarks: state.notes,
      exportedAt: new Date().toISOString(),
    };
  }

  function exportJsonReport() {
    download(fileName('json'), JSON.stringify(reportObject(), null, 2), 'application/json');
  }

  /**
   * A standalone HTML report: the same information, with the controls removed, so it can be read,
   * printed, or filed without this page or any tooling.
   */
  function exportReport() {
    const report = reportObject();
    const rows = (items, cells) =>
      items.map((item) => '<tr>' + cells(item).map((c) => '<td>' + c + '</td>').join('') + '</tr>').join('\n');

    const html = '<!doctype html>\n<html lang="en"><head><meta charset="utf-8">' +
      '<title>SnipCite ' + esc(report.article.version) + ' — Test Report</title><style>' +
      REPORT_CSS + '</style></head><body><main>' +
      '<h1>SnipCite — Test Report</h1>' +
      '<p class="subtitle">' + esc(report.article.product) + ' ' + esc(report.article.version) +
        ' · commit ' + esc(report.article.commit) + ' · ' + esc(report.matrix.id) +
        ' v' + esc(report.matrix.version) + '</p>' +
      '<h2>Conditions</h2><table><tbody>' +
      Object.entries(report.conditions).map(([k, v]) =>
        '<tr><th>' + esc(k) + '</th><td>' + esc(v || '—') + '</td></tr>').join('') +
      '<tr><th>exported</th><td>' + esc(report.exportedAt) + '</td></tr>' +
      '</tbody></table>' +
      '<h2>Requirement verification</h2><table><thead><tr>' +
      '<th>Requirement</th><th>Category</th><th>Method</th><th>Verified by</th><th>Status</th>' +
      '</tr></thead><tbody>' +
      rows(report.requirements, (r) => [
        '<span class="mono">' + esc(r.id) + '</span><br><span class="small">' + esc(r.description) + '</span>',
        esc(r.category), esc(r.verification),
        '<span class="mono small">' + esc(r.verifiedBy.join(', ')) + '</span>',
        '<span class="status ' + r.status.toLowerCase().replace(' ', '') + '">' + esc(r.status) + '</span>',
      ]) +
      '</tbody></table>' +
      '<h2>Steps</h2><table><thead><tr>' +
      '<th>Step</th><th>Environment</th><th>Method</th><th>Status</th><th>Observed</th>' +
      '</tr></thead><tbody>' +
      rows(report.steps, (s) => [
        '<span class="mono">' + esc(s.id) + '</span><br><span class="small">' + esc(s.title) + '</span>',
        esc(s.environment), esc(s.method),
        '<span class="status ' + s.status.toLowerCase().replace(' ', '') + '">' + esc(s.status) + '</span>',
        '<span class="small">' + esc(s.evidence || '—') + '</span>',
      ]) +
      '</tbody></table>' +
      (report.remarks ? '<h2>Remarks</h2><p>' + esc(report.remarks) + '</p>' : '') +
      '</main></body></html>';

    download(fileName('html'), html, 'text/html');
  }

  const REPORT_CSS =
    'body{margin:0;padding:32px 20px;font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",' +
    'Roboto,sans-serif;color:#18181b;background:#fff}' +
    'main{max-width:1000px;margin:0 auto}' +
    'h1{font-size:24px;margin:0 0 4px}h2{font-size:17px;margin:28px 0 8px;border-bottom:1px solid #d4d4d8;padding-bottom:5px}' +
    '.subtitle{color:#71717a;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;margin:0 0 20px}' +
    'table{width:100%;border-collapse:collapse;font-size:13px;margin:8px 0}' +
    'th,td{text-align:left;padding:6px 8px;border-bottom:1px solid #e4e4e7;vertical-align:top}' +
    'thead th{background:#f4f4f5;font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:#71717a}' +
    'tbody th{width:140px;color:#71717a;font-weight:600}' +
    '.mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace}' +
    '.small{color:#71717a;font-size:12px}' +
    '.status{font-weight:600}.status.pass{color:#15803d}.status.fail{color:#b91c1c}' +
    '.status.notrun{color:#71717a}.status.pending{color:#1d4ed8}' +
    '@media print{body{padding:0}tr{break-inside:avoid}}';

  function fileName(extension) {
    const who = (state.tester || 'tester').replace(/[^A-Za-z0-9]+/g, '-').toLowerCase();
    return 'snipcite-' + DATA.build.version + '-' + state.environment + '-' + who + '.' + extension;
  }

  function download(name, text, type) {
    const url = URL.createObjectURL(new Blob([text], { type: type + ';charset=utf-8' }));
    const link = el('a');
    link.href = url;
    link.download = name;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  /* ------------------------------------------------------------ persistence and helpers */

  function save() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch { /* file:// may refuse */ }
  }

  function load() {
    try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null'); } catch { return null; }
  }

  function renderCommand(parts) {
    return parts
      .map((p) => (p === '{node}' ? 'node' : p === '{tests}' ? 'tests/*.test.mjs' : p))
      .join(' ');
  }

  function today() {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate());
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function h(tag, text) { return el(tag, '', text); }
  function dd(child) { const node = el('dd'); node.append(child); return node; }
  function pre(text) { const node = el('pre', 'auto-detail'); node.textContent = text; return node; }

  function textField(label, key, placeholder) {
    return inputField(label, key, 'text', placeholder);
  }
  function dateField(label, key) { return inputField(label, key, 'date'); }

  function inputField(labelText, key, type, placeholder) {
    const wrap = el('div', 'field');
    const label = el('label', '', labelText);
    const input = el('input');
    input.type = type;
    input.value = state[key] || '';
    if (placeholder) input.placeholder = placeholder;
    input.addEventListener('input', () => { state[key] = input.value; save(); });
    wrap.append(label, input);
    return wrap;
  }

  function selectField(labelText, key, options) {
    const wrap = el('div', 'field');
    const label = el('label', '', labelText);
    const select = el('select');
    for (const option of options) {
      const node = el('option', '', option.label);
      node.value = option.value;
      node.selected = state[key] === option.value;
      select.append(node);
    }
    select.addEventListener('change', () => { state[key] = select.value; render(); });
    wrap.append(label, select);
    return wrap;
  }

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
})();
`;

/* ================================================================ the markdown checklist */

function renderChecklist({ requirements, matrix, build }) {
  const lines = [];
  lines.push('# Manual checks');
  lines.push('');
  lines.push('<!-- Generated by tools/build-test-procedure.mjs from docs/verification-matrix.json.');
  lines.push('     Edit the matrix, not this file. -->');
  lines.push('');
  // Deliberately no commit hash. This file is committed, so stamping it with the current commit
  // would make it stale the moment it lands — it would name the commit before the one containing
  // it, and every build would leave the tree dirty. The HTML procedure is built per release and
  // not committed, so it carries the full stamp.
  lines.push(
    `Generated from \`${matrix.matrix_info.id}\` v${matrix.matrix_info.version} ` +
    `for SnipCite ${build.version}.`
  );
  lines.push('');
  lines.push(
    'This is the plain-text rendering. The controlled version is `test-procedure.html`, shipped ' +
    'with each release: it records results, maps them to requirements, and exports a report.'
  );
  lines.push('');

  for (const env of matrix.environments) {
    const steps = matrix.steps.filter((s) => s.environment === env.id);
    if (!steps.length) continue;

    lines.push('---');
    lines.push('');
    lines.push(`## ${env.name}`);
    lines.push('');
    lines.push(env.description);
    lines.push('');
    lines.push('**Preconditions**');
    lines.push('');
    for (const condition of env.preconditions) lines.push(`- ${condition}`);
    lines.push('');

    for (const step of steps) {
      lines.push(`### ${step.id} — ${step.title}`);
      lines.push('');
      lines.push(`*${step.method}. Verifies ${step.requirements.join(', ')}.*`);
      lines.push('');
      lines.push(`**Do:** ${step.action}`);
      lines.push('');
      if (step.command) {
        lines.push('```sh');
        lines.push(step.command.map((p) => (p === '{node}' ? 'node' : p === '{tests}' ? 'tests/*.test.mjs' : p)).join(' '));
        lines.push('```');
        lines.push('');
      }
      lines.push(`**Expect:** ${step.expected}`);
      lines.push('');
      if (step.evidence) {
        lines.push(`**Record:** ${step.evidence}`);
        lines.push('');
      }
    }
  }

  lines.push('---');
  lines.push('');
  lines.push('## Requirement coverage');
  lines.push('');
  lines.push('| Requirement | Category | Method | Verified by |');
  lines.push('|---|---|---|---|');
  for (const req of requirements.requirements) {
    const steps = matrix.steps.filter((s) => s.requirements.includes(req.id));
    lines.push(`| \`${req.id}\` | ${req.category} | ${req.verification} | ${steps.map((s) => s.id).join(', ')} |`);
  }
  lines.push('');
  lines.push(`${requirements.requirements.length} requirements, ${matrix.steps.length} steps.`);

  return `${lines.join('\n')}\n`;
}

/* ================================================================ helpers */

function escapeHtml(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

async function git(...args) {
  const { stdout } = await execFileAsync('git', args, { cwd: ROOT });
  return stdout;
}

function valueOf(args, flag) {
  const index = args.indexOf(flag);
  return index === -1 ? null : args[index + 1];
}

// Invoked last, deliberately. Top-level await runs this before the rest of the module body is
// evaluated, so a call placed above the constants it needs finds them still in their temporal
// dead zone. Keep the entry point at the bottom.
await main();
