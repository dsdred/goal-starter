'use strict';
const path = require('path');
const H = require('./harness.cjs');

const PORT = 19476;
const BASE = `http://127.0.0.1:${PORT}`;

module.exports = { BASE };

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function poll(pred, timeoutMs, intervalMs = 300) {
  const start = Date.now();
  for (;;) {
    const v = await pred();
    if (v) return v;
    if (Date.now() - start > timeoutMs) return null;
    await sleep(intervalMs);
  }
}

// autostartLayout measures the pipeline form head against the final OWNER-UX-02
// Owner contract: the AutoStart caption label sits ABOVE its switch, the Name
// label above its input, both labels on one level, the two groups share the same
// `.pl-form-head` horizontal row (AutoStart compact left, Name filling the rest)
// and Models starts on the next row at the full form width. No helper text may
// render in the form. Structural/computed-layout relations only — no
// pixel-perfect coordinates.
async function autostartLayout(page) {
  return page.evaluate(() => {
    const form = document.getElementById('pipeline-form');
    const switchLabel = form.querySelector('label.pipeline-autostart');
    const group = switchLabel.closest('.form-group');
    const head = group.parentElement;
    const caption = group.querySelector('label[data-i18n="pipelines.field.active"]');
    const nameInput = document.getElementById('pl-name');
    const nameGroup = nameInput.closest('.form-group');
    const nameLabel = nameGroup.querySelector('label');
    const modelsGroup = document.getElementById('pl-models-container').closest('.form-group');
    const sw = switchLabel.getBoundingClientRect();
    const c = caption.getBoundingClientRect();
    const nl = nameLabel.getBoundingClientRect();
    const ni = nameInput.getBoundingClientRect();
    const g = group.getBoundingClientRect();
    const n = nameGroup.getBoundingClientRect();
    const m = modelsGroup.getBoundingClientRect();
    const h = head.getBoundingClientRect();
    const overlap = Math.max(g.top, n.top) < Math.min(g.bottom, n.bottom);
    return {
      headClass: head.className,
      // 1-2: caption label above the switch, in the same column
      captionAboveSwitch: c.bottom <= sw.top + 1 && Math.abs(c.left - sw.left) < 2 && sw.top > c.top,
      // 3: Name label above the Name input
      nameLabelAboveInput: nl.bottom <= ni.top + 1 && ni.top > nl.top,
      // 4: both captions read on one visual level
      labelsSameLevel: Math.abs(c.top - nl.top) < 2,
      // 5: the switch is not stretched toward the Name input box
      switchNotStretched: sw.width < ni.width && sw.height <= ni.height + 1,
      // 6: the AutoStart group bottom hugs the switch (no leftover height, no helper)
      noLeftoverHeight: Math.abs(g.bottom - sw.bottom) < 1,
      captionDisplay: getComputedStyle(caption).display,
      switchLabelDisplay: getComputedStyle(switchLabel).display,
      captionTop: Math.round(c.top),
      switchTop: Math.round(sw.top),
      switchBottom: Math.round(sw.bottom),
      switchWidth: Math.round(sw.width),
      nameInputTop: Math.round(ni.top),
      nameLabelTop: Math.round(nl.top),
      groupLeft: g.left,
      groupTop: Math.round(g.top),
      groupWidth: Math.round(g.width),
      groupBottom: g.bottom,
      nameLeft: n.left,
      nameTop: Math.round(n.top),
      nameWidth: Math.round(n.width),
      nameInputWidth: Math.round(ni.width),
      modelsLeft: m.left,
      modelsTop: Math.round(m.top),
      modelsWidth: Math.round(m.width),
      headWidth: Math.round(h.width),
      hintText: (form.querySelector('.hint') || null) ? form.querySelector('.hint').textContent.trim() : null,
      hintCountInForm: form.querySelectorAll('.hint').length,
      hintInAutoStartGroup: !!group.querySelector('.hint'),
      sameRow: overlap,
      autoLeftOfName: g.right <= n.left + 1,
      autoCompact: g.width < n.width,
      rowSpansForm: Math.abs(h.width - m.width) < 2 && Math.abs(h.left - m.left) < 1,
      nameReachesEdge: Math.abs(n.right - m.right) < 2,
      modelsBelowRow: m.top >= Math.max(g.bottom, n.bottom) - 1,
      labelText: caption.textContent.trim(),
      checked: switchLabel.querySelector('input[type=checkbox]').checked,
    };
  });
}

async function main() {
  const ws = H.makeWorkspace('pipeline');
  const goalBin = H.buildGoal(ws);
  const fakeRt = H.buildFakeRuntime(ws);
  const fakeRtDir = path.dirname(fakeRt);

  H.writeConfig(ws, {
    webPort: PORT,
    authEnabled: false,
    runtimes: [{
      id: 'rt-fake',
      name: 'Fake Runtime',
      executable: fakeRt,
      workingDirectory: fakeRtDir,
    }],
  });

  const server = H.startServer(goalBin, ws);
  const started = await H.waitForHealth(BASE);
  if (!started) {
    console.error('Server failed to start. Output:', server.output);
    await server.stop();
    process.exit(1);
  }
  console.log('Server started (auth OFF).\n');

  const api = (method, urlPath, body) => H.api(BASE, method, urlPath, body);

  // Two stoppable models (fake-runtime "infinite" mode: runs until stopped).
  const mA = await api('POST', '/api/v1/models', { name: 'Pipe Model A', runtime_id: 'rt-fake', args: ['infinite'] });
  const mB = await api('POST', '/api/v1/models', { name: 'Pipe Model B', runtime_id: 'rt-fake', args: ['infinite'] });
  const idA = mA.data && mA.data.id;
  const idB = mB.data && mB.data.id;

  const pipelineInstances = async () => (await api('GET', '/api/v1/instances')).data.filter(i => i.pipeline_id);
  const runningFor = async (pipeId) => (await pipelineInstances()).filter(i => i.pipeline_id === pipeId && i.state === 'running');

  const browser = await H.launchBrowser();
  const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const page = await ctx.newPage();
  const suite = H.newSuite('PIPELINE (linear builder UI + lifecycle + responsive + i18n)');
  suite.watchPage(page);

  // The pipeline list uses the Models-style inline icon strip (no overflow
  // "…" menu), so an action is a direct icon button whose onclick names the
  // handler (startPipeline / stopPipeline / restartPipeline / editPipeline /
  // deletePipeline). Both the desktop table row and the mobile card render a
  // copy of the strip; at a given viewport exactly one is rendered (the other is
  // display:none), so filter to the visible icon button and click it directly.
  const actionClick = async (scopeSel, onclickSubstr) => {
    const btn = page.locator(scopeSel + ' .icon-btn[onclick*="' + onclickSubstr + '"]').filter({ visible: true }).first();
    await btn.click({ timeout: 3000 });
    await page.waitForTimeout(150);
  };

  // The segmented args control hides its radio inputs (the label span is the
  // clickable surface), so select an option by clicking its label.
  const segClick = (scope, value) => scope.locator('.pl-seg-item:has(input[value="' + value + '"])').first().click();

  // Regression guard for the linear builder: no decorative connectors, one block
  // per entry, bounded block width, and no generated JavaScript source leaked
  // into the visible DOM (a class of prior Owner defects).
  const builderGuard = async (expectedBlocks) => page.evaluate((expected) => {
    const container = document.querySelector('#pl-models-container');
    const connectors = Array.from(container ? container.querySelectorAll('.pl-connector') : []);
    const blocks = Array.from(container ? container.querySelectorAll('.pl-block') : []);
    const rect = (el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; };
    const issues = [];
    if (connectors.length !== 0) issues.push('connectors=' + connectors.length);
    if (blocks.length !== expected) issues.push('blocks=' + blocks.length);
    blocks.forEach((b, i) => {
      const r = rect(b);
      if (r.width < 100 || r.width > 1200) issues.push(`b${i}.width=${r.width}`);
    });
    const visibleText = ((container && container.innerText) || '') + '\n' + (document.body ? document.body.innerText : '');
    const leaked = ['html +=', 'html+=', 'function renderPlBuilder', '<div class="pl-connector"']
      .filter((s) => visibleText.includes(s));
    if (leaked.length) issues.push('leaked=' + leaked.join(','));
    return { ok: issues.length === 0, issues, connectors: connectors.length, blocks: blocks.length };
  }, expectedBlocks);

  let pipeId = null;
  let ok = false;
  try {
    suite.log('Seed: model A created', mA.status === 201, `status=${mA.status}`);
    suite.log('Seed: model B created', mB.status === 201, `status=${mB.status}`);

    // ═══ SECTION 1: Empty state ═══
    await page.goto(BASE, { waitUntil: 'networkidle' });
    await page.waitForTimeout(800);
    await page.evaluate(() => window.navigate('pipelines'));
    await page.waitForTimeout(500);
    suite.log('1.1 Empty state visible', await page.locator('#pipelines-empty').isVisible());
    suite.log('1.2 List empty when no pipelines', (await page.locator('#pipeline-list .model-row').count()) === 0);
    suite.log('1.3 Empty-state description line present', await page.locator('#pipelines-empty .empty-state-desc').isVisible());
    await H.screenshot(page, ws, '01-pipelines-empty');

    // ═══ SECTION 2: Create pipeline via the linear builder ═══
    await page.click('#view-pipelines .view-header .btn-primary');
    await page.waitForTimeout(400);
    suite.log('2.1 Create modal opens', await page.locator('#pipeline-modal').evaluate(el => getComputedStyle(el).display === 'flex'));
    const block0 = page.locator('#pl-models-container .pl-block').nth(0);
    suite.log('2.2 One default block present', (await page.locator('#pl-models-container .pl-block').count()) === 1);
    const guard1 = await builderGuard(1);
    suite.log('2.2b No connectors + bounded blocks + no leaked source (1 block)', guard1.ok, `connectors=${guard1.connectors} issues=${guard1.issues.join(',') || 'none'}`);
    // (linear builder) each block shows an order number and is a labeled listitem.
    const stepText = ((await block0.locator('.pl-step').first().textContent() || '').trim());
    suite.log('2.3 Block shows order number "1"', stepText === '1', `step=${JSON.stringify(stepText)}`);
    const blockRole = (await block0.getAttribute('role')) || '';
    const blockLabel = (await block0.getAttribute('aria-label')) || '';
    suite.log('2.4 Block is an accessible labeled listitem', blockRole === 'listitem' && blockLabel.length > 0, `role=${blockRole} label=${JSON.stringify(blockLabel)}`);
    // (args UX) compact segmented control [From model | Custom]; From model is
    // the default and hides the textarea.
    const segRadios = await block0.locator('.pl-args-radio').count();
    const segFromModelChecked = await block0.locator('.pl-args-radio[value="model"]').isChecked();
    suite.log('2.5 Segmented args control with 2 options, "From model" default', segRadios === 2 && segFromModelChecked, `radios=${segRadios} fromChecked=${segFromModelChecked}`);
    suite.log('2.6 "From model" hides the custom args textarea', (await block0.locator('.pl-args-input').count()) === 0);
    // (AutoStart reconciliation) the per-block "Model autostart" control is gone:
    // an Active pipeline launches every entry, so there is no per-entry autostart
    // toggle in the builder anymore.
    const blockAutoToggles = await page.locator('#pl-models-container .pl-autostart').count();
    const blockAutoLabels = await page.locator('#pl-models-container .pl-autostart-label').count();
    suite.log('2.7 No per-block autostart control in the builder', blockAutoToggles === 0 && blockAutoLabels === 0, `toggles=${blockAutoToggles} labels=${blockAutoLabels}`);
    // The pipeline-level Active toggle remains (the single autostart setting),
    // captioned by the block label above the switch (OWNER-UX-02).
    const pipeAutoDom = ((await page.locator('#pipeline-form label[data-i18n="pipelines.field.active"]').first().textContent() || '').trim());
    suite.log('2.8 Pipeline-level Active toggle present in the form head', pipeAutoDom !== '', `pipe=${JSON.stringify(pipeAutoDom)}`);
    // (reorder) chevron up/down icon buttons with tooltips/aria-labels; with a
    // single block BOTH are disabled (boundary).
    const moveBtns = await block0.locator('.pl-act-up, .pl-act-down').count();
    const moveLabeled = await block0.locator('.pl-act-up, .pl-act-down').evaluateAll(els => els.every(e => (e.getAttribute('aria-label') || '').length > 0 && (e.getAttribute('title') || '').length > 0));
    const upDisabled = await block0.locator('.pl-act-up').isDisabled();
    const downDisabled = await block0.locator('.pl-act-down').isDisabled();
    suite.log('2.10 Reorder up/down present + accessible', moveBtns === 2 && moveLabeled, `btns=${moveBtns} labeled=${moveLabeled}`);
    suite.log('2.11 Single block: up AND down disabled (boundary)', upDisabled && downDisabled, `up=${upDisabled} down=${downDisabled}`);
    // (remove) destructive icon button, accessible.
    const removeLbl = (await block0.locator('.pl-act-remove').getAttribute('aria-label')) || '';
    suite.log('2.12 Remove-block button is accessible (labeled)', removeLbl.length > 0, `label=${JSON.stringify(removeLbl)}`);
    // (drag) the drag handle is present, draggable, and accessible.
    const dragEl = block0.locator('.pl-drag');
    const dragCount = await dragEl.count();
    const dragAttr = dragCount > 0 ? (await dragEl.first().getAttribute('draggable')) : '';
    const dragLbl = dragCount > 0 ? ((await dragEl.first().getAttribute('aria-label')) || '') : '';
    suite.log('2.9 Drag handle present, draggable, and labeled', dragCount === 1 && dragAttr === 'true' && dragLbl.length > 0, `count=${dragCount} draggable=${dragAttr} label=${JSON.stringify(dragLbl)}`);
    // (add) continuation control at the end.
    const addText = ((await page.locator('#pl-models-container .pl-add').first().textContent() || '').trim());
    const addKey = await page.evaluate(() => t('pipelines.btn.add_model'));
    suite.log('2.13 Add-model continuation control present', addText === addKey && addText !== '', `text=${JSON.stringify(addText)}`);

    // ── (OWNER-UX-02) form head: AutoStart label ABOVE its toggle, Name label
    // above its input, both groups on ONE row, Models below ──
    const layCreate = await autostartLayout(page);
    suite.log('2.13a AutoStart label sits above the toggle', layCreate.captionAboveSwitch === true, `captionTop=${layCreate.captionTop} switchTop=${layCreate.switchTop}`);
    suite.log('2.13a2 Name label sits above the Name input', layCreate.nameLabelAboveInput === true, `nameLabelTop=${layCreate.nameLabelTop} nameInputTop=${layCreate.nameInputTop}`);
    suite.log('2.13a3 The two labels start on the same visual level', layCreate.labelsSameLevel === true, `autoCaptionTop=${layCreate.captionTop} nameCaptionTop=${layCreate.nameLabelTop}`);
    suite.log('2.13a4 The toggle is not stretched toward the Name input', layCreate.switchNotStretched === true, `switch=${layCreate.switchWidth}px wide, nameInput=${layCreate.nameInputWidth}px`);
    suite.log('2.13b AutoStart and Name occupy the same horizontal row', layCreate.headClass.includes('pl-form-head') && layCreate.sameRow === true && layCreate.autoLeftOfName === true, `sameRow=${layCreate.sameRow} autoRight<nameLeft=${layCreate.autoLeftOfName} head=${JSON.stringify(layCreate.headClass)}`);
    suite.log('2.13b2 AutoStart column stays compact, Name fills the rest', layCreate.autoCompact === true && layCreate.groupWidth < layCreate.headWidth * 0.5 && layCreate.nameInputWidth >= 200, `auto=${layCreate.groupWidth}px name=${layCreate.nameWidth}px input=${layCreate.nameInputWidth}px head=${layCreate.headWidth}px`);
    suite.log('2.13b3 Models starts on the next row at full form width', layCreate.modelsBelowRow === true && layCreate.rowSpansForm === true && layCreate.nameReachesEdge === true, `modelsLeft=${layCreate.modelsLeft} modelsWidth=${layCreate.modelsWidth} headWidth=${layCreate.headWidth} nameRight-aligned=${layCreate.nameReachesEdge}`);
    suite.log('2.13c No helper text under AutoStart in the pipeline form', layCreate.hintInAutoStartGroup === false && layCreate.hintCountInForm === 0, `inGroup=${layCreate.hintInAutoStartGroup} formHints=${layCreate.hintCountInForm} hintText=${JSON.stringify(layCreate.hintText)}`);
    suite.log('2.13d AutoStart caption is localized by GoAl', layCreate.labelText === (await page.evaluate(() => t('pipelines.field.active'))), `label=${JSON.stringify(layCreate.labelText)}`);
    // The caption label and the switch label both target #pl-active: clicking
    // either still toggles the same checkbox (semantics unchanged).
    await page.click('#pipeline-form label[data-i18n="pipelines.field.active"]');
    suite.log('2.13e Clicking the AutoStart label toggles the setting', (await autostartLayout(page)).checked === true);
    await page.click('#pipeline-form label[data-i18n="pipelines.field.active"]');
    suite.log('2.13f Clicking again toggles it back', (await autostartLayout(page)).checked === false);
    const layNoGap = await autostartLayout(page);
    suite.log('2.13g No leftover height under the AutoStart toggle', layNoGap.noLeftoverHeight === true && layNoGap.hintInAutoStartGroup === false, `groupBottom=${Math.round(layNoGap.groupBottom)} switchBottom=${layNoGap.switchBottom}`);
    // Fourth required variant: the same head measured in EN with the Create
    // modal open — the contract is structural, so a different caption width must
    // not change label→control or row membership.
    await page.evaluate(async () => { await window.setLanguage('en'); });
    await page.waitForTimeout(250);
    const layCreateEn = await autostartLayout(page);
    suite.log('2.13h Create EN: label above toggle, captions on one level, one row, Models below, no helper', layCreateEn.captionAboveSwitch === true && layCreateEn.nameLabelAboveInput === true && layCreateEn.labelsSameLevel === true && layCreateEn.sameRow === true && layCreateEn.autoLeftOfName === true && layCreateEn.modelsBelowRow === true && layCreateEn.autoCompact === true && layCreateEn.switchNotStretched === true && layCreateEn.noLeftoverHeight === true && layCreateEn.hintCountInForm === 0, JSON.stringify({ captionAboveSwitch: layCreateEn.captionAboveSwitch, nameLabelAboveInput: layCreateEn.nameLabelAboveInput, labelsSameLevel: layCreateEn.labelsSameLevel, sameRow: layCreateEn.sameRow, autoCompact: layCreateEn.autoCompact, switchNotStretched: layCreateEn.switchNotStretched, noLeftoverHeight: layCreateEn.noLeftoverHeight, hints: layCreateEn.hintCountInForm }));
    suite.log('2.13i Create EN caption is the GoAl-owned EN label, distinct from RU', layCreateEn.labelText === (await page.evaluate(() => t('pipelines.field.active'))) && layCreateEn.labelText !== layCreate.labelText, `en=${JSON.stringify(layCreateEn.labelText)} ru=${JSON.stringify(layCreate.labelText)}`);
    await page.evaluate(async () => { await window.setLanguage('ru'); });
    await page.waitForTimeout(250);
    const layCreateBack = await autostartLayout(page);
    suite.log('2.13j Returning to RU restores the Create head with the setting untouched', layCreateBack.captionAboveSwitch === true && layCreateBack.sameRow === true && layCreateBack.checked === false && layCreateBack.hintCountInForm === 0, `captionAboveSwitch=${layCreateBack.captionAboveSwitch} sameRow=${layCreateBack.sameRow} checked=${layCreateBack.checked}`);
    // The caption and the switch are two labels for ONE control, so a direct
    // click on the switch must still change the state exactly once.
    await page.locator('#pipeline-form label.pipeline-autostart .toggle-slider').click();
    suite.log('2.13k Clicking the switch itself toggles exactly once', (await autostartLayout(page)).checked === true);
    await page.locator('#pipeline-form label.pipeline-autostart .toggle-slider').click();
    suite.log('2.13l Clicking the switch again toggles it back', (await autostartLayout(page)).checked === false);

    // ── Build: block 1 = model A, Custom args ──
    await page.fill('#pl-name', 'Cluster A');
    await block0.locator('.pl-model-select').selectOption(idA);
    await segClick(block0, 'custom');
    await page.waitForTimeout(150);
    suite.log('2.14 Selecting "Custom" reveals the args textarea', await block0.locator('.pl-args-input').isVisible());
    // The custom value must fully replace the base args; use a valid long-running
    // fake-runtime mode ("infinite <tag>") so the instance stays up.
    await block0.locator('.pl-args-input').fill('infinite override-A');
    // ── Add block 2 = model B, From model ──
    await page.click('#pl-models-container .pl-add');
    await page.waitForTimeout(200);
    const block1 = page.locator('#pl-models-container .pl-block').nth(1);
    suite.log('2.15 Add adds a second block', (await page.locator('#pl-models-container .pl-block').count()) === 2);
    // (reorder presentation) explicit up/down/remove controls; no connectors.
    const connectorCount = await page.locator('#pl-models-container .pl-connector').count();
    suite.log('2.16 No decorative connectors between blocks (0)', connectorCount === 0, `connectors=${connectorCount}`);
    const guard2 = await builderGuard(2);
    suite.log('2.16b No connectors + bounded blocks + no leaked source (2 blocks)', guard2.ok, `connectors=${guard2.connectors} issues=${guard2.issues.join(',') || 'none'}`);
    // (reorder boundary now) block 1 up enabled, block 1 down disabled; block 2
    // up enabled, block 2 down disabled (last).
    const b1Up = await block0.locator('.pl-act-up').isDisabled();
    const b2Down = await block1.locator('.pl-act-down').isDisabled();
    suite.log('2.17 Reorder boundary: first block up disabled, last block down disabled', b1Up && b2Down, `b1up=${b1Up} b2down=${b2Down}`);
    await block1.locator('.pl-model-select').selectOption(idB);

    await page.click('#pipeline-submit-btn');
    const list0 = (await poll(async () => {
      const r = await api('GET', '/api/v1/pipelines');
      const d = Array.isArray(r.data) ? r.data : [];
      return d.length === 1 ? r : null;
    }, 8000)) || { data: [] };
    pipeId = list0.data && list0.data[0] && list0.data[0].id;
    suite.log('2.18 Pipeline created (persisted)', !!pipeId, `id=${pipeId}`);
    await poll(async () => (await page.locator('#pipeline-list .model-row').count()) === 1, 8000);
    suite.log('2.19 List shows one card', (await page.locator('#pipeline-list .model-row').count()) === 1);
    suite.log('2.20 Empty state hidden', !(await page.locator('#pipelines-empty').isVisible()));
    await H.screenshot(page, ws, '02-pipeline-created');

    // ═══ SECTION 3: Created content (API contract + UI chips) ═══
    const p0 = list0.data[0];
    suite.log('3.1 Name persisted', p0.name === 'Cluster A', `name=${p0.name}`);
    suite.log('3.2 Two ordered models (A, B)', p0.models.length === 2 && p0.models[0].model_id === idA && p0.models[1].model_id === idB,
      `order=${JSON.stringify(p0.models.map(m => m.model_id))}`);
    const aArgs = (p0.models[0].args || []).join(' ');
    suite.log('3.3 Model A custom args persisted (all-or-nothing)', aArgs === 'infinite override-A', `args=${JSON.stringify(p0.models[0].args)}`);
    // (AutoStart reconciliation) the UI no longer sets per-entry auto_start, so on
    // create every entry defaults to false (a legacy, written-but-ignored field).
    suite.log('3.4 Model A auto_start=false (legacy field, UI no longer sets it)', p0.models[0].auto_start === false);
    suite.log('3.5 Model B auto_start=false (default)', p0.models[1].auto_start === false);
    suite.log('3.6 Model B has no override args', (p0.models[1].args || []).length === 0, `args=${JSON.stringify(p0.models[1].args)}`);
    suite.log('3.7 Pipeline Active=false (default)', p0.active === false);
    const chipCount = await page.locator('#pipeline-list .pl-chips-wrap .status-badge').count();
    const chipText = (await page.locator('#pipeline-list .pl-chips-wrap').first().textContent() || '');
    suite.log('3.8 UI shows two model chips', chipCount === 2, `chips=${chipCount}`);
    suite.log('3.9 Chips show both model names', chipText.includes('Pipe Model A') && chipText.includes('Pipe Model B'), `text=${JSON.stringify(chipText)}`);
    suite.log('3.10 No ↯ override glyph in chips (removed)', !chipText.includes('↯'), `text=${JSON.stringify(chipText)}`);
    // (AutoStart reconciliation) the ambiguous ⚡ per-entry autostart chip is gone.
    const autoChips = await page.locator('#pipeline-list .pl-chips-wrap .pl-chip-auto').count();
    suite.log('3.11 No per-entry autostart ⚡ indicator on any chip', autoChips === 0, `auto=${autoChips}`);
    const nameTitle = (await page.locator('#pipeline-list .pl-name').first().getAttribute('title')) || '';
    suite.log('3.12 Name cell carries the full name in its title', nameTitle === 'Cluster A', `title=${JSON.stringify(nameTitle)}`);
    // (list layout, Models pattern) an inline icon strip: stopped → Start + Edit +
    // Copy + Delete (4 icon buttons after ADR 027); no overflow "…" menu.
    const stripIcons = await page.locator('#pipeline-list .model-row .model-row-actions .icon-btn').count();
    const overflowCount = await page.locator('#pipeline-list .pl-overflow').count();
    const startIconPresent = (await page.locator('#pipeline-list .icon-btn[onclick*="startPipeline"]').count()) === 1;
    suite.log('3.13 List shows the inline icon strip (Start+Edit+Copy+Delete), no overflow',
      stripIcons === 4 && overflowCount === 0 && startIconPresent, `icons=${stripIcons} overflow=${overflowCount} start=${startIconPresent}`);

    // ═══ SECTION 4: Per-model status renders (stopped initially) ═══
    const stoppedChips = await page.locator('#pipeline-list .pl-chips-wrap .status-badge.stopped').count();
    suite.log('4.1 Per-model status renders as stopped (2)', stoppedChips === 2, `stopped=${stoppedChips}`);

    // ═══ SECTION 5: Start pipeline (icon strip, end-to-end) ═══
    await page.locator('#pipeline-list .icon-btn[onclick*="startPipeline"]').filter({ visible: true }).first().click();
    const bothRunning = await poll(async () => {
      const r = await runningFor(pipeId);
      return r.length === 2 ? r : null;
    }, 20000);
    suite.log('5.1 Start: both instances running with pipeline_id', !!bothRunning, `running=${bothRunning ? bothRunning.length : 0}`);
    const allInst = await pipelineInstances();
    suite.log('5.2 Both owned instances carry the pipeline_id', allInst.length === 2 && allInst.every(i => i.pipeline_id === pipeId), `count=${allInst.length}`);
    await poll(async () => (await page.locator('#pipeline-list .pl-chips-wrap .status-badge.running').count()) === 2, 8000);
    const runningChips = await page.locator('#pipeline-list .pl-chips-wrap .status-badge.running').count();
    suite.log('5.3 Per-model status chips show running (2)', runningChips === 2, `running=${runningChips}`);
    // Running: the icon strip flips to Restart + Stop (plus Edit + Copy + Delete).
    const runningStrip = await page.locator('#pipeline-list .model-row .model-row-actions .icon-btn').count();
    const stopIcon = (await page.locator('#pipeline-list .icon-btn[onclick*="stopPipeline"]').count()) === 1;
    const restartIcon = (await page.locator('#pipeline-list .icon-btn[onclick*="restartPipeline"]').count()) === 1;
    suite.log('5.4 Icon strip shows Restart+Stop while running (5 icons after ADR 027)', runningStrip === 5 && stopIcon && restartIcon, `icons=${runningStrip} stop=${stopIcon} restart=${restartIcon}`);
    await H.screenshot(page, ws, '03-pipeline-running');

    // ═══ SECTION 5b: Per-component controls (G3-RES-01, incl. D-12 Start) ═══
    // Both A and B are running (Section 5). A precisely-attributed, running
    // component exposes inline Stop + Restart on its chip; a precisely-attributed
    // TERMINAL (stopped) component exposes a single inline Start (ADR 024 D-12);
    // an ambiguous (fallback model_id) attribution never yields a control and
    // shows the hint instead (recovery = pipeline-wide Start).
    const runByModel = async () => {
      const r = await runningFor(pipeId);
      const map = {};
      r.forEach(i => { map[i.model_id] = i; });
      return map;
    };
    const stopChipBtn = (title) => page.locator('#pipeline-list .pl-chip[title="' + title + '"] .icon-btn[onclick*="stopComponent"]').first();
    const restartChipBtn = (title) => page.locator('#pipeline-list .pl-chip[title="' + title + '"] .icon-btn[onclick*="restartComponent"]').first();

    const compActionBtns = await page.locator('#pipeline-list .pl-chip .pl-chip-actions .icon-btn').count();
    const compStartBtns = await page.locator('#pipeline-list .pl-chip .icon-btn[onclick^="startComponent"]').count();
    suite.log('5b.1 Running components expose inline Stop + Restart (2 chips x 2), no Start',
      compActionBtns === 4 && compStartBtns === 0, `action=${compActionBtns} start=${compStartBtns}`);

    // 5b.2 Restarting component A preserves its InstanceID (same-ID in-place
    // refresh, new PID) and leaves sibling B untouched.
    const beforeRestart = await runByModel();
    const aIdBefore = beforeRestart[idA] ? beforeRestart[idA].id : null;
    if (aIdBefore) {
      await restartChipBtn('Pipe Model A').click();
      const restartedA = await poll(async () => {
        const m = await runByModel();
        return (m[idA] && m[idA].id === aIdBefore) ? m[idA] : null;
      }, 25000);
      suite.log('5b.2 Per-component Restart preserves the InstanceID (same id, new PID)',
        !!restartedA && restartedA.id === aIdBefore, `id=${aIdBefore}`);
    } else {
      suite.log('5b.2 Per-component Restart preserves the InstanceID', false, 'component A not running');
    }
    const afterRestart = await runByModel();
    suite.log('5b.2b Restarting A leaves sibling B running (untouched)',
      !!(afterRestart[idB] && afterRestart[idB].id), `B=${afterRestart[idB] ? afterRestart[idB].id : 'none'}`);

    // 5b.3 Single-instance Stop: only A stops (it is exited), B stays running.
    const beforeStop = await runByModel();
    const aIdBeforeStop = beforeStop[idA] ? beforeStop[idA].id : null;
    if (aIdBeforeStop) {
      await stopChipBtn('Pipe Model A').click();
      await poll(async () => {
        const a = await api('GET', '/api/v1/instances/' + aIdBeforeStop);
        const m = await runByModel();
        return (a.status === 200 && a.data && a.data.state === 'exited') && !m[idA] ? true : null;
      }, 25000);
    }
    const aStateAfter = aIdBeforeStop ? (await api('GET', '/api/v1/instances/' + aIdBeforeStop)).data : null;
    const afterStopA = await runByModel();
    suite.log('5b.3 Per-component Stop stops ONLY component A (it is exited)',
      aStateAfter && aStateAfter.state === 'exited', `A.state=${aStateAfter ? aStateAfter.state : 'gone'}`);
    suite.log('5b.3b Sibling B is still running after A stopped',
      !!(afterStopA[idB] && afterStopA[idB].id), `B=${afterStopA[idB] ? afterStopA[idB].id : 'none'}`);

    // 5b.4 The stopped chip A (precise attribution, exited) exposes a single
    // per-component Start (ADR 024 D-12) and no hint — recovery of a precisely
    // attributed terminal component is now per-component, not pipeline-wide.
    await poll(async () => (await page.locator('#pipeline-list .pl-chip[title="Pipe Model A"].stopped .icon-btn[onclick^="startComponent"]').count()) === 1, 8000);
    const aChipStart = await page.locator('#pipeline-list .pl-chip[title="Pipe Model A"].stopped .icon-btn[onclick^="startComponent"]').count();
    const aChipHint = await page.locator('#pipeline-list .pl-chip[title="Pipe Model A"].stopped .pl-chip-hint').count();
    const aChipActions = await page.locator('#pipeline-list .pl-chip[title="Pipe Model A"] .pl-chip-actions .icon-btn').count();
    suite.log('5b.4 Stopped component A shows a single Start button (precise terminal attribution)',
      aChipStart === 1 && aChipHint === 0 && aChipActions === 1, `start=${aChipStart} hint=${aChipHint} actions=${aChipActions}`);
    const aStartTarget = ((await page.locator('#pipeline-list .pl-chip[title="Pipe Model A"].stopped .icon-btn[onclick^="startComponent"]').first().getAttribute('onclick')) || '').match(/'([^']+)'/) || null;
    suite.log('5b.4b The chip Start targets the exited component InstanceID (D-12 precise attribution)',
      !!aStartTarget && aStartTarget[1] === aIdBeforeStop, `target=${aStartTarget ? aStartTarget[1] : 'none'} want=${aIdBeforeStop}`);
    await H.screenshot(page, ws, '03b-per-component-stopped');

    // 5b.4c Clicking the chip Start brings the SAME InstanceID back to running
    // (new PID) and leaves sibling B untouched — the D-12 leg end-to-end.
    if (aStartTarget && aIdBeforeStop) {
      const bIdBeforeStart = afterStopA[idB] ? afterStopA[idB].id : null;
      await page.locator('#pipeline-list .pl-chip[title="Pipe Model A"].stopped .icon-btn[onclick^="startComponent"]').first().click();
      const startedA = await poll(async () => {
        const a = await api('GET', '/api/v1/instances/' + aIdBeforeStop);
        return (a.status === 200 && a.data && a.data.state === 'running') ? a.data : null;
      }, 25000);
      const afterStartA = await runByModel();
      suite.log('5b.4c Per-component Start re-runs the SAME InstanceID (no new record)',
        !!startedA && startedA.id === aIdBeforeStop && afterStartA[idA] && afterStartA[idA].id === aIdBeforeStop, `id=${aIdBeforeStop}`);
      suite.log('5b.4d Per-component Start leaves sibling B untouched (same id, still running)',
        !!bIdBeforeStart && !!afterStartA[idB] && afterStartA[idB].id === bIdBeforeStart, `B=${bIdBeforeStart}`);
    } else {
      suite.log('5b.4c Per-component Start re-runs the SAME InstanceID', false, 'chip Start target not found');
      suite.log('5b.4d Per-component Start leaves sibling B untouched', false, 'chip Start target not found');
    }

    // 5b.5 Guard (reachable projection): a Stop/Restart control is rendered
    // ONLY on a `running` chip; a `stopped` chip (precise terminal attribution)
    // may carry ONLY a Start control; a transitional or fallback-attributed
    // chip carries no control at all (hint instead). app.js is wrapped in an
    // IIFE, so the resolver and its instance cache are not reachable from here;
    // the DOM consequence is the testable projection above. (The legacy
    // fallback-attribution branch — a pre-upgrade instance with no
    // pipeline_entry_id — is not creatable in a fresh browser session and is
    // enforced by the resolveComponent contract, not a browser leg; see the
    // report.)
    const guardChips = await page.evaluate(() => [...document.querySelectorAll('#pipeline-list .pl-chip')].map(c => ({
      running: c.className.split(' ').includes('running'),
      stopped: c.className.split(' ').includes('stopped'),
      hasStopRestart: !!c.querySelector('.icon-btn[onclick*="stopComponent"], .icon-btn[onclick*="restartComponent"]'),
      hasStart: !!c.querySelector('.icon-btn[onclick^="startComponent"]'),
    })));
    const nonRunningWithStopRestart = guardChips.filter(c => c.hasStopRestart && !c.running).length;
    const stoppedWithNonStart = guardChips.filter(c => c.stopped && c.hasStopRestart).length;
    const runningWithControls = guardChips.filter(c => c.hasStopRestart && c.running).length;
    suite.log('5b.5 Guard: Stop/Restart ONLY on running chips; a stopped chip carries only Start (D-12)',
      nonRunningWithStopRestart === 0 && stoppedWithNonStart === 0 && runningWithControls >= 1,
      `running=${runningWithControls} nonRunningStopRestart=${nonRunningWithStopRestart} stoppedNonStart=${stoppedWithNonStart} total=${guardChips.length}`);

    // 5b.6 Repeatable-model isolation: two entries of the SAME model in one
    // pipeline. Stopping the first entry stops only that entry; the sibling
    // stays running (precise per-entry attribution).
    const isoM = await api('POST', '/api/v1/models', { name: 'Iso Model', runtime_id: 'rt-fake', args: ['infinite'] });
    const isoP = await api('POST', '/api/v1/pipelines', { name: 'Iso Dup', models: [{ model_id: isoM.data.id }, { model_id: isoM.data.id }] });
    suite.log('5b.6 Seed: same-model ×2 pipeline created', isoP.status === 201, `status=${isoP.status}`);
    await api('POST', '/api/v1/pipelines/' + isoP.data.id + '/start');
    const isoBoth = await poll(async () => {
      const r = (await api('GET', '/api/v1/instances')).data.filter(i => i.pipeline_id === isoP.data.id && i.state === 'running');
      return r.length === 2 ? r : null;
    }, 25000);
    suite.log('5b.6b Both same-model entries are running', !!isoBoth && isoBoth.length === 2, `running=${isoBoth ? isoBoth.length : 0}`);
    await poll(async () => (await page.locator('#pipeline-list .pl-chip[title="Iso Model"].running').count()) === 2, 8000);
    const isoChipCount = await page.locator('#pipeline-list .pl-chip[title="Iso Model"].running').count();
    const isoChipActionBtns = await page.locator('#pipeline-list .pl-chip[title="Iso Model"].running .pl-chip-actions .icon-btn').count();
    suite.log('5b.6c Each same-model entry chip shows its own Stop + Restart',
      isoChipCount === 2 && isoChipActionBtns === 4, `chips=${isoChipCount} action=${isoChipActionBtns}`);
    const firstIsoChip = page.locator('#pipeline-list .pl-chip[title="Iso Model"].running').first();
    const firstIsoInst = (await firstIsoChip.locator('.icon-btn[onclick*="stopComponent"]').first().getAttribute('onclick')) || '';
    const firstIsoTarget = (firstIsoInst.match(/'([^']+)'/) || [])[1] || null;
    if (firstIsoTarget) {
      await firstIsoChip.locator('.icon-btn[onclick*="stopComponent"]').first().click();
      await poll(async () => {
        const a = await api('GET', '/api/v1/instances/' + firstIsoTarget);
        return (a.status === 200 && a.data && a.data.state === 'exited') ? true : null;
      }, 25000);
    }
    const isoRunning = (await api('GET', '/api/v1/instances')).data.filter(i => i.pipeline_id === isoP.data.id && i.state === 'running');
    const stoppedOne = firstIsoTarget ? (await api('GET', '/api/v1/instances/' + firstIsoTarget)).data : null;
    suite.log('5b.6d Stopping one entry stops only it (sibling still running)',
      isoRunning.length === 1 && !!stoppedOne && stoppedOne.state === 'exited' && isoRunning[0].id !== firstIsoTarget,
      `running=${isoRunning.map(i => i.id).join(',')} stopped=${stoppedOne ? stoppedOne.id + ':' + stoppedOne.state : 'n/a'}`);
    await poll(async () => (await page.locator('#pipeline-list .pl-chip[title="Iso Model"].stopped .icon-btn[onclick^="startComponent"]').count()) === 1, 8000);
    const isoStoppedStarts = await page.locator('#pipeline-list .pl-chip[title="Iso Model"].stopped .icon-btn[onclick^="startComponent"]').count();
    const isoStoppedHints = await page.locator('#pipeline-list .pl-chip[title="Iso Model"].stopped .pl-chip-hint').count();
    const isoRunningChips = await page.locator('#pipeline-list .pl-chip[title="Iso Model"].running').count();
    suite.log('5b.6e The stopped entry shows a single per-component Start; the sibling chip stays running with its controls',
      isoStoppedStarts === 1 && isoStoppedHints === 0 && isoRunningChips === 1,
      `stoppedStart=${isoStoppedStarts} hint=${isoStoppedHints} running=${isoRunningChips}`);
    // Cleanup: stop the surviving entry, then delete the pipeline.
    for (const i of isoRunning) {
      await api('POST', '/api/v1/commands/execute', { command: 'instance.stop', targetId: i.id });
    }
    await poll(async () => {
      const r = (await api('GET', '/api/v1/instances')).data.filter(x => x.pipeline_id === isoP.data.id && ['running', 'starting', 'stopping'].indexOf(x.state) !== -1);
      return r.length === 0 ? true : null;
    }, 20000);
    const delIso = await api('DELETE', `/api/v1/pipelines/${isoP.data.id}`);
    const delIsoM = await api('DELETE', `/api/v1/models/${isoM.data.id}`);
    suite.log('5b.6f Cleanup: isolation pipeline + model removed', delIso.status === 200 && delIsoM.status === 200, `pipe=${delIso.status} model=${delIsoM.status}`);

    // ═══ SECTION 6: Restart pipeline (icon strip) ═══
    const oldIds = (await runningFor(pipeId)).map(i => i.id).sort();
    await actionClick('#pipeline-list .model-row', 'restartPipeline');
    const restarted = await poll(async () => {
      const r = await runningFor(pipeId);
      if (r.length !== 2) return null;
      const newIds = r.map(i => i.id).sort();
      return newIds.some(id => oldIds.indexOf(id) === -1) ? r : null;
    }, 25000);
    suite.log('6.1 Restart (icon strip): both running again', !!restarted, `running=${restarted ? restarted.length : 0}`);
    suite.log('6.2 Restart: new instances (old ones replaced)', !!restarted && restarted.every(i => oldIds.indexOf(i.id) === -1), `old=${JSON.stringify(oldIds)}`);
    // 6.3 Retained-history regression (v2.3.0 RC fix): the restart minted NEW
    // records while each entry's prior terminal record is RETAINED (supervisor
    // retention, ADR 024 D-11: a retained terminal instance is resolvable
    // history, not an ambiguity). Each chip must still expose exactly its own
    // Stop + Restart for the single running instance — pre-fix the entry
    // matched 2 records and the chip rendered NO per-component controls.
    await poll(async () => (await page.locator('#pipeline-list .pl-chip .icon-btn[onclick*="stopComponent"]').count()) === 2, 8000);
    const histStop = await page.locator('#pipeline-list .pl-chip .icon-btn[onclick*="stopComponent"]').count();
    const histRestart = await page.locator('#pipeline-list .pl-chip .icon-btn[onclick*="restartComponent"]').count();
    const histStart = await page.locator('#pipeline-list .pl-chip .icon-btn[onclick^="startComponent"]').count();
    const histHint = await page.locator('#pipeline-list .pl-chip .pl-chip-hint').count();
    const ownedAfterRestart = (await pipelineInstances()).filter(i => i.pipeline_id === pipeId);
    const exitedAfterRestart = ownedAfterRestart.filter(i => i.state === 'exited').length;
    suite.log('6.3 Stop/Restart visible with retained terminal history (2 chips x 2; no Start/hint)',
      histStop === 2 && histRestart === 2 && histStart === 0 && histHint === 0 && ownedAfterRestart.length === 4 && exitedAfterRestart === 2,
      `stop=${histStop} restart=${histRestart} start=${histStart} hint=${histHint} owned=${ownedAfterRestart.length} exited=${exitedAfterRestart}`);
    await H.screenshot(page, ws, '04-pipeline-restarted');

    // ═══ SECTION 7: Stop pipeline (icon strip, end-to-end) ═══
    // ADR 021 Slice 1 makes the real `stopping` state observable, so "no
    // instance is running" is NOT a completion signal: the group stop is
    // synchronous and its response returns only after every entry reached a
    // terminal state. Await that response, then verify each affected instance
    // is `exited` and no owned instance remains in an in-flight state.
    const stopIds = (await runningFor(pipeId)).map(i => i.id).sort();
    const stopResponse = page.waitForResponse(
      r => r.request().method() === 'POST' && r.url().includes('/api/v1/pipelines/' + pipeId + '/stop'),
      { timeout: 45000 },
    ).catch(() => null);
    await page.locator('#pipeline-list .icon-btn[onclick*="stopPipeline"]').filter({ visible: true }).first().click();
    const stopRes = await stopResponse;
    suite.log('7.0 Stop request completed (200)', !!stopRes && stopRes.status() === 200,
      `status=${stopRes ? stopRes.status() : 'timeout'} expected_instances=${stopIds.length}`);
    // Terminal state is `exited` for a completed stop; the instance list can
    // drop a stopped controller, so read each id through the per-instance
    // route, which also falls back to the durable record.
    const IN_FLIGHT = ['pending', 'starting', 'running', 'stopping'];
    let lastStopState = '';
    const allStopped = await poll(async () => {
      const results = await Promise.all(stopIds.map(async (id) => {
        const r = await api('GET', '/api/v1/instances/' + encodeURIComponent(id));
        return { id, state: r.status === 200 && r.data ? r.data.state : null, status: r.status };
      }));
      const owned = (await pipelineInstances()).filter(i => i.pipeline_id === pipeId);
      const inFlight = owned.filter(i => IN_FLIGHT.indexOf(i.state) !== -1).map(i => i.id + ':' + i.state);
      lastStopState = 'instances=' + JSON.stringify(results.map(x => x.id + ':' + (x.state || 'http-' + x.status)))
        + ' in_flight=' + JSON.stringify(inFlight);
      return stopIds.length === 2 && results.every(x => x.state === 'exited') && inFlight.length === 0;
    }, 15000);
    suite.log('7.1 Stop: all owned instances reached terminal state', allStopped === true, lastStopState);
    const chipsStopped = await poll(async () =>
      (await page.locator('#pipeline-list .pl-chips-wrap .status-badge.stopped').count()) === 2, 8000);
    const stoppedAfter = await page.locator('#pipeline-list .pl-chips-wrap .status-badge.stopped').count();
    const chipStates = await page.evaluate(() => Array.from(
      document.querySelectorAll('#pipeline-list .pl-chips-wrap .status-badge'),
    ).map(el => el.className.replace(/^status-badge\s*/, '')));
    suite.log('7.2 Per-model status chips back to stopped (2)', chipsStopped === true && stoppedAfter === 2,
      `stopped=${stoppedAfter} chips=${JSON.stringify(chipStates)}`);
    // 7.3 Retained-history Start regression (v2.3.0 RC fix): after this SECOND
    // stop each entry holds TWO terminal records. Each chip must offer exactly
    // one Start — no info hint (pre-fix the chip degraded to the hint) — and
    // the Start must target the NEWEST terminal record of that entry
    // (deterministic order: started_at, then created_at, then InstanceID).
    const ownedTerminal = (await pipelineInstances()).filter(i => i.pipeline_id === pipeId && (i.state === 'exited' || i.state === 'failed'));
    const newestTerminalFor = (modelId) => {
      const t = ownedTerminal.filter(i => i.model_id === modelId);
      t.sort((a, b) => {
        const sa = a.started_at ? new Date(a.started_at).getTime() : 0;
        const sb = b.started_at ? new Date(b.started_at).getTime() : 0;
        if (sa !== sb) return sb - sa;
        const ca = a.created_at ? new Date(a.created_at).getTime() : 0;
        const cb = b.created_at ? new Date(b.created_at).getTime() : 0;
        if (ca !== cb) return cb - ca;
        return a.id < b.id ? 1 : (a.id > b.id ? -1 : 0);
      });
      return t[0] || null;
    };
    await poll(async () => (await page.locator('#pipeline-list .pl-chip .icon-btn[onclick^="startComponent"]').count()) === 2, 8000);
    const histChecks = [];
    for (const [title, mid] of [['Pipe Model A', idA], ['Pipe Model B', idB]]) {
      const chip = page.locator('#pipeline-list .pl-chip[title="' + title + '"]');
      const startCount = await chip.locator('.icon-btn[onclick^="startComponent"]').count();
      const hintCount = await chip.locator('.pl-chip-hint').count();
      const actionCount = await chip.locator('.pl-chip-actions .icon-btn').count();
      const oc = startCount === 1 ? ((await chip.locator('.icon-btn[onclick^="startComponent"]').first().getAttribute('onclick')) || '') : '';
      const tgt = (oc.match(/'([^']+)'/) || [])[1] || null;
      const want = newestTerminalFor(mid);
      histChecks.push({ chip: title, start: startCount, hint: hintCount, actions: actionCount,
        target: tgt, wantNewest: want ? want.id : null, terminals: ownedTerminal.filter(i => i.model_id === mid).length });
    }
    const histStartOk = histChecks.every(c => c.start === 1 && c.hint === 0 && c.actions === 1 && c.wantNewest && c.target === c.wantNewest && c.terminals >= 2);
    suite.log('7.3 Start visible after 2nd stop with MULTIPLE terminal records, targeting the newest',
      histStartOk, JSON.stringify(histChecks));
    // 7.4 Ambiguous-multi-live leg: two LIVE instances on ONE entry are not
    // creatable through any public API path (ADR 017 arbitration refuses a
    // same-model second launch; pipeline restart stops each entry before
    // re-starting it), so resolveComponent's live.length > 1 guard (offer no
    // control, never target an arbitrary process) is enforced by contract —
    // the same treatment as the legacy fallback branch noted in 5b.5. Its
    // reachable DOM projection is asserted here instead: no chip mixes Start
    // with Stop/Restart, and no chip renders more than one control pair.
    const invChips = await page.evaluate(() => [...document.querySelectorAll('#pipeline-list .pl-chip')].map(c => ({
      start: c.querySelectorAll('.icon-btn[onclick^="startComponent"]').length,
      stopRestart: c.querySelectorAll('.icon-btn[onclick*="stopComponent"], .icon-btn[onclick*="restartComponent"]').length,
    })));
    suite.log('7.4 Structural invariant: no chip mixes Start with Stop/Restart; at most one Start per chip',
      invChips.every(c => !(c.start > 0 && c.stopRestart > 0) && c.start <= 1), JSON.stringify(invChips));
    await H.screenshot(page, ws, '05-pipeline-stopped');

    // ═══ SECTION 8: Pipeline Active (persistent, distinct from Start) ═══
    { const res = (await api('GET', '/api/v1/pipelines/' + pipeId)).data; const pipe = res.pipeline || res; const putModels = (pipe.models || []).map(m => ({ model_id: m.model_id, args: m.args || [] })); const putRes = await api('PUT', '/api/v1/pipelines/' + pipeId, { name: pipe.name, active: true, models: putModels }); if (putRes.status !== 200) suite.log('8.0 PUT failed', false, `status=${putRes.status} data=${JSON.stringify(putRes.data).slice(0,200)}`); }
    const activeOn = await poll(async () => {
      const r = await api('GET', '/api/v1/pipelines');
      const p = (r.data || []).find(x => x.id === pipeId);
      return p && p.active === true ? true : null;
    }, 8000);
    suite.log('8.1 Active sets active=true (persisted)', activeOn === true);
    await page.reload({ waitUntil: 'networkidle' });
    await page.evaluate(() => window.navigate('pipelines'));
    await poll(async () => (await page.locator('#pipeline-list .model-row').count()) >= 1, 5000);
    const autoBadge = await page.locator('#pipeline-list .autostart-indicator').first().isVisible();
    suite.log('8.2 Active badge visible in the list', autoBadge === true);
    const stillDown = (await runningFor(pipeId)).length === 0;
    suite.log('8.3 Active is a setting, not a launch: no instances running after toggle', stillDown);

    // ═══ SECTION 9: Edit pipeline (overflow → edit; prefilled blocks) ═══
    await actionClick('#pipeline-list .model-row', 'editPipeline');
    await page.waitForTimeout(400);
    suite.log('9.0 Edit modal opens', await page.locator('#pipeline-modal').evaluate(el => getComputedStyle(el).display === 'flex'));
    const editBlocks = await page.locator('#pl-models-container .pl-block').count();
    const eb0Sel = await page.locator('#pl-models-container .pl-block').nth(0).locator('.pl-model-select').inputValue();
    const eb1Sel = await page.locator('#pl-models-container .pl-block').nth(1).locator('.pl-model-select').inputValue();
    suite.log('9.1 Edit prefills both blocks in order', editBlocks === 2 && eb0Sel === idA && eb1Sel === idB, `blocks=${editBlocks} b0=${eb0Sel} b1=${eb1Sel}`);
    // (custom Args round-trip) block 0 is in Custom mode with the stored args.
    const eb0Custom = await page.locator('#pl-models-container .pl-block').nth(0).locator('.pl-args-radio[value="custom"]').isChecked();
    const eb0Args = await page.locator('#pl-models-container .pl-block').nth(0).locator('.pl-args-input').evaluate(el => el.value).catch(() => '');
    suite.log('9.2 Block 0 prefilled in Custom mode with stored args', eb0Custom && eb0Args === 'infinite override-A', `custom=${eb0Custom} args=${JSON.stringify(eb0Args)}`);
    await page.fill('#pl-name', 'Cluster A2');
    await page.click('#pipeline-submit-btn');
    const renamed = await poll(async () => {
      const r = await api('GET', '/api/v1/pipelines');
      const p = (r.data || []).find(x => x.id === pipeId);
      return p && p.name === 'Cluster A2' ? true : null;
    }, 8000);
    suite.log('9.3 Rename persisted (structural list unchanged)', renamed === true);
    await poll(async () => ((await page.locator('#pipeline-list .model-row').first().textContent() || '')).includes('Cluster A2'), 8000);
    suite.log('9.4 List shows the new name', (await page.locator('#pipeline-list .model-row').first().textContent() || '').includes('Cluster A2'));
    await H.screenshot(page, ws, '06-pipeline-edited');

    // ═══ SECTION 9b: AutoStart row in the Edit modal (OWNER-UX-02) ═══
    await actionClick('#pipeline-list .model-row', 'editPipeline');
    await page.waitForTimeout(400);
    const layEdit = await autostartLayout(page);
    suite.log('9b.1 Edit modal keeps the label-above-toggle head on one row', layEdit.captionAboveSwitch === true && layEdit.nameLabelAboveInput === true && layEdit.sameRow === true && layEdit.autoLeftOfName === true && layEdit.modelsBelowRow === true, JSON.stringify({ captionAboveSwitch: layEdit.captionAboveSwitch, nameLabelAboveInput: layEdit.nameLabelAboveInput, sameRow: layEdit.sameRow, autoLeftOfName: layEdit.autoLeftOfName, modelsBelowRow: layEdit.modelsBelowRow }));
    suite.log('9b.1b Edit modal geometry matches Create (single shared form)', layEdit.groupWidth === layCreate.groupWidth && layEdit.nameWidth === layCreate.nameWidth && layEdit.modelsWidth === layCreate.modelsWidth, `edit(auto/name/models)=${layEdit.groupWidth}/${layEdit.nameWidth}/${layEdit.modelsWidth} create=${layCreate.groupWidth}/${layCreate.nameWidth}/${layCreate.modelsWidth}`);
    suite.log('9b.1c Edit modal labels are above their controls and on one level, with no helper', layEdit.captionAboveSwitch === true && layEdit.nameLabelAboveInput === true && layEdit.labelsSameLevel === true && layEdit.switchNotStretched === true && layEdit.noLeftoverHeight === true && layEdit.hintCountInForm === 0, JSON.stringify({ captionAboveSwitch: layEdit.captionAboveSwitch, nameLabelAboveInput: layEdit.nameLabelAboveInput, labelsSameLevel: layEdit.labelsSameLevel, switchNotStretched: layEdit.switchNotStretched, noLeftoverHeight: layEdit.noLeftoverHeight, hints: layEdit.hintCountInForm }));
    suite.log('9b.2 Edit prefills AutoStart from the stored flag (semantics unchanged)', layEdit.checked === true, `checked=${layEdit.checked}`);
    const enLabels = await page.evaluate(async () => {
      await window.setLanguage('en');
      const row = document.querySelector('#pipeline-form label.pipeline-autostart');
      const out = {
        label: row.closest('.form-group').querySelector('label[data-i18n="pipelines.field.active"]').textContent.trim(),
        hintsInForm: document.querySelectorAll('#pipeline-form .hint').length,
        want: t('pipelines.field.active'),
        checked: row.querySelector('input[type=checkbox]').checked,
      };
      return out;
    });
    suite.log('9b.3 EN renders the GoAl-owned AutoStart label and no helper', enLabels.label === enLabels.want && enLabels.hintsInForm === 0 && enLabels.label !== layEdit.labelText, `label=${JSON.stringify(enLabels.label)} hintsInForm=${enLabels.hintsInForm}`);
    const layEditEn = await autostartLayout(page);
    suite.log('9b.3b EN keeps the same label-above-toggle one-row head', layEditEn.captionAboveSwitch === true && layEditEn.labelsSameLevel === true && layEditEn.sameRow === true && layEditEn.autoLeftOfName === true && layEditEn.modelsBelowRow === true && layEditEn.hintCountInForm === 0, `sameRow=${layEditEn.sameRow} captionAboveSwitch=${layEditEn.captionAboveSwitch} labelsSameLevel=${layEditEn.labelsSameLevel} auto=${layEditEn.groupWidth}px name=${layEditEn.nameWidth}px`);
    await page.evaluate(async () => { await window.setLanguage('ru'); });
    await page.waitForTimeout(200);
    suite.log('9b.4 Language switch does not disturb the setting', enLabels.checked === true);
    // Removing the helper markup must not leave a raw i18n key rendered in the form.
    const formI18n = await page.evaluate(() => {
      const form = document.getElementById('pipeline-form');
      return {
        leakedKeyText: /\b[a-z]+\.[a-z_]+\.[a-z_]+\b/.test(form.innerText || ''),
        missing: Object.keys(window.i18nMissing || {}),
        hints: form.querySelectorAll('.hint').length,
      };
    });
    suite.log('9b.4b No raw i18n key or missing translation in the pipeline form', formI18n.leakedKeyText === false && formI18n.missing.length === 0 && formI18n.hints === 0, `leaked=${formI18n.leakedKeyText} missing=${JSON.stringify(formI18n.missing.slice(0, 3))} hints=${formI18n.hints}`);
    await page.evaluate(() => closeModal('pipeline-modal'));
    await page.waitForTimeout(200);
    const afterEdit = (await api('GET', '/api/v1/pipelines')).data.find(x => x.id === pipeId);
    suite.log('9b.5 Closing the editor wrote nothing', afterEdit && afterEdit.active === true && afterEdit.name === 'Cluster A2', `got=${JSON.stringify(afterEdit && { a: afterEdit.active, n: afterEdit.name })}`);
    await H.screenshot(page, ws, '06b-autostart-row');

    // ═══ SECTION 10: Duplicate model ×2 with DIFFERENT custom args ═══
    await page.click('#view-pipelines .view-header .btn-primary');
    await page.waitForTimeout(300);
    await page.fill('#pl-name', 'Dup Pipeline');
    const d0 = page.locator('#pl-models-container .pl-block').nth(0);
    await d0.locator('.pl-model-select').selectOption(idA);
    await segClick(d0, 'custom');
    await page.waitForTimeout(120);
    await d0.locator('.pl-args-input').fill('--port 8085');
    await page.click('#pl-models-container .pl-add');
    await page.waitForTimeout(200);
    const d1 = page.locator('#pl-models-container .pl-block').nth(1);
    await d1.locator('.pl-model-select').selectOption(idA);
    await segClick(d1, 'custom');
    await page.waitForTimeout(120);
    await d1.locator('.pl-args-input').fill('--port 8086');
    // (two independent steps) each block keeps its own args; visually two blocks.
    suite.log('10.0 Two blocks for the same model, each with its own args editor',
      (await page.locator('#pl-models-container .pl-block').count()) === 2 &&
      (await page.locator('#pl-models-container .pl-block').nth(0).locator('.pl-args-input').inputValue()) === '--port 8085' &&
      (await page.locator('#pl-models-container .pl-block').nth(1).locator('.pl-args-input').inputValue()) === '--port 8086');
    const guardDup = await builderGuard(2);
    suite.log('10.0b No connectors + bounded blocks for duplicate Model ×2', guardDup.ok, `connectors=${guardDup.connectors} issues=${guardDup.issues.join(',') || 'none'}`);
    await page.click('#pipeline-submit-btn');
    const dupRead = await poll(async () => {
      const r = await api('GET', '/api/v1/pipelines');
      const d = Array.isArray(r.data) ? r.data : [];
      const p = d.find(x => x.name === 'Dup Pipeline');
      return p ? { d, p } : null;
    }, 8000);
    const dupP = dupRead ? dupRead.p : null;
    suite.log('10.1 Duplicate model: accepted (pipeline created)', !!dupP);
    suite.log('10.2 Duplicate model: two entries with distinct ids',
      !!dupP && dupP.models.length === 2 && dupP.models[0].id !== dupP.models[1].id,
      `models=${JSON.stringify(dupP && dupP.models)}`);
    // (custom Args ×2 different values) the two entries carry different args.
    const dupA0 = (dupP && dupP.models[0].args || []).join(' ');
    const dupA1 = (dupP && dupP.models[1].args || []).join(' ');
    suite.log('10.3 Duplicate model: custom args ×2 differ (8085 / 8086)',
      dupA0.indexOf('8085') !== -1 && dupA1.indexOf('8086') !== -1, `a0=${JSON.stringify(dupA0)} a1=${JSON.stringify(dupA1)}`);
    await poll(async () => (await page.locator('#pipeline-list .model-row', { hasText: 'Dup Pipeline' }).count()) === 1, 8000);
    const dupRow = page.locator('#pipeline-list .model-row', { hasText: 'Dup Pipeline' });
    const dupChips = await dupRow.locator('.pl-chips-wrap .status-badge').count();
    const dupOcc = await dupRow.locator('.pl-chip-occ').count();
    suite.log('10.4 Repeated model shows one chip per entry (2)', dupChips === 2, `chips=${dupChips}`);
    suite.log('10.5 No misleading ×N occurrence badge on per-entry chips', dupOcc === 0, `occ=${dupOcc}`);
    suite.log('10.6 Duplicate-model error toast absent', (await page.locator('#toast-container .toast.error').count()) === 0);
    if (dupP) {
      const del = await api('DELETE', `/api/v1/pipelines/${dupP.id}`);
      suite.log('10.7 Cleanup: duplicate pipeline deleted', del.status === 200, `status=${del.status}`);
    }
    await page.waitForTimeout(300);

    // ═══ SECTION 10b: Three-block builder guard (A → A → B) ═══
    await page.click('#view-pipelines .view-header .btn-primary');
    await page.waitForTimeout(300);
    await page.fill('#pl-name', 'Connector 3');
    const t0 = page.locator('#pl-models-container .pl-block').nth(0);
    await t0.locator('.pl-model-select').selectOption(idA);
    await page.click('#pl-models-container .pl-add');
    await page.waitForTimeout(200);
    const t1 = page.locator('#pl-models-container .pl-block').nth(1);
    await t1.locator('.pl-model-select').selectOption(idA);
    await page.click('#pl-models-container .pl-add');
    await page.waitForTimeout(200);
    const t2 = page.locator('#pl-models-container .pl-block').nth(2);
    await t2.locator('.pl-model-select').selectOption(idB);
    const threeSel = await page.locator('#pl-models-container .pl-model-select').evaluateAll(els => els.map(el => el.value));
    suite.log('10b.1 Three-block builder renders A → A → B',
      (await page.locator('#pl-models-container .pl-block').count()) === 3 && JSON.stringify(threeSel) === JSON.stringify([idA, idA, idB]),
      `sel=${JSON.stringify(threeSel)}`);
    const guard3 = await builderGuard(3);
    suite.log('10b.2 No connectors + bounded blocks + no leaked source (3 blocks)', guard3.ok, `connectors=${guard3.connectors} issues=${guard3.issues.join(',') || 'none'}`);
    await page.click('#pipeline-submit-btn');
    const threeRead = await poll(async () => {
      const r = await api('GET', '/api/v1/pipelines');
      const p = (Array.isArray(r.data) ? r.data : []).find(x => x.name === 'Connector 3');
      return p ? { p } : null;
    }, 8000);
    const threeP = threeRead ? threeRead.p : null;
    suite.log('10b.3 Three-block pipeline persisted (A, A, B)',
      !!threeP && threeP.models.length === 3 &&
      threeP.models[0].model_id === idA && threeP.models[1].model_id === idA && threeP.models[2].model_id === idB,
      `order=${JSON.stringify(threeP && threeP.models.map(m => m.model_id))}`);
    await poll(async () => (await page.locator('#pipeline-list .model-row', { hasText: 'Connector 3' }).count()) === 1, 8000);
    const threeRow = page.locator('#pipeline-list .model-row', { hasText: 'Connector 3' });
    const threeChips = await threeRow.locator('.pl-chips-wrap .status-badge').count();
    const threeOcc = await threeRow.locator('.pl-chip-occ').count();
    suite.log('10b.4 Three chips render in the list, no ×N badge', threeChips === 3 && threeOcc === 0, `chips=${threeChips} occ=${threeOcc}`);
    if (threeP) {
      const del3 = await api('DELETE', `/api/v1/pipelines/${threeP.id}`);
      suite.log('10b.5 Cleanup: three-block pipeline deleted', del3.status === 200, `status=${del3.status}`);
    }
    await page.waitForTimeout(300);

    // ═══ SECTION 10c: No-op Save with 4 duplicate ModelID entries (Owner scenario) ═══
    // Exact Owner acceptance: pipeline with 4 entries all referencing the same
    // ModelID (E1/E2 FromModel, E3/E4 Custom). Open edit, save without changes.
    // Assert: no error, IDs unchanged, 4 entries preserved.
    await page.click('#view-pipelines .view-header .btn-primary');
    await page.waitForTimeout(300);
    await page.fill('#pl-name', 'NoOp 4x Dup');
    const n0 = page.locator('#pl-models-container .pl-block').nth(0);
    await n0.locator('.pl-model-select').selectOption(idA);
    await page.click('#pl-models-container .pl-add');
    await page.waitForTimeout(150);
    const n1 = page.locator('#pl-models-container .pl-block').nth(1);
    await n1.locator('.pl-model-select').selectOption(idA);
    await page.click('#pl-models-container .pl-add');
    await page.waitForTimeout(150);
    const n2 = page.locator('#pl-models-container .pl-block').nth(2);
    await n2.locator('.pl-model-select').selectOption(idA);
    await segClick(n2, 'custom');
    await page.waitForTimeout(100);
    await n2.locator('.pl-args-input').fill('--port 8091');
    await page.click('#pl-models-container .pl-add');
    await page.waitForTimeout(150);
    const n3 = page.locator('#pl-models-container .pl-block').nth(3);
    await n3.locator('.pl-model-select').selectOption(idA);
    await segClick(n3, 'custom');
    await page.waitForTimeout(100);
    await n3.locator('.pl-args-input').fill('--port 8092');
    const fourBlocks = await page.locator('#pl-models-container .pl-block').count();
    suite.log('10c.1 Four blocks for 4 duplicate model entries', fourBlocks === 4, `blocks=${fourBlocks}`);
    await page.click('#pipeline-submit-btn');
    const noOpRead = await poll(async () => {
      const r = await api('GET', '/api/v1/pipelines');
      const p = (Array.isArray(r.data) ? r.data : []).find(x => x.name === 'NoOp 4x Dup');
      return p ? { p } : null;
    }, 8000);
    const noOpP = noOpRead ? noOpRead.p : null;
    suite.log('10c.2 Pipeline with 4 dup entries created', !!noOpP && noOpP.models.length === 4, `models=${noOpP ? noOpP.models.length : 0}`);
    const noOpIds = noOpP ? noOpP.models.map(m => m.id) : [];
    suite.log('10c.3 All 4 entries have distinct server-assigned IDs',
      noOpIds.length === 4 && noOpIds.every(id => !!id) && new Set(noOpIds).size === 4,
      `ids=${JSON.stringify(noOpIds)}`);

    // Open edit modal and save without any changes (no-op save).
    const noOpRow = page.locator('#pipeline-list .model-row', { hasText: 'NoOp 4x Dup' });
    await noOpRow.locator('.icon-btn[onclick*="editPipeline"]').filter({ visible: true }).first().click();
    await page.waitForTimeout(400);
    const noOpEditBlocks = await page.locator('#pl-models-container .pl-block').count();
    suite.log('10c.4 Edit modal opens with 4 blocks', noOpEditBlocks === 4, `blocks=${noOpEditBlocks}`);
    // Verify the edit modal pre-filled the correct model selections (proves
    // the UI loaded the 4 entries from the API with their IDs intact).
    const noOpEditSels = await page.locator('#pl-models-container .pl-model-select').evaluateAll(els => els.map(el => el.value));
    suite.log('10c.5 Edit modal prefills all 4 blocks with the correct model',
      noOpEditSels.length === 4 && noOpEditSels.every(v => v === idA),
      `sels=${JSON.stringify(noOpEditSels)}`);
    // Click save (no changes made).
    await page.click('#pipeline-submit-btn');
    await page.waitForTimeout(800);
    const noOpToast = await page.locator('#toast-container .toast.error').count();
    suite.log('10c.6 No-op Save: no error toast', noOpToast === 0, `errorToasts=${noOpToast}`);
    // Verify via API that IDs are unchanged.
    const noOpAfter = await poll(async () => {
      const r = await api('GET', '/api/v1/pipelines');
      const p = (Array.isArray(r.data) ? r.data : []).find(x => x.name === 'NoOp 4x Dup');
      return p ? { p } : null;
    }, 5000);
    const noOpAfterIds = noOpAfter ? noOpAfter.p.models.map(m => m.id) : [];
    suite.log('10c.7 No-op Save: entry IDs unchanged after save',
      JSON.stringify(noOpAfterIds) === JSON.stringify(noOpIds),
      `before=${JSON.stringify(noOpIds)} after=${JSON.stringify(noOpAfterIds)}`);
    suite.log('10c.8 No-op Save: still 4 entries', noOpAfter && noOpAfter.p.models.length === 4, `count=${noOpAfter ? noOpAfter.p.models.length : 0}`);
    // Cleanup.
    if (noOpP) {
      const delNoOp = await api('DELETE', `/api/v1/pipelines/${noOpP.id}`);
      suite.log('10c.9 Cleanup: no-op pipeline deleted', delNoOp.status === 200, `status=${delNoOp.status}`);
    }
    await page.waitForTimeout(300);

    // ═══ SECTION 11: Responsive — card pattern at all widths ═══
    await page.setViewportSize({ width: 768, height: 1024 });
    await page.waitForTimeout(500);
    const cardVisible = await page.locator('#pipeline-list .model-row').first().isVisible();
    suite.log('11.1 At 768px the card list is shown', cardVisible);
    const cardText = (await page.locator('#pipeline-list .model-row').first().textContent() || '');
    suite.log('11.2 Card shows the pipeline name', cardText.includes('Cluster A2'), `text=${JSON.stringify(cardText)}`);
    // (card) name + state in the header.
    const cardHeaderHasState = await page.locator('#pipeline-list .model-row .model-row-name .status-badge').count() >= 1;
    suite.log('11.3 Card header shows name + state', cardHeaderHasState);
    await H.screenshot(page, ws, '07-pipelines-768');

    // ═══ SECTION 11.5: zoom 125%/150% — per-model chip overflow regression ═══
    // Browser zoom shrinks the CSS viewport (1366 laptop @125% -> 1093px, @150% ->
    // 911px). A per-entry model-name chip is a nowrap box whose width is the full
    // model name; unconstrained, it extended past the viewport (clipped by
    // .model-row-sub overflow:hidden -> unreachable content). The chip must stay
    // inside the viewport, ellipsize with a marker, and keep the full name in its
    // title tooltip.
    const LONG_Z = 'llama-3.1-70b-instruct-q4_k_m-community-2026-08-stable-release-channel-revision-build-042-extended-precision-tensor-quantization-superprofile';
    const zm = await api('POST', '/api/v1/models', { name: LONG_Z, runtime_id: 'rt-fake', args: ['infinite'] });
    suite.log('11.5.1 Seed: long-named model created', zm.status === 201, `status=${zm.status}`);
    const zp = await api('POST', '/api/v1/pipelines', { name: 'Zoom Chip Probe', models: [{ model_id: zm.data.id }] });
    suite.log('11.5.2 Seed: probe pipeline created', zp.status === 201, `status=${zp.status}`);
    await page.reload({ waitUntil: 'networkidle' });
    await page.evaluate(() => window.navigate('pipelines'));
    await page.waitForFunction(name => {
      const el = [...document.querySelectorAll('#pipeline-list .pl-name')].find(x => x.title === name);
      return !!el && el.getBoundingClientRect().width > 0;
    }, 'Zoom Chip Probe', { timeout: 10000 });

    const chipGeom = async () => page.evaluate(name => {
      const vw = window.innerWidth;
      let overVw = 0;
      document.querySelectorAll('#pipeline-list .model-row *').forEach(el => {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.right > vw + 1) overVw = Math.max(overVw, Math.round((r.right - vw) * 10) / 10);
      });
      const row = [...document.querySelectorAll('#pipeline-list .model-row')].find(r =>
        (r.querySelector('.pl-name') || {}).title === name || (r.textContent || '').includes(name));
      const chip = row ? row.querySelector('.pl-chips-wrap .status-badge') : null;
      if (!chip) return null;
      // The chip is a flex row; the truncating element is the model-name span
      // (.pl-chip-name), which carries the ellipsis. A flex container cannot
      // show text-overflow on itself, so measure the name span, not the chip.
      const truncEl = chip.querySelector('.pl-chip-name') || chip;
      return {
        vw,
        docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        chipRight: Math.round(chip.getBoundingClientRect().right * 10) / 10,
        chipW: Math.round(chip.getBoundingClientRect().width * 10) / 10,
        chipMaxW: getComputedStyle(chip).maxWidth,
        ellipsis: truncEl.scrollWidth > truncEl.clientWidth,
        title: chip.getAttribute('title') || '',
        actionsVisible: [...row.querySelectorAll('.model-row-actions .icon-btn')].some(b => { const r = b.getBoundingClientRect(); return r.width > 0 && r.right <= vw + 1; }),
        overVw,
      };
    }, 'Zoom Chip Probe');

    await page.setViewportSize({ width: 1093, height: 1080 });
    await page.waitForTimeout(300);
    const zg125 = await chipGeom();
    suite.log('11.5.3 @1093px (1366 @125% zoom): chip fits inside the viewport', zg125 && zg125.chipRight <= zg125.vw, JSON.stringify(zg125));
    suite.log('11.5.4 @1093px: long chip name ellipsizes (truncation visible)', zg125 && zg125.ellipsis === true, `chipW=${zg125 && zg125.chipW}`);
    suite.log('11.5.5 @1093px: full model name kept in chip title tooltip', zg125 && zg125.title === LONG_Z, `title=${JSON.stringify(zg125 && zg125.title)}`);

    await page.setViewportSize({ width: 911, height: 1080 });
    await page.waitForTimeout(300);
    const zg150 = await chipGeom();
    suite.log('11.5.6 @911px (1366 @150% zoom): chip fits inside the viewport', zg150 && zg150.chipRight <= zg150.vw, JSON.stringify(zg150));
    suite.log('11.5.7 @911px: no page-level horizontal overflow', zg150 && zg150.docOverflow === 0 && zg150.overVw === 0, `docOverflow=${zg150 && zg150.docOverflow} overVw=${zg150 && zg150.overVw}`);
    suite.log('11.5.8 @911px: action strip stays visible/reachable', zg150 && zg150.actionsVisible === true, JSON.stringify(zg150));

    // Restore 100% (1920): chip fits without ellipsis, layout unchanged.
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.waitForTimeout(300);
    const zg100 = await chipGeom();
    suite.log('11.5.9 @1920px (100% zoom): chip fits without truncation', zg100 && zg100.chipRight <= zg100.vw && zg100.ellipsis === false, JSON.stringify(zg100));
    const delZp = await api('DELETE', `/api/v1/pipelines/${zp.data.id}`);
    suite.log('11.5.10 Cleanup: probe pipeline deleted', delZp.status === 200, `status=${delZp.status}`);
    await page.reload({ waitUntil: 'networkidle' });
    await page.evaluate(() => window.navigate('pipelines'));
    await page.waitForTimeout(300);

    // ═══ SECTION 12: i18n EN/RU ═══
    await page.evaluate(() => window.setLanguage('en'));
    await page.waitForTimeout(400);
    const navEn = ((await page.locator('.nav-item[data-view="pipelines"] span[data-i18n]').first().textContent() || '').trim());
    suite.log('12.1 EN nav label is "Pipelines"', navEn === 'Pipelines', `text=${JSON.stringify(navEn)}`);
    const titleEn = ((await page.locator('#view-pipelines h1').textContent() || '').trim());
    suite.log('12.2 EN page title localized', titleEn === 'Pipelines', `text=${JSON.stringify(titleEn)}`);
    // (EN builder wording) the segmented args control labels are English.
    await page.click('#view-pipelines .view-header .btn-primary');
    await page.waitForTimeout(300);
    const enFromModel = await page.locator('#pl-models-container .pl-seg-item span').nth(0).textContent();
    const enCustom = await page.locator('#pl-models-container .pl-seg-item span').nth(1).textContent();
    suite.log('12.3 EN builder: "From service" + "Custom" segmented labels', enFromModel.trim() === 'From service' && enCustom.trim().startsWith('Custom'), `from=${JSON.stringify(enFromModel)} custom=${JSON.stringify(enCustom)}`);
    await page.click('#pipeline-modal .modal-actions .btn-ghost');
    await page.waitForTimeout(200);
    await page.evaluate(() => window.setLanguage('ru'));
    await page.waitForTimeout(400);
    const navRu = ((await page.locator('.nav-item[data-view="pipelines"] span[data-i18n]').first().textContent() || '').trim());
    suite.log('12.4 RU nav label localized (not English)', navRu.length > 0 && navRu !== 'Pipelines', `text=${JSON.stringify(navRu)}`);
    const histNavRu = ((await page.locator('.nav-item[data-view="history"] span[data-i18n]').first().textContent() || '').trim());
    const histNavRuKey = await page.evaluate(() => t('nav.history'));
    suite.log('12.5 RU History nav renamed to launch-history wording', histNavRu === histNavRuKey && histNavRu !== 'История экземпляров', `text=${JSON.stringify(histNavRu)}`);
    await page.evaluate(() => window.navigate('history'));
    await page.waitForTimeout(400);
    const histTitleRu = ((await page.locator('#view-history h1').textContent() || '').trim());
    suite.log('12.6 RU History page title renamed', histTitleRu === histNavRuKey && histTitleRu !== 'История экземпляров', `text=${JSON.stringify(histTitleRu)}`);
    await page.evaluate(() => window.navigate('pipelines'));
    await page.waitForTimeout(300);

    // ═══ SECTION 12b: parseArgs (D10 13) + narrow/desktop + mobile ═══
    const qa1 = await page.evaluate(() => parseArgs('-m "E:\\models\\my model.gguf" --port 8081'));
    suite.log('12b.1 parseArgs keeps a quoted path with spaces as one token',
      JSON.stringify(qa1) === JSON.stringify(['-m', 'E:\\models\\my model.gguf', '--port', '8081']), `got=${JSON.stringify(qa1)}`);
    const qa2 = await page.evaluate(() => parseArgs('a  "b c" d'));
    suite.log('12b.2 parseArgs handles mixed quoted/unquoted', JSON.stringify(qa2) === JSON.stringify(['a', 'b c', 'd']), `got=${JSON.stringify(qa2)}`);
    const qa3 = await page.evaluate(() => parseArgs('   '));
    suite.log('12b.3 parseArgs returns [] for blank input', Array.isArray(qa3) && qa3.length === 0, `got=${JSON.stringify(qa3)}`);

    // Regression: JSON kwargs with escaped quotes must yield the exact JSON
    // token, not a backslash-mangled form (the --chat-template-kwargs defect).
    const qaJson = await page.evaluate(() => parseArgs('--chat-template-kwargs "{\\"reasoning_effort\\":\\"medium\\"}"'));
    suite.log('12b.4 parseArgs unescapes JSON kwargs to the exact token (regression)',
      JSON.stringify(qaJson) === JSON.stringify(['--chat-template-kwargs', '{"reasoning_effort":"medium"}']), `got=${JSON.stringify(qaJson)}`);
    // Unquoted Windows path: backslashes are literal, no quoting needed.
    const qaWin = await page.evaluate(() => parseArgs('-m E:\\models\\m.gguf'));
    suite.log('12b.5 parseArgs keeps unquoted Windows path backslashes literal',
      JSON.stringify(qaWin) === JSON.stringify(['-m', 'E:\\models\\m.gguf']), `got=${JSON.stringify(qaWin)}`);
    // An empty quoted section is a valid empty token.
    const qaEmpty = await page.evaluate(() => parseArgs('a "" b'));
    suite.log('12b.6 parseArgs yields an empty token for ""',
      JSON.stringify(qaEmpty) === JSON.stringify(['a', '', 'b']), `got=${JSON.stringify(qaEmpty)}`);
    // An escaped backslash inside quotes collapses to a single backslash.
    const qaEsc = await page.evaluate(() => parseArgs('"a\\\\b"'));
    suite.log('12b.7 parseArgs collapses an escaped backslash inside quotes',
      JSON.stringify(qaEsc) === JSON.stringify(['a\\b']), `got=${JSON.stringify(qaEsc)}`);
    // Nested JSON mixing escaped quotes and escaped backslashes.
    const qaNested = await page.evaluate(() => parseArgs('--x "{\\"a\\":\\"b\\\\c\\"}"'));
    suite.log('12b.8 parseArgs handles nested JSON (escaped quote + backslash)',
      JSON.stringify(qaNested) === JSON.stringify(['--x', '{"a":"b\\c"}']), `got=${JSON.stringify(qaNested)}`);

    // Narrow desktop (~1024, card pattern): name must not wrap mid-word.
    await page.setViewportSize({ width: 1024, height: 800 });
    await page.waitForTimeout(400);
    const nameWrap = await page.locator('#pipeline-list .pl-name').first().evaluate(el => getComputedStyle(el).whiteSpace);
    suite.log('12b.9 Name is nowrap at narrow desktop (no mid-word wrap)', nameWrap === 'nowrap', `ws=${nameWrap}`);
    const cardStillVisible = await page.locator('#pipeline-list .model-row').first().isVisible();
    suite.log('12b.10 Card still shown at 1024px', cardStillVisible);

    // Mobile (<=768): card keeps semantic hierarchy; no horizontal overflow.
    await page.setViewportSize({ width: 414, height: 800 });
    await page.waitForTimeout(500);
    const mobileCardVisible = await page.locator('#pipeline-list .model-row').first().isVisible();
    suite.log('12b.11 Mobile card visible', mobileCardVisible);
    // (card) the inline icon strip (stopped → Start + Edit + Copy + Delete)
    // sits on the right; no overflow "..." menu.
    const cardIcons = await page.locator('#pipeline-list .model-row .model-row-actions .icon-btn').count();
    const cardStart = (await page.locator('#pipeline-list .icon-btn[onclick*="startPipeline"]').count()) === 1;
    suite.log('12b.12 Card shows the inline icon strip (Start+Edit+Copy+Delete)', cardIcons === 4 && cardStart, `icons=${cardIcons} start=${cardStart}`);
    const cardOverflow = await page.locator('#pipeline-list .pl-overflow').count();
    suite.log('12b.13 Card has no overflow "..." menu', cardOverflow === 0, `overflow=${cardOverflow}`);
    const overflowX = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);
    suite.log('12b.14 No horizontal overflow at mobile width', overflowX);
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.waitForTimeout(300);

    // ═══ SECTION 12c: linear builder — desktop, mobile, dark/light ═══
    // Desktop: a long full-override line round-trips in the single textarea.
    await actionClick('#pipeline-list .model-row', 'editPipeline');
    await page.waitForTimeout(300);
    const rowForOverride = page.locator('#pl-models-container .pl-block').nth(0);
    const longLine = '-m "E:\\very\\long\\path\\to\\the\\model.gguf" --port 8082 --ctx-size 131072 --no-mmap --threads 16 --main-gpu 0 --flash-attn on --mi 500 --cache-type-k q8_0 --cache-type-v q8_0 --mlock --lcm-freq 33554432';
    await rowForOverride.locator('.pl-args-input').fill(longLine);
    const valueRoundTrip = await rowForOverride.locator('.pl-args-input').inputValue();
    suite.log('12c.1 Override editor: single textarea usable with a long full-override line', valueRoundTrip === longLine, `len=${valueRoundTrip.length}`);
    await page.click('#pipeline-modal .modal-actions .btn-ghost');
    await page.waitForTimeout(200);

    // Mobile builder: blocks stack, custom args textarea usable, no overflow.
    await page.setViewportSize({ width: 414, height: 800 });
    await page.waitForTimeout(400);
    await page.click('#view-pipelines .view-header .btn-primary');
    await page.waitForTimeout(300);
    const mbBlocks = await page.locator('#pl-models-container .pl-block').count();
    suite.log('12c.2 Mobile builder: blocks render vertically', mbBlocks === 1);
    const guardMob1 = await builderGuard(1);
    suite.log('12c.2b Mobile: no connectors + bounded blocks + no leaked source (1 block)', guardMob1.ok, `connectors=${guardMob1.connectors} issues=${guardMob1.issues.join(',') || 'none'}`);
    await page.click('#pl-models-container .pl-add');
    await page.waitForTimeout(200);
    const guardMob2 = await builderGuard(2);
    suite.log('12c.2c Mobile: no connectors + bounded blocks (2 blocks)', guardMob2.ok, `connectors=${guardMob2.connectors} issues=${guardMob2.issues.join(',') || 'none'}`);
    await page.click('#pl-models-container .pl-add');
    await page.waitForTimeout(200);
    const guardMob3 = await builderGuard(3);
    suite.log('12c.2d Mobile: no connectors + bounded blocks (3 blocks)', guardMob3.ok, `connectors=${guardMob3.connectors} issues=${guardMob3.issues.join(',') || 'none'}`);
    await segClick(page.locator('#pl-models-container .pl-block').first(), 'custom');
    await page.waitForTimeout(150);
    await page.locator('#pl-models-container .pl-args-input').first().fill('--port 8087 --ctx 4096');
    const mbVal = await page.locator('#pl-models-container .pl-args-input').first().inputValue();
    suite.log('12c.3 Mobile builder: custom args textarea usable', mbVal === '--port 8087 --ctx 4096', `val=${JSON.stringify(mbVal)}`);
    const mbOverflow = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);
    suite.log('12c.4 Mobile builder at 414px: no horizontal overflow', mbOverflow);
    // (OWNER-UX-02, narrow) the head stacks instead of forcing two cramped
    // columns: AutoStart, then Name, then Models — and Name stays usable.
    const layMob = await autostartLayout(page);
    suite.log('12c.4b @414px: AutoStart → Name → Models stack in that order', layMob.sameRow === false && layMob.groupTop < layMob.nameTop && layMob.nameTop < layMob.modelsTop, `autoTop=${layMob.groupTop} nameTop=${layMob.nameTop} modelsTop=${layMob.modelsTop} sameRow=${layMob.sameRow}`);
    suite.log('12c.4c @414px: stacked Name is full width and still no helper under AutoStart', layMob.nameInputWidth >= 300 && layMob.hintInAutoStartGroup === false && layMob.hintCountInForm === 0 && layMob.noLeftoverHeight === true, `nameInput=${layMob.nameInputWidth}px groupWidth=${layMob.groupWidth}px hints=${layMob.hintCountInForm}`);
    suite.log('12c.4d @414px: each label stays above its own control after stacking', layMob.captionAboveSwitch === true && layMob.nameLabelAboveInput === true && layMob.switchNotStretched === true, `captionTop=${layMob.captionTop} switchTop=${layMob.switchTop} nameLabelTop=${layMob.nameLabelTop} nameInputTop=${layMob.nameInputTop}`);
    await H.screenshot(page, ws, '08-builder-mobile');
    await page.click('#pipeline-modal .modal-actions .btn-ghost');
    await page.waitForTimeout(200);
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.waitForTimeout(300);

    // dark/light: the builder renders cleanly under both themes.
    await page.evaluate(() => window.setTheme('dark'));
    await page.waitForTimeout(200);
    const darkAttr = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
    await page.click('#view-pipelines .view-header .btn-primary');
    await page.waitForTimeout(300);
    const darkBlocks = await page.locator('#pl-models-container .pl-block').count();
    suite.log('12c.5 Dark theme applied and builder renders', darkAttr === 'dark' && darkBlocks === 1, `theme=${darkAttr} blocks=${darkBlocks}`);
    await page.click('#pipeline-modal .modal-actions .btn-ghost');
    await page.waitForTimeout(200);
    await page.evaluate(() => window.setTheme('light'));
    await page.waitForTimeout(200);
    const lightAttr = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
    await page.click('#view-pipelines .view-header .btn-primary');
    await page.waitForTimeout(300);
    const lightBlocks = await page.locator('#pl-models-container .pl-block').count();
    suite.log('12c.6 Light theme applied and builder renders', lightAttr === 'light' && lightBlocks === 1, `theme=${lightAttr} blocks=${lightBlocks}`);
    await H.screenshot(page, ws, '09-builder-light');
    await page.click('#pipeline-modal .modal-actions .btn-ghost');
    await page.evaluate(() => window.setTheme('system'));
    await page.waitForTimeout(200);

    // ═══ SECTION 12e: component-block density (UX-PIPELINE-EDITOR-DENSITY) ═══
    // The registration's hard boundary: a density contract may change spacing,
    // not ordering semantics, persistence, keyboard operation of the ordering
    // controls, or touch-target sizes. These legs pin the density contract and
    // the preserved obligations on the same DOM the Owner's acceptance covers.
    const densityProbe = () => page.evaluate(() => {
      const round = n => Math.round(n * 100) / 100;
      const cs = el => getComputedStyle(el);
      const R = el => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: round(r.x), y: round(r.y), w: round(r.width), h: round(r.height), bottom: round(r.bottom), right: round(r.right), cy: round(r.y + r.height / 2) };
      };
      const block = document.querySelector('#pl-models-container .pl-block');
      const head = block.querySelector('.pl-block-head');
      const strip = block.querySelector('.pl-block-actions');
      const segSpan = block.querySelector('.pl-seg-item span');
      const ta = block.querySelector('.pl-args-input');
      const actSizes = [...block.querySelectorAll('.pl-act')].map(a => {
        const r = a.getBoundingClientRect();
        return round(r.width) + 'x' + round(r.height);
      });
      const bR = block.getBoundingClientRect();
      return {
        block: R(block),
        head: R(head),
        drag: R(block.querySelector('.pl-drag')),
        step: R(block.querySelector('.pl-step')),
        select: R(block.querySelector('.pl-model-select')),
        strip: R(strip),
        blockPadY: cs(block).paddingTop + '/' + cs(block).paddingBottom,
        blockGap: cs(block).rowGap,
        headRowGap: cs(head).rowGap,
        contentRight: round(bR.right - parseFloat(cs(block).paddingRight) - parseFloat(cs(block).borderRightWidth)),
        contentW: round(bR.width - parseFloat(cs(block).paddingLeft) - parseFloat(cs(block).paddingRight) -
          parseFloat(cs(block).borderLeftWidth) - parseFloat(cs(block).borderRightWidth)),
        actSizes,
        segPad: segSpan ? cs(segSpan).padding : null,
        textarea: ta ? { rows: ta.rows, w: round(ta.getBoundingClientRect().width), h: round(ta.getBoundingClientRect().height), resize: cs(ta).resize, value: ta.value } : null,
        headOrder: [...head.children].map(el => el.className.split(' ')[0]).join(','),
        argsLabel: (block.querySelector('.pl-args-label') || {}).textContent || '',
        docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      };
    });

    // Desktop: the block is one head row plus the args row, with the shipped
    // control sizes untouched.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(300);
    await page.click('#view-pipelines .view-header .btn-primary');
    await page.waitForTimeout(300);
    const dD = await densityProbe();
    suite.log('12e.1 Desktop block is dense: <=100px tall, 8px vertical padding, 6px inner gap',
      dD.block.h <= 100 && dD.blockPadY === '8px/8px' && dD.blockGap === '6px',
      `h=${dD.block.h} pad=${dD.blockPadY} gap=${dD.blockGap}`);
    const dCenters = [dD.drag.cy, dD.step.cy, dD.select.cy, dD.strip.cy];
    suite.log('12e.2 Desktop head keeps drag, order, select and the action strip on one row',
      Math.max(...dCenters) - Math.min(...dCenters) <= 3, `centers=${JSON.stringify(dCenters)}`);
    suite.log('12e.3 Desktop touch targets and segmented control unchanged',
      dD.actSizes.length === 3 && dD.actSizes.every(s => s === '38x38') && dD.segPad === '6px 14px',
      `acts=${JSON.stringify(dD.actSizes)} segPad=${dD.segPad}`);
    suite.log('12e.4 Desktop DOM order preserved (drag -> step -> select -> actions)',
      dD.headOrder === 'pl-drag,pl-step,pl-model-select,pl-block-actions', `order=${dD.headOrder}`);

    // Mobile: the select shares row 1 with the order badge instead of taking a
    // full line of its own; the action strip wraps to row 2, inside the block.
    await page.setViewportSize({ width: 430, height: 900 });
    await page.waitForTimeout(300);
    const mD = await densityProbe();
    suite.log('12e.5 Mobile block is dense: <=140px tall, head <=80px, same padding/gap rhythm',
      mD.block.h <= 140 && mD.head.h <= 80 && mD.blockPadY === '8px/8px' && mD.blockGap === '6px',
      `h=${mD.block.h} headH=${mD.head.h} pad=${mD.blockPadY} gap=${mD.blockGap}`);
    suite.log('12e.6 Mobile: select shares row 1 with the order badge and stays usable',
      Math.abs(mD.select.cy - mD.step.cy) <= 2 && mD.select.x >= mD.step.right && mD.select.w >= 120,
      `selCY=${mD.select.cy} stepCY=${mD.step.cy} selX=${mD.select.x} stepRight=${mD.step.right} selW=${mD.select.w}`);
    suite.log('12e.7 Mobile: action strip is on row 2, inside the block, right-aligned',
      mD.strip.y >= mD.select.bottom - 0.5 && mD.strip.bottom <= mD.block.bottom &&
      mD.strip.right <= mD.contentRight + 1 && mD.strip.right >= mD.contentRight - 1,
      `stripTop=${mD.strip.y} selBottom=${mD.select.bottom} stripRight=${mD.strip.right} contentRight=${mD.contentRight}`);
    suite.log('12e.8 Mobile: no horizontal overflow and no control overlap',
      mD.docOverflow === false && mD.strip.y >= mD.select.bottom - 0.5,
      `overflow=${mD.docOverflow} stripTop=${mD.strip.y} selBottom=${mD.select.bottom}`);
    suite.log('12e.9 Mobile touch targets unchanged', mD.actSizes.every(s => s === '38x38'), `acts=${JSON.stringify(mD.actSizes)}`);

    // Two blocks, so move-up on block 1 is enabled and focusable.
    await page.selectOption('#pl-models-container .pl-block .pl-model-select', idB);
    await page.click('#pl-models-container .pl-add');
    await page.waitForTimeout(200);
    await page.selectOption('#pl-models-container .pl-block:nth-child(2) .pl-model-select', idA);
    await page.waitForTimeout(100);

    // Keyboard operation of the ordering controls: the reflow keeps the shipped
    // select/actions order (2/3), so visual order still matches DOM order and Tab
    // still reaches up/down/remove. Block 1's move-up is disabled at the bound,
    // so probe block 2.
    await page.focus('#pl-models-container .pl-block:nth-child(2) .pl-model-select');
    await page.keyboard.press('Tab');
    const tabTarget = await page.evaluate(() => {
      const el = document.activeElement;
      return el ? (el.className || el.tagName) : 'none';
    });
    suite.log('12e.10 Tab from the model select lands on the move-up control',
      String(tabTarget).includes('pl-act-up'), `active=${tabTarget}`);

    // The ordering controls still operate after the reflow.
    const beforeMove = await page.evaluate(() => [...document.querySelectorAll('#pl-models-container .pl-block')].map(b => ({
      sel: b.querySelector('.pl-model-select').value,
      step: b.querySelector('.pl-step').textContent.trim(),
    })));
    await page.locator('#pl-models-container .pl-block').first().locator('.pl-act-down').click();
    await page.waitForTimeout(200);
    const afterMove = await page.evaluate(() => [...document.querySelectorAll('#pl-models-container .pl-block')].map(b => ({
      sel: b.querySelector('.pl-model-select').value,
      step: b.querySelector('.pl-step').textContent.trim(),
    })));
    suite.log('12e.11 Move-down still swaps entries and renumbers the blocks',
      afterMove[0].sel === beforeMove[1].sel && afterMove[1].sel === beforeMove[0].sel &&
      afterMove[0].step === '1' && afterMove[1].step === '2',
      `before=${JSON.stringify(beforeMove)} after=${JSON.stringify(afterMove)}`);

    // The custom-args editor keeps its shipped size and resizability.
    await segClick(page.locator('#pl-models-container .pl-block').first(), 'custom');
    await page.waitForTimeout(200);
    await page.locator('#pl-models-container .pl-args-input').first().fill('--density 1');
    const mTa = await densityProbe();
    suite.log('12e.12 Custom-args editor unchanged: 4 rows, resizable, full content width',
      mTa.textarea && mTa.textarea.rows === 4 && mTa.textarea.resize === 'vertical' &&
      Math.abs(mTa.textarea.w - mTa.contentW) < 1.5 && mTa.textarea.value === '--density 1',
      mTa.textarea ? `rows=${mTa.textarea.rows} w=${mTa.textarea.w} contentW=${mTa.contentW} resize=${mTa.textarea.resize}` : 'no textarea');

    // RU/EN: the density contract is language-independent.
    const ruH = mTa.block.h, ruLabel = mTa.argsLabel;
    await page.evaluate(async () => { await window.setLanguage('en'); });
    await page.waitForTimeout(300);
    const enD = await densityProbe();
    suite.log('12e.13 RU/EN density parity (same block/head height, translated label)',
      Math.abs(enD.block.h - ruH) <= 0.5 && Math.abs(enD.head.h - mTa.head.h) <= 0.5 &&
      enD.argsLabel !== ruLabel && enD.argsLabel.trim().length > 0,
      `ruH=${ruH} enH=${enD.block.h} ruLabel=${JSON.stringify(ruLabel)} enLabel=${JSON.stringify(enD.argsLabel)}`);
    await H.screenshot(page, ws, '11-builder-density-430');
    await page.evaluate(async () => { await window.setLanguage('ru'); });
    await page.waitForTimeout(200);
    await page.click('#pipeline-modal .modal-actions .btn-ghost');
    await page.waitForTimeout(200);
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.waitForTimeout(300);

    // ═══ SECTION 12d: Args round-trip to process argv (regression) ═══
    // Proves the full production path end-to-end: UI parseArgs → request DTO →
    // persistence → launch → the exact argv token the CHILD process receives.
    // fake-runtime "argv-file" dumps the argv it parsed from the OS command
    // line, so this is the true process-boundary ground truth (not just what
    // GoAl intended to send).
    const fs = require('fs');
    const argvOut = path.join(ws.dataDir, 'argv-roundtrip.txt');
    try { fs.unlinkSync(argvOut); } catch {}
    const rtText = 'argv-file ' + argvOut + ' --chat-template-kwargs "{\\"reasoning_effort\\":\\"medium\\"}"';
    const rtArgs = await page.evaluate((t) => parseArgs(t), rtText);
    suite.log('12d.1 parseArgs tokenizes argv-file harness + JSON kwargs',
      JSON.stringify(rtArgs) === JSON.stringify(['argv-file', argvOut, '--chat-template-kwargs', '{"reasoning_effort":"medium"}']),
      `got=${JSON.stringify(rtArgs)}`);

    const rtModel = await api('POST', '/api/v1/models', { name: 'RT Args Model', runtime_id: 'rt-fake', args: rtArgs });
    const rtModelId = rtModel.data && rtModel.data.id;
    const rtStored = await api('GET', '/api/v1/models/' + rtModelId);
    const storedArgs = (rtStored.data && rtStored.data.args) || [];
    suite.log('12d.2 Persisted Model.Args round-trip the exact argv tokens (no mangling)',
      JSON.stringify(storedArgs) === JSON.stringify(rtArgs) && storedArgs.includes('{"reasoning_effort":"medium"}'),
      `stored=${JSON.stringify(storedArgs)}`);

    await api('POST', `/api/v1/models/${rtModelId}/start`);
    let argvLines = null;
    for (let i = 0; i < 40 && argvLines === null; i++) {
      try { argvLines = fs.readFileSync(argvOut, 'utf8').split('\n'); } catch { await sleep(250); }
    }
    suite.log('12d.3 Child process received the exact argv token (round-trip)',
      Array.isArray(argvLines) && argvLines.includes('{"reasoning_effort":"medium"}'),
      `lines=${JSON.stringify(argvLines)}`);
    suite.log('12d.4 Child process did NOT receive a backslash-mangled form',
      Array.isArray(argvLines) && argvLines.length > 0 && !argvLines.some(l => l.includes('\\')),
      `lines=${JSON.stringify(argvLines)}`);
    await api('POST', `/api/v1/models/${rtModelId}/stop`);
    await sleep(400);

    // ═══ SECTION 13: Delete pipeline (icon strip → delete; confirm dialog) ═══
    await actionClick('#pipeline-list .model-row', 'deletePipeline');
    await page.waitForTimeout(300);
    suite.log('13.1 Confirm dialog opens', await page.locator('#confirm-modal').evaluate(el => getComputedStyle(el).display === 'flex'));
    await page.click('#confirm-yes');
    const deleted = await poll(async () => {
      const r = await api('GET', '/api/v1/pipelines');
      return (r.data || []).length === 0 ? true : null;
    }, 8000);
    suite.log('13.2 Pipeline deleted', deleted === true);
    await page.waitForTimeout(400);
    suite.log('13.3 Empty state returns after delete', await page.locator('#pipelines-empty').isVisible());
    await H.screenshot(page, ws, '10-pipeline-deleted');

    // ═══ SECTION 14: sanity ═══
    suite.log('14.1 No unexpected console errors', suite.consoleErrors.length === 0,
      suite.consoleErrors.slice(0, 3).join('; ') || 'clean');
    suite.log('14.2 No server 5xx errors', suite.serverErrors.length === 0, JSON.stringify(suite.serverErrors.slice(0, 3)));

    ok = await suite.finish();
  } catch (err) {
    suite.log('FATAL: ' + err.message, false, err.stack ? err.stack.split('\n')[0] : '');
    ok = false;
    await suite.finish();
  } finally {
    await browser.close();
    await server.stop();
  }

  process.exit(ok ? 0 : 1);
}

main().catch(err => {
  console.error('HARNESS ERROR:', err);
  process.exit(2);
});
