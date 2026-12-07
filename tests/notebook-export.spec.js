// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 UK Research and Innovation (UKRI)
//
// B6: export a Project analysis as a Python notebook (js/notebook-export.js).
//
// The browser side of the check. Each case trains a model in Project mode and builds its notebook. The
// notebooks are kept in tests/fixtures/notebook-export/ and executed by tests/test_notebook_export.py, which
// checks that they run top to bottom and agree with the app (closed-form models: 1e-6 relative). Here the
// freshly built notebook is compared with the committed fixture, so a change to the exporter or to the app's
// results cannot leave the Python test running stale notebooks. To rewrite the fixtures after an intended
// change: UPDATE_NOTEBOOK_FIXTURES=1 npx playwright test tests/notebook-export.spec.js
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');

const EXAMPLES = path.join(__dirname, '..', 'examples');
const FIXTURES = path.join(__dirname, 'fixtures', 'notebook-export');
const UPDATE = process.env.UPDATE_NOTEBOOK_FIXTURES === '1';

// Each case: data file, target, model and the settings that exercise one part of the export.
const CASES = [
  { name: 'house_linear', file: 'house_prices_sample.csv', target: 'price', model: 'linear',
    set: { numericMissing: 'median', categoricalMissing: 'missing', targetTransform: 'log' } },
  { name: 'pipe_polynomial2', file: 'pipe_pressure_drop_sample.csv', target: 'pressure_drop_kpa', model: 'polynomial',
    set: { numericScaling: 'minmax', targetTransform: 'boxcox', polyDegree: '2', polyInteractions: 'true' } },
  { name: 'orifice_polynomial3', file: 'orifice_flow_sample.csv', target: 'flow_rate_m3_s', model: 'polynomial',
    set: { numericScaling: 'none', targetTransform: 'log10', polyDegree: '3', polyInteractions: 'false' } },
  { name: 'steel_ridge_tuned', file: 'steel_tensile_strength_sample.csv', target: 'yield_strength_mpa', model: 'ridge',
    set: { targetTransform: 'yeojohnson' }, tuning: 'grid' },
  { name: 'convective_ridge_bootstrap', file: 'convective_cooling_sample.csv', target: 'heat_dissipation_w', model: 'ridge',
    set: { targetTransform: 'sqrt', lambda: '0.5' }, percentages: [90, 3, 7] },
  { name: 'house_ridge_ordinal', file: 'house_prices_sample.csv', target: 'price', model: 'ridge',
    set: { numericMissing: 'drop', categoricalMissing: 'mode', categoricalEncoding: 'ordinal', lambda: '3' } },
  // Review finding (2026-12-07): two categories tie at the maxCategories cut, and the browser's locale order (b before C)
  // differs from code-point order (C before b). The time split fixes which rows are training rows.
  { name: 'tie_categories_linear', file: 'tie_categories.csv', dir: path.join(FIXTURES, 'data'), target: 'deflection_mm', model: 'linear',
    set: { maxCategories: '2' }, split: { strategy: 'time', timeColumn: 'seq' } },
  // B6b: the other nine models, fitted by scikit-learn in the notebook. Agreement measured, not asserted at 1e-6.
  { name: 'steel_elasticnet', file: 'steel_tensile_strength_sample.csv', target: 'yield_strength_mpa', model: 'elasticnet',
    set: { elasticLambda: '0.05', elasticL1Ratio: '0.5' } },
  { name: 'house_robust', file: 'house_prices_sample.csv', target: 'price', model: 'robust', set: { targetTransform: 'log' } },
  { name: 'pipe_tree', file: 'pipe_pressure_drop_sample.csv', target: 'pressure_drop_kpa', model: 'tree', set: {} },
  { name: 'steel_forest', file: 'steel_tensile_strength_sample.csv', target: 'yield_strength_mpa', model: 'forest', set: {} },
  { name: 'convective_gboost', file: 'convective_cooling_sample.csv', target: 'heat_dissipation_w', model: 'gboost', set: {} },
  { name: 'orifice_knn', file: 'orifice_flow_sample.csv', target: 'flow_rate_m3_s', model: 'knn', set: {} },
  // Review finding (2026-12-07): with uniform weighting the app averages only neighbours at distance zero when there are
  // any (every training row is its own); scikit-learn would average all k.
  { name: 'steel_knn_uniform_manhattan', file: 'steel_tensile_strength_sample.csv', target: 'yield_strength_mpa', model: 'knn',
    set: { knnWeighting: 'uniform', knnDistancePower: '1' } },
  { name: 'steel_quantile', file: 'steel_tensile_strength_sample.csv', target: 'yield_strength_mpa', model: 'quantile', set: {} },
  { name: 'pipe_gp', file: 'pipe_pressure_drop_sample.csv', target: 'pressure_drop_kpa', model: 'gp', set: {} },
  { name: 'steel_ann', file: 'steel_tensile_strength_sample.csv', target: 'yield_strength_mpa', model: 'ann', set: {} }
];

async function setValue(page, id, value) {
  await page.evaluate(([id, value]) => {
    const el = document.getElementById(id);
    if (!el) throw new Error(`No control #${id}`);
    el.value = value; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }));
  }, [id, value]);
}

async function train(page, c) {
  await page.goto('/?localOnly=1');
  await page.waitForFunction(() => !!(window.LocalRegressionApp && window.EMSProjectShell && window.EMSNotebookExport));
  await page.locator('.top-nav [data-nav="project"]').click();
  await page.setInputFiles('#csvFile', path.join(c.dir || EXAMPLES, c.file));
  await expect(page.locator('#targetColumn option', { hasText: c.target })).toHaveCount(1);
  await page.evaluate(() => window.EMSProjectShell.goToPanel('step-features'));
  await page.selectOption('#targetColumn', c.target);
  await page.click('#autoFeaturesBtn');
  await page.evaluate(() => window.EMSProjectShell.goToPanel('step-model'));
  await page.evaluate(model => { const r = document.querySelector(`#step-model input[name="modelType"][value="${model}"]`); r.checked = true; r.dispatchEvent(new Event('change', { bubbles: true })); }, c.model);
  await setValue(page, 'tuningMode', c.tuning || 'manual');
  for (const [id, value] of Object.entries(c.set)) await setValue(page, id, value);
  await page.evaluate(() => window.EMSProjectShell.goToPanel('step-split'));
  if (c.split) {
    await setValue(page, 'splitStrategy', c.split.strategy);
    await setValue(page, 'timeColumn', c.split.timeColumn);
  }
  if (c.percentages) {
    const [tr, va, te] = c.percentages;
    await setValue(page, 'randomTrainPct', String(tr)); await setValue(page, 'randomValidationPct', String(va)); await setValue(page, 'randomTestPct', String(te));
  }
  await page.click('#trainBtn');
  await expect(page.locator('#trainingStatus')).toContainText('complete', { timeout: 90_000 });
}

// The notebook with the fields that change on every run fixed, so it can be compared with the fixture.
async function buildFixtureNotebook(page) {
  return page.evaluate(() => {
    const a = window.LocalRegressionApp.state.artifact;
    const copy = { ...a, experimentId: 'fixture', createdAt: '2026-12-07T00:00:00.000Z' };
    return window.EMSNotebookExport.buildNotebook(copy, { exportedOn: '2026-12-07' });
  });
}

function settingsOf(notebook) {
  for (const cell of notebook.cells) {
    const src = cell.source.join('');
    const m = src.match(/SETTINGS = json\.loads\(r'''([\s\S]*?)'''\)/);
    if (m) return { cell, json: JSON.parse(m[1]) };
  }
  throw new Error('No SETTINGS cell');
}

// Numbers in the settings may differ in the last digits between machines; everything else must match.
function expectClose(actual, expected, where) {
  if (typeof expected === 'number' && typeof actual === 'number') {
    const scale = Math.max(Math.abs(expected), Math.abs(actual), 1e-300);
    expect(Math.abs(actual - expected) / scale, `${where}: ${actual} vs ${expected}`).toBeLessThan(1e-9);
  } else if (Array.isArray(expected)) {
    expect(Array.isArray(actual) && actual.length, `${where}: length`).toBe(expected.length);
    expected.forEach((v, i) => expectClose(actual[i], v, `${where}[${i}]`));
  } else if (expected && typeof expected === 'object') {
    expect(Object.keys(actual || {}).sort(), `${where}: keys`).toEqual(Object.keys(expected).sort());
    for (const k of Object.keys(expected)) expectClose(actual[k], expected[k], `${where}.${k}`);
  } else {
    expect(actual, where).toEqual(expected);
  }
}

test.describe('B6 — export a Project analysis as a Python notebook', () => {
  for (const c of CASES) {
    test(`${c.name}: the notebook matches its fixture and holds no data rows`, async ({ page }) => {
      test.setTimeout(150_000);
      await train(page, c);
      expect(await page.evaluate(() => window.EMSNotebookExport.unavailableReason(window.LocalRegressionApp.state.artifact))).toBeNull();
      const notebook = await buildFixtureNotebook(page);
      expect(notebook.nbformat).toBe(4);
      expect(notebook.metadata.engineering_ml_studio).toEqual({ exportVersion: 1, modelType: c.model, dataEmbedded: false });
      const text = JSON.stringify(notebook);
      expect(text).toContain('EMBEDDED_DATA = None');
      // No data rows: the third data line of the CSV does not appear, whole or as its first numbers.
      const line = fs.readFileSync(path.join(c.dir || EXAMPLES, c.file), 'utf8').split(/\r?\n/)[3];
      expect(text).not.toContain(line);
      const file = path.join(FIXTURES, `${c.name}.ipynb`);
      // One case also as the opt-in export with the data rows embedded, so that path is executed too.
      const embedded = c.name === 'house_linear' ? await page.evaluate(() => {
        const s = window.LocalRegressionApp.state, a = s.artifact;
        return window.EMSNotebookExport.buildNotebook({ ...a, experimentId: 'fixture', createdAt: '2026-12-07T00:00:00.000Z' },
          { exportedOn: '2026-12-07', embedData: { headers: s.headers, rows: s.rows } });
      }) : null;
      const embeddedFile = path.join(FIXTURES, `${c.name}_embedded.ipynb`);
      if (UPDATE) {
        fs.mkdirSync(FIXTURES, { recursive: true });
        fs.writeFileSync(file, JSON.stringify(notebook, null, 1) + '\n');
        if (embedded) fs.writeFileSync(embeddedFile, JSON.stringify(embedded, null, 1) + '\n');
        return;
      }
      if (embedded) {
        const saved = JSON.parse(fs.readFileSync(embeddedFile, 'utf8'));
        expect(saved.cells.map(cell => cell.source.join('')).filter(src => !src.includes('SETTINGS = json.loads')))
          .toEqual(embedded.cells.map(cell => cell.source.join('')).filter(src => !src.includes('SETTINGS = json.loads')));
      }
      expect(fs.existsSync(file), `missing fixture ${file}; run with UPDATE_NOTEBOOK_FIXTURES=1`).toBe(true);
      const fixture = JSON.parse(fs.readFileSync(file, 'utf8'));
      const fresh = settingsOf(notebook), saved = settingsOf(fixture);
      expectClose(fresh.json, saved.json, 'SETTINGS');
      expect(notebook.cells.length).toBe(fixture.cells.length);
      notebook.cells.forEach((cell, i) => {
        if (cell === fresh.cell) return;
        expect(cell.source.join(''), `cell ${i}`).toBe(fixture.cells[i].source.join(''));
      });
    });
  }

  test('the stage 5 button downloads the notebook; data rows only when the box is ticked; models that cannot be exported say why', async ({ page }) => {
    test.setTimeout(150_000);
    const c = CASES[0];
    await train(page, c);
    await page.evaluate(() => window.EMSProjectShell.goToPanel('step-diagnostics'));
    await page.evaluate(() => { const d = document.getElementById('evalSave'); if (d) d.open = true; });
    await expect(page.locator('#exportNotebookBtn')).toBeEnabled();
    const rawLine = fs.readFileSync(path.join(EXAMPLES, c.file), 'utf8').split(/\r?\n/)[3];

    let [download] = await Promise.all([page.waitForEvent('download'), page.click('#exportNotebookBtn')]);
    expect(download.suggestedFilename()).toBe('house_prices_sample_linear.ipynb');
    let notebook = JSON.parse(fs.readFileSync(await download.path(), 'utf8'));
    expect(notebook.metadata.engineering_ml_studio.dataEmbedded).toBe(false);
    expect(JSON.stringify(notebook)).not.toContain(rawLine.split(',')[0] + ',');

    await page.check('#notebookEmbedData');
    [download] = await Promise.all([page.waitForEvent('download'), page.click('#exportNotebookBtn')]);
    notebook = JSON.parse(fs.readFileSync(await download.path(), 'utf8'));
    expect(notebook.metadata.engineering_ml_studio.dataEmbedded).toBe(true);
    const all = notebook.cells.map(cell => cell.source.join('')).join('\n');
    expect(all).toContain('This notebook contains your data');
    const embedded = JSON.parse(all.match(/EMBEDDED_DATA = json\.loads\(r'''([\s\S]*?)'''\)/)[1]);
    expect(embedded.rows.length).toBe(400);
    expect(embedded.rows[2]).toEqual(rawLine.split(','));

    // A ridge model with lambda <= 0 is fitted by the app as ordinary least squares (kind 'linear'): refused, not mis-exported.
    expect(await page.evaluate(() => {
      const a = window.LocalRegressionApp.state.artifact;
      return window.EMSNotebookExport.unavailableReason({ ...a, modelType: 'ridge', model: { ...a.model, kind: 'linear' } });
    })).toContain('lambda');

    // A Gaussian-process model saved before 2026-11-29 (no target scaling recorded) is refused with the reason.
    expect(await page.evaluate(() => {
      const a = window.LocalRegressionApp.state.artifact;
      return window.EMSNotebookExport.unavailableReason({ ...a, modelType: 'gp', model: { kind: 'gp' } });
    })).toContain('earlier version');
  });
});
