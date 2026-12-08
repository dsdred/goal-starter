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
    const delOrphan = await api('DELETE', `/api/v1/models/${mOrphanId}`);
    await page.evaluate(() => window.navigate('commands'));
    await page.waitForTimeout(600);
    const missingRow = await page.evaluate((id) => {
      const tr = Array.from(document.querySelectorAll('#commands-body tr')).find(tr => tr.querySelector(`[onclick*="'${id}'"]`));
      if (!tr) return { found: false };
      return {
        found: true,
        runPresent: !!tr.querySelector('[onclick*="runCommand"]'),
        hasEdit: !!tr.querySelector('[onclick*="openCommandModal"]'),
        hasCopy: !!tr.querySelector('[onclick*="copyCommand"]'),
        hasDelete: !!tr.querySelector('[onclick*="deleteCommand"]'),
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

    // E.4 Name-only edit on the missing-target command succeeds (no repair required).
    await page.evaluate((id) => window.openCommandModal(id), cmdA);
    await page.waitForTimeout(300);
    await page.evaluate((id) => { document.querySelector('#command-form [name=name]').value = 'Orphan Cmd'; }, cmdA);
    await page.click('#command-modal .btn-primary');
    await page.waitForTimeout(800);
    const afterOrphanEdit = (await api('GET', `/api/v1/commands/${cmdA}`)).data;
    suite.log('E.4 Name-only edit on a missing-target command succeeds + target_id preserved',
      afterOrphanEdit.name === 'Orphan Cmd' && afterOrphanEdit.target_id === mOrphanId && afterOrphanEdit.target_missing === true,
      JSON.stringify(afterOrphanEdit));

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
      const tr = Array.from(document.querySelectorAll('#commands-body tr')).find(tr => tr.querySelector(`[onclick*="'${id}'"]`));
      const runBtn = tr ? tr.querySelector('[onclick*="runCommand"]') : null;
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
      const tr = Array.from(document.querySelectorAll('#commands-body tr')).find(tr => tr.querySelector(`[onclick*="'${id}'"]`));
      if (!tr) return { found: false };
      const nameCell = tr.querySelector('td.cmd-name');
      const targetName = tr.querySelector('.cmd-target-name');
      const targetType = tr.querySelector('.cmd-target-type');
      const actionGroup = tr.querySelector('.action-group');
      const order = Array.from(tr.querySelectorAll('.action-group button')).map(b => b.getAttribute('onclick') || '');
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
      const tr = Array.from(document.querySelectorAll('#commands-body tr')).find(tr => tr.querySelector(`[onclick*="'${id}'"]`));
      if (!tr) return { found: false };
      const groupBtns = Array.from(tr.querySelectorAll('.action-group button'));
      const group = tr.querySelector('.action-group');
      return {
        found: true,
        runPresent: !!tr.querySelector('[onclick*="runCommand"]'),
        hasEdit: !!tr.querySelector('[onclick*="openCommandModal"]'),
        hasCopy: !!tr.querySelector('[onclick*="copyCommand"]'),
        hasDelete: !!tr.querySelector('[onclick*="deleteCommand"]'),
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
      const tr = Array.from(document.querySelectorAll('#commands-body tr')).find(tr => tr.querySelector(`[onclick*="'${id}'"]`));
      return { runPresent: !!(tr && tr.querySelector('[onclick*="runCommand"]')) };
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

    // ═══ J. i18n hard rule + console / server health ═══
    const missing = await page.evaluate(() => Object.keys(window.i18nMissing || {}));
    suite.log('J.1 Session i18nMissing set is empty (EN + RU)', missing.length === 0, `missing=${JSON.stringify(missing)}`);
    suite.log('J.2 No server 5xx errors', suite.serverErrors.length === 0, JSON.stringify(suite.serverErrors.slice(0, 3)));
    const pageErrors = suite.consoleErrors.filter(e => /pageerror:/.test(e));
    suite.log('J.3 No uncaught page errors', pageErrors.length === 0, JSON.stringify(pageErrors.slice(0, 3)));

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
