'use strict';
const path = require('path');
const H = require('./harness.cjs');

const PORT = 19508;
const BASE = `http://127.0.0.1:${PORT}`;

module.exports = { BASE };

// ADR 028 I-5: the saved-command Commands UI. Navigation + list, create / edit
// (create + edit modal, the six model|pipeline × start|stop|restart combos,
// target-type change repopulates the target selector, edit prefills, no identity
// change, server authoritative), missing-target UX (visible localized badge, Run
// disabled, Edit/Delete available, name-only edit, target_id preserved, a valid
// replacement restores execution, target rename reflected), execution (accepted is
// not completed, no command-specific progress), delete (confirm, cancel = no
// delete, target intact), EN/RU localization parity, the D-13 portable-export
// exclusion notice, and regression (no console / 5xx errors, portable export has
// no commands key).
async function main() {
  const ws = H.makeWorkspace('commands');
  const goalBin = H.buildGoal(ws);
  const fakeRt = H.buildFakeRuntime(ws);
  const fakeRtDir = path.dirname(fakeRt);

  H.writeConfig(ws, { webPort: PORT, authEnabled: false });

  const server = H.startServer(goalBin, ws);
  const started = await H.waitForHealth(BASE);
  if (!started) {
    console.error('Server failed to start. Output:', server.output);
    await server.stop();
    process.exit(1);
  }
  console.log('Server started (auth OFF).\n');

  const api = (method, urlPath, body) => H.api(BASE, method, urlPath, body);
  const listCommands = async () => (await api('GET', '/api/v1/commands')).data || [];

  // Seed: one runtime + one model M1 + one pipeline P1 (with M1). Both a model
  // and a pipeline target are available for the command form.
  const rt = await api('POST', '/api/v1/runtimes', { name: 'Cmd Rt', executable: fakeRt, working_directory: fakeRtDir });
  const rtId = rt.data && rt.data.id;
  const m1 = await api('POST', '/api/v1/models', { name: 'Cmd Model A', runtime_id: rtId });
  const m1Id = m1.data && m1.data.id;
  const pl = await api('POST', '/api/v1/pipelines', { name: 'Cmd Pipeline', active: false, models: [{ model_id: m1Id }] });
  const plId = pl.data && pl.data.id;

  const browser = await H.launchBrowser();
  const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const page = await ctx.newPage();
  const suite = H.newSuite('COMMANDS UI (ADR 028 I-5 saved commands)');
  suite.watchPage(page);

  let ok = false;
  let cmdA = null;
  try {
    await page.goto(BASE, { waitUntil: 'networkidle' });
    await page.waitForTimeout(1000);
    await page.evaluate(() => window.setLanguage('en'));
    await page.waitForTimeout(600);

    // ═══ A. Navigation + list ═══
    await page.evaluate(() => window.navigate('commands'));
    await page.waitForTimeout(600);
    const navInfo = await page.evaluate(() => {
      const navBtn = document.querySelector('.nav-item[data-view="commands"]');
      const view = document.getElementById('view-commands');
      const newBtn = document.querySelector('#view-commands .btn-primary[onclick*="openCommandModal"]');
      const empty = document.getElementById('commands-empty');
      const notice = document.querySelector('.commands-export-notice');
      const h1 = document.querySelector('#view-commands h1');
      return {
        navPresent: !!navBtn,
        navActive: navBtn ? navBtn.classList.contains('active') : false,
        viewActive: view ? view.classList.contains('active') : false,
        newBtnPresent: !!newBtn,
        emptyVisible: empty ? empty.style.display !== 'none' : false,
        noticeText: notice ? notice.textContent.trim() : null,
        title: h1 ? h1.textContent : null,
      };
    });
    suite.log('A.1 Commands nav button present + active in the main nav group', navInfo.navPresent && navInfo.navActive, JSON.stringify(navInfo));
    suite.log('A.2 Commands view active on navigate', navInfo.viewActive, `title=${JSON.stringify(navInfo.title)}`);
    suite.log('A.3 "Add" button present', navInfo.newBtnPresent);
    suite.log('A.4 Empty state visible (no commands yet)', navInfo.emptyVisible);
    suite.log('A.5 D-13 permanent banner removed from the Commands view (notice relocated to the portable export UI)',
      navInfo.noticeText === null, `notice=${JSON.stringify(navInfo.noticeText)}`);

    // ═══ B. Create a model.start command via UI ═══
    await page.evaluate(() => window.openCommandModal());
    await page.waitForTimeout(400);
    const createForm = await page.evaluate(() => {
      const f = document.getElementById('command-form');
      return {
        visible: document.getElementById('command-modal').style.display !== 'none',
        title: document.getElementById('command-modal-title').textContent,
        btn: document.getElementById('command-submit-btn').textContent,
        id: f.querySelector('[name=id]').value,
        name: f.querySelector('[name=name]').value,
        targetType: f.querySelector('[name=target_type]').value,
        action: f.querySelector('[name=action]').value,
        targetOptions: Array.from(document.querySelectorAll('#command-target-select option')).map(o => o.value),
        actionOptions: Array.from(document.querySelectorAll('#command-form select[name=action] option')).map(o => o.value),
        typeOptions: Array.from(document.querySelectorAll('#command-form select[name=target_type] option')).map(o => o.value),
      };
    });
    const enCreateTitle = await page.evaluate(() => t('commands.create.title'));
    const enCreateBtn = await page.evaluate(() => t('commands.btn.create'));
    suite.log('B.1 Create modal opens in CREATE mode (empty id, create title/button, model+start default)',
      createForm.visible && createForm.id === '' && createForm.title === enCreateTitle && createForm.btn === enCreateBtn &&
      createForm.name === '' && createForm.targetType === 'model' && createForm.action === 'start',
      JSON.stringify(createForm));
    suite.log('B.2 Closed set in the form: types=[model,pipeline], actions=[start,stop,restart]',
      JSON.stringify(createForm.typeOptions) === JSON.stringify(['model', 'pipeline']) &&
      JSON.stringify(createForm.actionOptions) === JSON.stringify(['start', 'stop', 'restart']),
      `types=${JSON.stringify(createForm.typeOptions)} actions=${JSON.stringify(createForm.actionOptions)}`);
    suite.log('B.3 Target selector populated from existing models', createForm.targetOptions.includes(m1Id), `targets=${JSON.stringify(createForm.targetOptions)}`);

    await page.evaluate((id) => {
      document.querySelector('#command-form [name=name]').value = 'Start Model A';
      document.querySelector('#command-form [name=target_id]').value = id;
    }, m1Id);
    await page.click('#command-modal .btn-primary');
    await page.waitForTimeout(800);
    const afterCreate = await listCommands();
    const createdA = afterCreate.find(c => c.name === 'Start Model A');
    cmdA = createdA && createdA.id;
    suite.log('B.4 Command created via UI (persisted, correct fields, target resolved)',
      !!cmdA && createdA.target_type === 'model' && createdA.action === 'start' && createdA.target_id === m1Id &&
      createdA.target_missing === false && createdA.target_name === 'Cmd Model A',
      JSON.stringify(createdA));
    const savedToast = await page.evaluate(() => Array.from(document.querySelectorAll('.toast')).map(e => e.textContent));
    suite.log('B.5 Success toast on create', savedToast.includes('Saved'), `toasts=${JSON.stringify(savedToast)}`);

    await page.waitForTimeout(300);
    const listA = await page.evaluate(() => {
      const rows = Array.from(document.querySelectorAll('#commands-body tr'));
      return { count: rows.length, hasRow: rows.some(tr => tr.textContent.includes('Start Model A')) };
    });
    suite.log('B.6 List shows the created command (empty state hidden)', listA.count === 1 && listA.hasRow, JSON.stringify(listA));

    // ═══ C. Create a pipeline command (target-type change repopulates targets) ═══
    await page.evaluate(() => window.openCommandModal());
    await page.waitForTimeout(300);
    await page.selectOption('#command-form select[name=target_type]', 'pipeline');
    await page.waitForTimeout(300);
    const afterTypeChange = await page.evaluate(() => {
      const opts = Array.from(document.querySelectorAll('#command-target-select option')).map(o => o.value);
      return { targetOptions: opts, action: document.querySelector('#command-form [name=action]').value };
    });
    suite.log('C.1 Switching target type to pipeline repopulates the target selector (pipeline options only)',
      afterTypeChange.targetOptions.includes(plId) && !afterTypeChange.targetOptions.includes(m1Id),
      `targets=${JSON.stringify(afterTypeChange.targetOptions)}`);
    await page.evaluate((id) => {
      document.querySelector('#command-form [name=name]').value = 'Restart Pipeline';
      document.querySelector('#command-form [name=action]').value = 'restart';
      document.querySelector('#command-form [name=target_id]').value = id;
    }, plId);
    await page.click('#command-modal .btn-primary');
    await page.waitForTimeout(800);
    const cmdB = (await listCommands()).find(c => c.name === 'Restart Pipeline');
    suite.log('C.2 Pipeline command created (pipeline/restart, target resolved)',
      !!cmdB && cmdB.target_type === 'pipeline' && cmdB.action === 'restart' && cmdB.target_id === plId &&
      cmdB.target_missing === false && cmdB.target_name === 'Cmd Pipeline',
      JSON.stringify(cmdB));

    // ═══ D. Edit a command ═══
    await page.evaluate((id) => window.openCommandModal(id), cmdA);
    await page.waitForTimeout(400);
    const editForm = await page.evaluate((id) => {
      const f = document.getElementById('command-form');
      return {
        title: document.getElementById('command-modal-title').textContent,
        btn: document.getElementById('command-submit-btn').textContent,
        id: f.querySelector('[name=id]').value,
        name: f.querySelector('[name=name]').value,
        targetType: f.querySelector('[name=target_type]').value,
        action: f.querySelector('[name=action]').value,
        targetId: f.querySelector('[name=target_id]').value,
      };
    }, cmdA);
    const enEditTitle = await page.evaluate(() => t('commands.edit.title'));
    const enSaveBtn = await page.evaluate(() => t('commands.btn.save'));
    suite.log('D.1 Edit modal prefills the command (edit title/button, id, name, type, action, target)',
      editForm.id === cmdA && editForm.title === enEditTitle && editForm.btn === enSaveBtn &&
      editForm.name === 'Start Model A' && editForm.targetType === 'model' && editForm.action === 'start' && editForm.targetId === m1Id,
      JSON.stringify(editForm));

    // D.2 Name-only edit: id + created_at + target + action preserved.
    const beforeNameEdit = (await api('GET', `/api/v1/commands/${cmdA}`)).data;
    await page.evaluate((id) => {
      document.querySelector('#command-form [name=name]').value = 'Start Model A v2';
    }, cmdA);
    await page.click('#command-modal .btn-primary');
    await page.waitForTimeout(800);
    const afterNameEdit = (await api('GET', `/api/v1/commands/${cmdA}`)).data;
    suite.log('D.2 Name-only edit keeps identity + target (id + created_at + target + action unchanged)',
      !!afterNameEdit && afterNameEdit.name === 'Start Model A v2' &&
      afterNameEdit.created_at === beforeNameEdit.created_at &&
      afterNameEdit.target_id === m1Id && afterNameEdit.action === 'start',
      `created_at=${afterNameEdit.created_at} target=${afterNameEdit.target_id}`);

    // D.3 Change the target type + target in the edit form (server authoritative, stable id).
    await page.evaluate((id) => window.openCommandModal(id), cmdA);
    await page.waitForTimeout(300);
    await page.selectOption('#command-form select[name=target_type]', 'pipeline');
    await page.waitForTimeout(300);
    await page.evaluate((id) => {
      document.querySelector('#command-form [name=target_id]').value = id;
      document.querySelector('#command-form [name=action]').value = 'stop';
    }, plId);
    await page.click('#command-modal .btn-primary');
    await page.waitForTimeout(800);
    const afterRetarget = (await api('GET', `/api/v1/commands/${cmdA}`)).data;
    suite.log('D.3 Retarget edit is server-authoritative + id-stable (now pipeline/stop → P1)',
      !!afterRetarget && afterRetarget.id === cmdA && afterRetarget.target_type === 'pipeline' &&
      afterRetarget.action === 'stop' && afterRetarget.target_id === plId && afterRetarget.target_name === 'Cmd Pipeline',
      JSON.stringify(afterRetarget));

    // ═══ E. Missing-target UX ═══
    // Use a dedicated model that no pipeline references, so it deletes cleanly
    // (a model still held by a pipeline is refused deletion — the existing
    // model/pipeline integrity). Point cmdA at it, then delete it to force the
    // missing-target state.
    const mOrphan = await api('POST', '/api/v1/models', { name: 'Cmd Orphan Model', runtime_id: rtId });
    const mOrphanId = mOrphan.data && mOrphan.data.id;
    // Refresh the in-page cache so the Node-created orphan is a selectable
    // option in the target <select> (the form is populated from the cache, not
    // re-fetched on modal open) — mirrors E.5; without this the re-point races
    // the 3 s auto-reload and silently no-ops under load.
    await page.evaluate(() => window.reloadAllData());
    await page.waitForTimeout(400);
    await page.evaluate((id) => window.openCommandModal(id), cmdA);
    await page.waitForTimeout(300);
    await page.selectOption('#command-form select[name=target_type]', 'model');
    await page.waitForTimeout(300);
    await page.evaluate((id) => {
      document.querySelector('#command-form [name=target_id]').value = id;
      document.querySelector('#command-form [name=action]').value = 'start';
    }, mOrphanId);
    await page.click('#command-modal .btn-primary');
    await page.waitForTimeout(800);
    // CMD-EDIT-MISSING-TARGET-01: a DEDICATED second command on the same
    // orphan target, created BEFORE the deletion (a create requires an
    // existing target, ADR 028 D-6(b)). The EDIT-missing legs below run on
    // cmdE4 so the shared cmdA keeps its E.3 state for the historical
    // E.4/E.5, and no leg deletes a shared model/pipeline.
    const cmdE4 = (await api('POST', '/api/v1/commands', { name: 'Orphan Src', target_type: 'model', action: 'start', target_id: mOrphanId })).data.id;
    const delOrphan = await api('DELETE', `/api/v1/models/${mOrphanId}`);
    await page.evaluate(() => window.navigate('commands'));
    await page.waitForTimeout(600);
    const missingRow = await page.evaluate((id) => {
      const tr = Array.from(document.querySelectorAll('#commands-body tr')).find(tr => tr.querySelector(`[data-id="${id}"]`));
      if (!tr) return { found: false };
      return {
        found: true,
        runPresent: !!tr.querySelector('[data-action="runCommand"]'),
        hasEdit: !!tr.querySelector('[data-action="openCommandModal"]'),
        hasCopy: !!tr.querySelector('[data-action="copyCommand"]'),
        hasDelete: !!tr.querySelector('[data-action="deleteCommand"]'),
        badge: tr.querySelector('.status-badge') ? tr.querySelector('.status-badge').textContent : null,
      };
    }, cmdA);
    const enMissing = await page.evaluate(() => t('commands.status.missing'));
    suite.log('E.1 Missing target renders a localized badge + Run is HIDDEN (not disabled)',
      missingRow.found && !missingRow.runPresent && missingRow.badge === enMissing,
      `badge=${JSON.stringify(missingRow.badge)} runPresent=${missingRow.runPresent}`);
    suite.log('E.2 Edit + Copy + Delete remain available on a missing-target command', missingRow.hasEdit && missingRow.hasCopy && missingRow.hasDelete);

    const serverMissing = (await api('GET', `/api/v1/commands/${cmdA}`)).data;
    suite.log('E.3 Missing target: target_missing=true, empty name, target_id retained',
      delOrphan.status === 200 && serverMissing.target_missing === true && serverMissing.target_name === '' && serverMissing.target_id === mOrphanId,
      `delStatus=${delOrphan.status} target=${serverMissing.target_id} missing=${serverMissing.target_missing}`);

    // ── CMD-EDIT-MISSING-TARGET-01 (Owner Decision B, 2026-12-13): the EDIT
    // path must preserve a missing target instead of silently falling back to
    // the first live option. Freshness is deterministic: every open below runs
    // after a page reload + the app's initial-data-ready hook, never an
    // arbitrary sleep (the historical E.4 PASS rested on a STALE in-page cache).
    const freshOpen = async (cmdId) => {
      await page.reload({ waitUntil: 'networkidle' });
      await page.waitForFunction(() => window.__goalDataReady === true, null, { timeout: 15000 });
      await page.evaluate(() => window.navigate('commands'));
      await page.waitForTimeout(400);
      await page.evaluate((id) => window.openCommandModal(id), cmdId);
      await page.waitForTimeout(300);
    };
    const editSelCensus = () => page.evaluate(() => {
      const sel = document.getElementById('command-target-select');
      const hint = document.getElementById('command-copy-hint');
      const opt = sel && sel.selectedIndex >= 0 ? sel.options[sel.selectedIndex] : null;
      return {
        value: sel ? sel.value : null,
        optionCount: sel ? sel.options.length : -1,
        selectedText: opt ? opt.textContent : null,
        selectedDisabled: opt ? opt.disabled : null,
        placeholder: sel ? Array.from(sel.options).some(o => o.disabled && o.selected) : false,
        hintVisible: hint ? hint.style.display !== 'none' : false,
        hintText: hint ? hint.textContent : null,
      };
    });

    // The EDIT-missing legs run on the DEDICATED cmdE4 (created before the
    // orphan deletion); the destructive all-targets-missing leg lives in the
    // isolated SECTION R at the suite end, so no shared entity is touched here.

    // E.4a FRESH-cache open of the missing-target EDIT modal: the stored target
    // is an explicitly selected inert placeholder; NO live option is auto-chosen.
    await freshOpen(cmdE4);
    const e4a = await editSelCensus();
    const e4aEnPlaceholder = await page.evaluate(() => t('commands.edit.missing_target'));
    const e4aEnHint = await page.evaluate(() => t('commands.edit.missing_hint'));
    suite.log('E.4a EDIT of a missing-target command (fresh cache): the stored target is the explicitly selected inert placeholder; no live target auto-chosen',
      e4a.placeholder && e4a.value === mOrphanId && e4a.selectedText === e4aEnPlaceholder && e4a.hintVisible && e4a.hintText === e4aEnHint,
      JSON.stringify(e4a));

    // E.4 Name-only edit on the missing-target command succeeds (no repair
    // required). The modal is still open from the fresh-cache E.4a open — the
    // historical E.4 re-opened it against a possibly-STALE cache; the
    // freshness control now lives in E.4a (CMD-EDIT-MISSING-TARGET-01).
    await page.evaluate(() => { document.querySelector('#command-form [name=name]').value = 'Orphan Cmd'; });
    await page.click('#command-modal .btn-primary');
    await page.waitForTimeout(800);
    const afterOrphanEdit = (await api('GET', `/api/v1/commands/${cmdE4}`)).data;
    suite.log('E.4 Name-only edit on a missing-target command succeeds + target_id preserved',
      afterOrphanEdit.name === 'Orphan Cmd' && afterOrphanEdit.target_id === mOrphanId && afterOrphanEdit.target_missing === true,
      JSON.stringify(afterOrphanEdit));
    suite.log('E.4c The preserved target_id is byte-exact and target_type is unchanged',
      afterOrphanEdit.target_id === mOrphanId && afterOrphanEdit.target_type === 'model',
      `target=${afterOrphanEdit.target_id} type=${afterOrphanEdit.target_type}`);

    // E.4d Reopen after the save: the missing target is still the selected placeholder.
    await freshOpen(cmdE4);
    const e4d = await editSelCensus();
    suite.log('E.4d Reopening the editor after a missing-target save shows the placeholder selected again',
      e4d.placeholder && e4d.value === mOrphanId, JSON.stringify(e4d));

    // E.4e F5 (full reload) then reopen: same contract.
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.__goalDataReady === true, null, { timeout: 15000 });
    await page.evaluate(() => window.navigate('commands'));
    await page.waitForTimeout(400);
    await page.evaluate((id) => window.openCommandModal(id), cmdE4);
    await page.waitForTimeout(300);
    const e4e = await editSelCensus();
    suite.log('E.4e After F5 the missing target still renders as the selected placeholder in the edit modal',
      e4e.placeholder && e4e.value === mOrphanId, JSON.stringify(e4e));
    await page.evaluate(() => window.closeModal('command-modal'));

    // E.4f Cancel: an edited name is never persisted when the modal is cancelled.
    const e4fBefore = (await api('GET', `/api/v1/commands/${cmdE4}`)).data;
    await page.evaluate((id) => window.openCommandModal(id), cmdE4);
    await page.waitForTimeout(300);
    await page.evaluate(() => { document.querySelector('#command-form [name=name]').value = 'Discard Me'; });
    await page.evaluate(() => window.closeModal('command-modal'));
    await page.waitForTimeout(400);
    const e4fAfter = (await api('GET', `/api/v1/commands/${cmdE4}`)).data;
    suite.log('E.4f Cancelling the edit changes nothing on the server (name + target intact)',
      e4fAfter.name === e4fBefore.name && e4fAfter.target_id === mOrphanId && e4fAfter.target_missing === true,
      `name=${e4fAfter.name}`);

    // E.4m RU/EN hint + placeholder parity for the EDIT and COPY semantics
    // (two distinct keys: COPY requires a new target, EDIT allows saving).
    // Runs BEFORE E.4g while cmdE4 still has the missing target.
    await page.evaluate(() => window.setLanguage('ru'));
    await page.waitForTimeout(600);
    await freshOpen(cmdE4);
    const e4mRuEdit = await editSelCensus();
    const e4mRuKeys = await page.evaluate(() => ({ ph: t('commands.edit.missing_target'), hint: t('commands.edit.missing_hint') }));
    await page.evaluate(() => window.closeModal('command-modal'));
    await page.evaluate((id) => window.copyCommand(id), cmdE4);
    await page.waitForTimeout(300);
    const e4mRuCopy = await editSelCensus();
    const e4mRuCopyKey = await page.evaluate(() => t('commands.copy.missing_target'));
    await page.evaluate(() => window.closeModal('command-modal'));
    await page.evaluate(() => window.setLanguage('en'));
    await page.waitForTimeout(600);
    await freshOpen(cmdE4);
    const e4mEnEdit = await editSelCensus();
    const e4mEnKeys = await page.evaluate(() => ({ ph: t('commands.edit.missing_target'), hint: t('commands.edit.missing_hint') }));
    await page.evaluate(() => window.closeModal('command-modal'));
    await page.evaluate((id) => window.copyCommand(id), cmdE4);
    await page.waitForTimeout(300);
    const e4mEnCopy = await editSelCensus();
    const e4mEnCopyKey = await page.evaluate(() => t('commands.copy.missing_target'));
    await page.evaluate(() => window.closeModal('command-modal'));
    suite.log('E.4m EDIT hint/placeholder differ from the COPY hint in RU and EN (no mixed semantics)',
      e4mRuEdit.hintText === e4mRuKeys.hint && e4mRuEdit.selectedText === e4mRuKeys.ph &&
      e4mRuCopy.hintText === e4mRuCopyKey && e4mRuCopy.value === '' &&
      e4mEnEdit.hintText === e4mEnKeys.hint && e4mEnEdit.selectedText === e4mEnKeys.ph &&
      e4mEnCopy.hintText === e4mEnCopyKey && e4mEnCopy.value === '',
      JSON.stringify({ ruEdit: e4mRuEdit, ruCopy: e4mRuCopy, enEdit: e4mEnEdit, enCopy: e4mEnCopy }));

    // E.4g Explicit live-target selection saves through the EXISTING contract
    // (target_id changes => server re-validates existence, ADR 028 D-6(b)).
    await freshOpen(cmdE4);
    await page.selectOption('#command-form select[name=target_id]', m1Id);
    await page.waitForTimeout(200);
    await page.click('#command-modal .btn-primary');
    await page.waitForTimeout(800);
    const e4g = (await api('GET', `/api/v1/commands/${cmdE4}`)).data;
    suite.log('E.4g Explicitly selecting a live target saves through the existing contract (target_missing=false)',
      e4g.target_id === m1Id && e4g.target_missing === false && e4g.name === 'Orphan Cmd',
      JSON.stringify(e4g));

    // E.4i Pipeline-type missing target: same preserved-placeholder contract.
    // A pipeline requires at least one model (ValidatePipelineEntry), so it gets
    // a DEDICATED model; the pipeline, the model and the command are all removed
    // right after (pipeline before the model it references), so no shared entity
    // is touched.
    const mPlB = (await api('POST', '/api/v1/models', { name: 'Cmd Pl Model B', runtime_id: rtId })).data;
    const plB = (await api('POST', '/api/v1/pipelines', { name: 'Cmd Pipeline B', active: false, models: [{ model_id: mPlB.id }] })).data;
    const cmdPl = (await api('POST', '/api/v1/commands', { name: 'Pl Cmd', target_type: 'pipeline', action: 'restart', target_id: plB.id })).data;
    await api('DELETE', `/api/v1/pipelines/${plB.id}`);
    await freshOpen(cmdPl.id);
    const e4i = await editSelCensus();
    const e4iType = await page.evaluate(() => document.querySelector('#command-form [name=target_type]').value);
    suite.log('E.4i EDIT of a missing-target PIPELINE command preserves the pipeline target (type kept)',
      e4iType === 'pipeline' && e4i.placeholder && e4i.value === plB.id,
      JSON.stringify({ type: e4iType, e4i }));
    await page.evaluate(() => { document.querySelector('#command-form [name=name]').value = 'Pl Cmd Renamed'; });
    await page.click('#command-modal .btn-primary');
    await page.waitForTimeout(800);
    const e4iSaved = (await api('GET', `/api/v1/commands/${cmdPl.id}`)).data;
    suite.log('E.4j The pipeline name-only edit saves with the target_id preserved',
      e4iSaved.name === 'Pl Cmd Renamed' && e4iSaved.target_id === plB.id && e4iSaved.target_type === 'pipeline' && e4iSaved.target_missing === true,
      JSON.stringify(e4iSaved));
    await api('DELETE', `/api/v1/commands/${cmdPl.id}`);
    await api('DELETE', `/api/v1/models/${mPlB.id}`);

    // E.4k EDIT with an EXISTING target is regression-free: live option
    // selected, no placeholder, no hint (cmdE4 was repointed to m1 in E.4g).
    await freshOpen(cmdE4);
    const e4k = await editSelCensus();
    await page.selectOption('#command-form select[name=action]', 'stop');
    await page.click('#command-modal .btn-primary');
    await page.waitForTimeout(800);
    const e4kSaved = (await api('GET', `/api/v1/commands/${cmdE4}`)).data;
    suite.log('E.4k EDIT with an existing target: live option selected, no placeholder/hint, save regression-free',
      !e4k.placeholder && e4k.value === m1Id && !e4k.hintVisible &&
      e4kSaved.action === 'stop' && e4kSaved.target_id === m1Id && e4kSaved.target_missing === false,
      JSON.stringify({ e4k, saved: e4kSaved }));

    // E.4l The 3 s auto-reload never silently changes the selection of an OPEN
    // modal: the census is identical before and after a full refresh cycle.
    await freshOpen(cmdE4);
    const e4lBefore = await editSelCensus();
    await page.waitForTimeout(4000);
    const e4lAfter = await editSelCensus();
    suite.log('E.4l An open edit modal survives the auto-reload cycle without its selected target changing',
      e4lBefore.value === e4lAfter.value && e4lBefore.value === m1Id && e4lBefore.placeholder === e4lAfter.placeholder,
      JSON.stringify({ before: e4lBefore, after: e4lAfter }));
    await page.evaluate(() => window.closeModal('command-modal'));

    // E.4n CREATE is unchanged: a fresh modal auto-selects the first live target
    // and a create with an explicit target succeeds.
    await page.evaluate(() => window.openCommandModal());
    await page.waitForTimeout(300);
    const e4nOpen = await editSelCensus();
    await page.evaluate((n) => { document.querySelector('#command-form [name=name]').value = n; }, 'Create After Fix');
    await page.selectOption('#command-form select[name=target_id]', m1Id);
    await page.click('#command-modal .btn-primary');
    await page.waitForTimeout(800);
    const e4nList = await listCommands();
    const e4nCmd = e4nList.find(c => c.name === 'Create After Fix');
    suite.log('E.4n CREATE regression-free: fresh modal has no placeholder and the create saves',
      !e4nOpen.placeholder && !!e4nCmd && e4nCmd.target_id === m1Id && e4nCmd.target_missing === false,
      JSON.stringify({ open: e4nOpen, cmd: e4nCmd || null }));
    if (e4nCmd) await api('DELETE', `/api/v1/commands/${e4nCmd.id}`);

    // cmdE4 served its purpose; remove it now (a PUT back to the missing target
    // would be a target change to a non-existent target — rejected by D-6(b),
    // so an explicit delete is the correct cleanup).
    await api('DELETE', `/api/v1/commands/${cmdE4}`);
    await page.evaluate(() => window.navigate('commands'));
    await page.waitForTimeout(400);

    // E.5 A valid replacement restores execution (re-point to an existing model).
    const m2 = await api('POST', '/api/v1/models', { name: 'Cmd Model B', runtime_id: rtId });
    const m2Id = m2.data && m2.data.id;
    // Refresh the page's modelsData so the newly-created m2 is a selectable
    // option in the command form's target <select> (the form is populated from
    // the in-page cache, not re-fetched on modal open).
    await page.evaluate(() => window.reloadAllData());
    await page.waitForTimeout(600);
    await page.evaluate((id) => window.openCommandModal(id), cmdA);
    await page.waitForTimeout(300);
    await page.selectOption('#command-form select[name=target_type]', 'model');
    await page.waitForTimeout(300);
    await page.evaluate((id) => { document.querySelector('#command-form [name=target_id]').value = id; }, m2Id);
    await page.click('#command-modal .btn-primary');
    await page.waitForTimeout(800);
    const restored = (await api('GET', `/api/v1/commands/${cmdA}`)).data;
    await page.evaluate(() => window.navigate('commands'));
    await page.waitForTimeout(600);
    const restoredRow = await page.evaluate((id) => {
      const tr = Array.from(document.querySelectorAll('#commands-body tr')).find(tr => tr.querySelector(`[data-id="${id}"]`));
      const runBtn = tr ? tr.querySelector('[data-action="runCommand"]') : null;
      return { runPresent: !!runBtn, runEnabled: runBtn ? !runBtn.disabled : false };
    }, cmdA);
    suite.log('E.5 Re-pointing to a valid target restores execution (target_missing=false, Run enabled)',
      restored.target_missing === false && restored.target_name === 'Cmd Model B' && restoredRow.runEnabled,
      `target=${restored.target_name} runEnabled=${restoredRow.runEnabled}`);

    // ═══ F. Execution (accepted is not completed) ═══
    // Create a fresh clean model + a stop command (an idempotent no-op on a
    // never-started model: a deterministic 200 that exercises the saved-execute
    // path end-to-end without a real process launch), then Run it through the UI.
    const m3 = await api('POST', '/api/v1/models', { name: 'Cmd Model C', runtime_id: rtId });
    const m3Id = m3.data && m3.data.id;
    const cmdC = await api('POST', '/api/v1/commands', { name: 'Stop C', target_type: 'model', action: 'stop', target_id: m3Id });
    const cmdCId = cmdC.data && cmdC.data.id;
    await page.evaluate(() => window.navigate('commands'));
    await page.waitForTimeout(600);
    await page.evaluate(() => { document.querySelectorAll('.toast').forEach(e => e.remove()); });
    await page.evaluate((id) => window.runCommand(id), cmdCId);
    await page.waitForTimeout(1500);
    const runResult = await page.evaluate(() => Array.from(document.querySelectorAll('.toast')).map(e => ({ text: e.textContent, cls: e.className })));
    suite.log('F.1 Run posts to the saved-execute endpoint and shows a toast (accepted, not completed)',
      runResult.length > 0, `toasts=${JSON.stringify(runResult)}`);

    // ═══ G. Delete ═══
    // Ensure the command modal is closed so it cannot intercept the confirm
    // dialog's button (an open sibling .modal-overlay would steal the click).
    await page.evaluate(() => window.closeModal('command-modal'));
    // G.1 Cancel: open the confirm, click cancel, nothing deleted.
    const beforeDel = await listCommands();
    await page.evaluate((id) => window.deleteCommand(id), cmdCId);
    await page.waitForTimeout(400);
    await page.evaluate(() => window.closeConfirm());
    await page.waitForTimeout(500);
    const afterCancel = await listCommands();
    suite.log('G.1 Cancel on delete keeps the command', afterCancel.length === beforeDel.length, `count=${afterCancel.length}`);

    // G.2 Confirm: the command is deleted, its target intact.
    await page.evaluate((id) => window.deleteCommand(id), cmdCId);
    await page.waitForTimeout(400);
    await page.click('#confirm-modal #confirm-yes');
    await page.waitForTimeout(800);
    const afterDelete = await listCommands();
    const targetIntact = !!(await api('GET', `/api/v1/models/${m3Id}`)).data;
    suite.log('G.2 Confirm deletes the command; the target model is intact',
      !afterDelete.some(c => c.id === cmdCId) && targetIntact, `count=${afterDelete.length} targetIntact=${targetIntact}`);
    const deletedToast = await page.evaluate(() => Array.from(document.querySelectorAll('.toast')).map(e => e.textContent));
    suite.log('G.3 Delete shows a success toast', deletedToast.includes('Deleted'), `toasts=${JSON.stringify(deletedToast)}`);

    // ═══ H. RU localization ═══
    await page.evaluate(() => window.setLanguage('ru'));
    await page.waitForTimeout(800);
    await page.evaluate(() => window.navigate('commands'));
    await page.waitForTimeout(600);
    const ruInfo = await page.evaluate(() => ({
      nav: (document.querySelector('.nav-item[data-view="commands"] span') || {}).textContent || null,
      title: (document.querySelector('#view-commands h1') || {}).textContent || null,
      newBtn: (document.querySelector('#view-commands .btn-primary') || {}).textContent || null,
    }));
    const ruExpected = await page.evaluate(() => ({
      nav: t('nav.commands'), title: t('commands.title'), newBtn: t('commands.new'),
    }));
    suite.log('H.1 RU labels render (nav / title / new)',
      ruInfo.nav === ruExpected.nav && ruInfo.title === ruExpected.title && ruInfo.newBtn === ruExpected.newBtn,
      JSON.stringify(ruInfo));

    // §7 / §9.G — a live language switch must re-localize the open dialog's
    // labels WITHOUT discarding the user's unsaved input.
    await page.evaluate(() => window.openCommandModal());
    await page.waitForTimeout(300);
    await page.evaluate(() => { document.querySelector('#command-form [name=name]').value = 'Unsaved Probe 777'; });
    await page.evaluate(() => window.setLanguage('en'));
    await page.waitForTimeout(700);
    const unsaved = await page.evaluate(() => ({
      name: (document.querySelector('#command-form [name=name]') || {}).value ?? null,
      nameLabel: (document.querySelector('#command-form [data-i18n="commands.field.name"]') || {}).textContent ?? null,
      expectedNameLabel: t('commands.field.name'),
    }));
    suite.log('H.2 A live language switch re-localizes the open dialog and preserves unsaved input',
      unsaved.name === 'Unsaved Probe 777' && unsaved.nameLabel === unsaved.expectedNameLabel,
      JSON.stringify(unsaved));
    await page.evaluate(() => window.closeModal('command-modal'));
    await page.waitForTimeout(300);

    // ═══ K. Desktop table geometry (I-5 correction) ═══
    await page.evaluate(() => window.setLanguage('en'));
    await page.waitForTimeout(600);
    await page.evaluate(() => window.navigate('commands'));
    await page.waitForTimeout(600);
    const desk = await page.evaluate((id) => {
      const tr = Array.from(document.querySelectorAll('#commands-body tr')).find(tr => tr.querySelector(`[data-id="${id}"]`));
      if (!tr) return { found: false };
      const nameCell = tr.querySelector('td.cmd-name');
      const targetName = tr.querySelector('.cmd-target-name');
      const targetType = tr.querySelector('.cmd-target-type');
      const actionGroup = tr.querySelector('.action-group');
      const order = Array.from(tr.querySelectorAll('.action-group button')).map(b => b.getAttribute('data-action') || '');
      return {
        found: true,
        nameNowrap: nameCell ? getComputedStyle(nameCell).whiteSpace === 'nowrap' : false,
        targetNameBlock: targetName ? (getComputedStyle(targetName).display === 'block' && targetName.textContent.trim().length > 0) : false,
        targetTypeBlock: targetType ? (getComputedStyle(targetType).display === 'block' && targetType.textContent.trim().length > 0) : false,
        rightAligned: actionGroup ? getComputedStyle(actionGroup).justifyContent === 'flex-end' : false,
        order: order,
      };
    }, cmdA);
    suite.log('K.1 Desktop: target name + type are separate stacked blocks',
      desk.found && desk.targetNameBlock && desk.targetTypeBlock, `name=${desk.targetNameBlock} type=${desk.targetTypeBlock}`);
    suite.log('K.2 Desktop: name cell never letter-wraps (white-space nowrap)', desk.found && desk.nameNowrap, `nameNowrap=${desk.nameNowrap}`);
    suite.log('K.3 Desktop: action group is right-aligned (justify-content flex-end)', desk.found && desk.rightAligned, `rightAligned=${desk.rightAligned}`);
    suite.log('K.4 Desktop: action order is Run / Edit / Copy / Delete',
      desk.found && desk.order.length === 4 && desk.order[0].includes('runCommand') && desk.order[1].includes('openCommandModal') && desk.order[2].includes('copyCommand') && desk.order[3].includes('deleteCommand'),
      `order=${JSON.stringify(desk.order)}`);

    // ═══ L. Responsive (table -> compact cards, no overflow / letter-wrap) ═══
    const resp = {};
    for (const w of [375, 500, 768, 1024, 1920]) {
      await page.setViewportSize({ width: w, height: 900 });
      await page.waitForTimeout(500);
      resp[w] = await page.evaluate(() => {
        const doc = document.documentElement;
        const tableWrap = document.getElementById('commands-table-wrap');
        const compact = document.getElementById('commands-compact');
        const tableVisible = tableWrap.classList.contains('fit-table');
        const cardsVisible = compact.classList.contains('visible');
        const cardRows = Array.from(compact.querySelectorAll('.compact-row'));
        const firstCard = cardRows[0];
        let cardActions = 0, cardNameNowrap = null;
        if (firstCard) {
          const ag = firstCard.querySelector('.compact-actions');
          cardActions = ag ? ag.querySelectorAll('button').length : 0;
          const nm = firstCard.querySelector('.compact-title');
          cardNameNowrap = nm ? getComputedStyle(nm).whiteSpace === 'nowrap' : null;
        }
        let tableNameNowrap = null;
        if (tableVisible) {
          const ncell = document.querySelector('#commands-body tr td.cmd-name');
          tableNameNowrap = ncell ? getComputedStyle(ncell).whiteSpace === 'nowrap' : null;
        }
        return { overflow: doc.scrollWidth > doc.clientWidth + 1, tableVisible, cardsVisible, cardRows: cardRows.length, cardActions, cardNameNowrap, tableNameNowrap };
      });
    }
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.waitForTimeout(500);
    const widths = [375, 500, 768, 1024, 1920];
    suite.log('L.1 No page-level horizontal overflow at any tested width',
      widths.every(w => resp[w] && !resp[w].overflow), JSON.stringify(widths.map(w => resp[w] && resp[w].overflow)));
    suite.log('L.2 Exactly one representation is active at each width (table XOR cards)',
      widths.every(w => resp[w] && ((resp[w].tableVisible && !resp[w].cardsVisible) || (!resp[w].tableVisible && resp[w].cardsVisible))),
      JSON.stringify(widths.map(w => resp[w] && [resp[w].tableVisible, resp[w].cardsVisible])));
    suite.log('L.3 Wide (1920) uses the table; narrow (375) uses compact cards',
      resp[1920] && resp[1920].tableVisible && resp[375] && resp[375].cardsVisible,
      `1920.table=${resp[1920] && resp[1920].tableVisible} 375.cards=${resp[375] && resp[375].cardsVisible}`);
    suite.log('L.4 Card mode shows a card per command with accessible action buttons',
      resp[375] && resp[375].cardRows >= 2 && resp[375].cardActions >= 3,
      JSON.stringify({ rows: resp[375] && resp[375].cardRows, actions: resp[375] && resp[375].cardActions }));
    suite.log('L.5 No letter-wrapping of names (table name cell / card title nowrap in each mode)',
      resp[1920] && resp[1920].tableNameNowrap === true && resp[375] && resp[375].cardNameNowrap === true,
      JSON.stringify({ table: resp[1920] && resp[1920].tableNameNowrap, card: resp[375] && resp[375].cardNameNowrap }));

    // ═══ M. Duplicate (Copy) — ENTITY-DUPLICATE-01 convention ═══
    // cmdB = "Restart Pipeline" (pipeline/restart, available).
    const cmdListBeforeCopy = await listCommands();
    const beforeCopy = cmdListBeforeCopy.find(c => c.id === cmdB.id);
    const enCopyName = 'Copy of ' + cmdB.name;
    await page.evaluate((id) => window.copyCommand(id), cmdB.id);
    await page.waitForTimeout(400);
    const copyForm = await page.evaluate(() => {
      const f = document.getElementById('command-form');
      const hint = document.getElementById('command-copy-hint');
      return {
        visible: document.getElementById('command-modal').style.display !== 'none',
        id: f.querySelector('[name=id]').value,
        title: document.getElementById('command-modal-title').textContent,
        btn: document.getElementById('command-submit-btn').textContent,
        name: f.querySelector('[name=name]').value,
        targetType: f.querySelector('[name=target_type]').value,
        action: f.querySelector('[name=action]').value,
        targetId: f.querySelector('[name=target_id]').value,
        hintVisible: hint ? hint.style.display !== 'none' : false,
      };
    });
    const enCopyTitle = await page.evaluate(() => t('commands.create.title'));
    const enCopyBtn = await page.evaluate(() => t('commands.btn.create'));
    suite.log('M.1 Copy opens the CREATE dialog (empty id, create title/button) for an available source',
      copyForm.visible && copyForm.id === '' && copyForm.title === enCopyTitle && copyForm.btn === enCopyBtn, JSON.stringify(copyForm));
    suite.log('M.2 Copy prefills localized "Copy of {name}", type, action, and the original target',
      copyForm.name === enCopyName && copyForm.targetType === 'pipeline' && copyForm.action === 'restart' && copyForm.targetId === beforeCopy.target_id,
      JSON.stringify({ name: copyForm.name, type: copyForm.targetType, action: copyForm.action, target: copyForm.targetId }));
    suite.log('M.3 Copy of an available source shows NO missing-target hint', !copyForm.hintVisible);
    await page.evaluate(() => window.closeModal('command-modal'));
    await page.waitForTimeout(400);
    const afterCancelCopy = await listCommands();
    suite.log('M.4 Cancelling a copy creates nothing', afterCancelCopy.length === cmdListBeforeCopy.length, `count=${afterCancelCopy.length} before=${cmdListBeforeCopy.length}`);
    // Confirm a copy: submit the prefilled dialog -> new ID, original unchanged.
    await page.evaluate((id) => window.copyCommand(id), cmdB.id);
    await page.waitForTimeout(400);
    await page.click('#command-modal .btn-primary');
    await page.waitForTimeout(800);
    const afterCopy = await listCommands();
    const copyCreated = afterCopy.find(c => c.name === enCopyName);
    const originalAfter = afterCopy.find(c => c.id === cmdB.id);
    suite.log('M.5 A confirmed copy is created with a NEW id + the same type/action/target',
      !!copyCreated && copyCreated.id !== cmdB.id && copyCreated.target_type === 'pipeline' && copyCreated.action === 'restart' && copyCreated.target_id === cmdB.target_id,
      JSON.stringify(copyCreated));
    suite.log('M.6 The original command is unchanged by a copy (same id / name / target)',
      !!originalAfter && originalAfter.name === 'Restart Pipeline' && originalAfter.id === cmdB.id && originalAfter.target_id === cmdB.target_id,
      JSON.stringify(originalAfter));
    // Missing-target source: copy preserves the original reference, shows the
    // localized hint, leaves no valid target selected, and never rebinds by name.
    const mMiss = await api('POST', '/api/v1/models', { name: 'Cmd Miss Model', runtime_id: rtId });
    const mMissId = mMiss.data && mMiss.data.id;
    const cmr = await api('POST', '/api/v1/commands', { name: 'Miss Src', target_type: 'model', action: 'stop', target_id: mMissId });
    const cmrId = cmr.data && cmr.data.id;
    await api('DELETE', `/api/v1/models/${mMissId}`);
    await page.evaluate(() => window.reloadAllData());
    await page.waitForTimeout(600);
    await page.evaluate(() => window.navigate('commands'));
    await page.waitForTimeout(600);
    await page.evaluate((id) => window.copyCommand(id), cmrId);
    await page.waitForTimeout(400);
    const missCopy = await page.evaluate(() => {
      const f = document.getElementById('command-form');
      const hint = document.getElementById('command-copy-hint');
      const opts = Array.from(document.querySelectorAll('#command-target-select option')).map(o => ({ value: o.value, disabled: o.disabled, selected: o.selected }));
      return {
        id: f.querySelector('[name=id]').value,
        name: f.querySelector('[name=name]').value,
        targetType: f.querySelector('[name=target_type]').value,
        selectedValue: f.querySelector('[name=target_id]').value,
        hintVisible: hint ? hint.style.display !== 'none' : false,
        hintText: hint ? hint.textContent.trim() : null,
        firstOpt: opts[0] || null,
      };
    });
    const enCopyMissing = await page.evaluate(() => t('commands.copy.missing_target'));
    suite.log('M.7 Copy of a missing-target source preserves the reference, shows the hint, and selects NO live target (no rebind by name)',
      missCopy.id === '' && missCopy.selectedValue === '' && missCopy.hintVisible &&
      missCopy.hintText === enCopyMissing && missCopy.firstOpt && missCopy.firstOpt.disabled === true && missCopy.firstOpt.value === '',
      JSON.stringify(missCopy));
    await page.evaluate(() => window.closeModal('command-modal'));
    await page.waitForTimeout(300);
    const afterMissCancel = await listCommands();
    suite.log('M.8 Cancelling a missing-target copy creates nothing',
      !afterMissCancel.some(c => c.name === 'Copy of Miss Src'), `count=${afterMissCancel.length}`);

    // ═══ N. Missing-target Run is absent (not disabled) + right-aligned actions ═══
    const nRow = await page.evaluate((id) => {
      const tr = Array.from(document.querySelectorAll('#commands-body tr')).find(tr => tr.querySelector(`[data-id="${id}"]`));
      if (!tr) return { found: false };
      const groupBtns = Array.from(tr.querySelectorAll('.action-group button'));
      const group = tr.querySelector('.action-group');
      return {
        found: true,
        runPresent: !!tr.querySelector('[data-action="runCommand"]'),
        hasEdit: !!tr.querySelector('[data-action="openCommandModal"]'),
        hasCopy: !!tr.querySelector('[data-action="copyCommand"]'),
        hasDelete: !!tr.querySelector('[data-action="deleteCommand"]'),
        btnCount: groupBtns.length,
        rightAligned: group ? getComputedStyle(group).justifyContent === 'flex-end' : false,
      };
    }, cmrId);
    suite.log('N.1 A missing-target command Hides Run (absent, not a disabled button)', nRow.found && !nRow.runPresent, `runPresent=${nRow.runPresent}`);
    suite.log('N.2 Edit / Copy / Delete remain present and right-aligned',
      nRow.hasEdit && nRow.hasCopy && nRow.hasDelete && nRow.rightAligned && nRow.btnCount === 3,
      JSON.stringify({ edit: nRow.hasEdit, copy: nRow.hasCopy, del: nRow.hasDelete, rightAligned: nRow.rightAligned, btnCount: nRow.btnCount }));
    // A valid replacement restores the Run action.
    await page.evaluate((id) => window.openCommandModal(id), cmrId);
    await page.waitForTimeout(300);
    await page.selectOption('#command-form select[name=target_type]', 'model');
    await page.waitForTimeout(300);
    await page.evaluate((id) => { document.querySelector('#command-form [name=target_id]').value = id; }, m2Id);
    await page.click('#command-modal .btn-primary');
    await page.waitForTimeout(800);
    await page.evaluate(() => window.navigate('commands'));
    await page.waitForTimeout(600);
    const nRestored = await page.evaluate((id) => {
      const tr = Array.from(document.querySelectorAll('#commands-body tr')).find(tr => tr.querySelector(`[data-id="${id}"]`));
      return { runPresent: !!(tr && tr.querySelector('[data-action="runCommand"]')) };
    }, cmrId);
    const cmrNow = (await api('GET', `/api/v1/commands/${cmrId}`)).data;
    suite.log('N.3 Re-pointing a missing-target command to a valid target restores the Run action',
      cmrNow.target_missing === false && nRestored.runPresent, `missing=${cmrNow.target_missing} runPresent=${nRestored.runPresent}`);

    // ═══ O. Target-type switching (model <-> pipeline, no stale incompatible id) ═══
    await page.evaluate(() => window.openCommandModal());
    await page.waitForTimeout(300);
    await page.selectOption('#command-form select[name=target_type]', 'model');
    await page.waitForTimeout(300);
    const oModel = await page.evaluate(() => {
      const sel = document.querySelector('#command-form [name=target_id]');
      return { value: sel.value, options: Array.from(sel.options).map(o => o.value) };
    });
    await page.selectOption('#command-form select[name=target_type]', 'pipeline');
    await page.waitForTimeout(300);
    const oPipeline = await page.evaluate(() => {
      const sel = document.querySelector('#command-form [name=target_id]');
      return { value: sel.value, options: Array.from(sel.options).map(o => o.value) };
    });
    suite.log('O.1 Switching model->pipeline repopulates with pipeline targets only (no stale model id)',
      oModel.options.includes(m2Id) && !oModel.options.includes(plId) && oPipeline.options.includes(plId) && !oPipeline.options.includes(m2Id) &&
      !oPipeline.options.includes(oModel.value),
      JSON.stringify({ model: oModel.options, pipeline: oPipeline.options, pipelineValue: oPipeline.value }));
    suite.log('O.2 The selected target id always matches the active target type (never a stale incompatible id)',
      oModel.options.includes(oModel.value) && oPipeline.options.includes(oPipeline.value),
      JSON.stringify({ modelValue: oModel.value, pipelineValue: oPipeline.value }));
    // §6 requires both directions: now switch pipeline -> model and prove the
    // reverse (a stale pipeline id is dropped, model targets only, no name-rebind).
    await page.selectOption('#command-form select[name=target_type]', 'model');
    await page.waitForTimeout(300);
    const oModel2 = await page.evaluate(() => {
      const sel = document.querySelector('#command-form [name=target_id]');
      return { value: sel.value, options: Array.from(sel.options).map(o => o.value) };
    });
    suite.log('O.3 Switching pipeline->model repopulates with model targets only (no stale pipeline id)',
      oModel2.options.includes(m2Id) && !oModel2.options.includes(plId) && oModel2.options.includes(oModel2.value),
      JSON.stringify({ model: oModel2.options, modelValue: oModel2.value }));
    await page.evaluate(() => window.closeModal('command-modal'));
    await page.waitForTimeout(300);

    // ═══ P. Portable export exclusion notice (relocated from Commands to export UI) ═══
    await page.evaluate(() => window.navigate('settings'));
    await page.waitForTimeout(800);
    const pEn = await page.evaluate(() => ({
      portableNotice: (document.querySelector('[data-i18n="portable.commands_notice"]') || {}).textContent.trim() || null,
      commandsViewNotice: (document.querySelector('#view-commands .commands-export-notice') || {}).textContent || null,
      expected: t('portable.commands_notice'),
    }));
    suite.log('P.1 The portable export UI shows the commands-exclusion notice (EN) and the Commands view has none',
      pEn.portableNotice === pEn.expected && pEn.commandsViewNotice === null,
      JSON.stringify({ portableNotice: pEn.portableNotice, commandsViewNotice: pEn.commandsViewNotice }));
    await page.evaluate(() => window.setLanguage('ru'));
    await page.waitForTimeout(700);
    const pRu = await page.evaluate(() => ({
      portableNotice: (document.querySelector('[data-i18n="portable.commands_notice"]') || {}).textContent.trim() || null,
      expected: t('portable.commands_notice'),
    }));
    suite.log('P.2 The portable export commands notice localizes to RU', pRu.portableNotice === pRu.expected,
      JSON.stringify({ portableNotice: pRu.portableNotice }));

    // ═══ I. Portable export exclusion (C-12: bundle has no commands key) ═══
    const bundle = (await api('GET', '/api/v1/export')).data || {};
    suite.log('I.1 Portable export carries no commands key (bundle format unchanged)',
      bundle.commands === undefined && Array.isArray(bundle.runtimes) && Array.isArray(bundle.models) && Array.isArray(bundle.pipelines),
      `keys=${JSON.stringify(Object.keys(bundle))}`);

    // ═══ Q. UI consistency (I-4 Owner 2026-12-08) ═══
    // Q.1 status left of the name in the table, actions right;
    // Q.2 compact: badge before the title, actions right;
    // Q.3 truncation-conditional canonical hint (long name yes, short no);
    // Q.4 the create button is the same shared component as the Models reference.
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.evaluate(() => window.navigate('commands'));
    await page.waitForTimeout(500);
    const qTable = await page.evaluate(() => {
      const row = document.querySelector('#commands-body tr');
      if (!row) return null;
      const badge = row.querySelector('.cmd-status .status-badge');
      const name = row.querySelector('.cmd-name');
      const actions = row.querySelector('.actions-cell');
      return {
        badgeLeftOfName: !!badge && badge.getBoundingClientRect().left < name.getBoundingClientRect().left,
        actionsRight: actions.getBoundingClientRect().left > name.getBoundingClientRect().right,
      };
    });
    await page.setViewportSize({ width: 375, height: 800 });
    await page.waitForTimeout(500);
    const qCompact = await page.evaluate(() => {
      const row = document.querySelector('#commands-compact .compact-row');
      if (!row) return null;
      const badge = row.querySelector('.compact-l1 .status-badge');
      const title = row.querySelector('.compact-l1 .compact-title');
      const actions = row.querySelector('.compact-actions');
      return {
        badgeBeforeTitle: !!badge && !!title && badge.getBoundingClientRect().left < title.getBoundingClientRect().left,
        actionsRight: actions.getBoundingClientRect().left > title.getBoundingClientRect().right,
      };
    });
    // The truncation check runs at COMPACT width: in TABLE mode the shared
    // max-content contract never squeezes a column, so a fitting name shows no
    // hint by contract. With the long name present the adaptive sweep must
    // stay overflow-free, keep exactly one representation and keep the action
    // column inside the table bounds.
    await page.setViewportSize({ width: 375, height: 800 });
    await page.waitForTimeout(400);
    const longCmd = await api('POST', '/api/v1/commands', {
      name: 'ui-consistency-long-command-name-with-a-very-long-suffix',
      target_type: 'model', action: 'stop', target_id: m1Id,
    });
    const longCmdId = longCmd.data && longCmd.data.id;
    await page.evaluate(() => window.loadCommands());
    await page.waitForTimeout(600);
    const qSweep = {};
    for (const w of [500, 768, 1024, 1920]) {
      await page.setViewportSize({ width: w, height: 900 });
      await page.waitForTimeout(400);
      qSweep[w] = await page.evaluate(() => {
        const doc = document.documentElement;
        const wrap = document.getElementById('commands-table-wrap');
        const compact = document.getElementById('commands-compact');
        const tableFit = wrap.classList.contains('fit-table');
        const cards = compact.classList.contains('visible');
        let actionsInside = null;
        if (tableFit) {
          const wr = wrap.getBoundingClientRect();
          actionsInside = Array.from(wrap.querySelectorAll('tbody tr .actions-cell'))
            .every((td) => td.getBoundingClientRect().right <= wr.right + 1);
        }
        return { overflow: doc.scrollWidth - doc.clientWidth, tableFit, cards, actionsInside };
      });
    }
    // Hint contract in COMPACT mode at 500 px: the long title is clipped
    // there (a fitting title shows no hint, a clipped one does). At 768 the
    // long title already fits, so the contrast would be unobservable.
    await page.setViewportSize({ width: 500, height: 900 });
    await page.waitForTimeout(400);
    const qTrunc = await page.evaluate(() => {
      const rows = Array.from(document.querySelectorAll('#commands-compact .compact-row'));
      const map = rows.map((r) => {
        const t = r.querySelector('.compact-title');
        return t ? {
          name: t.textContent.slice(0, 24),
          clipped: t.scrollWidth > t.clientWidth + 1,
          hint: t.getAttribute('data-tooltip') !== null,
          nativeTitle: t.hasAttribute('title'),
        } : null;
      }).filter(Boolean);
      const long = map.find((m) => m.name.includes('ui-consistency-long')) || null;
      return {
        map,
        long,
        allConsistent: map.length > 0 && map.every((m) => m.clipped === m.hint && !m.nativeTitle),
        hasFittingWithoutHint: map.some((m) => !m.clipped && !m.hint),
      };
    });
    await page.locator('#commands-compact .compact-row .compact-title[data-tooltip]').first().hover();
    const qHover = await page.waitForFunction(() => document.getElementById('goaltip').classList.contains('visible'),
      null, { timeout: 3000, polling: 100 }).then(() => true, () => false);
    await page.keyboard.press('Escape');
    const qEsc = await page.evaluate(() => !document.getElementById('goaltip').classList.contains('visible'));
    if (longCmdId) await api('DELETE', `/api/v1/commands/${longCmdId}`).catch(() => {});
    await page.evaluate(() => window.loadCommands());
    await page.waitForTimeout(400);
    const qBtnProbe = (sel) => page.evaluate((s) => {
      const btn = document.querySelector(s + ' .view-header .btn-primary');
      if (!btn) return null;
      const cs = getComputedStyle(btn);
      const r = btn.getBoundingClientRect();
      return { h: Math.round(r.height * 10) / 10, font: cs.fontSize, pad: cs.padding, radius: cs.borderRadius, bg: cs.backgroundColor, text: btn.textContent.trim() };
    }, sel);
    await page.evaluate(() => window.navigate('models'));
    await page.waitForTimeout(400);
    const qModels = await qBtnProbe('#view-models');
    await page.evaluate(() => window.navigate('commands'));
    await page.waitForTimeout(400);
    const qCmds = await qBtnProbe('#view-commands');
    suite.log('Q.1 Commands table: status left of the name, actions right',
      !!qTable && qTable.badgeLeftOfName && qTable.actionsRight, JSON.stringify(qTable));
    suite.log('Q.2 Commands compact: status badge before the title, actions right',
      !!qCompact && qCompact.badgeBeforeTitle && qCompact.actionsRight, JSON.stringify(qCompact));
    suite.log('Q.3 Clipped compact name exposes the full text via the canonical hint; a fitting name shows none; long name keeps the adaptive contract',
      !!qTrunc.long && qTrunc.long.clipped && qTrunc.long.hint && qTrunc.allConsistent && qTrunc.hasFittingWithoutHint &&
      qHover && qEsc &&
      [500, 768, 1024, 1920].every((w) => qSweep[w] && qSweep[w].overflow <= 1 &&
        (qSweep[w].tableFit !== qSweep[w].cards) && (qSweep[w].actionsInside !== false)),
      JSON.stringify({ qTrunc, qSweep, qHover, qEsc }));
    suite.log('Q.4 "Add" button: same shared component as Models (geometry, font, padding, radius, color, identical localized label)',
      !!qModels && !!qCmds && qModels.h === qCmds.h && qModels.font === qCmds.font && qModels.pad === qCmds.pad &&
      qModels.radius === qCmds.radius && qModels.bg === qCmds.bg && qModels.text === qCmds.text && qModels.text.length > 0,
      JSON.stringify({ qModels, qCmds }));

    // ═══ S. FIX-COMMAND-TARGET-VALIDATION (Owner finding on the first
    // CMD-EDIT-MISSING-TARGET-01 acceptance, 2026-12-13): CREATE / COPY block
    // an empty target LOCALLY (inline localized error + field highlight +
    // focus, no server request); EDIT of a missing target stays variant B
    // (name-only save allowed, no validation). The legs run BEFORE section R,
    // which deletes every target. ═══
    const valCensus = () => page.evaluate(() => {
      const err = document.getElementById('command-target-error');
      const sel = document.getElementById('command-target-select');
      const lab = document.getElementById('command-target-label');
      const legend = document.querySelector('#command-form .form-legend');
      const actions = document.querySelector('#command-modal .modal-actions');
      const errVis = err ? (err.getBoundingClientRect().width > 0 && err.getBoundingClientRect().height > 0) : false;
      return {
        errText: err ? (err.textContent || '').trim() : null,
        errVisible: errVis,
        // The element may not exist at all before the fix (RED) — a null
        // getComputedStyle() argument would abort the whole census.
        errDanger: errVis && err ? getComputedStyle(err).color : null,
        errBeforeActions: !!(err && actions && (err.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING)),
        invalidClass: sel ? sel.classList.contains('is-invalid') : null,
        invalidBorder: sel ? getComputedStyle(sel).borderColor : null,
        focusOnSelect: document.activeElement === sel,
        labelRequired: lab ? lab.hasAttribute('data-required') : null,
        legendVisible: legend ? !legend.hidden && legend.getBoundingClientRect().width > 0 : null,
        selectedValue: sel ? sel.value : null,
        nameValue: document.querySelector('#command-form [name=name]').value,
      };
    });
    // Danger accent: the computed --danger token of the CURRENT theme (both
    // light and dark), so the highlight check never hardcodes a color.
    const dangerNow = () => page.evaluate(() => {
      const v = getComputedStyle(document.documentElement).getPropertyValue('--danger').trim();
      const m = v.match(/^#([0-9a-f]{6})$/i);
      if (!m) return v;
      const n = parseInt(m[1], 16);
      return `rgb(${(n >> 16) & 255}, ${(n & 0xff00) >> 8}, ${n & 255})`;
    });
    // Every POST /api/v1/commands that reaches the server from this moment.
    let postCount = 0;
    await page.exposeFunction('__mtm01Post', () => { postCount++; });
    await page.route('**/api/v1/commands', (route) => {
      if (route.request().method() === 'POST') route.continue().then(() => page.evaluate(() => window.__mtm01Post()).catch(() => {}));
      else route.continue();
    });

    // S.1 COPY of a missing-target source: the «Создать» click is blocked
    // LOCALLY — inline localized error, danger highlight, focus on «Цель»,
    // the server never sees a POST (the Owner's exact scenario).
    const mS = await api('POST', '/api/v1/models', { name: 'Cmd S Model', runtime_id: rtId });
    const mSId = mS.data && mS.data.id;
    const cmdS = await api('POST', '/api/v1/commands', { name: 'S Orphan Src', target_type: 'model', action: 'stop', target_id: mSId });
    const cmdSId = cmdS.data && cmdS.data.id;
    await api('DELETE', `/api/v1/models/${mSId}`);
    await page.evaluate(() => window.reloadAllData());
    await page.waitForTimeout(600);
    await page.evaluate(() => window.navigate('commands'));
    await page.waitForTimeout(400);
    await page.evaluate((id) => window.copyCommand(id), cmdSId);
    await page.waitForTimeout(400);
    postCount = 0;
    await page.evaluate(() => { document.querySelector('#command-form [name=name]').value = 'S Copy Keep Me'; });
    await page.click('#command-modal .btn-primary');
    await page.waitForTimeout(600);
    const s1c = await valCensus();
    const s1Exp = await page.evaluate(() => t('commands.create.target_required'));
    suite.log('S.1 COPY without a target: the create click is blocked locally with the localized inline error (the server never sees a POST)',
      s1c.errVisible && s1c.errText === s1Exp && postCount === 0,
      JSON.stringify({ ...s1c, expected: s1Exp, postCount }));
    suite.log('S.2 The blocked submit keeps the form open and preserves the entered name',
      await page.evaluate(() => document.getElementById('command-modal').style.display !== 'none') && s1c.nameValue === 'S Copy Keep Me',
      `name=${JSON.stringify(s1c.nameValue)}`);
    suite.log('S.3 The target field carries the highlight (danger border) and the focus',
      s1c.invalidClass === true && s1c.invalidBorder === (await dangerNow()) && s1c.focusOnSelect === true,
      JSON.stringify({ invalidClass: s1c.invalidClass, border: s1c.invalidBorder, danger: await dangerNow(), focus: s1c.focusOnSelect }));
    suite.log('S.4 The error stays inline inside the form, above the actions, with the danger color',
      s1c.errBeforeActions === true && s1c.errDanger === (await dangerNow()),
      JSON.stringify({ beforeActions: s1c.errBeforeActions, color: s1c.errDanger }));
    // A copy without a target never creates a command.
    const s1List = await listCommands();
    suite.log('S.5 No command was created by the blocked submit',
      !s1List.some(c => c.name === 'S Copy Keep Me'), `count=${s1List.length}`);
    // Selecting a live target clears the error immediately (the form stays open).
    await page.selectOption('#command-form select[name=target_id]', m1Id);
    await page.waitForTimeout(400);
    const s1Clear = await valCensus();
    suite.log('S.6 Selecting a live target clears the error and the highlight without any request',
      !s1Clear.errVisible && s1Clear.errText === '' && s1Clear.invalidClass === false && s1Clear.selectedValue === m1Id && postCount === 0,
      JSON.stringify({ ...s1Clear, postCount }));
    // The successful create after the correction persists through the existing
    // contract. The target selected in S.6 is m1 (the live model), not the
    // deleted source target, so the created command points at m1.
    await page.click('#command-modal .btn-primary');
    await page.waitForTimeout(800);
    const s1Created = (await listCommands()).find(c => c.name === 'S Copy Keep Me');
    suite.log('S.7 The corrected copy creates through the existing contract (new id, the selected live target)',
      !!s1Created && s1Created.id !== cmdSId && s1Created.target_id === m1Id && s1Created.target_missing === false,
      JSON.stringify({ created: s1Created, sourceCommand: cmdSId, selectedTarget: m1Id }));
    await page.evaluate(() => window.closeModal('command-modal'));

    // S.8 CREATE without a target: the same local block. The empty-target
    // state is created for REAL (pipelines first, then every model, then a
    // cache refresh) instead of assuming an empty list: a model left alive by
    // an earlier section makes the form auto-select the first live option, and
    // that is a VALID create, not the defect under test. The pipelines go
    // first because a model still held by a pipeline is refused deletion.
    for (const p of ((await api('GET', '/api/v1/pipelines')).data || [])) await api('DELETE', `/api/v1/pipelines/${p.id}`);
    for (const m of ((await api('GET', '/api/v1/models')).data || [])) await api('DELETE', `/api/v1/models/${m.id}`);
    await page.evaluate(() => window.reloadAllData());
    await page.waitForTimeout(600);
    await page.evaluate(() => window.navigate('commands'));
    await page.waitForTimeout(400);
    await page.evaluate(() => window.openCommandModal());
    await page.waitForTimeout(300);
    const s8Models = (await api('GET', '/api/v1/models')).data || [];
    const s8Open = await valCensus();
    postCount = 0;
    await page.evaluate(() => { document.querySelector('#command-form [name=name]').value = 'S No Target Keep'; });
    await page.click('#command-modal .btn-primary');
    await page.waitForTimeout(600);
    const s8c = await valCensus();
    suite.log('S.8 CREATE without a target is blocked locally with the same inline error (no POST)',
      s8Models.length === 0 && s8Open.selectedValue === '' &&
      s8c.errVisible && s8c.errText === s1Exp && s8c.invalidClass === true && s8c.focusOnSelect === true && postCount === 0 &&
      s8c.nameValue === 'S No Target Keep',
      JSON.stringify({ ...s8c, models: s8Models.length, openValue: s8Open.selectedValue, postCount }));
    // The correction path: a live target appears and the user picks it. The
    // target list is rebuilt by the APP only when the modal opens or the target
    // type changes (populateCommandTargets), never by a background cache
    // refresh — measured: the select still carried ZERO options after a
    // reloadAllData() that added a model (probe-s9c.json, optionCount 0 on a
    // visible, enabled select). So the correction re-reads the cache and
    // re-opens the form exactly like a user would. The re-opened form is a
    // fresh one (form.reset() clears the fields), so the name is entered again
    // — the "entered data is kept" contract is pinned by S.2 on the blocked
    // submit itself, not across a re-open.
    const mSFix = await api('POST', '/api/v1/models', { name: 'Cmd S Fix', runtime_id: rtId });
    const mSFixId = mSFix.data.id;
    await page.evaluate(() => window.closeModal('command-modal'));
    await page.evaluate(() => window.reloadAllData());
    await page.waitForTimeout(600);
    await page.evaluate(() => window.openCommandModal());
    await page.waitForTimeout(300);
    await page.evaluate(() => { document.querySelector('#command-form [name=name]').value = 'S No Target Keep'; });
    await page.selectOption('#command-form select[name=target_id]', mSFixId);
    await page.waitForTimeout(300);
    const s8Clear = await valCensus();
    await page.click('#command-modal .btn-primary');
    await page.waitForTimeout(800);
    const s8Created = (await listCommands()).find(c => c.name === 'S No Target Keep');
    suite.log('S.9 After selecting a live target the error clears and the create succeeds',
      !s8Clear.errVisible && s8Clear.invalidClass === false && s8Clear.nameValue === 'S No Target Keep' &&
      !!s8Created && s8Created.target_id === mSFixId && s8Created.target_missing === false,
      JSON.stringify({ afterSelect: s8Clear, created: s8Created || null }));
    if (s8Created) await api('DELETE', `/api/v1/commands/${s8Created.id}`);
    await api('DELETE', `/api/v1/models/${mSFixId}`);
    await page.evaluate(() => window.closeModal('command-modal'));
    await page.waitForTimeout(300);

    // S.10/S.11 The «Цель» label carries the required marker in CREATE (dot on
    // the theme accent + the shared legend), in RU and EN.
    await page.evaluate(() => window.openCommandModal());
    await page.waitForTimeout(300);
    const s10c = await valCensus();
    // The label id is introduced by the fix; before it the probe reports null
    // instead of aborting the suite on a null getComputedStyle() argument.
    const s10Dot = await page.evaluate(() => {
      const lab = document.getElementById('command-target-label');
      if (!lab) return null;
      const cs = getComputedStyle(lab, '::before');
      return { w: cs.width, h: cs.height, r: cs.borderRadius, bg: cs.backgroundColor };
    });
    const s10Accent = await page.evaluate(() => {
      const v = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
      const m = v.match(/^#([0-9a-f]{6})$/i);
      if (!m) return v;
      const n = parseInt(m[1], 16);
      return `rgb(${(n >> 16) & 255}, ${(n & 0xff00) >> 8}, ${n & 255})`;
    });
    suite.log('S.10 CREATE: the «Цель» label carries the required marker (accent dot) + the shared legend is visible (EN)',
      s10c.labelRequired === true && s10c.legendVisible === true &&
      s10Dot.w === '6px' && s10Dot.h === '6px' && s10Dot.r === '50%' && s10Dot.bg === s10Accent,
      JSON.stringify({ ...s10c, dot: s10Dot, accent: s10Accent }));
    await page.evaluate(() => window.setLanguage('ru'));
    await page.waitForTimeout(600);
    await page.evaluate(() => window.openCommandModal());
    await page.waitForTimeout(300);
    const s10cRu = await valCensus();
    suite.log('S.11 CREATE: the required marker survives the RU switch (label stays required, legend visible)',
      s10cRu.labelRequired === true && s10cRu.legendVisible === true,
      JSON.stringify(s10cRu));
    await page.evaluate(() => window.closeModal('command-modal'));
    await page.evaluate(() => window.setLanguage('en'));
    await page.waitForTimeout(600);

    // S.12 COPY without a target in RU: the message is the EXACT localized RU
    // sentence. The UI is switched to RU BEFORE the submit so the error is
    // raised in RU (the message is set from the dictionary at raise time).
    await page.evaluate(() => window.setLanguage('ru'));
    await page.waitForTimeout(600);
    await page.evaluate((id) => window.copyCommand(id), cmdSId);
    await page.waitForTimeout(400);
    await page.click('#command-modal .btn-primary');
    await page.waitForTimeout(600);
    const s12c = await valCensus();
    const s12RuExp = await page.evaluate(() => t('commands.create.target_required'));
    suite.log('S.12 COPY without a target in RU shows «Выберите цель команды» (exact RU sentence)',
      s12RuExp === 'Выберите цель команды' && s12c.errText === s12RuExp && s12c.errVisible,
      JSON.stringify({ census: s12c, expected: s12RuExp }));
    // Same app contract as S.9: the target list is rebuilt when the form opens,
    // so the correction re-reads the cache and re-opens the COPY form before
    // picking the live target. The live model is created HERE (S.8 deleted
    // every model to build the empty-target state).
    const mSKeep = await api('POST', '/api/v1/models', { name: 'Cmd S Keep', runtime_id: rtId });
    const mSKeepId = mSKeep.data.id;
    await page.evaluate(() => window.closeModal('command-modal'));
    await page.evaluate(() => window.reloadAllData());
    await page.waitForTimeout(600);
    await page.evaluate((id) => window.copyCommand(id), cmdSId);
    await page.waitForTimeout(400);
    await page.selectOption('#command-form select[name=target_id]', mSKeepId);
    await page.waitForTimeout(400);
    const s12Clear = await valCensus();
    // The selection assertion is the meaningful half of this leg: pre-fix the
    // error-clearing halves are vacuous (no error element exists to be hidden),
    // so the selection proves the correction path really works.
    suite.log('S.13 Selecting a live target clears the RU error as well',
      !s12Clear.errVisible && s12Clear.invalidClass === false && s12Clear.selectedValue === mSKeepId,
      JSON.stringify({ census: s12Clear, expectedTarget: mSKeepId }));
    await page.evaluate(() => window.closeModal('command-modal'));
    await page.waitForTimeout(300);
    await api('DELETE', `/api/v1/models/${mSKeepId}`);
    await page.evaluate(() => window.setLanguage('en'));
    await page.waitForTimeout(600);

    // S.14 The EDIT variant-B legs never trigger the new validation: opening a
    // missing-target command (dedicated model+command, created before the
    // deletion) shows the inert placeholder, the label is OPTIONAL again, the
    // legend hides, and the name-only save still succeeds (PUT, no block).
    const mS2 = await api('POST', '/api/v1/models', { name: 'Cmd S2 Model', runtime_id: rtId });
    const mS2Id = mS2.data && mS2.data.id;
    const cmdS2 = (await api('POST', '/api/v1/commands', { name: 'S2 Orphan Src', target_type: 'model', action: 'restart', target_id: mS2Id })).data;
    await api('DELETE', `/api/v1/models/${mS2Id}`);
    await freshOpen(cmdS2.id);
    const s14c = await valCensus();
    // The EDIT placeholder carries the stored MODEL id (the command's target),
    // not the command's own id.
    suite.log('S.14 EDIT of a missing-target command: no validation on open (the stored target stays selected, label optional, legend hidden)',
      s14c.selectedValue === mS2Id && s14c.labelRequired === false && s14c.legendVisible === false && !s14c.errVisible,
      JSON.stringify({ census: s14c, expectedTarget: mS2Id }));
    postCount = 0;
    await page.evaluate(() => { document.querySelector('#command-form [name=name]').value = 'S2 Renamed'; });
    await page.click('#command-modal .btn-primary');
    await page.waitForTimeout(800);
    const s14Saved = (await api('GET', `/api/v1/commands/${cmdS2.id}`)).data;
    suite.log('S.15 EDIT name-only save on a missing target is never blocked (variant B intact, a PUT goes through)',
      s14Saved.name === 'S2 Renamed' && s14Saved.target_id === mS2Id && s14Saved.target_type === 'model' &&
      s14Saved.target_missing === true && postCount === 0,
      JSON.stringify({ saved: s14Saved, expectedTarget: mS2Id, postCount }));
    await page.evaluate(() => window.closeModal('command-modal'));
    if (cmdS) await api('DELETE', `/api/v1/commands/${cmdSId}`).catch(() => {});
    if (s1Created) await api('DELETE', `/api/v1/commands/${s1Created.id}`).catch(() => {});

    // ═══ J. i18n hard rule + console / server health ═══
    const missing = await page.evaluate(() => Object.keys(window.i18nMissing || {}));
    suite.log('J.1 Session i18nMissing set is empty (EN + RU)', missing.length === 0, `missing=${JSON.stringify(missing)}`);
    suite.log('J.2 No server 5xx errors', suite.serverErrors.length === 0, JSON.stringify(suite.serverErrors.slice(0, 3)));
    const pageErrors = suite.consoleErrors.filter(e => /pageerror:/.test(e));
    suite.log('J.3 No uncaught page errors', pageErrors.length === 0, JSON.stringify(pageErrors.slice(0, 3)));

    // ═══ R. EDIT with EVERY target missing (CMD-EDIT-MISSING-TARGET-01; the
    // suite's last leg — it deletes ALL models and pipelines, so nothing that
    // runs afterwards may depend on a shared target). ═══
    await page.evaluate(() => window.setLanguage('en'));
    await page.waitForTimeout(400);
    const cmdR = (await api('POST', '/api/v1/models', { name: 'Cmd R Model', runtime_id: rtId })).data;
    const cmdRId = (await api('POST', '/api/v1/commands', { name: 'R Cmd', target_type: 'model', action: 'start', target_id: cmdR.id })).data.id;
    const rPls = await api('GET', '/api/v1/pipelines');
    for (const p of (rPls.data || [])) await api('DELETE', `/api/v1/pipelines/${p.id}`);
    const rMs = await api('GET', '/api/v1/models');
    for (const m of (rMs.data || [])) await api('DELETE', `/api/v1/models/${m.id}`);
    await freshOpen(cmdRId);
    const e4r = await editSelCensus();
    await page.evaluate(() => { document.querySelector('#command-form [name=name]').value = 'R Cmd Renamed'; });
    await page.click('#command-modal .btn-primary');
    await page.waitForTimeout(800);
    const e4rSaved = (await api('GET', `/api/v1/commands/${cmdRId}`)).data;
    suite.log('R.1 EDIT with every target missing: the placeholder is the only option and the name-only save succeeds',
      e4r.placeholder && e4r.optionCount === 1 && e4r.value === cmdR.id &&
      e4rSaved.name === 'R Cmd Renamed' && e4rSaved.target_id === cmdR.id && e4rSaved.target_missing === true,
      JSON.stringify({ e4r, saved: e4rSaved }));
    await page.evaluate(() => window.closeModal('command-modal'));

    // Cleanup: delete remaining commands, then targets in dependency order
    // (the pipeline must go before the model it references).
    for (const c of await listCommands()) { await api('DELETE', `/api/v1/commands/${c.id}`).catch(() => {}); }
    if (plId) await api('DELETE', `/api/v1/pipelines/${plId}`).catch(() => {});
    for (const id of [m1Id, m2Id, m3Id]) { if (id) await api('DELETE', `/api/v1/models/${id}`).catch(() => {}); }
    if (rtId) await api('DELETE', `/api/v1/runtimes/${rtId}`).catch(() => {});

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
