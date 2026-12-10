'use strict';
const path = require('path');
const fs = require('fs');
const H = require('./harness.cjs');

const PORT = 19472;
const BASE = `http://127.0.0.1:${PORT}`;

async function main() {
  const ws = H.makeWorkspace('responsive');
  const goalBin = H.buildGoal(ws);
  const fakeRt = H.buildFakeRuntime(ws);
  const fakeRtDir = path.dirname(fakeRt);

  // Deterministic long-path fixture: a copy of the canonical fake-runtime in a
  // deep nested dir with a very long binary name, inside the fresh per-run
  // workspace (no reliance on pre-existing files in os.tmpdir()).
  const longDir = path.join(ws.dir, 'llama-community-runtimes', 'llama.cpp', 'build', 'bin');
  const longExe = path.join(longDir, 'llama-server-with-a-very-long-binary-name-for-stress' + H.EXE);
  fs.mkdirSync(longDir, { recursive: true });
  fs.copyFileSync(fakeRt, longExe);
  if (!H.IS_WIN) fs.chmodSync(longExe, 0o755);

  H.writeConfig(ws, {
    webPort: PORT,
    authEnabled: false,
    runtimes: [
      { id: 'rt-a', name: 'Llama.cpp', executable: fakeRt, workingDirectory: fakeRtDir },
      { id: 'rt-long', name: 'Very Long Runtime Name For Overflow Stress (llama.cpp community build 2026-08 stable release channel)', executable: longExe, workingDirectory: longDir },
    ],
  });

  const server = H.startServer(goalBin, ws);
  const started = await H.waitForHealth(BASE);
  if (!started) {
    console.error('Server failed to start. Output:', server.output);
    await server.stop();
    process.exit(1);
  }
  console.log('Server started.');

  const api = (method, urlPath, body) => H.api(BASE, method, urlPath, body);
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  // Seed: model A (kept running -> Instances view), model B (start+stop -> History view)
  const m1 = await api('POST', '/api/v1/models', { name: 'Resp Model A', runtime_id: 'rt-a', args: ['infinite'] });
  const m2 = await api('POST', '/api/v1/models', { name: 'Resp Model B', runtime_id: 'rt-a', args: ['stdout'] });
  const s1 = await api('POST', `/api/v1/models/${m1.data.id}/start`);
  await sleep(1500);
  const s2 = await api('POST', `/api/v1/models/${m2.data.id}/start`);
  await sleep(1500);
  const bStop = await api('POST', `/api/v1/models/${m2.data.id}/stop`);
  await sleep(1500);
  // ADR 023 T-5 needs a rendered Pipeline card in this suite: the density and
  // casing rules are scoped to #model-list, so the Pipeline card is the control
  // that proves they did not leak onto the shared .model-row pattern. Model C is
  // never started and the pipeline owns no instance, so both chips and the
  // aggregate badge resolve to the deterministic `stopped` state.
  const m3 = await api('POST', '/api/v1/models', { name: 'Resp Model C', runtime_id: 'rt-a', args: ['stdout'] });
  const pipe = await api('POST', '/api/v1/pipelines', {
    name: 'Resp Isolation Pipeline',
    models: [{ model_id: m2.data.id }, { model_id: m3.data.id }],
  });
  // UX-PIPELINE-LIST-DENSITY: the registered symptom was `.pl-name{max-width:200px}`
  // truncating a long pipeline name even on a wide desktop row, so the fixture has
  // to be wider than 200px at 14px/600 weight yet narrower than the desktop row's
  // content box — otherwise "untruncated at 1440" could not distinguish the two
  // contracts. Same two stopped models as the isolation pipeline: same chip count,
  // same aggregate badge and the same three-button strip, so both rows stay
  // interchangeable for the shape pins.
  const LONG_PIPE_NAME = 'Resp Long Pipeline for density measurements — llama.cpp community build 2026-08 stable';
  const pipeLong = await api('POST', '/api/v1/pipelines', {
    name: LONG_PIPE_NAME,
    models: [{ model_id: m2.data.id }, { model_id: m3.data.id }],
  });

  const suite = H.newSuite('RESPONSIVE (monotonic 768px contract)');
  suite.log('Seed: model A created', m1.status === 201, `status=${m1.status}`);
  suite.log('Seed: model B created', m2.status === 201, `status=${m2.status}`);
  suite.log('Seed: instance A started', s1.status === 200, `state=${s1.data && s1.data.state}`);
  suite.log('Seed: instance B started', s2.status === 200, `state=${s2.data && s2.data.state}`);
  suite.log('Seed: instance B stopped (history entry)', bStop.status === 200);
  suite.log('Seed: model C created', m3.status === 201, `status=${m3.status}`);
  suite.log('Seed: isolation pipeline created', pipe.status === 201, `status=${pipe.status} id=${pipe.data && pipe.data.id}`);
  suite.log('Seed: long-name pipeline created', pipeLong.status === 201, `status=${pipeLong.status} id=${pipeLong.data && pipeLong.data.id}`);

  const instList = await api('GET', '/api/v1/instances');
  const live = (instList.data || []).filter(i => i.state === 'running' || i.state === 'starting' || i.state === 'orphan');
  suite.log('Seed: Instances view has live data', live.length >= 1, `states=${JSON.stringify((instList.data || []).map(i => i.state))}`);

  // Representation of one entity list: 'table' | 'cards' | 'BOTH' | 'neither'
  // Detection uses the CSS classes set by the fit-if-fits contract (applyFit):
  //   .table-fit.fit-table  = table visible (position:static, visibility:visible)
  //   .table-fit:not(.fit-table) = table hidden (position:absolute, height:0, visibility:hidden)
  //   #*-compact.visible    = cards visible (display:flex)
  //   #*-compact            = cards hidden (display:none)
  async function representation(page, prefix) {
    return page.evaluate(p => {
      const t = document.getElementById(p + '-table-wrap');
      const c = document.getElementById(p + '-compact');
      const tv = !!(t && t.classList.contains('fit-table'));
      const cv = !!(c && c.classList.contains('visible'));
      if (tv && cv) return 'BOTH';
      if (tv) return 'table';
      if (cv) return 'cards';
      return 'neither';
    }, prefix);
  }

  // Page-level horizontal overflow: any visible element extending past the
  // viewport that is NOT inside a horizontally scrollable (contained) ancestor.
  // Elements inside a .table-fit:not(.fit-table) wrapper are the hidden
  // measurement table (cards mode) — they are laid out for scrollWidth but
  // intentionally invisible, so they are excluded from the overflow check.
  async function pageOverflow(page) {
    return page.evaluate(() => {
      const vw = window.innerWidth;
      let worst = 0, culprit = '';
      const bad = [];
      document.querySelectorAll('body *').forEach(el => {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return;
        if (r.right > worst) { worst = r.right; culprit = String(el.id || el.className || el.tagName).slice(0, 40); }
        if (r.right > vw + 1) {
          let n = el, contained = false, hiddenTable = false;
          while (n && n !== document.body) {
            if (n.classList && n.classList.contains('table-fit') && !n.classList.contains('fit-table')) { hiddenTable = true; break; }
            const cs = getComputedStyle(n);
            if (/(auto|scroll)/.test(cs.overflowX) && n.scrollWidth > n.clientWidth + 1) { contained = true; break; }
            n = n.parentElement;
          }
          if (!contained && !hiddenTable) bad.push(String(el.id || el.className || el.tagName).slice(0, 60) + '@' + Math.round(r.right));
        }
      });
      return { worst, culprit, vw, bad: bad.slice(0, 5) };
    });
  }

  async function containedScroll(page, prefix) {
    return page.evaluate(p => {
      const t = document.getElementById(p + '-table-wrap');
      return t ? Math.max(0, t.scrollWidth - t.clientWidth) : 0;
    }, prefix);
  }

  const browser = await H.launchBrowser();
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const page = await context.newPage();
  suite.watchPage(page);

  const viewports = [
    { w: 1920, h: 1080 }, { w: 1440, h: 900 }, { w: 1280, h: 800 }, { w: 1024, h: 768 },
    { w: 768, h: 1024 }, { w: 631, h: 800 }, { w: 630, h: 800 }, { w: 600, h: 800 },
    { w: 430, h: 932 }, { w: 375, h: 812 }
  ];
  const views = [
    { nav: 'adv-runtimes', prefix: 'runtimes', shot: 'runtimes' },
    { nav: 'adv-instances', prefix: 'instances', shot: 'instances' },
    { nav: 'history', prefix: 'history', shot: 'history' }
  ];
  const shotsAt = new Set(['1920', '1280', '1024', '768', '600', '430', '375']);

  let ok = false;
  try {
    await page.goto(BASE, { waitUntil: 'networkidle' });
    await page.waitForTimeout(1000);

    const seq = { runtimes: [], instances: [], history: [] };

    for (const vp of viewports) {
      console.log(`\n═══ Viewport ${vp.w}x${vp.h} ═══`);
      await page.setViewportSize({ width: vp.w, height: vp.h });
      await page.waitForTimeout(250);

      for (const v of views) {
        await page.evaluate(nav => window.navigate(nav), v.nav);
        await page.waitForTimeout(250);
        const rep = await representation(page, v.prefix);
        seq[v.prefix].push(`${vp.w}:${rep}`);
        suite.log(`${v.prefix} @${vp.w}: representation=${rep}`, rep === 'table' || rep === 'cards', `rep=${rep}`);

        const of = await pageOverflow(page);
        suite.log(`${v.prefix} @${vp.w}: no page-level horizontal overflow`, of.bad.length === 0,
          of.bad.length ? `bad=${of.bad.join(', ')}` : `worst=${Math.round(of.worst)}px (vw=${of.vw})`);

        const actionsOk = await page.evaluate(args => {
          const p = args.p, repVal = args.rep;
          const isTable = repVal === 'table';
          let rows;
          if (isTable) {
            const map = { runtimes: '#adv-runtimes-body tr', instances: '#adv-instances-body tr', history: '#history-body tr' };
            rows = [...document.querySelectorAll(map[p])];
            return rows.length > 0 && rows.every(tr => {
              const btns = [...tr.querySelectorAll('.actions-cell .btn, #adv-instances-body .actions-cell .icon-btn, .actions-cell .icon-btn')];
              return btns.length >= 1 && btns.every(b => { const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
            });
          }
          const map = { runtimes: '.crt-row', instances: '.cinst-row', history: '.chist-row' };
          rows = [...document.querySelectorAll(map[p])];
          return rows.length > 0 && rows.every(row => {
            const btns = [...row.querySelectorAll('.compact-actions .icon-btn')];
            const main = row.querySelector('.compact-main') ? row.querySelector('.compact-main').getBoundingClientRect() : null;
            const act = row.querySelector('.compact-actions').getBoundingClientRect();
            const noOverlap = !main || main.right <= act.left + 1;
            const inView = act.right <= window.innerWidth + 1 && act.width > 0;
            return btns.length >= 1 && btns.every(b => b.getBoundingClientRect().width > 0) && noOverlap && inView;
          });
        }, { p: v.prefix, rep });
        suite.log(`${v.prefix} @${vp.w}: required actions present and not clipped`, actionsOk);

        const cont = await containedScroll(page, v.prefix);
        if (cont > 0) console.log(`  [info] ${v.prefix} @${vp.w}: contained table scroll = ${cont}px (reachable, no page overflow)`);

        if (shotsAt.has(String(vp.w)) && v.shot === 'runtimes') {
          await H.screenshot(page, ws, `runtimes-${vp.w > 768 ? 'table' : 'cards'}-${vp.w}`);
        }
        if (shotsAt.has(String(vp.w)) && vp.w <= 768 && v.shot !== 'runtimes') {
          await H.screenshot(page, ws, `${v.shot}-${vp.w}`);
        }
      }
    }

    // Monotonicity: sequence across shrinking viewports must be table* cards*
    for (const v of views) {
      const reps = seq[v.prefix].map(s => s.split(':')[1]);
      const firstCards = reps.indexOf('cards');
      const lastTable = reps.lastIndexOf('table');
      const monotonic = reps.every(r => r === 'table' || r === 'cards') && (firstCards === -1 || lastTable === -1 || lastTable < firstCards);
      suite.log(`monotonic ${v.prefix}: ${reps.join(' -> ')}`, monotonic);
    }

    // Fit-if-fits sanity: at the narrowest viewport all views are CARDS.
    // At the widest viewport, at least one view with narrow enough content shows TABLE.
    for (const v of views) {
      const reps = seq[v.prefix].map(s => s.split(':')[1]);
      const narrowest = reps[reps.length - 1];
      suite.log(`fit-if-fits ${v.prefix}: CARDS at 375px`, narrowest === 'cards', `got=${narrowest}`);
    }
    const anyTableAtWidest = views.some(v => seq[v.prefix][0].split(':')[1] === 'table');
    suite.log('fit-if-fits: at least one view shows TABLE at 1920px', anyTableAtWidest,
      views.map(v => v.prefix + '=' + seq[v.prefix][0].split(':')[1]).join(', '));

    // Runtimes contract specifics
    console.log('\n═══ Runtimes contract specifics ═══');
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.evaluate(() => window.navigate('adv-runtimes'));
    await page.waitForTimeout(250);
    const cols = await page.evaluate(() => [...document.querySelectorAll('#runtimes-table-wrap thead th')].map(th => th.textContent.trim()));
    suite.log('desktop table columns = Название / Исполняемый файл / Рабочая папка / actions',
      cols.length === 4 &&
        /Название|Имя|Name/i.test(cols[0]) &&
        /Исполняемый|Executable/i.test(cols[1]) &&
        /Рабочая папка|Workdir|Working/i.test(cols[2]) &&
        cols[3].trim() === '',
      `cols=${JSON.stringify(cols)}`);

    await page.setViewportSize({ width: 430, height: 932 });
    await page.evaluate(() => window.navigate('adv-runtimes'));
    await page.waitForTimeout(250);
    const cardInfo = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('.crt-row')];
      return rows.map(r => ({
        name: (r.querySelector('.compact-l1') || {}).textContent || '',
        exec: (r.querySelector('.compact-l2') || {}).textContent || '',
        cwd: (r.querySelector('.compact-l3') || {}).textContent || '',
        hasL3: !!r.querySelector('.compact-l3'),
        actions: r.querySelectorAll('.compact-actions .icon-btn').length
      }));
    });
    const cardOk = cardInfo.length === 2 &&
      cardInfo.every(c => c.name.length > 0 && c.exec.length > 0 && c.actions === 3) &&
      cardInfo.every(c => c.hasL3 && c.cwd.length > 0);
    suite.log('mobile card keeps Name + Executable + 3 actions (edit/copy/delete, ADR 027) + Working directory line', cardOk, JSON.stringify(cardInfo));

    // Instances contract specifics (ADR 013 UX geometry): short mono values
    // (ID / PID / Exit) stay on one line (no character-by-character wrap), the
    // model name ellipsizes, the Started/Stopped timestamps may break at the
    // space (date over time) instead of wrapping anywhere, and the mobile card
    // is Model -> State (not State -> Model).
    console.log('\n═══ Instances contract specifics ═══');
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.evaluate(() => window.navigate('adv-instances'));
    await page.waitForTimeout(300);
    const instGeom = await page.evaluate(() => {
      const cs = (sel) => { const el = document.querySelector(sel); return el ? getComputedStyle(el) : null; };
      const monoCs = cs('#adv-instances-body .inst-mono');
      const modelCs = cs('#adv-instances-body .inst-model');
      const timeCs = cs('#adv-instances-body .inst-time');
      return {
        hasRow: !!document.querySelector('#adv-instances-body tr'),
        monoNowrap: !!monoCs && monoCs.whiteSpace === 'nowrap',
        modelNowrap: !!modelCs && modelCs.whiteSpace === 'nowrap',
        modelEllipsis: !!modelCs && modelCs.textOverflow === 'ellipsis',
        timeWrapNormal: !!timeCs && timeCs.overflowWrap === 'normal',
        actionsInRow: !!document.querySelector('#adv-instances-body .actions-cell .btn, #adv-instances-body .actions-cell .icon-btn')
      };
    });
    suite.log('desktop instances: ID/PID mono nowrap + model ellipsis + timestamp wraps at space (not anywhere)',
      instGeom.hasRow && instGeom.monoNowrap && instGeom.modelNowrap && instGeom.modelEllipsis && instGeom.timeWrapNormal && instGeom.actionsInRow,
      JSON.stringify(instGeom));
    await page.setViewportSize({ width: 900, height: 900 });
    await page.waitForTimeout(300);
    const instGeom900 = await page.evaluate(() => {
      const cs = (sel) => { const el = document.querySelector(sel); return el ? getComputedStyle(el) : null; };
      return {
        hasRow: !!document.querySelector('#adv-instances-body tr'),
        monoNowrap: (() => { const c = cs('#adv-instances-body .inst-mono'); return !!c && c.whiteSpace === 'nowrap'; })(),
        actionsInRow: !!document.querySelector('#adv-instances-body .actions-cell .btn, #adv-instances-body .actions-cell .icon-btn')
      };
    });
    suite.log('@900 instances: mono nowrap still holds (no char-wrap on a narrower table)',
      instGeom900.hasRow && instGeom900.monoNowrap && instGeom900.actionsInRow, JSON.stringify(instGeom900));
    // Mobile: the compact instance card header is Model -> State (the model title
    // precedes the state badge in DOM order).
    await page.setViewportSize({ width: 430, height: 932 });
    await page.evaluate(() => window.navigate('adv-instances'));
    await page.waitForTimeout(300);
    const cardOrder = await page.evaluate(() => {
      const row = document.querySelector('.cinst-row');
      if (!row) return { hasRow: false };
      const l1 = row.querySelector('.compact-l1');
      if (!l1) return { hasRow: true, hasL1: false };
      const children = Array.from(l1.children);
      const title = l1.querySelector('.compact-title');
      const badge = l1.querySelector('.status-badge');
      const ti = title ? children.indexOf(title) : -1;
      const bi = badge ? children.indexOf(badge) : -1;
      return { hasRow: true, hasL1: true, statusFirst: ti >= 0 && bi >= 0 && bi < ti };
    });
    suite.log('mobile instance card header order is Status -> Model', cardOrder.statusFirst === true, JSON.stringify(cardOrder));
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.waitForTimeout(200);

    // Sidebar behavior
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(250);
    const sb1280 = await page.evaluate(() => {
      const s = document.getElementById('sidebar').getBoundingClientRect();
      const m = document.getElementById('main-content').getBoundingClientRect();
      return { sidebarVisible: s.right > 0 && s.left < window.innerWidth, contentLeft: m.left, vw: window.innerWidth };
    });
    suite.log('@1280: sidebar open, content offset by sidebar', sb1280.sidebarVisible && sb1280.contentLeft >= 150, JSON.stringify(sb1280));

    await page.setViewportSize({ width: 768, height: 1024 });
    await page.waitForTimeout(700);
    const sb768 = await page.evaluate(() => {
      const s = document.getElementById('sidebar').getBoundingClientRect();
      const m = document.getElementById('main-content').getBoundingClientRect();
      const tb = document.getElementById('mobile-topbar');
      return { sidebarOffscreen: s.right <= 0, contentLeft: m.left, topbarVisible: getComputedStyle(tb).display !== 'none', vw: window.innerWidth };
    });
    suite.log('@768: sidebar collapsed to drawer, content full-width, topbar shown',
      sb768.sidebarOffscreen && sb768.contentLeft === 0 && sb768.topbarVisible, JSON.stringify(sb768));

    // ═══ I-4 Owner UI regression: the sidebar scrolling shell ═══
    // The sidebar column must never scroll as a whole. The navigation region is
    // the only scroll host, the theme/language footer stays pinned inside the
    // viewport, the scrollbar is thin and theme-aware, and every menu item stays
    // reachable at a short window height. This fails on the pre-fix shell, where
    // `.sidebar { overflow-y: auto }` made the entire column the scroll host and
    // pushed the footer out of view as soon as the content stopped fitting.
    // Scrollbar CONTRACT pin (I-4 final visual pass): headless Chromium draws
    // overlay scrollbars with zero layout width, so the geometric 5 px width is
    // verified in the headed probe and in the Owner's browser; here the single
    // global rule itself is pinned — 5 px both axes, no arrows, rounded thumb,
    // theme colors, and the Firefox standard-property guard.
    const sbCss = await page.evaluate(() => fetch('/static/style.css').then((r) => r.text()));
    const sbContract =
      /::-webkit-scrollbar \{ width: 5px; height: 5px; \}/.test(sbCss) &&
      /::-webkit-scrollbar-button \{ display: none/.test(sbCss) &&
      /::-webkit-scrollbar-thumb \{[^}]*border-radius: 3px/.test(sbCss) &&
      /scrollbar-color: var\(--scrollbar-thumb\) var\(--scrollbar-track\)/.test(sbCss) &&
      /@supports not selector\(::-webkit-scrollbar\)/.test(sbCss);
    const sidebarShell = () => page.evaluate(() => {
      const sb = document.getElementById('sidebar');
      const body = sb.querySelector('.sidebar-body');
      const host = body || sb;
      const hostCS = getComputedStyle(host);
      const hostRect = host.getBoundingClientRect();
      const items = [...sb.querySelectorAll('.nav-item')];
      const insideHost = (el) => {
        const r = el.getBoundingClientRect();
        return r.bottom <= hostRect.bottom + 1 && r.top >= hostRect.top - 1;
      };
      const inViewport = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.bottom <= window.innerHeight + 0.5 && r.top >= -0.5;
      };
      // Per-item reachability: bring each item to the host's near edge and
      // require it to land inside the host box. Hiding the scrollbar instead of
      // scrolling would fail this.
      const unreachable = [];
      for (const el of items) {
        el.scrollIntoView({ block: 'nearest' });
        if (!insideHost(el)) unreachable.push(el.dataset.view);
      }
      host.scrollTop = 0;
      const foot = sb.querySelector('.sidebar-footer');
      return {
        hostIsSidebar: host === sb,
        sidebarOverflow: sb.scrollHeight - sb.clientHeight,
        hostOverflow: host.scrollHeight - host.clientHeight,
        hostScrollbarWidth: hostCS.scrollbarWidth,
        hostScrollbarPx: host ? host.offsetWidth - host.clientWidth : -1,
        hostScrollbarColor: hostCS.scrollbarColor,
        hostHorizontalOverflow: host.scrollWidth - host.clientWidth,
        sidebarHorizontalOverflow: sb.scrollWidth - sb.clientWidth,
        footerInside: inViewport(foot),
        themeVisible: inViewport(document.getElementById('theme-toggle-btn')),
        langVisible: inViewport(document.getElementById('lang-toggle-btn')),
        navCount: items.length,
        unreachable,
      };
    });

    const shellOK = (g) => g.sidebarOverflow <= 0 && g.footerInside && g.themeVisible && g.langVisible &&
      g.hostHorizontalOverflow <= 0 && g.sidebarHorizontalOverflow <= 0 && g.unreachable.length === 0 &&
      sbContract;

    for (const [w, h, tag] of [[1280, 900, 'tall'], [1280, 720, 'medium'], [1280, 560, 'short'], [1025, 620, 'narrow-desktop']]) {
      await page.setViewportSize({ width: w, height: h });
      await page.waitForTimeout(250);
      const g = await sidebarShell();
      suite.log(`sidebar @${w}x${h} (${tag}): the column itself never scrolls`, g.sidebarOverflow <= 0, JSON.stringify({ sidebarOverflow: g.sidebarOverflow, hostIsSidebar: g.hostIsSidebar }));
      suite.log(`sidebar @${w}x${h} (${tag}): theme/language footer is pinned inside the viewport`, g.footerInside && g.themeVisible && g.langVisible, JSON.stringify({ footerInside: g.footerInside, themeVisible: g.themeVisible, langVisible: g.langVisible }));
      suite.log(`sidebar @${w}x${h} (${tag}): every menu item is reachable`, g.unreachable.length === 0 && g.navCount === 10, JSON.stringify({ unreachable: g.unreachable, navCount: g.navCount }));
      suite.log(`sidebar @${w}x${h} (${tag}): no horizontal overflow`, g.hostHorizontalOverflow <= 0 && g.sidebarHorizontalOverflow <= 0, JSON.stringify({ host: g.hostHorizontalOverflow, sidebar: g.sidebarHorizontalOverflow }));
      if (g.hostOverflow > 0) {
        suite.log(`sidebar @${w}x${h} (${tag}): the scrollbar is the single 5 px themed rule (overlay width in headless; headed probe carries the geometry)`, sbContract, JSON.stringify({ width: g.hostScrollbarWidth, color: g.hostScrollbarColor }));
      } else {
        suite.log(`sidebar @${w}x${h} (${tag}): no scrollbar is shown when the content fits`, g.hostOverflow <= 0, JSON.stringify({ hostOverflow: g.hostOverflow }));
      }
      suite.log(`sidebar @${w}x${h} (${tag}): full shell contract`, shellOK(g), JSON.stringify(g));
    }

    // Theme x language matrix at the short height where the pre-fix shell lost
    // the footer. System resolves through applyTheme() to dark or light, so all
    // three modes are covered by the two data-theme values.
    await page.setViewportSize({ width: 1280, height: 560 });
    await page.waitForTimeout(250);
    for (const theme of ['dark', 'light', 'system']) {
      for (const lang of ['ru', 'en']) {
        await page.evaluate(([t, l]) => { window.setTheme(t); window.setLanguage(l); }, [theme, lang]);
        await page.waitForTimeout(250);
        const g = await sidebarShell();
        suite.log(`sidebar @1280x560 theme=${theme} lang=${lang}: shell contract holds`, shellOK(g), JSON.stringify(g));
      }
    }
    await page.evaluate(() => { window.setLanguage('ru'); });
    await page.waitForTimeout(200);

    // Owner UI regression: the Settings sidebar icon is a clean, symmetric
    // outline gear with the shared nav-icon optical size and stroke convention.
    const settingsIconInfo = () => page.evaluate(() => {
      const btn = document.querySelector('.nav-item[data-view="adv-settings"]');
      const svg = btn ? btn.querySelector('svg.nav-icon') : null;
      if (!svg) return { ok: false, issues: ['svg missing'], paths: 0, rect: null };
      const issues = [];
      const paths = Array.from(svg.querySelectorAll('path'));
      const r = svg.getBoundingClientRect();
      if (svg.getAttribute('viewBox') !== '0 0 24 24') issues.push('viewBox');
      if (svg.getAttribute('fill') !== 'none') issues.push('fill');
      if (svg.getAttribute('stroke') !== 'currentColor') issues.push('stroke');
      if (svg.getAttribute('stroke-width') !== '1.6') issues.push('stroke-width');
      if (paths.length !== 2) issues.push('paths=' + paths.length);
      if (r.width < 16 || r.width > 22 || r.height < 16 || r.height > 22) issues.push(`rendered=${r.width}x${r.height}`);
      const boxes = paths.map(p => {
        try {
          const b = p.getBBox();
          return { cx: b.x + b.width / 2, cy: b.y + b.height / 2, w: b.width, h: b.height };
        } catch (e) {
          return null;
        }
      });
      if (boxes.some(b => !b)) {
        issues.push('bbox unavailable');
      } else {
        boxes.forEach((b, i) => {
          if (Math.abs(b.cx - 12) > 0.25 || Math.abs(b.cy - 12) > 0.25) issues.push(`path${i} center=${b.cx.toFixed(2)},${b.cy.toFixed(2)}`);
          if (i === 0 && (b.w < 16 || b.w > 22 || b.h < 16 || b.h > 22)) issues.push(`outer=${b.w.toFixed(1)}x${b.h.toFixed(1)}`);
          if (i === 1 && (b.w < 5 || b.w > 7 || b.h < 5 || b.h > 7)) issues.push(`inner=${b.w.toFixed(1)}x${b.h.toFixed(1)}`);
        });
      }
      return { ok: issues.length === 0, issues, paths: paths.length, rect: { w: r.width, h: r.height } };
    });

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(250);
    const desktopSettings = await settingsIconInfo();
    suite.log('@1280: Settings sidebar icon is a symmetric outline gear', desktopSettings.ok, JSON.stringify(desktopSettings.issues));

    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(250);
    await page.evaluate(() => window.toggleDrawer());
    await page.waitForTimeout(250);
    const mobileSettings = await settingsIconInfo();
    const mobileDrawerVisible = await page.evaluate(() => {
      const s = document.getElementById('sidebar').getBoundingClientRect();
      return s.right > 0 && s.left < window.innerWidth;
    });
    suite.log('@390: Settings icon in the mobile drawer is a symmetric outline gear', mobileDrawerVisible && mobileSettings.ok, JSON.stringify(mobileSettings.issues));
    await page.evaluate(() => window.toggleDrawer());
    await page.waitForTimeout(200);

    // ═══ ADR 023 — Models density, Pipeline isolation, casing scope (T-5, T-7) ═══
    // Models baseline literals are the shipped declarations at c3002ec: `.model-list`
    // gap 6px (style.css:231), `.model-row` gap 12px / padding 9px 14px (:232-236)
    // and the ≤768px `.model-row{gap:8px}` (:740). ADR 023 scoped its density to
    // #model-list and UX-PIPELINE-LIST-DENSITY scoped a separate contract to
    // #pipeline-list, so each row is pinned to ITS OWN block: drift in either
    // direction means one contract leaked onto the other list.
    const BASELINE_CARD = { padding: '9px 14px', gap: '12px', listGap: '6px' };
    const DENSE_CARD = { padding: '4px 14px', gap: '10px', listGap: '4px' };
    // UX V-2.1 A-3: the shipped V-2 density at <=768px, which the A-3 step replaces.
    // Every field is substituted inline for the A/B, including the two margin-top
    // values A-3 zeroes, so the measured delta is the A-3 step alone.
    const V2_CARD_MOBILE = { padding: '4px 14px', gap: '6px', listGap: '4px', subMarginTop: '1px', actionsMarginTop: '4px' };
    const DENSE_CARD_MOBILE = { padding: '2px 10px 2px 12px', gap: '2px 6px', listGap: '4px' };
    // UX-PIPELINE-LIST-DENSITY contract (the #pipeline-list block at the end of
    // style.css) and its progressive merge band.
    const PIPELINE_CARD = { padding: '4px 14px', gap: '10px', listGap: '4px' };
    const PIPELINE_CARD_MOBILE = { padding: '2px 10px 2px 12px', gap: '2px 6px', listGap: '4px' };
    const PIPELINE_MERGE = { min: 480, max: 768 };

    const measureCard = (id, base) => page.evaluate((a) => {
      window.scrollTo(0, 0);
      const list = document.getElementById(a.id);
      const row = list ? list.querySelector('.model-row') : null;
      if (!row) return null;
      const cs = getComputedStyle(row);
      const badge = row.querySelector('.model-row-name .status-badge');
      const chips = [...row.querySelectorAll('.pl-chips-wrap .status-badge')];
      const icons = [...row.querySelectorAll('.model-row-actions .icon-btn')];
      const title = row.querySelector('.model-row-title');
      const sub = row.querySelector('.model-row-sub');
      const mainEl = row.querySelector('.model-row-main');
      const mainRect = mainEl ? mainEl.getBoundingClientRect() : null;
      const vw = window.innerWidth, vh = window.innerHeight;
      const overlaps = (r) => !!mainRect &&
        r.left < mainRect.right - 1 && mainRect.left < r.right - 1 &&
        r.top < mainRect.bottom - 1 && mainRect.top < r.bottom - 1;
      const box = (el) => {
        const r = el.getBoundingClientRect();
        return { w: Math.round(r.width * 100) / 100, h: Math.round(r.height * 100) / 100,
          inViewport: r.left >= -0.5 && r.top >= -0.5 && r.right <= vw + 0.5 && r.bottom <= vh + 0.5,
          overlapsMain: overlaps(r) };
      };
      const shipped = box(row);
      // Snapshot the shipped computed values BEFORE any mutation: the object
      // returned by getComputedStyle is live and reports in-flight transition
      // values, which would attribute the A/B baseline to the shipped row.
      const out = {
        listGap: getComputedStyle(list).gap,
        padding: cs.padding, gap: cs.gap, fontSize: cs.fontSize,
        height: shipped.h,
        badgeClass: badge ? badge.className : null,
        badgeTransform: badge ? getComputedStyle(badge).textTransform : null,
        chipCount: chips.length,
        chipTransforms: chips.map(c => getComputedStyle(c).textTransform),
        chipTexts: chips.map(c => c.textContent.trim()),
        iconBoxes: icons.map(box),
        titleText: title ? title.textContent.trim() : null,
        titleBox: title ? box(title) : null,
        subText: sub ? sub.textContent.trim() : null,
        subBox: sub ? box(sub) : null,
      };
      // A/B on the same element: reinstate the c3002ec density declarations
      // inline, re-measure, then release the element back to the shipped sheet.
      // Same content, fonts and viewport — the delta is the density block alone.
      // `.model-row` animates `transition: all 0.15s` (style.css:235), so the
      // padding/gap change is applied with the transition off: a synchronous
      // getBoundingClientRect inside the 150ms window returns the FROM value,
      // which would report a zero delta as a real finding. The transition is
      // switched back on only after the inline styles are released, so the
      // restore is instant and no later leg observes an animating row.
      row.style.transition = 'none';
      row.style.padding = a.base.padding;
      row.style.gap = a.base.gap;
      if (a.base.subMarginTop !== undefined) sub.style.marginTop = a.base.subMarginTop;
      if (a.base.actionsMarginTop !== undefined) row.querySelector('.model-row-actions').style.marginTop = a.base.actionsMarginTop;
      void row.offsetWidth;
      out.heightWithBaseline = box(row).h;
      if (a.base.subMarginTop !== undefined) sub.style.marginTop = '';
      if (a.base.actionsMarginTop !== undefined) row.querySelector('.model-row-actions').style.marginTop = '';
      row.style.padding = '';
      row.style.gap = '';
      row.style.transition = '';
      return out;
    }, { id, base });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => window.navigate('pipelines'));
    await page.waitForTimeout(600);
    const pipeDesktop = await measureCard('pipeline-list', BASELINE_CARD);
    const pipeLongTitle = await page.evaluate((longName) => {
      window.scrollTo(0, 0);
      const row = [...document.querySelectorAll('#pipeline-list .model-row')]
        .find(r => { const t = r.querySelector('.model-row-title'); return !!t && t.textContent.trim() === longName; });
      if (!row) return null;
      const title = row.querySelector('.model-row-title');
      const nameWrap = row.querySelector('.model-row-name');
      const cs = getComputedStyle(title);
      const tRect = title.getBoundingClientRect(), rRect = row.getBoundingClientRect();
      const nRect = nameWrap.getBoundingClientRect();
      return {
        text: title.textContent.trim(),
        maxWidth: cs.maxWidth, textOverflow: cs.textOverflow, whiteSpace: cs.whiteSpace,
        width: Math.round(title.clientWidth * 100) / 100,
        scrollW: title.scrollWidth,
        nameWidth: Math.round(nRect.width * 100) / 100,
        truncated: title.scrollWidth > title.clientWidth + 1,
        insideNameBox: tRect.left >= nRect.left - 0.5 && tRect.right <= nRect.right + 0.5,
        insideRow: tRect.left >= rRect.left - 0.5 && tRect.right <= rRect.right + 0.5,
      };
    }, LONG_PIPE_NAME);
    await H.screenshot(page, ws, 'pipelines-density-1440');
    await page.evaluate(() => window.navigate('models'));
    await page.waitForTimeout(600);
    const modelsDesktop = await measureCard('model-list', BASELINE_CARD);

    suite.log('PLD-1 Pipeline card carries the #pipeline-list density block (padding/gap/list gap)',
      !!pipeDesktop && pipeDesktop.padding === PIPELINE_CARD.padding && pipeDesktop.gap === PIPELINE_CARD.gap &&
        pipeDesktop.listGap === PIPELINE_CARD.listGap,
      pipeDesktop ? `padding=${pipeDesktop.padding} gap=${pipeDesktop.gap} list_gap=${pipeDesktop.listGap}` : 'pipeline row absent');
    suite.log('PLD-1 Pipeline density is a real height reduction on the same card (measured px)',
      !!pipeDesktop && pipeDesktop.heightWithBaseline > pipeDesktop.height,
      pipeDesktop ? `baseline=${pipeDesktop.heightWithBaseline}px dense=${pipeDesktop.height}px delta=${(pipeDesktop.heightWithBaseline - pipeDesktop.height).toFixed(2)}px` : 'no measurement');
    suite.log('PLD-2 The long pipeline name is no longer capped at 200px (untruncated, wider than 200px at 1440)',
      !!pipeLongTitle && pipeLongTitle.maxWidth !== '200px' && pipeLongTitle.width > 200 &&
        !pipeLongTitle.truncated && pipeLongTitle.scrollW <= pipeLongTitle.width + 1 &&
        pipeLongTitle.textOverflow === 'ellipsis' && pipeLongTitle.whiteSpace === 'nowrap' &&
        pipeLongTitle.insideNameBox && pipeLongTitle.insideRow,
      pipeLongTitle ? `max_width=${pipeLongTitle.maxWidth} w=${pipeLongTitle.width} scroll=${pipeLongTitle.scrollW} truncated=${pipeLongTitle.truncated} overflow=${pipeLongTitle.textOverflow}/${pipeLongTitle.whiteSpace} inside_row=${pipeLongTitle.insideRow}` : 'long pipeline row absent');
    suite.log('T-5 Pipeline card keeps its icon strip (4 icon buttons at 44x44, stopped pipeline, ADR 027 copy)',
      !!pipeDesktop && pipeDesktop.iconBoxes.length === 4 && pipeDesktop.iconBoxes.every(b => b.w >= 44 && b.h >= 44),
      pipeDesktop ? `icons=${JSON.stringify(pipeDesktop.iconBoxes.map(b => b.w + 'x' + b.h))}` : 'pipeline row absent');
    suite.log('T-7 Models card carries the density block (padding/gap/list gap)',
      !!modelsDesktop && modelsDesktop.padding === DENSE_CARD.padding && modelsDesktop.gap === DENSE_CARD.gap &&
        modelsDesktop.listGap === DENSE_CARD.listGap,
      modelsDesktop ? `padding=${modelsDesktop.padding} gap=${modelsDesktop.gap} list_gap=${modelsDesktop.listGap}` : 'model row absent');
    suite.log('T-7 Density is a real height reduction on the same card (measured px)',
      !!modelsDesktop && modelsDesktop.heightWithBaseline > modelsDesktop.height,
      modelsDesktop ? `baseline=${modelsDesktop.heightWithBaseline}px dense=${modelsDesktop.height}px delta=${(modelsDesktop.heightWithBaseline - modelsDesktop.height).toFixed(2)}px` : 'no measurement');
    suite.log('T-7 Title and sub text survive the density change (non-empty, non-zero width)',
      !!modelsDesktop && !!modelsDesktop.titleText && modelsDesktop.titleBox && modelsDesktop.titleBox.w > 0 &&
        !!modelsDesktop.subText && modelsDesktop.subBox && modelsDesktop.subBox.w > 0,
      modelsDesktop ? `title=${JSON.stringify(modelsDesktop.titleText)} sub=${JSON.stringify(modelsDesktop.subText)}` : 'no measurement');
    // Absolute, not just relative: the shared value is pinned to the c3002ec
    // typography (`html { font-size: 14px }`, style.css:54 — untouched by this
    // delta, whose first insertion sits at :263), so a drift moving both the
    // Models and the Pipeline row cannot pass.
    suite.log('T-5/D-5 Density changed no typography (Models and Pipeline rows both stay at the baseline 14px)',
      !!modelsDesktop && !!pipeDesktop && modelsDesktop.fontSize === '14px' &&
        pipeDesktop.fontSize === '14px' && modelsDesktop.fontSize === pipeDesktop.fontSize,
      `models=${modelsDesktop && modelsDesktop.fontSize} pipeline=${pipeDesktop && pipeDesktop.fontSize}`);
    suite.log('T-5/D-4 Pipeline chip names keep text-transform: uppercase (excluded from D-3 by container)',
      !!pipeDesktop && pipeDesktop.chipCount === 2 && pipeDesktop.chipTransforms.every(x => x === 'uppercase'),
      pipeDesktop ? `chips=${pipeDesktop.chipCount} transforms=${JSON.stringify(pipeDesktop.chipTransforms)} texts=${JSON.stringify(pipeDesktop.chipTexts)}` : 'pipeline row absent');
    suite.log('T-4/D-3 The exemption is class-scoped, not container-wide: the Pipeline aggregate badge of a stopped pipeline stays uppercase',
      !!pipeDesktop && pipeDesktop.badgeClass === 'status-badge stopped' && pipeDesktop.badgeTransform === 'uppercase',
      pipeDesktop ? `badge_class=${JSON.stringify(pipeDesktop.badgeClass)} transform=${pipeDesktop.badgeTransform}` : 'pipeline row absent');

    // The casing exemption is a closed set: exactly the eight D-3 surface
    // selectors declare text-transform:none. This is the machine check for "no
    // global .status-badge override and no .pl-chips-wrap restore rule" — a
    // restore or a leak would have to appear as a declaration here.
    const casingDeclarations = await page.evaluate(() => {
      const none = [], uppercase = [], other = [];
      const push = (selectorText, value) => {
        selectorText.split(',').forEach(s => {
          const one = s.trim();
          if (value === 'none') none.push(one);
          else if (value === 'uppercase') uppercase.push(one);
          else other.push(one + ' => ' + value);
        });
      };
      const walk = (rules) => {
        for (const r of rules) {
          if (r.selectorText && r.style && r.style.textTransform) push(r.selectorText, r.style.textTransform);
          if (r.cssRules) walk(r.cssRules);
        }
      };
      for (const sheet of document.styleSheets) {
        try { walk(sheet.cssRules); } catch (e) { /* cross-origin sheet: none are loaded */ }
      }
      return { none, uppercase, other };
    });
    const D3_SURFACES = [
      '#model-list .status-badge.orphan', '#model-list .status-badge.pending',
      '#adv-instances-body .status-badge.orphan', '#adv-instances-body .status-badge.pending',
      '#instances-compact .status-badge.orphan', '#instances-compact .status-badge.pending',
      '#pipeline-list .model-row-name .status-badge.orphan', '#pipeline-list .model-row-name .status-badge.pending',
    ];
    const noneSet = [...new Set(casingDeclarations.none)].sort();
    suite.log('T-5/D-3 Casing exemption is exactly the eight state-word surfaces (no global override, no chip restore)',
      casingDeclarations.other.length === 0 && noneSet.length === 8 &&
        noneSet.join('|') === [...D3_SURFACES].sort().join('|'),
      `none=${JSON.stringify(noneSet)} other=${JSON.stringify(casingDeclarations.other)}`);
    suite.log('T-5/D-3 No text-transform declaration names the chip container',
      !casingDeclarations.none.concat(casingDeclarations.uppercase).some(s => s.includes('pl-chips-wrap')),
      `uppercase_selectors=${casingDeclarations.uppercase.length}`);
    suite.log('T-4/D-3 The base .status-badge rule still declares uppercase',
      casingDeclarations.uppercase.includes('.status-badge'),
      `uppercase=${JSON.stringify(casingDeclarations.uppercase)}`);

    await page.setViewportSize({ width: 430, height: 932 });
    await page.evaluate(() => window.navigate('pipelines'));
    await page.waitForTimeout(600);
    const pipeMobile = await measureCard('pipeline-list', { padding: '9px 14px', gap: '8px' });
    await page.evaluate(() => window.navigate('models'));
    await page.waitForTimeout(600);
    const modelsMobile = await measureCard('model-list', V2_CARD_MOBILE);
    suite.log('PLD-1 Pipeline card carries the #pipeline-list mobile density block (padding/gap/list gap)',
      !!pipeMobile && pipeMobile.gap === PIPELINE_CARD_MOBILE.gap && pipeMobile.padding === PIPELINE_CARD_MOBILE.padding &&
        pipeMobile.listGap === PIPELINE_CARD_MOBILE.listGap,
      pipeMobile ? `gap=${pipeMobile.gap} padding=${pipeMobile.padding} list_gap=${pipeMobile.listGap}` : 'pipeline row absent');
    suite.log('T-7 @430 (Layout 1): A-3 reduces the row against the shipped V-2 card, on the same element',
      !!modelsMobile && modelsMobile.gap === DENSE_CARD_MOBILE.gap && modelsMobile.padding === DENSE_CARD_MOBILE.padding &&
        modelsMobile.heightWithBaseline > modelsMobile.height,
      modelsMobile ? `gap=${modelsMobile.gap} padding=${modelsMobile.padding} v2=${modelsMobile.heightWithBaseline}px v2.1=${modelsMobile.height}px delta=${(modelsMobile.heightWithBaseline - modelsMobile.height).toFixed(2)}px` : 'no measurement');
    await H.screenshot(page, ws, 'models-density-430');
    await page.setViewportSize({ width: 630, height: 800 });
    await page.waitForTimeout(400);
    const models630 = await measureCard('model-list', V2_CARD_MOBILE);
    suite.log('T-7 @630 (Layout 1, breakpoint boundary): A-3 still reduces the row below the merge',
      !!models630 && models630.gap === DENSE_CARD_MOBILE.gap && models630.padding === DENSE_CARD_MOBILE.padding &&
        models630.heightWithBaseline > models630.height,
      models630 ? `gap=${models630.gap} padding=${models630.padding} v2=${models630.heightWithBaseline}px v2.1=${models630.height}px delta=${(models630.heightWithBaseline - models630.height).toFixed(2)}px` : 'no measurement');
    await H.screenshot(page, ws, 'models-density-630');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => window.navigate('models'));
    await page.waitForTimeout(400);
    await H.screenshot(page, ws, 'models-density-1440');

    // ═══ UX-PIPELINE-LIST-DENSITY — the measured 480..768 merge band ═══
    // The pipeline card merges one band lower than Models (480, not 631): the chip
    // cluster is the second-line content, so the row must already be wide enough to
    // keep the strip on the chips' line across the 2..6-entry fixtures measured for
    // this task. Heights are taken twice on the same element — as shipped, then
    // with the wrapper given a box again and the strip returned to the shared
    // full-width rule — so "merged" and "unmerged" differ by the merge alone. No
    // absolute px of the fixture anchor is pinned: the font stack is not portable.
    console.log('\n═══ UX-PIPELINE-LIST-DENSITY: 480..768 pipeline merge band ═══');
    const pipeBandProbe = () => {
      window.scrollTo(0, 0);
      const round = n => Math.round(n * 100) / 100;
      const R = el => { const r = el.getBoundingClientRect(); return { left: round(r.left), right: round(r.right), top: round(r.top), bottom: round(r.bottom), w: round(r.width), h: round(r.height) }; };
      const list = document.getElementById('pipeline-list');
      const rows = [...list.querySelectorAll('.model-row')];
      const info = rows.map(row => {
        const main = row.querySelector('.model-row-main');
        const name = row.querySelector('.model-row-name');
        const sub = row.querySelector('.model-row-sub');
        const title = row.querySelector('.model-row-title');
        const strip = row.querySelector('.model-row-actions');
        const mainDisplay = getComputedStyle(main).display;
        const rowRect = row.getBoundingClientRect();
        const boxes = [...strip.querySelectorAll('.icon-btn')].map(b => {
          const r = b.getBoundingClientRect();
          return { left: round(r.left), right: round(r.right), top: round(r.top), bottom: round(r.bottom), w: round(r.width), h: round(r.height) };
        });
        const overlaps = [];
        for (let i = 0; i < boxes.length; i++) {
          for (let j = i + 1; j < boxes.length; j++) {
            const A = boxes[i], B = boxes[j];
            if (A.left < B.right - 1 && B.left < A.right - 1 && A.top < B.bottom - 1 && B.top < A.bottom - 1) overlaps.push(i + 'x' + j);
          }
        }
        const outsideRow = boxes.filter(b => b.left < rowRect.left - 0.5 || b.right > rowRect.right + 0.5 ||
          b.top < rowRect.top - 0.5 || b.bottom > rowRect.bottom + 0.5).length;
        // Cancel any in-flight `transition: all 0.15s` before reading geometry.
        row.style.transition = 'none';
        void row.offsetWidth;
        const height = round(row.getBoundingClientRect().height);
        main.style.display = 'block';
        strip.style.width = '100%';
        strip.style.margin = '0';
        void row.offsetWidth;
        const heightUnmerged = round(row.getBoundingClientRect().height);
        strip.style.width = ''; strip.style.margin = ''; main.style.display = '';
        row.style.transition = '';
        const titleCs = title ? getComputedStyle(title) : null;
        return {
          mainDisplay,
          row: { left: round(rowRect.left), right: round(rowRect.right) },
          name: R(name), sub: R(sub), strip: R(strip), title: title ? R(title) : null,
          titleText: title ? title.textContent.trim() : '',
          titleScrollW: title ? title.scrollWidth : -1, titleClientW: title ? title.clientWidth : -1,
          titleOverflow: titleCs ? titleCs.textOverflow : null, titleWhiteSpace: titleCs ? titleCs.whiteSpace : null,
          subScrollW: sub.scrollWidth, subClientW: sub.clientWidth,
          buttons: boxes.length, boxes, overlaps, outsideRow,
          height, heightUnmerged,
        };
      });
      return { rows: info.length, info, vw: window.innerWidth,
        docScrollW: document.documentElement.scrollWidth,
        merged: info.length > 0 && info.every(r => r.mainDisplay === 'contents') };
    };
    const pband = {};
    for (const w of [375, 430, 479, 480, 630, 768, 769]) {
      await page.setViewportSize({ width: w, height: 900 });
      await page.evaluate(() => window.navigate('pipelines'));
      await page.waitForTimeout(350);
      pband[w] = await page.evaluate(pipeBandProbe);
    }
    const prowOf = w => (pband[w] && pband[w].info) || [];
    const pLong = w => prowOf(w).find(r => r.titleText === LONG_PIPE_NAME) || null;
    const mergedWs = [480, 630, 768];

    suite.log('PLD-3 The pipeline merge is active exactly at 480..768 and off at 375/430/479/769',
      [375, 430, 479, 480, 630, 768, 769].every(w => pband[w].rows === 2 &&
        pband[w].merged === (w >= PIPELINE_MERGE.min && w <= PIPELINE_MERGE.max) &&
        pband[w].docScrollW === pband[w].vw),
      [375, 430, 479, 480, 630, 768, 769].map(w =>
        `${w}:${pband[w].merged ? 'merged' : 'unmerged'}/${pband[w].rows}rows docScrollW=${pband[w].docScrollW}/${pband[w].vw}`).join(' | '));
    suite.log('PLD-3 @480/@630/@768: the name owns line 1 and the chips and the action strip share line 2',
      mergedWs.every(w => prowOf(w).length === 2 && prowOf(w).every(r =>
        r.mainDisplay === 'contents' &&
        r.strip.top >= r.name.bottom - 0.5 &&
        r.strip.top < r.sub.bottom && r.strip.bottom > r.sub.top &&
        r.strip.left >= r.sub.right - 0.5 &&
        r.outsideRow === 0)),
      mergedWs.map(w => `${w}: ` + JSON.stringify(prowOf(w).map(r =>
        `nameB=${r.name.bottom} sub=[${r.sub.left}..${r.sub.right}] strip=[${r.strip.left}..${r.strip.right}]@${r.strip.top}`))).join(' | '));
    suite.log('PLD-3 @480/@630/@768 (merged branch): the merge itself is the reduction on the same element',
      mergedWs.every(w => prowOf(w).length === 2 && prowOf(w).every(r => r.heightUnmerged > r.height + 0.5)),
      mergedWs.map(w => `${w}: merged/unmerged=${JSON.stringify(prowOf(w).map(r => [r.height, r.heightUnmerged]))}`).join(' | '));
    suite.log('PLD-3 @479 vs @480: the same two rows are shorter once the merge engages (measured delta)',
      prowOf(479).length === 2 && prowOf(480).length === 2 &&
        prowOf(479).every((r, i) => prowOf(480)[i].height < r.height - 0.5),
      `h479=${JSON.stringify(prowOf(479).map(r => r.height))} h480=${JSON.stringify(prowOf(480).map(r => r.height))}`);
    suite.log('PLD-4 @375/@430/@479/@480/@630/@768/@769: 44x44 targets, no pairwise overlap, inside the row, no page overflow',
      [375, 430, 479, 480, 630, 768, 769].every(w => {
        const rows = prowOf(w);
        return rows.length === 2 &&
          rows.every(r => r.buttons === 4 && r.boxes.every(b => b.w >= 44 && b.h >= 44) && r.overlaps.length === 0) &&
          rows.every(r => r.outsideRow === 0) && pband[w].docScrollW === pband[w].vw;
      }),
      [375, 430, 479, 480, 630, 768, 769].map(w => `${w}: ` +
        JSON.stringify(prowOf(w).map(r => `${r.buttons}b/${r.overlaps.length}ov/${r.outsideRow}out/${r.boxes.map(b => b.w + 'x' + b.h).join(',')}`))).join(' | '));
    suite.log('PLD-2 The long-name title stays readable at every swept width (ellipsis, inside the name box, never overflowing the row)',
      [375, 430, 479, 480, 630, 768, 769].every(w => {
        const r = pLong(w);
        return !!r && r.titleOverflow === 'ellipsis' && r.titleWhiteSpace === 'nowrap' &&
          r.titleClientW > 0 && r.title.right <= r.name.right + 0.5 && r.title.left >= r.name.left - 0.5 &&
          r.title.right <= r.row.right + 0.5;
      }) && !!pipeLongTitle && !pipeLongTitle.truncated,
      [375, 430, 479, 480, 630, 768, 769].map(w => {
        const r = pLong(w);
        return `${w}: ${r ? `${r.titleClientW}/${r.titleScrollW} inside=${r.title.right <= r.name.right + 0.5}` : 'row absent'}`;
      }).join(' | ') + ` @1440: ${pipeLongTitle ? `${pipeLongTitle.width}/${pipeLongTitle.scrollW} truncated=${pipeLongTitle.truncated}` : 'absent'}`);
    await page.setViewportSize({ width: 630, height: 900 });
    await page.waitForTimeout(300);
    await H.screenshot(page, ws, 'pipelines-density-630');

    // ═══ ADR 023 T-6 — touch-target floor at every swept viewport ═══
    // UX V-2.1 amends the clause: below 631 px the strip must not overlap the
    // .model-row-main box (Layout 1); at 631-768 px that wrapper computes
    // `display: contents` and returns a zero rect, so the substitute is "never
    // overlaps the name box and never leaves the row's box". Pairwise button
    // overlap is asserted in both modes, and the sweep now includes 630/631.
    console.log('\n═══ ADR 023 T-6: Models touch targets at every swept viewport ═══');
    for (const vp of viewports) {
      await page.setViewportSize({ width: vp.w, height: vp.h });
      await page.evaluate(() => window.navigate('models'));
      await page.waitForTimeout(350);
      const strip = await page.evaluate(() => {
        window.scrollTo(0, 0);
        const rows = [...document.querySelectorAll('#model-list .model-row')];
        const vw = window.innerWidth, vh = window.innerHeight;
        const cells = [], pairwise = [], displays = [];
        rows.forEach((row, i) => {
          const mainEl = row.querySelector('.model-row-main');
          const nameEl = row.querySelector('.model-row-name');
          const mainRect = mainEl ? mainEl.getBoundingClientRect() : null;
          const nameRect = nameEl ? nameEl.getBoundingClientRect() : null;
          const rowRect = row.getBoundingClientRect();
          displays.push(mainEl ? getComputedStyle(mainEl).display : null);
          const boxes = [...row.querySelectorAll('.model-row-actions .icon-btn')].map(btn => btn.getBoundingClientRect());
          boxes.forEach(r => {
            cells.push({ row: i, w: Math.round(r.width * 100) / 100, h: Math.round(r.height * 100) / 100,
              inViewport: r.left >= -0.5 && r.top >= -0.5 && r.right <= vw + 0.5 && r.bottom <= vh + 0.5,
              overlapsMain: !!mainRect && mainRect.width > 0 &&
                            r.left < mainRect.right - 1 && mainRect.left < r.right - 1 &&
                            r.top < mainRect.bottom - 1 && mainRect.top < r.bottom - 1,
              overlapsName: !!nameRect && r.left < nameRect.right - 1 && nameRect.left < r.right - 1 &&
                            r.top < nameRect.bottom - 1 && nameRect.top < r.bottom - 1,
              outsideRow: r.left < rowRect.left - 0.5 || r.right > rowRect.right + 0.5 ||
                          r.top < rowRect.top - 0.5 || r.bottom > rowRect.bottom + 0.5 });
          });
          for (let a = 0; a < boxes.length; a++) {
            for (let b = a + 1; b < boxes.length; b++) {
              const A = boxes[a], B = boxes[b];
              if (A.left < B.right - 1 && B.left < A.right - 1 && A.top < B.bottom - 1 && B.top < A.bottom - 1) {
                pairwise.push(i + ':' + a + 'x' + b);
              }
            }
          }
        });
        return { rows: rows.length, cells, pairwise, displays,
          counts: rows.map(r => r.querySelectorAll('.model-row-actions .icon-btn').length) };
      });
      const merged = strip.displays.length > 0 && strip.displays.every(d => d === 'contents');
      const tooSmall = strip.cells.filter(c => c.w < 44 || c.h < 44);
      const offscreen = strip.cells.filter(c => !c.inViewport);
      const clashing = merged ? strip.cells.filter(c => c.overlapsName || c.outsideRow) : strip.cells.filter(c => c.overlapsMain);
      suite.log(`T-6 @${vp.w}: ${strip.cells.length} action targets >=44x44, in-viewport, ${merged ? 'no name-box clash, inside the row (merged)' : 'no .model-row-main overlap'} and no pairwise overlap`,
        strip.rows > 0 && tooSmall.length === 0 && offscreen.length === 0 && clashing.length === 0 && strip.pairwise.length === 0,
        `rows=${strip.rows} buttons=${JSON.stringify(strip.counts)} merged=${merged} displays=${JSON.stringify([...new Set(strip.displays)])} too_small=${JSON.stringify(tooSmall.slice(0, 3))} offscreen=${JSON.stringify(offscreen.slice(0, 3))} overlap=${JSON.stringify(clashing.slice(0, 3))} pairwise=${JSON.stringify(strip.pairwise)}`);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(200);

    // ═══ ADR 023 UX V-2.1 T-14 — breakpoint boundary and merged geometry ═══
    // 630 is the last Layout 1 width, 631 the first merged one (A-4). Heights are
    // measured twice on the same element: as shipped, then with the wrapper given a
    // box again and the strip returned to the shared full-width rule, so "merged"
    // and "unmerged" differ by A-2 alone — same content, fonts and viewport. No
    // absolute px of the fixture anchor is pinned: the font stack is not portable
    // (A-4, disclosed item 2), so every obligation below is structural or relative.
    console.log('\n═══ ADR 023 UX V-2.1 T-14: 630 vs 631/768 merged geometry ═══');

    const bandProbe = () => {
      window.scrollTo(0, 0);
      const round = (n) => Math.round(n * 100) / 100;
      const rect = (el) => { const r = el.getBoundingClientRect(); return { left: round(r.left), right: round(r.right), top: round(r.top), bottom: round(r.bottom), w: round(r.width), h: round(r.height) }; };
      const rows = [...document.querySelectorAll('#model-list .model-row')];
      const info = rows.map((row) => {
        const main = row.querySelector('.model-row-main');
        const name = row.querySelector('.model-row-name');
        const sub = row.querySelector('.model-row-sub');
        const title = row.querySelector('.model-row-title');
        const strip = row.querySelector('.model-row-actions');
        const mainDisplay = getComputedStyle(main).display;
        const rowRect = row.getBoundingClientRect();
        const boxes = [...strip.querySelectorAll('.icon-btn')].map(b => {
          const r = b.getBoundingClientRect();
          return { left: round(r.left), right: round(r.right), top: round(r.top), bottom: round(r.bottom), w: round(r.width), h: round(r.height) };
        });
        const overlaps = [];
        for (let i = 0; i < boxes.length; i++) {
          for (let j = i + 1; j < boxes.length; j++) {
            const A = boxes[i], B = boxes[j];
            if (A.left < B.right - 1 && B.left < A.right - 1 && A.top < B.bottom - 1 && B.top < A.bottom - 1) overlaps.push(i + 'x' + j);
          }
        }
        const outsideRow = boxes.filter(b => b.left < rowRect.left - 0.5 || b.right > rowRect.right + 0.5 ||
          b.top < rowRect.top - 0.5 || b.bottom > rowRect.bottom + 0.5).length;
        // Cancel any in-flight `transition: all 0.15s` before reading geometry.
        row.style.transition = 'none';
        void row.offsetWidth;
        const height = round(row.getBoundingClientRect().height);
        main.style.display = 'block';
        strip.style.width = '100%';
        strip.style.margin = '0';
        void row.offsetWidth;
        const heightUnmerged = round(row.getBoundingClientRect().height);
        strip.style.width = '';
        strip.style.margin = '';
        main.style.display = '';
        row.style.transition = '';
        const nameR = rect(name), subR = rect(sub), stripR = rect(strip);
        return {
          mainDisplay,
          row: { left: round(rowRect.left), right: round(rowRect.right), top: round(rowRect.top), bottom: round(rowRect.bottom) },
          name: nameR, sub: subR, strip: stripR,
          subScrollW: sub.scrollWidth, subClientW: sub.clientWidth,
          titleScrollW: title ? title.scrollWidth : -1, titleClientW: title ? title.clientWidth : -1,
          buttons: boxes.length, boxes, overlaps, outsideRow,
          height, heightUnmerged,
        };
      });
      return { rows: info.length, info, vw: window.innerWidth,
        docScrollW: document.documentElement.scrollWidth,
        merged: info.length > 0 && info.every(r => r.mainDisplay === 'contents') };
    };

    // The transitional strip is sub-frame for the shipped 3000 ms tick, so its
    // four-button geometry (five in a stopped row after ADR 027) is measured on
    // the renderer's own output for that branch: the five-button stopped row's
    // primary button is swapped for the
    // `model-transitional model-progress` ring host (app.js starting/stopping
    // branch), measured, and restored exactly.
    const ringStripProbe = () => {
      const row = [...document.querySelectorAll('#model-list .model-row')]
        .find(r => r.querySelectorAll('.model-row-actions .icon-btn').length === 5);
      if (!row) return null;
      const strip = row.querySelector('.model-row-actions');
      const removed = strip.querySelector('.icon-btn');
      if (!removed) return null;
      const host = document.createElement('span');
      host.className = 'model-transitional model-progress';
      host.setAttribute('aria-hidden', 'true');
      const ring = document.createElement('span');
      ring.className = 'model-progress-ring';
      host.appendChild(ring);
      removed.remove();
      strip.insertBefore(host, strip.firstChild);
      try {
        const rowRect = row.getBoundingClientRect();
        const h = host.getBoundingClientRect();
        const boxes = [...strip.querySelectorAll('.icon-btn')].map(b => b.getBoundingClientRect());
        const overlaps = [];
        for (let i = 0; i < boxes.length; i++) {
          for (let j = i + 1; j < boxes.length; j++) {
            const A = boxes[i], B = boxes[j];
            if (A.left < B.right - 1 && B.left < A.right - 1 && A.top < B.bottom - 1 && B.top < A.bottom - 1) overlaps.push(i + 'x' + j);
          }
        }
        return { buttons: boxes.length,
          targets: boxes.map(b => Math.round(b.width * 100) / 100 + 'x' + Math.round(b.height * 100) / 100),
          host: Math.round(h.width * 100) / 100 + 'x' + Math.round(h.height * 100) / 100,
          overlaps,
          inside: h.left >= rowRect.left - 0.5 && h.right <= rowRect.right + 0.5 &&
                  h.top >= rowRect.top - 0.5 && h.bottom <= rowRect.bottom + 0.5 };
      } finally {
        host.remove();
        strip.insertBefore(removed, strip.firstChild);
      }
    };

    const band = {};
    for (const w of [630, 631, 768]) {
      await page.setViewportSize({ width: w, height: 800 });
      await page.evaluate(() => window.navigate('models'));
      await page.waitForTimeout(400);
      band[w] = await page.evaluate(bandProbe);
    }
    const rowsOf = w => (band[w] && band[w].info) || [];
    const fmt = arr => JSON.stringify(arr);

    suite.log('T-14 @630: the wrapper keeps its box and the strip owns its line below the name',
      band[630].rows > 0 && rowsOf(630).every(r => r.mainDisplay !== 'contents' &&
        r.strip.top >= r.name.bottom - 0.5 && r.strip.w >= (r.row.right - r.row.left) * 0.9) &&
        band[630].docScrollW === band[630].vw,
      `main_display=${fmt(rowsOf(630).map(r => r.mainDisplay))} strip_top=${fmt(rowsOf(630).map(r => r.strip.top))} name_bottom=${fmt(rowsOf(630).map(r => r.name.bottom))} strip_w=${fmt(rowsOf(630).map(r => r.strip.w))} row_w=${fmt(rowsOf(630).map(r => Math.round((r.row.right - r.row.left) * 100) / 100))} docScrollW=${band[630].docScrollW} vw=${band[630].vw}`);
    suite.log('T-14 @631/@768: the wrapper computes display:contents and the strip shares the metadata line, right of it',
      [631, 768].every(w => rowsOf(w).length > 0 && band[w].merged && band[w].docScrollW === band[w].vw &&
        rowsOf(w).every(r => r.strip.top > r.name.bottom + 0.5 &&
          r.strip.top < r.sub.bottom && r.strip.bottom > r.sub.top &&
          r.strip.left >= r.sub.right - 0.5 && r.outsideRow === 0)),
      [631, 768].map(w => `${w}: display=${fmt([...new Set(rowsOf(w).map(r => r.mainDisplay))])} ` +
        `strip_top=${fmt(rowsOf(w).map(r => r.strip.top))} name_bottom=${fmt(rowsOf(w).map(r => r.name.bottom))} ` +
        `sub=[${fmt(rowsOf(w).map(r => r.sub.left))}..${fmt(rowsOf(w).map(r => r.sub.right))}] ` +
        `strip_left=${fmt(rowsOf(w).map(r => r.strip.left))} outside=${fmt(rowsOf(w).map(r => r.outsideRow))} docScrollW=${band[w].docScrollW}/${band[w].vw}`).join(' | '));
    suite.log('T-14 @631 vs @630: the same row is meaningfully shorter once merged (measured delta, >= 8px)',
      rowsOf(630).length > 0 && rowsOf(630).length === rowsOf(631).length &&
        rowsOf(630).every((r, i) => rowsOf(631)[i].height < r.height - 8),
      `h630=${fmt(rowsOf(630).map(r => r.height))} h631=${fmt(rowsOf(631).map(r => r.height))} ` +
        `delta=${fmt(rowsOf(630).map((r, i) => Math.round((r.height - rowsOf(631)[i].height) * 100) / 100))}`);
    suite.log('T-7 @631/@768 (merged branch): the merge itself is the reduction on the same element',
      [631, 768].every(w => rowsOf(w).every(r => r.heightUnmerged > r.height + 0.5)),
      [631, 768].map(w => `${w}: merged/unmerged=${fmt(rowsOf(w).map(r => [r.height, r.heightUnmerged]))}`).join(' | '));
    suite.log('T-14 The maintained fixture metadata is untruncated at every merged width',
      [631, 768].every(w => rowsOf(w).every(r => r.subClientW > 0 && r.subScrollW <= r.subClientW + 1)),
      [631, 768].map(w => `${w}: scroll/client=${fmt(rowsOf(w).map(r => [r.subScrollW, r.subClientW]))} title=${fmt(rowsOf(w).map(r => [r.titleScrollW, r.titleClientW]))}`).join(' | '));
    suite.log('T-14 @630/@631/@768: 44x44 targets, zero pairwise overlap and zero row escape on the six- and five-button rows (ADR 027 copy)',
      [630, 631, 768].every(w => rowsOf(w).length >= 2 &&
        rowsOf(w).some(r => r.buttons === 6) && rowsOf(w).some(r => r.buttons === 5) &&
        rowsOf(w).every(r => r.boxes.every(b => b.w >= 44 && b.h >= 44) && r.overlaps.length === 0 && r.outsideRow === 0)),
      [630, 631, 768].map(w => `${w}: ` + fmt(rowsOf(w).map(r => `${r.buttons}b/${r.overlaps.length}ov/${r.outsideRow}out`))).join(' | '));

    const ringBand = {};
    for (const w of [630, 631, 768]) {
      await page.setViewportSize({ width: w, height: 800 });
      await page.waitForTimeout(250);
      ringBand[w] = await page.evaluate(ringStripProbe);
    }
    suite.log('T-14 @630/@631/@768: the four-button transitional strip keeps 44x44 targets, no overlap, inside the row (ADR 027 copy)',
      [630, 631, 768].every(w => !!ringBand[w] && ringBand[w].buttons === 4 &&
        ringBand[w].overlaps.length === 0 && ringBand[w].inside),
      [630, 631, 768].map(w => `${w}: ${JSON.stringify(ringBand[w])}`).join(' | '));

    const docWidths = [];
    for (const w of [375, 430, 600, 630, 631, 632, 768, 769]) {
      await page.setViewportSize({ width: w, height: 800 });
      await page.waitForTimeout(180);
      const read = await page.evaluate(() => {
        const main = document.querySelector('#model-list .model-row-main');
        return { doc: document.documentElement.scrollWidth, inner: window.innerWidth,
          rows: document.querySelectorAll('#model-list .model-row').length,
          merged: !!main && getComputedStyle(main).display === 'contents' };
      });
      docWidths.push({ w, ...read });
    }
    suite.log('T-14 No page-level horizontal overflow at 375/430/600/630/631/632/768/769',
      docWidths.every(d => d.doc === d.inner), JSON.stringify(docWidths.map(d => ({ w: d.w, doc: d.doc, inner: d.inner }))));
    // The gate's full width list, both sides of each boundary: the merge must be
    // on for 631..768 and off outside it, including the one-pixel neighbours.
    suite.log('T-14 The merge is active exactly at 631/632/768 and off at 375/430/600/630/769',
      docWidths.every(d => d.rows > 0 && d.merged === (d.w >= 631 && d.w <= 768)),
      JSON.stringify(docWidths.map(d => `${d.w}:${d.merged ? 'merged' : 'unmerged'}`)));

    // T-14 structural scan of the served stylesheet: `display: contents` is a
    // closed set of two declarations, one per list, each inside its own media
    // query and after its own <=768 density step — the source-order dependency
    // D-5 records, doubled by UX-PIPELINE-LIST-DENSITY.
    const mergeDecl = await page.evaluate(() => {
      const hits = [];
      let order = 0, contentsTotal = 0, contentsSelectors = [], densityOrder = {};
      const walk = (rules, media) => {
        for (const r of rules) {
          if (r.media) { walk(r.cssRules, r.conditionText || r.media.mediaText); continue; }
          order++;
          if (r.style && r.style.display === 'contents') {
            contentsTotal++;
            contentsSelectors.push(r.selectorText);
            hits.push({ selector: r.selectorText, media, order });
          }
          if (r.selectorText && r.style && r.style.paddingTop === '2px' && r.style.paddingLeft === '12px' &&
              /^#(model|pipeline)-list \.model-row$/.test(r.selectorText)) {
            densityOrder[r.selectorText] = order;
          }
        }
      };
      for (const sheet of document.styleSheets) {
        try { walk(sheet.cssRules, null); } catch (e) { /* cross-origin sheet: none are loaded */ }
      }
      return { hits, contentsTotal, contentsSelectors, densityOrder };
    });
    const normMedia = s => (s || '').replace(/\s+/g, ' ').trim();
    const MERGE_DECLS = [
      { selector: '#model-list .model-row-main', media: '(min-width: 631px) and (max-width: 768px)', density: '#model-list .model-row' },
      { selector: '#pipeline-list .model-row-main', media: '(min-width: 480px) and (max-width: 768px)', density: '#pipeline-list .model-row' },
    ];
    const mergeHitFor = sel => mergeDecl.hits.find(h => h.selector === sel) || null;
    suite.log('T-14 Stylesheet: display:contents is a closed set of two declarations, one per list',
      mergeDecl.contentsTotal === MERGE_DECLS.length &&
        [...mergeDecl.contentsSelectors].sort().join('|') === MERGE_DECLS.map(d => d.selector).sort().join('|'),
      `display_contents=${mergeDecl.contentsTotal} selectors=${JSON.stringify(mergeDecl.contentsSelectors)}`);
    suite.log('T-14 Stylesheet: each merge declaration lives in its own documented media query',
      MERGE_DECLS.every(d => !!mergeHitFor(d.selector) && normMedia(mergeHitFor(d.selector).media) === normMedia(d.media)),
      MERGE_DECLS.map(d => `${d.selector}: ${JSON.stringify(mergeHitFor(d.selector) && mergeHitFor(d.selector).media)}`).join(' | '));
    suite.log('T-14 Stylesheet: each merge block follows its own <=768px density block in source order',
      MERGE_DECLS.every(d => !!mergeHitFor(d.selector) && mergeDecl.densityOrder[d.density] > 0 &&
        mergeHitFor(d.selector).order > mergeDecl.densityOrder[d.density]),
      MERGE_DECLS.map(d => `${d.selector}: density_order=${mergeDecl.densityOrder[d.density]} merge_order=${mergeHitFor(d.selector) && mergeHitFor(d.selector).order}`).join(' | '));

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(200);
    // The ring is only emitted while a model is transitioning, and that interval
    // is sub-frame for the shipped 3000 ms tick, so the ring is asserted on an
    // element built with the renderer's own classes (`app.js:558-559`) appended
    // into a real Models row, with a non-reduced-motion negative control proving
    // the probe is sensitive to the media query. No production timing, seam or
    // state is fabricated.
    const ringProbe = (p) => p.evaluate(() => {
      window.scrollTo(0, 0);
      const row = document.querySelector('#model-list .model-row');
      if (!row) return null;
      const strip = row.querySelector('.model-row-actions');
      const host = document.createElement('span');
      host.className = 'model-transitional model-progress';
      host.setAttribute('aria-hidden', 'true');
      const ring = document.createElement('span');
      ring.className = 'model-progress-ring';
      host.appendChild(ring);
      strip.appendChild(host);
      let out;
      try {
        const rr = ring.getBoundingClientRect();
        const sr = strip.getBoundingClientRect();
        const br = row.getBoundingClientRect();
        out = {
          rowTransitionDuration: getComputedStyle(row).transitionDuration,
          rowTransitionProperty: getComputedStyle(row).transitionProperty,
          ringAnimationName: getComputedStyle(ring).animationName,
          ringW: Math.round(rr.width * 100) / 100, ringH: Math.round(rr.height * 100) / 100,
          ringInStrip: rr.left >= sr.left - 0.5 && rr.right <= sr.right + 0.5 &&
            rr.top >= sr.top - 0.5 && rr.bottom <= sr.bottom + 0.5,
          ringInRow: rr.left >= br.left - 0.5 && rr.right <= br.right + 0.5 &&
            rr.top >= br.top - 0.5 && rr.bottom <= br.bottom + 0.5,
          rowH: Math.round(br.height * 100) / 100,
        };
      } finally {
        strip.removeChild(host);
      }
      return out;
    });
    const rmContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
    const rmPage = await rmContext.newPage();
    suite.watchPage(rmPage);
    await rmPage.goto(BASE, { waitUntil: 'networkidle' });
    await rmPage.waitForTimeout(600);
    await rmPage.evaluate(() => window.navigate('models'));
    await rmPage.waitForTimeout(400);
    const reduced = await ringProbe(rmPage);
    const normal = await ringProbe(page);
    suite.log('T-10/D-8 Reduced motion: Models row transition suppressed (0s)',
      !!reduced && reduced.rowTransitionDuration === '0s',
      reduced ? `duration=${reduced.rowTransitionDuration} property=${reduced.rowTransitionProperty}` : 'model row absent');
    suite.log('T-10/D-8 Reduced motion: transition ring animation suppressed (animation-name none)',
      !!reduced && reduced.ringAnimationName === 'none', reduced ? `animation=${reduced.ringAnimationName}` : 'no probe');
    suite.log('T-10 Negative control: the same probe is sensitive without reduced motion',
      !!normal && normal.rowTransitionDuration !== '0s' && normal.ringAnimationName !== 'none',
      normal ? `duration=${normal.rowTransitionDuration} animation=${normal.ringAnimationName}` : 'no probe');
    // AC-7 after D-5: the ring is an ADR 022 marker living in the strip whose row
    // this delta made denser, so its box is measured, not assumed — non-zero and
    // inside both the action strip and the compacted row at 1440.
    suite.log('AC-7/D-5 The ring keeps a non-zero box inside the strip and inside the denser row (1440)',
      !!reduced && reduced.ringW > 0 && reduced.ringH > 0 && reduced.ringInStrip && reduced.ringInRow,
      reduced ? `ring=${reduced.ringW}x${reduced.ringH} in_strip=${reduced.ringInStrip} in_row=${reduced.ringInRow} row_h=${reduced.rowH}` : 'no probe');
    await rmContext.close();

    // ── FIX-25 (I-5A round 5, Owner 2026-12-10): responsive sidebar collapse ──
    // RED proven on the pre-fix build at 930x560 (E:/tmp/i5a-round5/
    // fix25-red-probe.json): in the 769-1024 px band the toggle flipped
    // aria-expanded / arrow / tooltip while the 200 px column and the section
    // labels stayed — the collapsed CSS was gated at min-width 1025 px. The
    // existing 195 legs never clicked the toggle in that band (the editor
    // suite's collapse legs run at 1600x900, where the gate was live), which
    // is why the regression was not caught.
    const f25Measure = (pg) => pg.evaluate(() => {
      const sb = document.querySelector('.sidebar');
      const mc = document.querySelector('.main-content');
      const btn = document.getElementById('nav-collapse-btn');
      const label = document.querySelector('.sidebar-nav .nav-item span');
      const lr = label ? label.getBoundingClientRect() : null;
      const active = document.querySelector('.sidebar-nav .nav-item.is-active');
      return {
        sbW: Math.round(sb.getBoundingClientRect().width),
        mainLeft: Math.round(mc.getBoundingClientRect().left),
        labelVisible: !!(lr && lr.width > 0 && getComputedStyle(label).display !== 'none'),
        toggleVisible: !!(btn && btn.getBoundingClientRect().width > 0),
        aria: btn ? btn.getAttribute('aria-expanded') : null,
        arrow: btn ? btn.innerHTML : null,
        collapsed: document.body.classList.contains('nav-collapsed'),
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        active: active ? active.textContent.trim() : null,
        theme: document.documentElement.getAttribute('data-theme'),
        lang: window.uiLang || document.documentElement.lang,
        marker: !!window.__f25Marker,
      };
    });
    const f25Tip = (pg) => pg.evaluate(() => {
      const b = document.getElementById('nav-collapse-btn');
      if (!b || b.getBoundingClientRect().width === 0) return null;
      b.focus();
      const t = document.getElementById('goaltip');
      const txt = t && t.classList.contains('visible') ? t.textContent.trim() : null;
      if (document.activeElement) document.activeElement.blur();
      return txt;
    });
    const f25Reset = async (pg, w, lang, theme) => {
      await pg.setViewportSize({ width: w, height: 560 });
      await pg.evaluate(() => localStorage.setItem('goal_nav_collapsed', '0'));
      if (lang || theme) {
        await pg.evaluate((a) => {
          if (a.lang) window.setLanguage(a.lang);
          if (a.theme) window.setTheme(a.theme);
        }, { lang, theme });
      }
      await pg.reload({ waitUntil: 'networkidle' });
      await pg.waitForTimeout(350);
    };
    const F25_W = [1920, 1440, 1280, 1025, 1024, 960, 930, 900, 800, 769];
    for (const w of F25_W) {
      await f25Reset(page, w);
      const before = await f25Measure(page);
      const tipBefore = await f25Tip(page);
      await page.locator('#nav-collapse-btn').click();
      await page.waitForTimeout(300);
      const after = await f25Measure(page);
      const tipAfter = await f25Tip(page);
      await page.locator('#nav-collapse-btn').click();
      await page.waitForTimeout(300);
      const back = await f25Measure(page);
      const okW = before.toggleVisible && before.labelVisible && before.aria === 'true' &&
        after.sbW === 56 && after.labelVisible === false && after.mainLeft === 56 &&
        after.aria === 'false' && after.overflow <= 0 && before.overflow <= 0 &&
        after.arrow !== before.arrow && !!tipBefore && !!tipAfter && tipBefore !== tipAfter &&
        back.sbW === before.sbW && back.labelVisible === true && back.aria === 'true';
      suite.log(`FIX-25 @${w}px: the manual collapse works in the normal sidebar mode (56 px rail, labels hidden, workspace expands, arrow/tooltip/aria agree, toggles back)`,
        okW, JSON.stringify({ before, after, back, tipBefore, tipAfter }));
    }
    // The mobile drawer keeps its own contract and never inherits a saved
    // desktop collapse: the toggle is hidden and the labels stay visible.
    const f25Drawer = [];
    for (const w of [768, 640, 375]) {
      await f25Reset(page, w);
      await page.evaluate(() => localStorage.setItem('goal_nav_collapsed', '1'));
      await page.reload({ waitUntil: 'networkidle' });
      await page.waitForTimeout(350);
      const g = await f25Measure(page);
      f25Drawer.push({ w, toggleHidden: !g.toggleVisible, labelsVisible: g.labelVisible, mainLeft: g.mainLeft });
    }
    suite.log('FIX-25 drawer band: at <=768 px the collapse toggle is hidden and a saved desktop collapse never hides the drawer labels',
      f25Drawer.every((d) => d.toggleHidden && d.labelsVisible && d.mainLeft === 0),
      JSON.stringify(f25Drawer));
    // Resizing without a reload keeps the visual state and the saved preference
    // in agreement across the breakpoints, including the round trip through the
    // drawer band back into the normal sidebar mode.
    await f25Reset(page, 1280);
    await page.locator('#nav-collapse-btn').click();
    await page.waitForTimeout(250);
    await page.setViewportSize({ width: 930, height: 560 });
    await page.waitForTimeout(250);
    const f25At930 = await f25Measure(page);
    await page.setViewportSize({ width: 768, height: 560 });
    await page.waitForTimeout(250);
    const f25At768 = await f25Measure(page);
    await page.setViewportSize({ width: 930, height: 560 });
    await page.waitForTimeout(250);
    const f25Back930 = await f25Measure(page);
    suite.log('FIX-25 resize without reload: collapse survives 1280->930, the drawer band keeps its contract, and returning restores the 56 px rail',
      f25At930.sbW === 56 && f25At930.labelVisible === false &&
      f25At768.toggleVisible === false && f25At768.labelVisible === true &&
      f25Back930.sbW === 56 && f25Back930.labelVisible === false,
      JSON.stringify({ f25At930, f25At768, f25Back930 }));
    // The preference survives F5 in the normal sidebar mode.
    await f25Reset(page, 930);
    await page.locator('#nav-collapse-btn').click();
    await page.waitForTimeout(250);
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForTimeout(350);
    const f25F5 = await f25Measure(page);
    await page.locator('#nav-collapse-btn').click();
    await page.waitForTimeout(250);
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForTimeout(350);
    const f25F5b = await f25Measure(page);
    suite.log('FIX-25 F5: the collapsed preference (and its expansion) survives a reload at 930 px',
      f25F5.sbW === 56 && f25F5.collapsed === true && f25F5b.sbW !== 56 && f25F5b.collapsed === false,
      JSON.stringify({ f25F5, f25F5b }));
    // RU/EN and Light/Dark at the Owner's width.
    for (const combo of [['ru', 'dark'], ['en', 'light']]) {
      await f25Reset(page, 930, combo[0], combo[1]);
      await page.evaluate(() => { window.__f25Marker = true; });
      const pre = await f25Measure(page);
      const tipPre = await f25Tip(page);
      await page.locator('#nav-collapse-btn').click();
      await page.waitForTimeout(300);
      const post = await f25Measure(page);
      const tipPost = await f25Tip(page);
      const want = combo[0] === 'ru' ? 'Развернуть меню' : 'Expand sidebar';
      const okC = post.sbW === 56 && post.aria === 'false' && tipPost === want &&
        post.marker === true && post.active === pre.active && post.theme === pre.theme;
      suite.log(`FIX-25 ${combo[0]}/${combo[1]} @930px: collapse geometry, localized tooltip and preserved view/theme/marker (no reload)`,
        okC, JSON.stringify({ pre, post, tipPre, tipPost }));
    }
    await page.setViewportSize({ width: 1920, height: 1080 });

    suite.log('no console errors', suite.consoleErrors.length === 0, suite.consoleErrors.slice(0, 3).join(' | '));
    suite.log('no server 5xx errors', suite.serverErrors.length === 0, JSON.stringify(suite.serverErrors.slice(0, 3)));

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
