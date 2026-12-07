// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 UK Research and Innovation (UKRI)
//
// C5: the data-quality assistant's findings about an input variable offer a one-click "Exclude", with an undo.
// Findings that need another response (duplicate rows, missing targets, small dataset) have no button, and the
// target itself is never offered for exclusion.
const { test, expect } = require('@playwright/test');
const path = require('path');

async function openProject(page) {
  await page.goto('/?localOnly=1');
  await page.waitForFunction(() => !!(window.LocalRegressionApp && window.EMSProjectShell));
  await page.locator('.top-nav [data-nav="project"]').click();
}

async function chooseTarget(page, target) {
  await expect(page.locator('#targetColumn option', { hasText: target })).toHaveCount(1);
  await page.evaluate(() => window.EMSProjectShell.goToPanel('step-features'));
  await page.selectOption('#targetColumn', target);
}

const selected = page => page.evaluate(() => Array.from(window.LocalRegressionApp.state.selectedFeatures).sort());

test.describe('C5 — data-quality findings can be acted on in one click', () => {
  test('an ID-like input is excluded with one click, and can be included again', async ({ page }) => {
    await openProject(page);
    await page.setInputFiles('#csvFile', path.join(__dirname, '..', 'examples', 'house_prices_sample.csv'));
    await chooseTarget(page, 'price');
    await page.click('#autoFeaturesBtn');
    expect(await selected(page)).not.toContain('property_id');
    // The user ticks the identifier anyway: the assistant flags it and offers to exclude it.
    await page.check('#featureList input[data-feature="property_id"]');
    const exclude = page.locator('#dataQualityTable tr', { hasText: 'ID-like feature selected: property_id' }).locator('button[data-exclude-feature="property_id"]');
    await expect(exclude).toHaveText('Exclude property_id');
    await exclude.click();
    expect(await selected(page)).not.toContain('property_id');
    await expect(page.locator('#featureList input[data-feature="property_id"]')).not.toBeChecked();
    await expect(page.locator('#dataQualityTable')).not.toContainText('ID-like feature selected: property_id');
    await expect(page.locator('#dataQualityActionStatus')).toContainText('Excluded property_id from the input variables.');
    // Undo.
    await page.click('#dataQualityActionStatus button[data-include-feature="property_id"]');
    expect(await selected(page)).toContain('property_id');
    await expect(page.locator('#dataQualityTable')).toContainText('ID-like feature selected: property_id');
    await expect(page.locator('#dataQualityActionStatus')).toContainText('Included property_id again.');
  });

  test('constant and leaking inputs get a button; duplicates and the target do not', async ({ page }) => {
    await openProject(page);
    const lines = ['load_kn,constant_col,copy_of_target,deflection_mm'];
    for (let i = 0; i < 60; i++) {
      const load = (1 + (i * 37) % 50) / 5, y = (1.3 * load + ((i * 13) % 7) / 10).toFixed(3);
      lines.push(`${load},7,${y},${y}`);
    }
    lines.push(lines[1], lines[2]);   // two duplicate rows
    await page.setInputFiles('#csvFile', { name: 'quality.csv', mimeType: 'text/csv', buffer: Buffer.from(lines.join('\n')) });
    await chooseTarget(page, 'deflection_mm');
    for (const name of ['load_kn', 'constant_col', 'copy_of_target']) {
      const box = page.locator(`#featureList input[data-feature="${name}"]`);
      if (!(await box.isChecked())) await box.check();
    }
    const table = page.locator('#dataQualityTable');
    await expect(table).toContainText('Duplicate rows detected');
    await expect(table.locator('button[data-exclude-feature="constant_col"]')).toHaveCount(1);
    await expect(table.locator('button[data-exclude-feature="copy_of_target"]')).toHaveCount(1);
    await expect(table.locator('button[data-exclude-feature="deflection_mm"]')).toHaveCount(0);
    await expect(table.locator('tr', { hasText: 'Duplicate rows detected' }).locator('button')).toHaveCount(0);

    await table.locator('button[data-exclude-feature="copy_of_target"]').click();
    await table.locator('button[data-exclude-feature="constant_col"]').click();
    expect(await selected(page)).toEqual(['load_kn']);
    await expect(table).not.toContainText('Possible target leakage');
    await expect(table).not.toContainText('Constant selected column');
    await expect(page.locator('#dataQualityActionStatus')).toContainText('Excluded constant_col');
  });
});
