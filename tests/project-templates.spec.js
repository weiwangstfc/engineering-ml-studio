// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 UK Research and Innovation (UKRI)
//
// C2: project templates. "Designed experiment or parametric study" pre-fills Project mode's own controls for the
// user's CSV (decided by Wei Wang, 2026-12-08: this template only, offered in stage 1 after loading). It trains
// nothing, unlocks nothing by itself and leaves every setting editable.
const { test, expect } = require('@playwright/test');
const path = require('path');

async function openProject(page) {
  await page.goto('/?localOnly=1');
  await page.waitForFunction(() => !!(window.LocalRegressionApp && window.EMSProjectShell && window.EMSProjectTemplates));
  await page.locator('.top-nav [data-nav="project"]').click();
}

function csv(rows, inputs) {
  const names = Array.from({ length: inputs }, (_, j) => `x${j + 1}`);
  const lines = [[...names, 'response'].join(',')];
  for (let i = 0; i < rows; i++) {
    const x = names.map((_, j) => ((i * (j + 3) * 7) % 23) / 4 + j);
    const y = x.reduce((sum, v, j) => sum + (j + 1) * v + 0.1 * v * v, 0) + ((i * 11) % 5) / 10;
    lines.push([...x, y.toFixed(4)].join(','));
  }
  return { name: `doe_${rows}x${inputs}.csv`, mimeType: 'text/csv', buffer: Buffer.from(lines.join('\n')) };
}

const card = page => page.locator('#projectTemplates [data-template="designed-experiment"]');

test.describe('C2 — project templates', () => {
  test('no template picker before a CSV is loaded', async ({ page }) => {
    await openProject(page);
    await expect(page.locator('#projectTemplates')).toBeHidden();
  });

  test('designed experiment: fills in the settings, trains nothing, and the settings train', async ({ page }) => {
    test.setTimeout(120_000);
    await openProject(page);
    await page.setInputFiles('#csvFile', path.join(__dirname, '..', 'examples', 'pipe_pressure_drop_sample.csv'));
    await expect(card(page)).toBeVisible();
    await expect(card(page).locator('[data-template-target]')).toHaveValue('pressure_drop_kpa');
    // Earlier choices the template must override.
    await page.evaluate(() => {
      const set = (id, v) => { const e = document.getElementById(id); e.value = v; e.dispatchEvent(new Event('change', { bubbles: true })); };
      set('randomTrainPct', '80'); set('randomValidationPct', '10'); set('randomTestPct', '10'); set('cvFolds', '3'); set('targetTransform', 'log');
    });
    await card(page).locator('[data-apply-template]').click();

    const s = await page.evaluate(() => {
      const st = window.LocalRegressionApp.state, v = id => document.getElementById(id) && document.getElementById(id).value;
      return {
        target: st.target, features: Array.from(st.selectedFeatures).sort(), artifact: Boolean(st.artifact),
        model: document.querySelector('#step-model input[name="modelType"]:checked').value,
        degree: v('polyDegree'), interactions: v('polyInteractions'), tuning: v('tuningMode'), transform: v('targetTransform'),
        compare: Array.from(document.querySelectorAll('input[name="comparisonModel"]:checked')).map(b => b.value).sort(),
        split: v('splitStrategy'), pct: [v('randomTrainPct'), v('randomValidationPct'), v('randomTestPct')], folds: v('cvFolds'), intervals: document.getElementById('enableUncertainty').checked, cv: document.getElementById('enableCV').checked,
        panel: window.EMSProjectShell.currentPanel()
      };
    });
    expect(s).toEqual({
      target: 'pressure_drop_kpa', artifact: false,
      features: ['dynamic_viscosity_pa_s', 'flow_velocity_m_s', 'fluid_density_kg_m3', 'pipe_diameter_m', 'pipe_length_m'],
      model: 'polynomial', degree: '2', interactions: 'true', tuning: 'manual', transform: 'none',
      compare: ['gp', 'linear', 'polynomial'], split: 'random', pct: ['60', '20', '20'], folds: '5', intervals: true, cv: true, panel: 'step-model'
    });
    const note = page.locator('#templateNote');
    await expect(note).toBeVisible();
    await expect(note).toContainText('Template applied: Designed experiment or parametric study. Nothing has been trained.');
    await expect(note).toContainText('with interaction terms');
    await expect(page.locator('#trainingStatus')).not.toContainText('complete');
    // The note and the chosen model are in view, not hidden above or in a collapsed group.
    await expect(note).toBeInViewport();
    await expect(page.locator('#step-model input[name="modelType"][value="polynomial"]')).toBeVisible();

    // The settings it filled in are a working configuration.
    await page.evaluate(() => window.EMSProjectShell.goToPanel('step-split'));
    await page.click('#trainBtn');
    await expect(page.locator('#trainingStatus')).toContainText('complete', { timeout: 90_000 });
    expect(await page.evaluate(() => window.LocalRegressionApp.state.artifact.modelType)).toBe('polynomial');
  });

  test('with few rows, interaction terms are left out and the note says why', async ({ page }) => {
    await openProject(page);
    await page.setInputFiles('#csvFile', csv(30, 4));   // about 18 training rows: 14 terms with interactions need 30
    await card(page).locator('[data-apply-template]').click();
    expect(await page.evaluate(() => document.getElementById('polyInteractions').value)).toBe('false');
    await expect(page.locator('#templateNote')).toContainText('Interaction terms are left out: with 4 inputs they need at least 30 training rows, and about 18 are available.');
  });

  test('with too few rows even for a quadratic, the note points to the other models', async ({ page }) => {
    await openProject(page);
    await page.setInputFiles('#csvFile', csv(20, 6));   // about 12 training rows: 12 terms need 26
    await card(page).locator('[data-apply-template]').click();
    await expect(page.locator('#templateNote')).toContainText('Even without interaction terms, a quadratic surface on 6 inputs needs at least 26 training rows');
    // Loading another CSV clears the note.
    await page.setInputFiles('#csvFile', path.join(__dirname, '..', 'examples', 'pipe_pressure_drop_sample.csv'));
    await expect(page.locator('#templateNote')).toBeHidden();
  });
});
