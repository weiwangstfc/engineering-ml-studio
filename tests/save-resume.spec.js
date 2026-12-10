// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 UK Research and Innovation (UKRI)
//
// C4: saving and reopening a project is obvious and reassuring. Presentation only: the project file is unchanged.
// - Save is disabled, with the reason, until there is something to save.
// - The top bar says whether the work is saved: "Not saved yet", "Unsaved changes", "Downloaded hh:mm · name".
// - Leaving with unsaved experiments asks first, unless Local recovery keeps a copy.
// - After saving and after opening, the message says what is in the file and which CSV to load again.
// - Home → "Open a saved project" goes straight to the file chooser.
const { test, expect } = require('@playwright/test');
const path = require('path');
const fs = require('fs');

const CSV = path.join(__dirname, '..', 'examples', 'pipe_pressure_drop_sample.csv');

async function openProject(page) {
  await page.addInitScript(() => { window.showSaveFilePicker = undefined; });   // ordinary downloads
  await page.goto('/?localOnly=1');
  await page.waitForFunction(() => !!(window.LocalRegressionApp && window.EMSProjectShell));
  await page.locator('.top-nav [data-nav="project"]').click();
}

async function train(page) {
  await page.setInputFiles('#csvFile', CSV);
  // Wait for the CSV to be parsed: until then stage 2 is locked and goToPanel (rightly) refuses to open it.
  await expect(page.locator('#targetColumn option', { hasText: 'pressure_drop_kpa' })).toHaveCount(1);
  await page.evaluate(() => window.EMSProjectShell.goToPanel('step-features'));
  await page.selectOption('#targetColumn', 'pressure_drop_kpa');
  await page.click('#autoFeaturesBtn');
  await page.evaluate(() => window.EMSProjectShell.goToPanel('step-split'));
  await page.click('#trainBtn');
  await expect(page.locator('#trainingStatus')).toContainText('complete', { timeout: 60_000 });
}

test.describe('C4 — save and resume', () => {
  test('save state is shown, leaving asks first, and reopening says what to load', async ({ page }) => {
    test.setTimeout(120_000);
    await openProject(page);
    const save = page.locator('#topbarSaveBtn'), status = page.locator('#projectSaveStatus');
    await expect(save).toBeDisabled();
    await expect(save).toHaveAttribute('title', /train a model first/);
    await expect(status).toHaveText('');

    await train(page);
    await expect(save).toBeEnabled();
    await expect(status).toHaveText('Not saved yet');
    await expect(status).toHaveClass(/unsaved/);

    // Leaving with an unsaved experiment: the browser asks. Staying keeps the work.
    let asked = null;
    page.once('dialog', dialog => { asked = dialog.type(); dialog.dismiss(); });
    await page.evaluate(() => { location.href = '/?localOnly=1&leaving=1'; }).catch(() => {});
    await expect.poll(() => asked).toBe('beforeunload');
    await expect(status).toHaveText('Not saved yet');

    // Save from the top bar.
    const [download] = await Promise.all([page.waitForEvent('download'), save.click()]);
    expect(download.suggestedFilename()).toBe('pipe_pressure_drop_sample.mlproject');
    await expect(status).toHaveText(/^Downloaded \d\d:\d\d · pipe_pressure_drop_sample\.mlproject$/);
    await expect(status).toHaveClass(/saved/);
    await expect(page.locator('.alert.success', { hasText: 'To continue later, use Open project' })).toContainText('load pipe_pressure_drop_sample.csv again');
    const file = path.join(test.info().outputDir, 'pipe.mlproject');
    await download.saveAs(file);

    // A second experiment makes the saved file out of date.
    await page.evaluate(() => window.EMSProjectShell.goToPanel('step-model'));
    await page.evaluate(() => { const r = document.querySelector('#step-model input[name="modelType"][value="ridge"]'); r.checked = true; r.dispatchEvent(new Event('change', { bubbles: true })); });
    await page.evaluate(() => window.EMSProjectShell.goToPanel('step-split'));
    await page.click('#trainBtn');
    await expect(page.locator('#trainingStatus')).toContainText('complete', { timeout: 60_000 });
    await expect(status).toHaveText('Unsaved changes');

    // Open the saved project in a fresh page: the message says what was restored and which CSV to load.
    const fresh = await page.context().newPage();
    await openProject(fresh);
    await fresh.setInputFiles('#projectFile', file);
    const opened = fresh.locator('.alert.success', { hasText: 'Opened pipe.mlproject' });
    await expect(opened).toContainText('1 experiment(s)');
    await expect(opened).toContainText('load pipe_pressure_drop_sample.csv again (stage 1)');
    await expect(fresh.locator('#projectSaveStatus')).toHaveText('Opened pipe.mlproject');
    // Nothing unsaved after opening: leaving does not ask.
    let freshAsked = false;
    fresh.on('dialog', dialog => { freshAsked = true; dialog.accept(); });
    await fresh.goto('/?localOnly=1&leaving=1');
    expect(freshAsked).toBe(false);
    expect(fs.existsSync(file)).toBe(true);
  });

  test('with Local recovery on, leaving does not ask', async ({ page }) => {
    test.setTimeout(120_000);
    await openProject(page);
    await page.evaluate(() => { const r = document.getElementById('recoveryEnabled'); if (!r.checked) r.click(); });
    await train(page);
    await expect(page.locator('#projectSaveStatus')).toHaveText('Not saved yet');
    let asked = false;
    page.on('dialog', dialog => { asked = true; dialog.accept(); });
    await page.goto('/?localOnly=1&leaving=1');
    expect(asked).toBe(false);
    await page.evaluate(() => window.LRSRecovery && window.LRSRecovery.setEnabled(false));
  });

  test('Home offers to open a saved project directly', async ({ page }) => {
    await page.goto('/?localOnly=1');
    await page.waitForFunction(() => !!(window.LocalRegressionApp && window.EMSProjectShell));
    await page.locator('.route-secondary-item summary').click();
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click('#homeOpenProjectBtn')]);
    expect(await chooser.element().getAttribute('id')).toBe('projectFile');
    await expect(page.locator('#projectStatusText')).toBeVisible();
  });
});
