// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 UK Research and Innovation (UKRI)
//
// Project templates (WORKPLAN C2). A template pre-fills Project mode for a common kind of engineering problem.
//
// Presentation-layer handoff, like continueInProject in js/explore.js: it sets Project mode's own controls and fires
// their change events, so app.js reacts exactly as if the user had made each choice. It writes no state directly,
// unlocks no stage (goToPanel refuses locked stages) and trains nothing. The saved-project schema is untouched.
//
// Templates offered (decided by Wei Wang, 2026-12-08): "Designed experiment or parametric study" only. The registry
// below is shaped so that further templates can be added.
(function (global) {
  'use strict';

  function el(id) { return document.getElementById(id); }
  function escapeHtml(value) {
    return String(value).replace(/[&<>'"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[c]));
  }
  function setValue(id, value) {
    const control = el(id);
    if (!control) return false;
    control.value = String(value);
    control.dispatchEvent(new Event('input', { bubbles: true }));
    control.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }
  function setChecked(control, checked) {
    if (!control || control.checked === checked) return;
    control.checked = checked;
    control.dispatchEvent(new Event('change', { bubbles: true }));
  }
  function appState() { return (global.LocalRegressionApp && global.LocalRegressionApp.state) || null; }

  // The polynomial response surface needs at least two training rows per coefficient (js/response-surface-core.js).
  function polynomialTerms(p, interactions) { return p + p + (interactions ? p * (p - 1) / 2 : 0); }

  const TEMPLATES = [{
    key: 'designed-experiment',
    title: 'Designed experiment or parametric study',
    summary: 'A smooth response measured or simulated over planned settings of a few inputs: a design of experiments, a ' +
      'parameter sweep, a set of simulation runs.',
    apply(target) {
      const notes = [];
      setValue('targetColumn', target);
      const auto = el('autoFeaturesBtn');
      if (auto) auto.click();
      setValue('targetTransform', 'none');
      const selected = document.querySelectorAll('#featureList input[data-feature]:checked').length;
      const s = appState(), rows = s ? s.rows.length : 0, trainingRows = Math.floor(rows * 0.6);
      // Model: a quadratic response surface, with interaction terms if the training rows can support them.
      const radio = document.querySelector('#step-model input[name="modelType"][value="polynomial"]');
      if (radio) { radio.checked = true; radio.dispatchEvent(new Event('change', { bubbles: true })); }
      setValue('tuningMode', 'manual');
      setValue('polyDegree', '2');
      let interactions = trainingRows >= 2 * (polynomialTerms(selected, true) + 1);
      setValue('polyInteractions', interactions ? 'true' : 'false');
      if (!interactions) {
        notes.push(trainingRows >= 2 * (polynomialTerms(selected, false) + 1)
          ? `Interaction terms are left out: with ${selected} inputs they need at least ${2 * (polynomialTerms(selected, true) + 1)} training rows, and about ${trainingRows} are available.`
          : `Even without interaction terms, a quadratic surface on ${selected} inputs needs at least ${2 * (polynomialTerms(selected, false) + 1)} training rows, and about ${trainingRows} are available: compare it with linear regression and the Gaussian process, or use fewer inputs.`);
      }
      // Baseline comparison: the three models that suit a smooth response.
      const compare = new Set(['linear', 'polynomial', 'gp']);
      document.querySelectorAll('input[name="comparisonModel"]').forEach(box => setChecked(box, compare.has(box.value)));
      // Validation: a random split (the planned runs are exchangeable), intervals and cross-validation.
      setValue('splitStrategy', 'random');
      setValue('randomTrainPct', 60); setValue('randomValidationPct', 20); setValue('randomTestPct', 20);
      setChecked(el('enableUncertainty'), true);
      setChecked(el('enableCV'), true);
      setValue('cvFolds', 5);
      return {
        settings: [
          `Target: ${target}; inputs: the ${selected} suggested input variables (identifier-like columns left out).`,
          `Model: polynomial response surface, degree 2${interactions ? ', with interaction terms' : ', without interaction terms'} — the classic surrogate for a designed experiment, written as an explicit equation.`,
          'Baseline comparison: linear regression (is the response curved at all?), the polynomial surface, and a Gaussian process (a flexible smooth fit with its own intervals).',
          'Split: random, 60% training, 20% validation, 20% test. Prediction intervals and 5-fold cross-validation are on.'
        ],
        notes
      };
    }
  }];

  function numericColumns() {
    const s = appState();
    if (!s) return [];
    return s.headers.filter(h => s.profiles[h] && s.profiles[h].type === 'numeric' && !s.profiles[h].idLike);
  }

  // Called by app.js after a CSV has loaded (and when Project mode resets). Renders the optional picker in stage 1.
  function render() {
    const host = el('projectTemplates');
    if (!host) return;
    const columns = numericColumns(), s = appState();
    if (!s || !s.rows.length || !columns.length) { host.hidden = true; host.innerHTML = ''; return; }
    const current = s.target && columns.includes(s.target) ? s.target : columns[columns.length - 1];
    host.hidden = false;
    host.innerHTML = `<h3>Start from a template <span class="step-optional">optional</span></h3>
      <p class="fine-print">A template fills in the settings that usually suit a kind of problem. It trains nothing: you check the settings, change any of them, and train when ready.</p>
      ${TEMPLATES.map(t => `<div class="template-card" data-template="${escapeHtml(t.key)}">
        <h4>${escapeHtml(t.title)}</h4><p>${escapeHtml(t.summary)}</p>
        <div class="action-row wrap compact">
          <label>Value to predict (target)<select data-template-target>${columns.map(c => `<option value="${escapeHtml(c)}"${c === current ? ' selected' : ''}>${escapeHtml(c)}</option>`).join('')}</select></label>
          <button type="button" class="button secondary" data-apply-template="${escapeHtml(t.key)}">Use this template</button>
        </div></div>`).join('')}`;
  }

  function showNote(template, result) {
    const host = el('templateNote');
    if (!host) return;
    host.hidden = false;
    host.innerHTML = `<strong>Template applied: ${escapeHtml(template.title)}.</strong> Nothing has been trained. Settings filled in:
      <ul>${result.settings.map(item => `<li>${escapeHtml(item)}</li>`).join('')}</ul>
      ${result.notes.map(item => `<p class="template-warning">${escapeHtml(item)}</p>`).join('')}
      <p>Check them, change any you like, then <em>Train</em> (stage 4, step 3) for the response surface alone, or <em>Train selected baseline models</em> to compare the three.</p>`;
  }

  function apply(key, target) {
    const template = TEMPLATES.find(t => t.key === key);
    if (!template || !target) return null;
    if (global.EMSProjectShell) global.EMSProjectShell.goToPanel('step-features');
    const result = template.apply(target);
    showNote(template, result);
    // Land on "Choose and train" if the lock cascade has opened it; goToPanel cannot skip a required stage.
    if (global.EMSProjectShell) global.EMSProjectShell.goToPanel('step-model');
    // Show the chosen model (it may sit in a collapsed group) and bring the note into view after the panel scroll.
    const chosen = document.querySelector('#step-model input[name="modelType"]:checked');
    for (let group = chosen && chosen.closest('details'); group; group = group.parentElement && group.parentElement.closest('details')) group.open = true;
    const note = el('templateNote');
    if (note) setTimeout(() => note.scrollIntoView({ block: 'start' }), 50);
    return result;
  }

  function wire() {
    const host = el('projectTemplates');
    if (!host || host.dataset.wired) return;
    host.dataset.wired = '1';
    host.addEventListener('click', event => {
      const button = event.target.closest('[data-apply-template]');
      if (!button) return;
      const card = button.closest('[data-template]'), select = card && card.querySelector('[data-template-target]');
      apply(button.dataset.applyTemplate, select && select.value);
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire); else wire();
  global.EMSProjectTemplates = Object.freeze({ templates: TEMPLATES.map(t => ({ key: t.key, title: t.title })), render, apply });
})(window);
