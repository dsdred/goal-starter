'use strict';
// UI-SERVICES-01 Form Field Standard (Owner ratified 2026-12-08): reusable
// regression checks for the shared required-field dot marker, the optional-label
// spacer alignment, the shared localized legend, the ⓘ field-help contract on
// the single canonical tooltip system, unchanged inline validation, RU/EN,
// themes, narrow wrap, keyboard access, create/edit/copy flows, conditional and
// dynamic markers, and the §9 column renames. Every check asserts the ACTUAL
// DOM (computed styles, rects, text), never dictionary strings alone.
const H = require('./harness.cjs');

const PORT = 19541;
const BASE = `http://127.0.0.1:${PORT}`;

module.exports = { BASE };

async function main() {
  const ws = H.makeWorkspace('form-standard');
  const goalBin = H.buildGoal(ws);
  const fakeRt = H.buildFakeRuntime(ws);
  H.writeConfig(ws, { webPort: PORT, authEnabled: false });

  const server = H.startServer(goalBin, ws);
  const started = await H.waitForHealth(BASE);
  if (!started) {
    console.error('Server failed to start. Output:', server.output);
    await server.stop();
    process.exit(1);
  }

  const browser = await H.launchBrowser();
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
  const page = await ctx.newPage();
  const suite = H.newSuite('FORM STANDARD (UI-SERVICES-01 Owner 2026-12-08)');
  suite.watchPage(page);

  const api = async (method, p, body) => {
    const opts = { method, headers: { 'Content-Type': 'application/json' } };
    if (body) opts.body = JSON.stringify(body);
    const res = await fetch(BASE + p, opts);
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data };
  };

  let ok = false;
  try {
    await page.goto(BASE, { waitUntil: 'networkidle' });
    await page.waitForTimeout(800);

    const accentNow = () => page.evaluate(() => {
      const v = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
      const m = v.match(/^#([0-9a-f]{6})$/i);
      if (!m) return v;
      const n = parseInt(m[1], 16);
      return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
    });
    const dot = (sel) => page.evaluate((s) => {
      const el = document.querySelector(s);
      if (!el) return null;
      const cs = getComputedStyle(el, '::before');
      return { w: cs.width, h: cs.height, r: cs.borderRadius, bg: cs.backgroundColor };
    }, sel);
    const textLeft = (sel) => page.evaluate((s) => {
      const el = document.querySelector(s);
      if (!el) return null;
      const r = document.createRange();
      r.selectNodeContents(el);
      for (const rc of r.getClientRects()) if (rc.width > 0) return rc.left;
      return null;
    }, sel);
    const vis = (sel) => page.evaluate((s) => {
      const el = document.querySelector(s);
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    }, sel);
    const txt = (sel) => page.evaluate((s) => {
      const el = document.querySelector(s);
      return el ? (el.textContent || '').trim() : null;
    }, sel);

    // ── A: required-field accent dot ────────────────────────────────────────
    await page.evaluate(() => { window.navigate('models'); window.openWizard(); });
    await page.waitForTimeout(400);
    const d1 = await dot('#wizard-modal .wizard-panel[data-panel="1"] label[data-required]');
    suite.log('FS.1 A: wizard step-1 required label carries a 6px theme-accent dot',
      !!d1 && d1.w === '6px' && d1.h === '6px' && d1.r === '50%' && d1.bg === await accentNow(),
      JSON.stringify({ d1, accent: await accentNow() }));

    await page.evaluate(() => window.showCreateRuntimeModal());
    await page.waitForTimeout(300);
    const dName = await dot('#create-runtime-modal label[data-i18n="runtimes.field.name"]');
    const dExe = await dot('#create-runtime-modal label[data-i18n="runtimes.field.executable"]');
    suite.log('FS.2 A: runtime form required labels carry the dot (name + executable)',
      !!dName && dName.bg === await accentNow() && !!dExe && dExe.bg === await accentNow(),
      JSON.stringify({ dName, dExe }));

    // ── B: optional spacer invisible ────────────────────────────────────────
    const dWork = await dot('#create-runtime-modal label[data-i18n="runtimes.field.workdir"]');
    suite.log('FS.3 B: optional label spacer is present but invisible',
      !!dWork && dWork.w === '6px' && /rgba\(0, 0, 0, 0\)/.test(dWork.bg), JSON.stringify(dWork));

    // ── C: required and optional labels share one vertical text line ───────
    const xName = await textLeft('#create-runtime-modal label[data-i18n="runtimes.field.name"]');
    const xWork = await textLeft('#create-runtime-modal label[data-i18n="runtimes.field.workdir"]');
    suite.log('FS.4 C: required and optional label texts start on one vertical line',
      xName !== null && xWork !== null && Math.abs(xName - xWork) <= 1.5, JSON.stringify({ xName, xWork }));

    // ── D: no asterisks in any visible form label ───────────────────────────
    const stars = await page.evaluate(() => {
      const out = [];
      document.querySelectorAll('.modal-overlay, #wizard-modal').forEach((m) => {
        const r = m.getBoundingClientRect();
        if (r.width === 0) return;
        m.querySelectorAll('label').forEach((l) => {
          if ((l.textContent || '').includes('*')) out.push(l.textContent.trim().slice(0, 60));
        });
      });
      return out;
    });
    suite.log('FS.5 D: no asterisk remains in any visible form label', stars.length === 0, JSON.stringify(stars));

    // ── E: shared legend ────────────────────────────────────────────────────
    await page.evaluate(() => window.closeModal('create-runtime-modal'));
    await page.waitForTimeout(200);
    const wizLegendTxt = await txt('#wizard-legend');
    const dLeg = await dot('#wizard-legend');
    suite.log('FS.6 E: wizard step-1 shows the shared legend with its own dot',
      (await vis('#wizard-legend')) && wizLegendTxt === 'Обязательные поля' && !!dLeg && dLeg.bg === await accentNow(),
      JSON.stringify({ wizLegendTxt, dLeg }));
    await page.evaluate(() => window.showCreateRuntimeModal());
    await page.waitForTimeout(300);
    const rtLegendTxt = await txt('#create-runtime-modal .modal-actions .form-legend');
    suite.log('FS.7 E: runtime form shows the legend left of its action buttons',
      (await vis('#create-runtime-modal .modal-actions .form-legend')) && rtLegendTxt === 'Обязательные поля',
      JSON.stringify({ rtLegendTxt }));
    await page.evaluate(() => window.closeModal('create-runtime-modal'));

    // ── F: legend follows the wizard step / mode ────────────────────────────
    await page.evaluate(() => { window.openWizard(); });
    await page.waitForTimeout(300);
    await page.click('#wizard-steps .wizard-step[data-step="2"]');
    await page.waitForTimeout(300);
    // With an empty runtime list the product auto-switches to «Создать»; the
    // «Выбрать» mode (no required label there) must be selected explicitly.
    await page.check('input[name="wiz-rt-mode"][value="existing"]');
    await page.waitForTimeout(300);
    suite.log('FS.8 F: legend hidden on step 2 «Выбрать» mode (no required label there)',
      !(await vis('#wizard-legend')), JSON.stringify({ vis: await vis('#wizard-legend') }));
    await page.check('input[name="wiz-rt-mode"][value="new"]');
    await page.waitForTimeout(300);
    suite.log('FS.9 F: legend visible on step 2 «Создать» mode (required labels present)',
      (await vis('#wizard-legend')), JSON.stringify({ vis: await vis('#wizard-legend') }));

    // step 3 needs a selected runtime: seed one and pick it through the UI
    const rtSeed = await api('POST', '/api/v1/runtimes', {
      name: 'FS Runtime', executable: fakeRt, working_directory: ws.dir, environment: {},
    });
    const rtId = rtSeed.data && rtSeed.data.id;
    // The client caches runtimes at load; reload so the freshly seeded runtime
    // reaches the wizard dropdown, then walk step 2 («Выбрать») into step 3.
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForTimeout(600);
    await page.evaluate(() => { window.navigate('models'); window.openWizard(); });
    await page.waitForTimeout(400);
    await page.click('#wizard-steps .wizard-step[data-step="2"]');
    await page.waitForTimeout(300);
    await page.fill('#wiz-rt-search', 'FS');
    await page.waitForTimeout(400);
    await page.locator('#wiz-rt-dropdown .rt-dropdown-item').first().click();
    await page.waitForTimeout(300);
    await page.click('#wizard-steps .wizard-step[data-step="3"]');
    await page.waitForTimeout(300);
    suite.log('FS.10 F: legend visible on step 3 (required args label)',
      (await vis('#wizard-legend')), JSON.stringify({ vis: await vis('#wizard-legend'), rtId }));

    // ── G: ⓘ field help on the single canonical tooltip system ─────────────
    // The field help lives on the executable label inside the «Создать»
    // sub-section, so step 2 must be reached in that mode first.
    await page.click('#wizard-steps .wizard-step[data-step="2"]');
    await page.waitForTimeout(300);
    await page.check('input[name="wiz-rt-mode"][value="new"]');
    await page.waitForTimeout(300);
    const infoSel = '#wizard-modal .wizard-panel[data-panel="2"] .field-info';
    await page.hover(infoSel);
    await page.waitForTimeout(300);
    const tipShown = await page.evaluate(() => {
      const t = document.getElementById('goaltip');
      if (!t) return false;
      const r = t.getBoundingClientRect();
      return r.width > 0 && (t.textContent || '').includes('Имя файла');
    });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
    const tipAfterEsc = await page.evaluate(() => {
      const t = document.getElementById('goaltip');
      if (!t) return false;
      const r = t.getBoundingClientRect();
      return r.width > 0;
    });
    // Canonical click-latch semantics (non-modal reference): the first click
    // latches the tip ON (it survives the hover leave), the second hides it.
    await page.click(infoSel);
    await page.waitForTimeout(250);
    const tipAfterClick1 = await page.evaluate(() => {
      const t = document.getElementById('goaltip');
      if (!t) return false;
      const r = t.getBoundingClientRect();
      return r.width > 0;
    });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
    await page.hover(infoSel);
    await page.waitForTimeout(250);
    await page.mouse.click(20, 20);
    await page.waitForTimeout(250);
    const tipAfterOutside = await page.evaluate(() => {
      const t = document.getElementById('goaltip');
      if (!t) return false;
      const r = t.getBoundingClientRect();
      return r.width > 0;
    });
    suite.log('FS.11 G: field help ⓘ rides the shared tooltip (hover, click latch, Escape, outside)',
      tipShown && tipAfterClick1 && !tipAfterEsc && !tipAfterOutside,
      JSON.stringify({ tipShown, tipAfterClick1, tipAfterEsc, tipAfterOutside }));

    await page.evaluate(() => { window.closeModal('wizard-modal'); window.openInstructionModal(); });
    await page.waitForTimeout(400);
    await page.hover('#instruction-modal .field-info');
    await page.waitForTimeout(300);
    const insTip = await page.evaluate(() => {
      const t = document.getElementById('goaltip');
      if (!t) return false;
      const r = t.getBoundingClientRect();
      return r.width > 0 && (t.textContent || '').includes('3–64');
    });
    await page.keyboard.press('Escape');
    suite.log('FS.12 G: instruction machine-name help moved into the ⓘ tooltip', insTip, JSON.stringify({ insTip }));
    await page.evaluate(() => window.closeModal('instruction-modal'));

    // ── H+I: validation unchanged, errors stay inline under the fields ─────
    await page.evaluate(() => { window.openWizard(); });
    await page.waitForTimeout(300);
    await page.fill('#wiz-name', '');
    await page.click('#wiz-next');
    await page.waitForTimeout(300);
    const errState = await page.evaluate(() => {
      const e = document.getElementById('wizard-error');
      const actions = document.querySelector('#wizard-modal .modal-actions');
      if (!e || !actions) return null;
      const r = e.getBoundingClientRect();
      const pos = e.compareDocumentPosition(actions);
      return { visible: r.width > 0 && r.height > 0, text: (e.textContent || '').trim(), beforeActions: !!(pos & Node.DOCUMENT_POSITION_FOLLOWING) };
    });
    suite.log('FS.13 H+I: empty name still blocked with the inline localized error above the actions',
      !!errState && errState.visible && errState.text === 'Укажите название' && errState.beforeActions,
      JSON.stringify(errState));
    await page.evaluate(() => window.closeModal('wizard-modal'));

    // ── J: RU -> EN ─────────────────────────────────────────────────────────
    await page.evaluate(() => window.setLanguage('en'));
    await page.waitForTimeout(500);
    await page.evaluate(() => { window.navigate('models'); window.openWizard(); });
    await page.waitForTimeout(400);
    const enLegend = await txt('#wizard-legend');
    const enLabel = await txt('#wizard-modal .wizard-panel[data-panel="1"] label[data-required]');
    const dEn = await dot('#wizard-modal .wizard-panel[data-panel="1"] label[data-required]');
    suite.log('FS.14 J: EN legend "Required fields", label "Service name", dot intact',
      enLegend === 'Required fields' && enLabel === 'Service name' && !!dEn && dEn.bg === await accentNow(),
      JSON.stringify({ enLegend, enLabel, dEn }));
    await page.evaluate(() => { window.closeModal('wizard-modal'); window.setLanguage('ru'); });
    await page.waitForTimeout(400);

    // ── K: themes ───────────────────────────────────────────────────────────
    await page.evaluate(() => { window.navigate('models'); window.openWizard(); });
    await page.waitForTimeout(300);
    await page.evaluate(() => window.setTheme('light'));
    await page.waitForTimeout(300);
    const lightBg = (await dot('#wizard-modal .wizard-panel[data-panel="1"] label[data-required]'))?.bg;
    const lightAccent = await accentNow();
    await page.evaluate(() => window.setTheme('dark'));
    await page.waitForTimeout(300);
    const darkBg = (await dot('#wizard-modal .wizard-panel[data-panel="1"] label[data-required]'))?.bg;
    const darkAccent = await accentNow();
    await page.evaluate(() => window.setTheme('system'));
    await page.waitForTimeout(300);
    const sysBg = (await dot('#wizard-modal .wizard-panel[data-panel="1"] label[data-required]'))?.bg;
    suite.log('FS.15 K: the dot follows the current theme accent (light/dark/system)',
      lightBg === lightAccent && darkBg === darkAccent && lightBg !== darkBg && [lightBg, darkBg].includes(sysBg),
      JSON.stringify({ lightBg, lightAccent, darkBg, darkAccent, sysBg }));
    await page.evaluate(() => window.closeModal('wizard-modal'));

    // ── L: narrow viewport wrap without overlap ─────────────────────────────
    await page.setViewportSize({ width: 430, height: 800 });
    await page.waitForTimeout(300);
    await page.evaluate(() => window.showCreateRuntimeModal());
    await page.waitForTimeout(400);
    const narrow = await page.evaluate(() => {
      const leg = document.querySelector('#create-runtime-modal .modal-actions .form-legend');
      const btn = document.querySelector('#create-runtime-modal .modal-actions .btn-primary');
      const box = document.querySelector('#create-runtime-modal .modal-box');
      if (!leg || !btn || !box) return null;
      const a = leg.getBoundingClientRect(), b = btn.getBoundingClientRect(), c = box.getBoundingClientRect();
      const overlapX = a.left < b.right && b.left < a.right;
      const overlapY = a.top < b.bottom && b.top < a.bottom;
      return { overlap: overlapX && overlapY, boxFits: c.width <= 430 + 1, legendRows: Math.round(a.height), btnRows: Math.round(b.height) };
    });
    suite.log('FS.16 L: at 430px the legend wraps without overlapping the buttons',
      !!narrow && !narrow.overlap && narrow.boxFits, JSON.stringify(narrow));
    await page.evaluate(() => window.closeModal('create-runtime-modal'));
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.waitForTimeout(300);

    // ── M: keyboard access to the field help ────────────────────────────────
    await page.evaluate(() => { window.navigate('models'); window.openWizard(); window.wizGoto(2); });
    await page.waitForTimeout(400);
    await page.check('input[name="wiz-rt-mode"][value="new"]');
    await page.waitForTimeout(300);
    await page.evaluate(() => document.querySelector('#wizard-modal .field-info').focus());
    await page.waitForTimeout(300);
    const tipFocus = await page.evaluate(() => {
      const t = document.getElementById('goaltip');
      if (!t) return false;
      const r = t.getBoundingClientRect();
      return r.width > 0;
    });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
    suite.log('FS.17 M: the ⓘ button is keyboard focusable and shows/hides the tip', tipFocus, JSON.stringify({ tipFocus }));
    await page.evaluate(() => window.closeModal('wizard-modal'));

    // ── N: create / edit / copy flows keep the standard ─────────────────────
    await page.evaluate((id) => window.editRuntime(id), rtId);
    await page.waitForTimeout(400);
    const dEdit = await dot('#edit-runtime-modal label[data-i18n="runtimes.field.name"]');
    suite.log('FS.18 N: edit runtime form carries the dot markers',
      !!dEdit && dEdit.bg === await accentNow(), JSON.stringify({ dEdit }));
    await page.evaluate(() => window.closeModal('edit-runtime-modal'));
    await page.evaluate((id) => window.copyRuntime(id), rtId);
    await page.waitForTimeout(400);
    const copyName = await page.evaluate(() => {
      const el = document.querySelector('#create-runtime-modal input[name="name"]');
      return el ? el.value : null;
    });
    const dCopy = await dot('#create-runtime-modal label[data-i18n="runtimes.field.name"]');
    suite.log('FS.19 N: runtime copy opens the prefilled form with dots',
      !!copyName && /копия|Copy/.test(copyName) && !!dCopy && dCopy.bg === await accentNow(),
      JSON.stringify({ copyName, dCopy }));
    await page.evaluate(() => window.closeModal('create-runtime-modal'));
    const created = await api('POST', '/api/v1/runtimes', {
      name: 'FS Runtime 2', executable: fakeRt, working_directory: ws.dir, environment: {},
    });
    const rts = (await api('GET', '/api/v1/runtimes')).data || [];
    suite.log('FS.20 N: API/runtime create path unaffected by the visual standard',
      created.status === 201 && rts.length === 2, JSON.stringify({ status: created.status, count: rts.length }));

    // ── O: conditional and dynamic markers ──────────────────────────────────
    await page.evaluate(() => { window.navigate('adv-settings'); window.openSettingsEdit(); });
    await page.waitForTimeout(400);
    const authOff = await page.evaluate(() => {
      const l = document.querySelector('#set-edit-auth-section label[data-i18n="settings.auth.user"]');
      return l ? l.hasAttribute('data-required') : null;
    });
    // The toggle is a custom switch: the input is visually hidden, so the
    // slider span (inside the wrapping label) carries the real click.
    await page.click('#set-edit-auth + .toggle-slider');
    await page.waitForTimeout(300);
    const authOn = await page.evaluate(() => [...document.querySelectorAll('#set-edit-auth-section label[data-i18n]')]
      .map((l) => l.hasAttribute('data-required')));
    await page.click('#set-edit-auth + .toggle-slider');
    await page.waitForTimeout(300);
    const authOff2 = await page.evaluate(() => [...document.querySelectorAll('#set-edit-auth-section label[data-i18n]')]
      .map((l) => l.hasAttribute('data-required')));
    suite.log('FS.21 O: conditional admin-credential markers follow the auth toggle',
      authOff === false && authOn.length === 3 && authOn.every(Boolean) && authOff2.every((v) => !v),
      JSON.stringify({ authOff, authOn, authOff2 }));
    await page.evaluate(() => window.closeSettingsEdit());

    const insSeed = await api('POST', '/api/v1/instructions', {
      name: 'fs-ins', title: 'FS Ins', description: '',
      inputs: [
        { name: 'req', type: 'string', required: true },
        { name: 'opt', type: 'string', required: false },
      ],
      output: [{ name: 'result', type: 'json' }],
      blocks: [
        { id: 'input', type: 'goalm.input' },
        { id: 'output', type: 'goalm.output', config: { fields: [{ name: 'result', source: '{{blocks.input.output.values}}' }] } },
      ],
      edges: [],
      execution: { timeout_seconds: 30, max_steps: 128 },
      agent_visible: false,
    });
    await page.evaluate(() => window.navigate('instructions'));
    await page.waitForTimeout(500);
    // Open the run form through the exported action (the row icon button is
    // view-coupled; the modal itself is what carries the input badges).
    await page.evaluate((id) => window.openInstructionRunModal(id), insSeed.data.id);
    await page.waitForTimeout(600);
    const badges = await page.evaluate(() => {
      const f = document.getElementById('instruction-run-fields');
      if (!f) return null;
      const t = f.textContent || '';
      return { req: t.includes('обязательно'), opt: t.includes('необязательно') };
    });
    suite.log('FS.22 O: instruction run inputs keep their localized required/optional badges',
      insSeed.status === 201 && !!badges && badges.req && badges.opt, JSON.stringify({ status: insSeed.status, badges }));
    await page.evaluate(() => window.closeModal('instruction-run-modal'));

    // ── §9 column renames + sanity ──────────────────────────────────────────
    await page.evaluate(() => window.navigate('adv-runtimes'));
    await page.waitForTimeout(400);
    const colRt = await txt('th[data-i18n="runtimes.col.name"]');
    await page.evaluate(() => window.navigate('adv-instances'));
    await page.waitForTimeout(400);
    const colExit = await txt('th[data-i18n="instances.col.exit"]');
    suite.log('FS.23 §9: RU column headers renamed («Название», «Код выхода»)',
      colRt === 'Название' && colExit === 'Код выхода', JSON.stringify({ colRt, colExit }));

    const unexpectedConsole = suite.consoleErrors.filter((e) =>
      !/Failed to load resource[^\n]*401/.test(e));
    suite.log('FS.24 sanity: no unexpected console errors', unexpectedConsole.length === 0,
      unexpectedConsole.slice(0, 3).join('; ') || '(clean)');
    suite.log('FS.25 sanity: no server 5xx', suite.serverErrors.length === 0, JSON.stringify(suite.serverErrors.slice(0, 3)));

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

main().catch((err) => {
  console.error('HARNESS ERROR:', err);
  process.exit(2);
});