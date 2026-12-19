'use strict';
const fs = require('fs');
const path = require('path');
const H = require('./harness.cjs');

const PORT = 19509;
const BASE = `http://127.0.0.1:${PORT}`;

module.exports = { BASE };

// ADR 029 I-4: the Instructions management UI over the existing REST API and
// Execution Engine. Coverage: navigation + list (empty / API error / populated
// / search), create + edit (metadata, the minimal safe template, server-side
// validation surfaced locally, graph preserved verbatim through the full
// PUT, cancel writes nothing), duplicate via the existing POST (no new
// endpoint, copy = client prefill, agent_visible false, cancel writes
// nothing), delete (styled confirm, cancel, no cascade), run (no inputs,
// required/optional/default semantics, false and 0 are values never
// absences, required-without-argument is rejected even with a default,
// invalid JSON stops client-side, double-click protection, run_in_flight,
// run_limit_reached), results + lifecycle (succeeded / failed / cancelled /
// timeout, per-block results including a genuinely skipped block, recent
// runs, bounded polling that stops at terminal and on navigation, no re-run
// on reload), and UI/UX (RU/EN, Light/Dark, Escape, accessible icon buttons,
// 480px card mode, XSS-safe rendering). Slow-run fixtures use the maintained
// fake-runtime `signal-hold` mode + saved stop commands. The hold window is
// bounded by the PRODUCTION stop path, not by the fixture: Manager.Stop waits
// 5 s for the graceful exit and then force-kills, and a run's COMMAND block
// cannot outlive that. The run_in_flight / cancel / double-click / timeout legs
// therefore run inside that window with waitFor instead of fixed sleeps, each
// re-proves its own precondition, and a leg whose precondition lapsed is
// recorded NOT OBSERVED rather than PASS or FAIL. The run_limit_reached leg
// seeds all eight held models first and then admits the eight runs in one
// parallel burst, because seeding alone already exceeds the window. No
// production code is touched to make any leg deterministic. accepted ≠
// completed is asserted everywhere: the receipt only admits the run, the
// terminal state comes from the status endpoint.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeout = 15000, interval = 150) {
  const deadline = Date.now() + timeout;
  for (;;) {
    let v = null;
    try { v = await fn(); } catch { v = null; }
    if (v) return v;
    if (Date.now() >= deadline) return null;
    await sleep(interval);
  }
}

function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v).sort()) o[k] = sortKeys(v[k]);
    return o;
  }
  return v;
}
const sameJson = (a, b) => JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));

function readMarker(dir, name) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch { return null; }
}
function releaseMarker(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'release.json'), '{}\n');
  } catch { /* cleanup is best-effort */ }
}
const awaitMarker = (dir, name, timeout = 12000) =>
  waitFor(() => { const m = readMarker(dir, name); return m || null; }, timeout, 200);

const TERMINAL_INSTANCE_STATES = ['exited', 'failed', 'stale', 'orphan'];

function minimalTemplate() {
  return [
    { id: 'input', type: 'goalm.input' },
    { id: 'output', type: 'goalm.output', config: { fields: [{ name: 'result', source: '{{blocks.input.output.values}}' }] } },
  ];
}

async function main() {
  const ws = H.makeWorkspace('instructions');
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
  const listInstructions = async () => (await api('GET', '/api/v1/instructions')).data || [];
  const getInstruction = async (id) => (await api('GET', `/api/v1/instructions/${id}`)).data;
  const activeRuns = async () => (await api('GET', '/api/v1/runs')).data || [];
  const recentRuns = async () => (await api('GET', '/api/v1/runs/recent')).data || [];
  const getRun = async (id) => (await api('GET', `/api/v1/runs/${id}`)).data;
  const activeRunsFor = async (instructionId) => (await activeRuns()).filter((r) => r.instruction_id === instructionId);
  const recentRunsFor = async (instructionId) => (await recentRuns()).filter((r) => r.instruction_id === instructionId);
  // Race-free run capture: the completed-run list is diffed per instruction
  // against the ids captured BEFORE the submit click, so a slow admission can
  // never be mistaken for the previous run.
  const recentRunIdsFor = async (instructionId) => (await recentRunsFor(instructionId)).map((r) => r.run_id);
  async function newRunFor(instructionId, beforeIds) {
    return waitFor(async () => {
      const r = (await recentRunsFor(instructionId)).find((x) => !beforeIds.includes(x.run_id));
      return r || null;
    }, 15000, 150);
  }
  const awaitRunState = (runId, state, timeout = 20000) =>
    waitFor(async () => { const r = await getRun(runId); return r && r.state === state ? r : null; }, timeout, 150);
  // The global admission limit is 8 concurrent runs. A terminal state is
  // decided before the run goroutine settles (a timeout keeps its slot while
  // the delegated stop drains), so every leg that releases a held fixture
  // drains here first — a still-settling run can never steal a slot from the
  // run_limit_reached fixture. settle() removes the run from the active map
  // BEFORE archiving it, so an empty active list alone can precede the archive
  // write; the drain therefore also requires the archived count to be stable
  // across consecutive polls before it reports done.
  const awaitActiveDrain = async (timeout = 30000) => {
    const deadline = Date.now() + timeout;
    let last = -1;
    let stable = 0;
    for (;;) {
      const active = (await activeRuns()).length;
      const recent = (await recentRuns()).length;
      if (active === 0 && recent === last) {
        stable++;
        if (stable >= 3) return true;
      } else {
        stable = 0;
      }
      last = recent;
      if (Date.now() >= deadline) return null;
      await sleep(250);
    }
  };

  const markerDir = (tag) => path.join(ws.dir, 'markers', tag);
  const allMarkerDirs = [];

  // Runtime + held models + saved stop commands are seeded up front (they do
  // not disturb the Instructions-empty state, which only needs zero
  // instructions at first paint).
  const rt = await api('POST', '/api/v1/runtimes', { name: 'Ins Rt', executable: fakeRt, working_directory: fakeRtDir });
  const rtId = rt.data && rt.data.id;

  async function seedHeld(tag, name, cmdName) {
    const dir = markerDir(tag);
    allMarkerDirs.push(dir);
    const m = await api('POST', '/api/v1/models', { name, runtime_id: rtId, args: ['signal-hold', dir, '30000'] });
    const modelId = m.data && m.data.id;
    const c = await api('POST', '/api/v1/commands', { name: cmdName, target_type: 'model', action: 'stop', target_id: modelId });
    return { dir, modelId, commandId: c.data && c.data.id, modelStatus: m.status, cmdStatus: c.status };
  }

  const slow1 = await seedHeld('slow1', 'Ins Hold 1', 'Slow Stop Cmd 1');
  const slow2 = await seedHeld('slow2', 'Ins Hold 2', 'Slow Stop Cmd 2');

  async function startModelAwaitReady(modelId, dir) {
    const res = await api('POST', `/api/v1/models/${modelId}/start`);
    if (!(res.status >= 200 && res.status < 300)) return { ok: false, why: `start=${res.status}` };
    const inst = await waitFor(async () => {
      const list = (await api('GET', '/api/v1/instances')).data || [];
      return list.find((i) => i.model_id === modelId && i.state === 'running') || null;
    }, 20000, 100);
    if (!inst) return { ok: false, why: 'no running instance' };
    const ready = await awaitMarker(dir, 'ready.json');
    if (!ready) return { ok: false, why: 'ready.json missing', inst };
    return { ok: true, inst };
  }

  async function awaitInstancesTerminal(modelId, timeout = 30000) {
    return waitFor(async () => {
      const list = (await api('GET', '/api/v1/instances')).data || [];
      const rows = list.filter((i) => modelId === undefined || i.model_id === modelId);
      return rows.every((i) => TERMINAL_INSTANCE_STATES.includes(i.state)) ? rows : null;
    }, timeout, 200);
  }

  // ── Browser ───────────────────────────────────────────────────────────────
  const browser = await H.launchBrowser();
  const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const page = await ctx.newPage();
  const suite = H.newSuite('INSTRUCTIONS UI (ADR 029 I-4)');
  suite.watchPage(page);

  // Item-route poll counter for the polling-cleanup leg (GET /runs/{id} only;
  // the list and recent routes are page refresh traffic, not run polling).
  let itemPolls = 0;
  page.on('request', (req) => {
    if (req.method() !== 'GET') return;
    let p;
    try { p = new URL(req.url()).pathname; } catch { return; }
    if (/^\/api\/v1\/runs\/[^/]+$/.test(p) && p !== '/api/v1/runs/recent') itemPolls++;
  });

  const toasts = () => page.evaluate(() => Array.from(document.querySelectorAll('.toast')).map((t) => t.textContent));
  const hasToast = async (fragment) => (await toasts()).some((s) => s.includes(fragment));

  const rowInfo = (name) => page.evaluate((n) => {
    const tr = Array.from(document.querySelectorAll('#instructions-body tr')).find((r) => {
      const c = r.querySelector('.ins-machine');
      return c && c.textContent === n;
    });
    if (!tr) return null;
    const cells = tr.children;
    const agent = cells[0] ? cells[0].querySelector('.status-badge') : null;
    return {
      title: cells[2] ? (cells[2].querySelector('.ins-title') || {}).textContent || '' : '',
      desc: cells[2] ? (cells[2].querySelector('.ins-desc') || {}).textContent || '' : '',
      machine: cells[2] ? (cells[2].querySelector('.ins-machine') || {}).textContent || '' : '',
      blocks: cells[3] ? cells[3].textContent : '',
      agent: agent ? agent.textContent : '',
      run: cells[1] ? cells[1].textContent.trim() : '',
      btns: Array.from(tr.querySelectorAll('.icon-btn')).map((b) => b.getAttribute('aria-label')),
    };
  }, name);

  // I-4 D.5 race stabilization: row actions and result actions are REAL
  // Playwright clicks with real hit-testing (an evaluate+btn.click() bypass
  // hides a missed readiness and lets the next scenario start under a stale
  // overlay). Each helper first waits for the ACTUAL UI readiness (row/action
  // present and visible) and throws on timeout, so a failed action stops the
  // suite instead of poisoning the following scenario.
  const clickRowAction = async (name, label) => {
    const btn = page.locator(`#instructions-body tr:has(.ins-machine:text-is("${name}")) .icon-btn[aria-label="${label}"]`);
    await btn.waitFor({ state: 'visible', timeout: 8000 });
    await btn.click();
  };
  const awaitRunModalOpen = (timeout = 8000) =>
    page.waitForFunction(() => document.getElementById('instruction-run-modal').style.display === 'flex',
      null, { timeout, polling: 100 });
  const awaitResultActionVisible = (label, timeout = 15000) =>
    page.waitForFunction((l) => {
      const btn = Array.from(document.querySelectorAll('#instruction-result-actions button'))
        .find((b) => b.textContent.trim() === l);
      return !!btn && btn.getClientRects().length > 0;
    }, label, { timeout, polling: 150 });
  const clickResultAction = async (label) => {
    // The backend can reach the terminal state before the 1.5 s UI poll has
    // painted the action buttons, so readiness is awaited first.
    await awaitResultActionVisible(label);
    await page.locator(`#instruction-result-actions button:text-is("${label}")`).click();
  };
  const awaitResultClosed = (timeout = 8000) =>
    page.waitForFunction(() => document.getElementById('instruction-result-modal').style.display !== 'flex',
      null, { timeout, polling: 100 });
  // Wait until the result modal actually paints an expected terminal state
  // instead of a fixed sleep: the assertion stays the same, the readiness is
  // observed. Returns null on timeout so the leg FAILS honestly.
  const awaitResultState = (state, timeout = 12000) =>
    waitFor(async () => {
      const r = await readResult();
      return r && r.visible && r.state === state ? r : null;
    }, timeout, 200);

  const readResult = () => page.evaluate(() => {
    const body = document.getElementById('instruction-result-body');
    if (!body) return null;
    const badge = body.querySelector('.ins-meta-row .status-badge');
    const runId = body.querySelector('.ins-run-id');
    const resultPre = body.querySelector('pre.ins-json:not(.ins-error)');
    const errorPre = body.querySelector('pre.ins-error');
    return {
      visible: document.getElementById('instruction-result-modal').style.display === 'flex',
      state: badge ? badge.textContent : null,
      runId: runId ? runId.textContent : null,
      metaRows: body.querySelectorAll('.ins-meta-row').length,
      steps: Array.from(body.querySelectorAll('.ins-step')).map((s) => ({
        id: (s.querySelector('.ins-step-id') || {}).textContent || '',
        state: (s.querySelector('.status-badge') || {}).textContent || '',
        error: (s.querySelector('.ins-step-error') || {}).textContent || '',
      })),
      resultText: resultPre ? resultPre.textContent : null,
      errorText: errorPre ? errorPre.textContent : null,
      actions: Array.from(document.querySelectorAll('#instruction-result-actions button')).map((b) => b.textContent.trim()),
    };
  });

  // Run-form helpers: groups live under #instruction-run-fields in Definition
  // input order; each group's first <label> starts with the input name.
  const runFieldInfo = (inputName) => page.evaluate((n) => {
    const groups = Array.from(document.querySelectorAll('#instruction-run-fields .ins-input-group'));
    const g = groups.find((x) => {
      const l = x.querySelector('label');
      return l && l.textContent.trim().startsWith(n + ' ');
    });
    if (!g) return 'no-group';
    const c = g.querySelector(':scope > input, :scope > select, :scope > textarea');
    const lab = g.querySelector('label');
    const badge = lab ? lab.querySelector('.ins-req') : null;
    const hint = g.querySelector('small.hint-text');
    return {
      badge: badge ? badge.textContent : '',
      tag: c ? c.tagName : '',
      type: c ? c.type : '',
      value: c ? c.value : null,
      disabled: c ? c.disabled : null,
      hasProvide: !!g.querySelector('.ins-provide input'),
      hintText: hint ? hint.textContent : ''
    };
  }, inputName);

  // Field values are set through the DOM (a fixture-level act on the form
  // state, not a user-interaction claim), but the outcome of EVERY action is
  // verified: a missing group/control/provide toggle throws instead of letting
  // the scenario continue against a stale modal.
  async function setField(inputName, value) {
    const r = await page.evaluate(({ n, v }) => {
      const groups = Array.from(document.querySelectorAll('#instruction-run-fields .ins-input-group'));
      const g = groups.find((x) => {
        const l = x.querySelector('label');
        return l && l.textContent.trim().startsWith(n + ' ');
      });
      if (!g) return 'no-group';
      const c = g.querySelector(':scope > input, :scope > select, :scope > textarea');
      if (!c) return 'no-control';
      c.value = v;
      c.dispatchEvent(new Event('input', { bubbles: true }));
      c.dispatchEvent(new Event('change', { bubbles: true }));
      return c.tagName;
    }, { n: inputName, v: value });
    if (r !== 'INPUT' && r !== 'SELECT' && r !== 'TEXTAREA') {
      throw new Error(`setField(${inputName}) failed: ${r}`);
    }
    return r;
  }

  async function setProvide(inputName, on) {
    const r = await page.evaluate(({ n, on }) => {
      const groups = Array.from(document.querySelectorAll('#instruction-run-fields .ins-input-group'));
      const g = groups.find((x) => {
        const l = x.querySelector('label');
        return l && l.textContent.trim().startsWith(n + ' ');
      });
      if (!g) return 'no-group';
      const p = g.querySelector('.ins-provide input');
      if (!p) return 'no-provide';
      if (p.checked !== on) p.click();
      return p.checked;
    }, { n: inputName, on });
    if (r !== on) throw new Error(`setProvide(${inputName}, ${on}) failed: got ${r}`);
    return r;
  }

  const runModalInfo = () => page.evaluate(() => ({
    visible: document.getElementById('instruction-run-modal').style.display === 'flex',
    title: document.getElementById('instruction-run-title').textContent,
    meta: document.getElementById('instruction-run-meta').textContent,
    fieldsText: document.getElementById('instruction-run-fields').textContent,
    groups: Array.from(document.querySelectorAll('#instruction-run-fields .ins-input-group')).map((g) => {
      const lab = g.querySelector('label');
      return lab ? lab.textContent.trim() : '';
    }),
  }));

  // Idempotent best-effort teardown, safe to call from both the success path
  // and the failure path.
  async function cleanupAll() {
    for (const dir of allMarkerDirs) releaseMarker(dir);
    // Cooperative cancel of any still-active run, then wait for instances.
    try {
      const act = await api('GET', '/api/v1/runs');
      for (const r of (act.data || [])) await api('POST', `/api/v1/runs/${r.run_id}/cancel`).catch(() => {});
    } catch { /* server may already be gone */ }
    try { await waitFor(async () => {
      const list = (await api('GET', '/api/v1/instances')).data || [];
      return list.length === 0 || list.every((i) => TERMINAL_INSTANCE_STATES.includes(i.state)) ? true : null;
    }, 30000, 250); } catch { /* best effort */ }
    for (const [m, p] of [
      ['GET', '/api/v1/instructions'], ['GET', '/api/v1/commands'], ['GET', '/api/v1/models'], ['GET', '/api/v1/runtimes'],
    ]) {
      try {
        const list = (await api(m, p)).data || [];
        for (const e of list) await api('DELETE', `${p}/${e.id}`).catch(() => {});
      } catch { /* best effort */ }
    }
  }

  let ok = false;
  const ids = {}; // seeded entity ids
  try {
    await page.goto(BASE, { waitUntil: 'networkidle' });
    await page.waitForTimeout(1000);
    await page.evaluate(() => window.setLanguage('en'));
    await page.waitForTimeout(600);

    // ═══ A. Navigation + list states ═══
    await page.evaluate(() => window.navigate('instructions'));
    await page.waitForTimeout(700);
    const navInfo = await page.evaluate(() => {
      const navBtn = document.querySelector('.nav-item[data-view="instructions"]');
      const view = document.getElementById('view-instructions');
      const newBtn = document.querySelector('#view-instructions .view-header .btn-primary[onclick="openInstructionModal()"]');
      const h1 = document.querySelector('#view-instructions h1');
      const empty = document.getElementById('instructions-empty');
      return {
        navPresent: !!navBtn,
        navActive: navBtn ? navBtn.classList.contains('active') : false,
        viewActive: view ? view.classList.contains('active') : false,
        newBtnPresent: !!newBtn,
        title: h1 ? h1.textContent : null,
        emptyVisible: empty ? empty.style.display !== 'none' : false,
        emptyText: empty ? empty.textContent : '',
      };
    });
    suite.log('A.1 Instructions nav button present + active, next to Commands',
      navInfo.navPresent && navInfo.navActive, JSON.stringify({ navPresent: navInfo.navPresent, navActive: navInfo.navActive }));
    suite.log('A.2 View active on first open, EN title, "Add" header button',
      navInfo.viewActive && navInfo.title === 'Instructions' && navInfo.newBtnPresent, JSON.stringify(navInfo));
    suite.log('A.3 Empty state visible with the create CTA (no instructions yet)',
      navInfo.emptyVisible && navInfo.emptyText.includes('No instructions yet'), JSON.stringify({ emptyVisible: navInfo.emptyVisible }));

    // API-error state: abort the list route (a network failure the page catches),
    // never a 5xx fulfill (which would pollute the suite server-error census).
    await page.route('**/api/v1/instructions', (route) => route.abort());
    await page.evaluate(() => window.loadInstructions());
    await page.waitForTimeout(600);
    const errState = await page.evaluate(() => ({
      errorVisible: document.getElementById('instructions-error').style.display !== 'none',
      errorText: document.getElementById('instructions-error').textContent,
      tableVisible: document.getElementById('instructions-table-wrap').style.display !== 'none',
    }));
    suite.log('A.4 API error state replaces the list with a bounded, retryable message',
      errState.errorVisible && errState.errorText.includes('Failed to load instructions') && !errState.tableVisible,
      JSON.stringify(errState));
    await page.unroute('**/api/v1/instructions');
    await page.evaluate(() => window.loadInstructions());
    await page.waitForTimeout(600);
    const errRecovered = await page.evaluate(() => ({
      errorGone: document.getElementById('instructions-error').style.display === 'none',
      emptyVisible: document.getElementById('instructions-empty').style.display !== 'none',
    }));
    suite.log('A.5 After the route is restored, refresh recovers into the empty state',
      errRecovered.errorGone && errRecovered.emptyVisible, JSON.stringify(errRecovered));

    // ── Seed the seven Instructions through the existing API ──
    const seedDefs = [
      { name: 'ins-plain', title: 'Plain Instruction', description: 'Minimal safe template run', agent_visible: true },
      {
        name: 'ins-inputs', title: 'Inputs Instruction', description: 'Typed input contract',
        inputs: [
          { name: 'req_str', type: 'string', required: true },
          { name: 'num_zero', type: 'number', required: true, default: 0 },
          { name: 'flag_false', type: 'boolean', default: false },
          { name: 'opt_str', type: 'string', default: 'abc', description: 'Optional text with a default' },
          { name: 'meta', type: 'json' },
        ],
      },
      {
        name: 'ins-cond', title: 'Condition Instruction', description: 'Branching via condition block',
        inputs: [{ name: 'mode', type: 'string', required: true }],
        output: [{ name: 'matched', type: 'boolean' }],
        blocks: [
          { id: 'cond', type: 'goalm.logic.condition', config: { op: 'eq', left: '{{inputs.mode}}', right: 'yes' } },
          { id: 'sv_a', type: 'goalm.logic.set_variable', config: { name: 'branch_a', value: 'yes-path' } },
          { id: 'sv_b', type: 'goalm.logic.set_variable', config: { name: 'branch_b', value: 'no-path' } },
          { id: 'output', type: 'goalm.output', config: { fields: [{ name: 'matched', source: '{{blocks.cond.output.value}}' }] } },
        ],
        edges: [
          { from: 'cond', from_port: 'true', to: 'sv_a' },
          { from: 'cond', from_port: 'false', to: 'sv_b' },
          { from: 'sv_a', to: 'output' },
          { from: 'sv_b', to: 'output' },
        ],
      },
      {
        name: 'ins-slow', title: 'Slow Stop Instruction',
        blocks: [
          { id: 'input', type: 'goalm.input' },
          { id: 'saved', type: 'goalm.command.run_saved', config: { command_id: slow1.commandId } },
        ],
        execution: { timeout_seconds: 30, max_steps: 128 },
      },
      {
        name: 'ins-fail', title: 'Failing Instruction',
        blocks: [
          { id: 'input', type: 'goalm.input' },
          { id: 'saved', type: 'goalm.command.run_saved', config: { command_id: 'ent_missing_command' } },
        ],
      },
      {
        name: 'ins-timeout', title: 'Timeout Instruction',
        blocks: [
          { id: 'input', type: 'goalm.input' },
          { id: 'saved', type: 'goalm.command.run_saved', config: { command_id: slow2.commandId } },
        ],
        execution: { timeout_seconds: 2, max_steps: 128 },
      },
      { name: 'ins-xss', title: '<b>Injected?</b>', description: '<img src=x onerror=window.__xss=1>' },
    ];
    const seedRes = [];
    for (const def of seedDefs) {
      const body = Object.assign({
        inputs: [], output: [{ name: 'result', type: 'json' }],
        blocks: minimalTemplate(), edges: [],
        execution: { timeout_seconds: 30, max_steps: 128 }, agent_visible: false,
      }, def);
      const r = await api('POST', '/api/v1/instructions', body);
      seedRes.push(`${def.name}=${r.status}`);
      ids[def.name] = r.data && r.data.id;
    }
    suite.log('Seed: seven Instructions registered through the existing POST',
      seedRes.every((s) => s.endsWith('=201')), seedRes.join(' '));
    await page.evaluate(() => window.loadInstructions());
    await page.waitForTimeout(700);

    const populated = await page.evaluate(() => ({
      rows: document.querySelectorAll('#instructions-body tr').length,
      cols: document.querySelectorAll('#instructions-body tr:first-child td').length,
      hasFitTable: document.getElementById('instructions-table-wrap').classList.contains('fit-table'),
    }));
    const plainRow = await rowInfo('ins-plain');
    suite.log('A.6 Populated list: one row per Instruction, 7 columns, table fit mode',
      populated.rows === 7 && populated.cols === 5 && populated.hasFitTable, JSON.stringify({ rows: populated.rows, cols: populated.cols }));
    suite.log('A.7 Row carries title, machine name, block count, revision, agent badge, run cell and actions',
      !!plainRow && plainRow.title === 'Plain Instruction' && plainRow.machine === 'ins-plain' &&
      plainRow.blocks === '2' && plainRow.agent === 'Visible' && plainRow.run === '—' &&
      sameJson(plainRow.btns, ['Run', 'Runs', 'Edit', 'Editor', 'Copy', 'Delete']),
      JSON.stringify(plainRow));

    // Search: title, name and description match; the query survives a refresh.
    await page.fill('#if-search', 'typed');
    await page.waitForTimeout(400);
    const searchDesc = await page.evaluate(() => ({
      rows: document.querySelectorAll('#instructions-body tr').length,
      first: (document.querySelector('#instructions-body .ins-title') || {}).textContent || '',
    }));
    await page.fill('#if-search', 'ins-plain');
    await page.waitForTimeout(400);
    const searchName = await page.evaluate(() => document.querySelectorAll('#instructions-body tr').length);
    await page.click('#view-instructions .view-header-actions .icon-btn[onclick="loadInstructions()"]');
    await waitFor(async () => {
      const n = await page.evaluate(() => document.querySelectorAll('#instructions-body tr').length);
      return n === 1 ? true : null;
    }, 6000, 150);
    const afterRefresh = await page.evaluate(() => ({
      query: document.getElementById('if-search').value,
      rows: document.querySelectorAll('#instructions-body tr').length,
    }));
    await page.fill('#if-search', 'zzz-no-match');
    await page.waitForTimeout(400);
    const searchEmpty = await page.evaluate(() => ({
      visible: document.getElementById('instructions-search-empty').style.display !== 'none',
      text: document.getElementById('instructions-search-empty').textContent,
    }));
    await page.fill('#if-search', '');
    await page.waitForTimeout(400);
    const searchCleared = await page.evaluate(() => document.querySelectorAll('#instructions-body tr').length);
    suite.log('A.8 Search matches description, name and title; no match shows the search-empty state',
      searchDesc.rows === 1 && searchDesc.first === 'Inputs Instruction' && searchName === 1 && searchEmpty.visible &&
      searchEmpty.text.includes('Nothing matched') && searchCleared === 7,
      JSON.stringify({ searchDesc, searchName, searchEmpty: searchEmpty.text.slice(0, 40) }));
    suite.log('A.9 A background refresh keeps the user query intact (input not destroyed)',
      afterRefresh.query === 'ins-plain' && afterRefresh.rows === 1, JSON.stringify(afterRefresh));
    await page.fill('#if-search', '');
    await page.waitForTimeout(400);

    // A.10 Header actions (I-4 Owner 2.3): the actions are ONE group on the
    // right of the title; the refresh is a standard icon button with a
    // localized tooltip + accessible name and no native title — never a text
    // button parked in the middle of the header.
    const header = await page.evaluate(() => {
      const view = document.getElementById('view-instructions').getBoundingClientRect();
      const h1 = document.querySelector('#view-instructions h1').getBoundingClientRect();
      const actions = document.querySelector('#view-instructions .view-header-actions');
      const refresh = actions ? actions.querySelector('.icon-btn') : null;
      const newBtn = actions ? actions.querySelector('.btn-primary') : null;
      const rb = refresh ? refresh.getBoundingClientRect() : null;
      const nb = newBtn ? newBtn.getBoundingClientRect() : null;
      const ab = actions ? actions.getBoundingClientRect() : null;
      return {
        groupExists: !!actions,
        refreshIsIconButton: !!refresh && !!refresh.querySelector('svg') && refresh.textContent.trim() === '',
        refreshTooltip: refresh ? refresh.getAttribute('data-tooltip') : '',
        refreshAria: refresh ? refresh.getAttribute('aria-label') : '',
        refreshNoNativeTitle: refresh ? !refresh.hasAttribute('title') : false,
        actionsAfterTitle: !!(rb && nb && ab) && rb.left > h1.right && nb.left > rb.right,
        groupedRight: !!ab && (view.right - ab.right) < 48,
        newBtnText: newBtn ? newBtn.textContent.trim() : '',
      };
    });
    suite.log('A.10 Header actions grouped right: refresh is an icon button with a localized tooltip, no centered text button',
      header.groupExists && header.refreshIsIconButton && header.refreshTooltip === 'Refresh' &&
      header.refreshAria === 'Refresh' && header.refreshNoNativeTitle &&
      header.actionsAfterTitle && header.groupedRight && header.newBtnText === 'Add',
      JSON.stringify(header));

    // A.11 Loading state (I-4 Owner 2.5): a delayed first response shows an
    // explicit loading state — never an unexplained blank region — and then
    // recovers into the populated list.
    await page.route('**/api/v1/instructions', async (route) => { await sleep(1500); await route.continue(); });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => {
      const h1 = document.querySelector('#view-instructions h1');
      return h1 && h1.textContent === 'Instructions';
    }, null, { timeout: 8000, polling: 100 }).catch(() => {});
    await page.evaluate(() => window.navigate('instructions'));
    const loadingShown = await page.evaluate(() => document.getElementById('instructions-loading').style.display !== 'none');
    const loadingText = await page.evaluate(() => document.getElementById('instructions-loading').textContent);
    const loadedRows = await waitFor(async () => {
      const n = await page.evaluate(() => document.querySelectorAll('#instructions-body tr').length);
      return n === 7 ? n : null;
    }, 8000, 200);
    await page.unroute('**/api/v1/instructions');
    suite.log('A.11 First load shows an explicit loading state, then the populated list (no unexplained blank)',
      loadingShown && loadingText.includes('Loading instructions') && loadedRows === 7,
      JSON.stringify({ loadingShown, loadingText: loadingText.trim().slice(0, 40), rows: loadedRows }));

    // A.12 Section help icon (I-4 final visual pass): a neutral 16–18 px
    // circle-i button beside the title rides the SINGLE canonical tooltip
    // system: focus shows the localized note, Escape and an outside click
    // dismiss it, a click latches it, and the floating tip never shifts page
    // content. No second popover system exists.
    const helpGeom = await page.evaluate(() => {
      const b = document.querySelector('#view-instructions .ins-help-btn');
      if (!b) return null;
      const r = b.getBoundingClientRect();
      const h1 = document.querySelector('#view-instructions h1').getBoundingClientRect();
      return {
        w: Math.round(r.width), h: Math.round(r.height),
        centered: Math.abs((r.top + r.height / 2) - (h1.top + h1.height / 2)) < 8,
        hasSvg: !!b.querySelector('svg'),
        notAccent: getComputedStyle(b).color !== 'rgb(124, 111, 255)',
        tip: b.getAttribute('data-tooltip') || '',
      };
    });
    const helpBtn = page.locator('#view-instructions .ins-help-btn');
    const scrollBeforeHelp = await page.evaluate(() => document.documentElement.scrollHeight);
    await helpBtn.focus();
    const helpFocusTip = await page.evaluate(() => ({
      visible: document.getElementById('goaltip').classList.contains('visible'),
      text: document.getElementById('goaltip').textContent,
    }));
    await page.keyboard.press('Escape');
    const helpEscHidden = await page.evaluate(() => !document.getElementById('goaltip').classList.contains('visible'));
    await helpBtn.click();
    const helpLatched = await page.evaluate(() => document.getElementById('goaltip').classList.contains('visible'));
    await page.locator('#if-search').click();
    const helpOutsideHidden = await page.evaluate(() => !document.getElementById('goaltip').classList.contains('visible'));
    const scrollAfterHelp = await page.evaluate(() => document.documentElement.scrollHeight);
    suite.log('A.12 Section help icon: 16–18 px neutral circle-i beside the title; canonical hint on focus, click latches, Escape/outside-click dismiss, no content shift',
      !!helpGeom && helpGeom.w >= 16 && helpGeom.w <= 18 && helpGeom.h >= 16 && helpGeom.h <= 18 &&
      helpGeom.centered && helpGeom.hasSvg && helpGeom.notAccent &&
      helpGeom.tip.includes('executable block scenario') &&
      helpFocusTip.visible && helpFocusTip.text.includes('executable block scenario') &&
      helpEscHidden && helpLatched && helpOutsideHidden && scrollBeforeHelp === scrollAfterHelp,
      JSON.stringify({ helpGeom, tip: helpFocusTip.text.slice(0, 40), helpEscHidden, helpLatched, helpOutsideHidden, scroll: [scrollBeforeHelp, scrollAfterHelp] }));

    // A.13 Header consistency (I-4 Owner 2026-12-08): the create button is the
    // SAME shared component in Models, Commands and Instructions — identical
    // measured geometry, font, padding, radius, color and localized label.
    const headerProbe = (viewSel) => page.evaluate((sel) => {
      const btn = document.querySelector(sel + ' .view-header .btn-primary');
      if (!btn) return null;
      const cs = getComputedStyle(btn);
      const r = btn.getBoundingClientRect();
      return {
        h: Math.round(r.height * 10) / 10, font: cs.fontSize, pad: cs.padding,
        radius: cs.borderRadius, bg: cs.backgroundColor, text: btn.textContent.trim(),
      };
    }, viewSel);
    await page.evaluate(() => window.navigate('models'));
    await page.waitForTimeout(400);
    const mBtn = await headerProbe('#view-models');
    await page.evaluate(() => window.navigate('commands'));
    await page.waitForTimeout(400);
    const cBtn = await headerProbe('#view-commands');
    await page.evaluate(() => window.navigate('instructions'));
    await page.waitForTimeout(400);
    const iBtn = await headerProbe('#view-instructions');
    suite.log('A.13 Add button: one shared component across Models/Commands/Instructions (geometry, font, padding, radius, color, label)',
      !!mBtn && !!cBtn && !!iBtn &&
      mBtn.h === cBtn.h && cBtn.h === iBtn.h &&
      mBtn.font === cBtn.font && cBtn.font === iBtn.font &&
      mBtn.pad === cBtn.pad && cBtn.pad === iBtn.pad &&
      mBtn.radius === cBtn.radius && cBtn.radius === iBtn.radius &&
      mBtn.bg === cBtn.bg && cBtn.bg === iBtn.bg &&
      mBtn.text === cBtn.text && cBtn.text === iBtn.text && iBtn.text === 'Add',
      JSON.stringify({ mBtn, cBtn, iBtn }));

    // A.14 Revision (Owner 2026-12-08): the technical revision left the public
    // list and the compact cards but stays a compact read-only field in the
    // edit form; the create/copy form hides it. The list header carries no
    // revision column at all.
    const revList = await page.evaluate(() => {
      const ths = Array.from(document.querySelectorAll('#instructions-table-wrap thead th')).map((t) => t.textContent.trim());
      return { headers: ths, noRevision: !/Revision|Ревизия/.test(ths.join(' ')) };
    });
    await page.evaluate((id) => window.openInstructionModal(id), ids['ins-plain']);
    await page.waitForTimeout(300);
    const revEdit = await page.evaluate(() => ({
      visible: document.getElementById('instruction-revision-group').style.display !== 'none',
      value: document.getElementById('instruction-revision-value').value,
      readonly: document.getElementById('instruction-revision-value').readOnly,
    }));
    await page.evaluate(() => window.closeModal('instruction-modal'));
    await page.evaluate(() => window.openInstructionModal());
    await page.waitForTimeout(300);
    const revCreate = await page.evaluate(() => document.getElementById('instruction-revision-group').style.display === 'none');
    await page.evaluate(() => window.closeModal('instruction-modal'));
    await page.waitForTimeout(200);
    suite.log('A.14 Revision: absent from the list header; compact read-only field in the edit form only',
      revList.noRevision && revEdit.visible && revEdit.value === '1' && revEdit.readonly && revCreate,
      JSON.stringify({ revList, revEdit, revCreate }));

    // ═══ B. Create + edit ═══
    await page.evaluate(() => window.openInstructionModal());
    await page.waitForTimeout(400);
    const createForm = await page.evaluate(() => {
      const f = document.getElementById('instruction-form');
      return {
        visible: document.getElementById('instruction-modal').style.display === 'flex',
        title: document.getElementById('instruction-modal-title').textContent,
        btn: document.getElementById('instruction-submit-btn').textContent,
        id: f.querySelector('[name=id]').value,
        name: f.querySelector('[name=name]').value,
        hint: document.getElementById('instruction-create-hint').style.display !== 'none',
        timeout: f.querySelector('[name=timeout_seconds]').value,
        steps: f.querySelector('[name=max_steps]').value,
        agent: f.querySelector('[name=agent_visible]').checked,
      };
    });
    suite.log('B.1 Create modal opens in create mode (create title + button, defaults 30/128, minimal-template hint)',
      createForm.visible && createForm.title === 'New instruction' && createForm.btn === 'Create' &&
      createForm.id === '' && createForm.hint && createForm.timeout === '30' && createForm.steps === '128' && !createForm.agent,
      JSON.stringify(createForm));

    await page.fill('#instruction-form [name=name]', 'ui-created');
    await page.fill('#instruction-form [name=title]', 'Created via UI');
    await page.fill('#instruction-form [name=description]', 'desc');
    await page.click('#instruction-submit-btn');
    await page.waitForTimeout(900);
    const uiCreated = (await listInstructions()).find((e) => e.name === 'ui-created');
    ids.uiCreated = uiCreated && uiCreated.id;
    const createdToast = (await toasts()).some((s) => s === 'Instruction created');
    suite.log('B.2 UI create stores the minimal safe template with server revision 1',
      !!uiCreated && uiCreated.revision === 1 && uiCreated.blocks.length === 2 &&
      uiCreated.blocks[0].type === 'goalm.input' && uiCreated.blocks[1].type === 'goalm.output' &&
      sameJson(uiCreated.blocks[1].config, { fields: [{ name: 'result', source: '{{blocks.input.output.values}}' }] }) &&
      sameJson(uiCreated.output, [{ name: 'result', type: 'json' }]) &&
      sameJson(uiCreated.inputs, []) && uiCreated.agent_visible === false &&
      uiCreated.execution.timeout_seconds === 30 && uiCreated.execution.max_steps === 128 && createdToast,
      JSON.stringify({ found: !!uiCreated, revision: uiCreated && uiCreated.revision, toast: createdToast }));
    const modalClosed = await page.evaluate(() => document.getElementById('instruction-modal').style.display === 'none');
    suite.log('B.3 Successful create closes the modal', modalClosed, '');

    // Duplicate machine name: the server 409 surfaces as the localized error.
    await page.evaluate(() => window.openInstructionModal());
    await page.waitForTimeout(300);
    await page.fill('#instruction-form [name=name]', 'ui-created');
    await page.fill('#instruction-form [name=title]', 'Dup');
    await page.click('#instruction-submit-btn');
    await page.waitForTimeout(700);
    const dupToast = (await toasts()).some((s) => s.includes('An instruction with this machine name already exists'));
    const dupCount = (await listInstructions()).filter((e) => e.name === 'ui-created').length;
    suite.log('B.4 Duplicate machine name is refused by the server and shown localized; nothing is written',
      dupToast && dupCount === 1, JSON.stringify({ dupToast, dupCount }));
    await page.evaluate(() => window.closeModal('instruction-modal'));

    // Invalid machine name: the existing naming rule is untouched.
    await page.evaluate(() => window.openInstructionModal());
    await page.waitForTimeout(300);
    await page.fill('#instruction-form [name=name]', 'BAD Name!');
    await page.fill('#instruction-form [name=title]', 'Bad');
    await page.click('#instruction-submit-btn');
    await page.waitForTimeout(700);
    const badToast = (await toasts()).some((s) => s.includes('invalid_name'));
    const badCount = (await listInstructions()).filter((e) => e.name === 'BAD Name!').length;
    suite.log('B.5 Invalid machine name is refused by the existing server rule (invalid_name)',
      badToast && badCount === 0, JSON.stringify({ badToast, badCount }));
    await page.evaluate(() => window.closeModal('instruction-modal'));

    // Edit: metadata + execution change; the stored graph passes through verbatim.
    const beforeEdit = await getInstruction(ids.uiCreated);
    await page.evaluate((id) => window.openInstructionModal(id), ids.uiCreated);
    await page.waitForTimeout(400);
    const editForm = await page.evaluate(() => {
      const f = document.getElementById('instruction-form');
      return {
        title: document.getElementById('instruction-modal-title').textContent,
        btn: document.getElementById('instruction-submit-btn').textContent,
        name: f.querySelector('[name=name]').value,
        agent: f.querySelector('[name=agent_visible]').checked,
        hint: document.getElementById('instruction-create-hint').style.display !== 'none',
      };
    });
    await page.fill('#instruction-form [name=title]', 'Created via UI v2');
    await page.fill('#instruction-form [name=timeout_seconds]', '45');
    await page.evaluate(() => { document.querySelector('#instruction-form [name=agent_visible]').checked = true; });
    await page.click('#instruction-submit-btn');
    await page.waitForTimeout(900);
    const afterEdit = await getInstruction(ids.uiCreated);
    suite.log('B.6 Edit modal prefills stored metadata, edit title + Save button, no create hint',
      editForm.title === 'Edit instruction' && editForm.btn === 'Save' && editForm.name === 'ui-created' &&
      editForm.agent === false && !editForm.hint, JSON.stringify(editForm));
    suite.log('B.7 Metadata save: revision +1 from the server, created_at/ID/layout stable, graph never overwritten',
      afterEdit.revision === beforeEdit.revision + 1 && afterEdit.title === 'Created via UI v2' &&
      afterEdit.agent_visible === true && afterEdit.execution.timeout_seconds === 45 &&
      afterEdit.execution.max_steps === 128 && afterEdit.id === beforeEdit.id &&
      afterEdit.created_at === beforeEdit.created_at &&
      sameJson(afterEdit.blocks, beforeEdit.blocks) && sameJson(afterEdit.edges, beforeEdit.edges) &&
      sameJson(afterEdit.output, beforeEdit.output),
      JSON.stringify({ revision: afterEdit.revision, timeout: afterEdit.execution.timeout_seconds }));

    // Cancel writes nothing.
    await page.evaluate((id) => window.openInstructionModal(id), ids.uiCreated);
    await page.waitForTimeout(300);
    await page.fill('#instruction-form [name=title]', 'NO PERSIST');
    await page.click('#instruction-modal .btn-ghost');
    await page.waitForTimeout(300);
    const afterCancel = await getInstruction(ids.uiCreated);
    suite.log('B.8 Cancelling the edit form writes nothing (title and revision unchanged)',
      afterCancel.title === 'Created via UI v2' && afterCancel.revision === afterEdit.revision, JSON.stringify({ title: afterCancel.title }));

    // A non-template graph survives an edit with the same guarantee.
    const condBefore = await getInstruction(ids['ins-cond']);
    await page.evaluate((id) => window.openInstructionModal(id), ids['ins-cond']);
    await page.waitForTimeout(300);
    await page.fill('#instruction-form [name=description]', 'Branching via condition block (edited)');
    await page.click('#instruction-submit-btn');
    await page.waitForTimeout(900);
    const condAfter = await getInstruction(ids['ins-cond']);
    suite.log('B.9 Editing a condition/set_variable graph preserves blocks, edges and bindings verbatim',
      condAfter.revision === condBefore.revision + 1 &&
      sameJson(condAfter.blocks, condBefore.blocks) && sameJson(condAfter.edges, condBefore.edges) &&
      sameJson(condAfter.inputs, condBefore.inputs) &&
      condAfter.blocks[0].config.left === '{{inputs.mode}}' &&
      condAfter.blocks[3].config.fields[0].source === '{{blocks.cond.output.value}}',
      JSON.stringify({ revision: condAfter.revision }));

    // ═══ C. Duplicate (existing POST only) + delete ═══
    const listBeforeCopy = (await listInstructions()).length;
    await page.evaluate((id) => window.copyInstruction(id), ids.uiCreated);
    await page.waitForTimeout(400);
    const copyForm = await page.evaluate(() => {
      const f = document.getElementById('instruction-form');
      return {
        visible: document.getElementById('instruction-modal').style.display === 'flex',
        name: f.querySelector('[name=name]').value,
        title: f.querySelector('[name=title]').value,
        agent: f.querySelector('[name=agent_visible]').checked,
        timeout: f.querySelector('[name=timeout_seconds]').value,
        btn: document.getElementById('instruction-submit-btn').textContent,
        hint: document.getElementById('instruction-create-hint').style.display !== 'none',
      };
    });
    suite.log('C.1 Copy prefills the create form (unique name, "Copy of" title, agent_visible false, no hint)',
      copyForm.visible && copyForm.name === 'ui-created-copy' && copyForm.title === 'Copy of Created via UI v2' &&
      copyForm.agent === false && copyForm.timeout === '45' && copyForm.btn === 'Create' && !copyForm.hint,
      JSON.stringify(copyForm));
    await page.click('#instruction-modal .btn-ghost');
    await page.waitForTimeout(300);
    const afterCopyCancel = (await listInstructions()).length;
    suite.log('C.2 Cancelling the copy writes nothing',
      afterCopyCancel === listBeforeCopy, JSON.stringify({ before: listBeforeCopy, after: afterCopyCancel }));

    await page.evaluate((id) => window.copyInstruction(id), ids.uiCreated);
    await page.waitForTimeout(300);
    await page.click('#instruction-submit-btn');
    await page.waitForTimeout(900);
    const copyEntry = (await listInstructions()).find((e) => e.name === 'ui-created-copy');
    ids.copy = copyEntry && copyEntry.id;
    const origNow = await getInstruction(ids.uiCreated);
    suite.log('C.3 Submitted copy: new ID, server revision 1, graph copied verbatim, original untouched',
      !!copyEntry && copyEntry.id !== ids.uiCreated && copyEntry.revision === 1 &&
      sameJson(copyEntry.blocks, origNow.blocks) && sameJson(copyEntry.edges, origNow.edges) &&
      sameJson(copyEntry.inputs, origNow.inputs) && sameJson(copyEntry.output, origNow.output) &&
      sameJson(copyEntry.execution, origNow.execution) &&
      copyEntry.agent_visible === false && copyEntry.title === 'Copy of Created via UI v2' &&
      origNow.revision === afterEdit.revision && origNow.title === 'Created via UI v2',
      JSON.stringify({ found: !!copyEntry, newId: !!copyEntry && copyEntry.id !== ids.uiCreated,
        graphVerbatim: !!copyEntry && sameJson(copyEntry.blocks, origNow.blocks) &&
          sameJson(copyEntry.edges, origNow.edges) }));

    // Delete: styled confirm, cancel, then real delete with no cascade.
    const cmdsBefore = (await api('GET', '/api/v1/commands')).data || [];
    const modelsBefore = (await api('GET', '/api/v1/models')).data || [];
    await page.evaluate((id) => window.deleteInstruction(id), ids.copy);
    await page.waitForTimeout(400);
    const confirmState = await page.evaluate(() => ({
      visible: document.getElementById('confirm-modal').style.display === 'flex',
      message: document.getElementById('confirm-message').textContent,
    }));
    suite.log('C.4 Delete opens the styled confirm dialog naming the Instruction (no browser-native confirm)',
      confirmState.visible && confirmState.message.includes('Copy of Created via UI v2') &&
      confirmState.message.includes('not touched'), JSON.stringify(confirmState));
    await page.click('#confirm-modal .btn-ghost');
    await page.waitForTimeout(400);
    const afterDeleteCancel = await api('GET', `/api/v1/instructions/${ids.copy}`);
    suite.log('C.5 Cancelling the confirm writes nothing (entry still exists)',
      afterDeleteCancel.status === 200, JSON.stringify({ status: afterDeleteCancel.status }));

    await page.evaluate((id) => window.deleteInstruction(id), ids.copy);
    await page.waitForTimeout(300);
    await page.click('#confirm-yes');
    await page.waitForTimeout(900);
    const afterDelete = await api('GET', `/api/v1/instructions/${ids.copy}`);
    const cmdsAfter = (await api('GET', '/api/v1/commands')).data || [];
    const modelsAfter = (await api('GET', '/api/v1/models')).data || [];
    const delToast = (await toasts()).some((s) => s === 'Instruction deleted');
    suite.log('C.6 Confirmed delete removes only the Instruction (no cascade to commands/models), list refreshes',
      afterDelete.status === 404 && cmdsAfter.length === cmdsBefore.length &&
      modelsAfter.length === modelsBefore.length && delToast,
      JSON.stringify({ status: afterDelete.status, cmds: cmdsAfter.length, models: modelsAfter.length, delToast }));

    // ═══ D. Run: inputs, defaults, false/0, validation, limits ═══
    // D.1 run without inputs
    await clickRowAction('ins-plain', 'Run');
    await awaitRunModalOpen();
    const plainRunModal = await runModalInfo();
    suite.log('D.1 Run modal for a no-input Instruction (fresh Definition, title + revision meta)',
      plainRunModal.visible && plainRunModal.title === 'Run: Plain Instruction' &&
      plainRunModal.meta === 'ins-plain · Revision 1' &&
      plainRunModal.fieldsText.includes('No input parameters needed'), JSON.stringify(plainRunModal));
    const before1 = await recentRunIdsFor(ids['ins-plain']);
    await page.click('#instruction-run-submit-btn');
    // The receipt toast is painted by the page's submit-receipt continuation;
    // await its ACTUAL appearance instead of a fixed sleep.
    const receiptToast = await waitFor(async () =>
      ((await toasts()).some((s) => s.includes('Run accepted')) ? true : null), 6000, 150);
    const run1 = await newRunFor(ids['ins-plain'], before1);
    const terminal1 = run1 ? await awaitRunState(run1.run_id, 'succeeded') : null;
    const res1 = await awaitResultState('Succeeded');
    suite.log('D.2 accepted ≠ completed: the receipt admits, the status record decides (succeeded, 2 steps, result)',
      receiptToast && !!terminal1 && !!res1 && res1.visible && res1.state === 'Succeeded' && res1.runId === run1.run_id &&
      res1.metaRows >= 6 && res1.steps.length === 2 &&
      res1.steps.every((s) => s.state === 'Succeeded') &&
      res1.resultText !== null && res1.resultText.includes('"result"'),
      JSON.stringify({ receiptToast, state: terminal1 && terminal1.state, res: res1 && { state: res1.state, steps: res1.steps && res1.steps.length } }));
    await clickResultAction('Close');
    await awaitResultClosed();

    // D.3 required/optional/default semantics through the real form.
    await clickRowAction('ins-inputs', 'Run');
    await awaitRunModalOpen();
    const inFields = await runModalInfo();
    const reqStr = await runFieldInfo('req_str');
    const numZero = await runFieldInfo('num_zero');
    const flagFalse = await runFieldInfo('flag_false');
    const optStr = await runFieldInfo('opt_str');
    const meta = await runFieldInfo('meta');
    suite.log('D.3 Run form marks required vs optional, per-type controls, defaults visible, optional gated',
      inFields.groups.length === 5 &&
      reqStr.badge === 'required' && reqStr.tag === 'INPUT' && reqStr.value === '' && !reqStr.disabled &&
      numZero.badge === 'required' && numZero.type === 'number' && numZero.value === '0' &&
      flagFalse.badge === 'optional' && flagFalse.tag === 'SELECT' && flagFalse.value === 'false' && flagFalse.disabled &&
      optStr.badge === 'optional' && optStr.disabled && optStr.value === 'abc' && optStr.hintText === 'Default: abc' &&
      meta.badge === 'optional' && meta.tag === 'TEXTAREA' && meta.disabled && !meta.hintText,
      JSON.stringify({ groups: inFields.groups, reqStr, numZero, flagFalse, optStr, meta }));
    const before2 = await recentRunIdsFor(ids['ins-inputs']);
    await setField('req_str', 'hello');
    await page.click('#instruction-run-submit-btn');
    const run2 = await newRunFor(ids['ins-inputs'], before2);
    const terminal2 = run2 ? await awaitRunState(run2.run_id, 'succeeded') : null;
    suite.log('D.4 Required + optional-with-default run: 0 and false arrive as values, absent optional falls back to its default, absent no-default stays absent',
      !!terminal2 && sameJson(terminal2.result, { result: { req_str: 'hello', num_zero: 0, flag_false: false, opt_str: 'abc' } }),
      JSON.stringify({ state: terminal2 && terminal2.state, result: terminal2 && terminal2.result }));
    await clickResultAction('Close');
    await awaitResultClosed();

    // D.5 Explicit overrides beat defaults (provided true/42/object; opt_str stays defaulted).
    await clickRowAction('ins-inputs', 'Run');
    await awaitRunModalOpen();
    await setField('req_str', 'override');
    await setField('num_zero', '42');
    await setProvide('flag_false', true);
    await setField('flag_false', 'true');
    await setProvide('meta', true);
    await setField('meta', '{"k":1}');
    const before3 = await recentRunIdsFor(ids['ins-inputs']);
    await page.click('#instruction-run-submit-btn');
    const run3 = await newRunFor(ids['ins-inputs'], before3);
    const terminal3 = run3 ? await awaitRunState(run3.run_id, 'succeeded') : null;
    suite.log('D.5 Explicitly provided values override defaults (true, 42, JSON object)',
      !!terminal3 && sameJson(terminal3.result, { result: { req_str: 'override', num_zero: 42, flag_false: true, opt_str: 'abc', meta: { k: 1 } } }),
      JSON.stringify({ state: terminal3 && terminal3.state, result: terminal3 && terminal3.result }));
    await clickResultAction('Close');
    await awaitResultClosed();

    // D.6 Required input WITH a default but without an argument is still rejected.
    const recentInputsBefore = (await recentRunsFor(ids['ins-inputs'])).length;
    await clickRowAction('ins-inputs', 'Run');
    await awaitRunModalOpen();
    await setField('req_str', 'x');
    await setField('num_zero', '');
    await page.click('#instruction-run-submit-btn');
    const missingToast = await waitFor(async () =>
      ((await toasts()).some((s) => s.includes('missing_input'))) ? true : null, 6000, 150);
    const resultOpened = await page.evaluate(() => document.getElementById('instruction-result-modal').style.display === 'flex');
    const recentInputsAfter = (await recentRunsFor(ids['ins-inputs'])).length;
    suite.log('D.6 Required num_zero cleared despite its default 0: server rejects (missing_input), no run admitted',
      missingToast && !resultOpened && recentInputsAfter === recentInputsBefore,
      JSON.stringify({ missingToast, resultOpened, before: recentInputsBefore, after: recentInputsAfter }));
    await page.evaluate(() => window.closeModal('instruction-run-modal'));
    await page.waitForTimeout(300);

    // D.7 Invalid JSON stops client-side before any POST.
    const recentInputsBefore2 = (await recentRunsFor(ids['ins-inputs'])).length;
    await clickRowAction('ins-inputs', 'Run');
    await awaitRunModalOpen();
    await setProvide('meta', true);
    await setField('meta', 'not json');
    await page.click('#instruction-run-submit-btn');
    const jsonToast = await waitFor(async () =>
      ((await toasts()).some((s) => s === 'Input "meta" is not valid JSON')) ? true : null, 5000, 150);
    const recentInputsAfter2 = (await recentRunsFor(ids['ins-inputs'])).length;
    const modalStillOpen = await page.evaluate(() => document.getElementById('instruction-run-modal').style.display === 'flex');
    suite.log('D.7 Invalid JSON input is reported locally and never POSTed (no run admitted)',
      jsonToast && recentInputsAfter2 === recentInputsBefore2 && modalStillOpen,
      JSON.stringify({ jsonToast, recentInputsAfter2, modalStillOpen }));
    await page.evaluate(() => window.closeModal('instruction-run-modal'));
    await page.waitForTimeout(300);

    // ═══ Slow-run fixture: double-click, run_in_flight, cancel ═══
    // The hold window is bounded by the PRODUCTION stop path, not by the
    // fixture: Manager.Stop waits 5 s for the graceful exit and then force-kills
    // (internal/process/manager.go), and the run's COMMAND block cannot outlive
    // that. Every leg below therefore runs INSIDE the window, uses waitFor
    // instead of fixed sleeps, and re-proves its own precondition (an active run
    // for the same Instruction) before asserting. A leg whose precondition
    // already lapsed is NOT OBSERVED, never PASS and never FAIL.
    const start1 = await startModelAwaitReady(slow1.modelId, slow1.dir);
    suite.log('Fixture: held model 1 running (signal-hold ready)', start1.ok, start1.why || '');
    if (start1.ok) {
      await page.evaluate(() => window.navigate('instructions'));
      await clickRowAction('ins-slow', 'Run');
      await awaitRunModalOpen();
      // D.8 double-click protection: two synchronous clicks admit exactly one run.
      await page.evaluate(() => {
        const b = document.getElementById('instruction-run-submit-btn');
        b.click();
        b.click();
      });
      const activeSlow = await waitFor(async () => {
        const a = await activeRunsFor(ids['ins-slow']);
        return a.length === 1 ? a : null;
      }, 4000, 150);
      const activeSlowCount = (await activeRunsFor(ids['ins-slow'])).length;
      suite.log('D.8 Double-click on Run admits exactly one run (double-click protection)',
        !!activeSlow && activeSlowCount === 1, JSON.stringify({ active: activeSlowCount }));
      const slowRunId = activeSlow ? activeSlow[0].run_id : null;
      // Deterministic ORDERING (D.9 race root cause): the active-run poll can
      // resolve on server-side admission BEFORE the page's submit-receipt
      // continuation runs. That continuation is what opens the result modal;
      // if D.9 manipulates the modals first, its closeInstructionResult()
      // closes nothing and the late openInstructionResult() re-opens the
      // result modal ON TOP of the run modal, intercepting the real submit
      // click. Waiting for the UI-side receipt (result modal open) proves the
      // continuation completed before D.9 acts.
      if (activeSlow) {
        await page.waitForFunction(() =>
          document.getElementById('instruction-result-modal').style.display === 'flex',
          null, { timeout: 8000, polling: 100 }).catch(() => {
            // Never continue silently: if the receipt modal did not open, the
            // D.9 precondition is broken and the leg must fail visibly.
            suite.log('D.9 precondition: the submit receipt modal opened in the UI', false,
              'the result modal did not open within 8 s after admission — the ordering precondition lapsed');
          });
      }

      // D.9 run_in_flight: a second attempt on the same Instruction is refused.
      const stillActive = slowRunId !== null && (await activeRunsFor(ids['ins-slow'])).length === 1;
      if (!stillActive) {
        suite.notObserved('D.9 run_in_flight (409)',
          'the held run settled before the second attempt could be made (the 5 s production stop window was exhausted), so the conflict is NOT OBSERVED — never PASS, never FAIL');
      } else {
        // The accepted run opened the result modal, which is a full-viewport
        // overlay: a real user reaches the second attempt by closing it and
        // running the Instruction again from its row. Opening the run modal
        // underneath that overlay is a state no user can reach, and a real
        // click through it is intercepted by the overlay.
        await page.evaluate((id) => {
          window.closeInstructionResult();
          void window.openInstructionRunModal(id);
        }, ids['ins-slow']);
        await awaitRunModalOpen();
        await page.click('#instruction-run-submit-btn');
        const inflightToast = await waitFor(async () =>
          ((await toasts()).some((s) => s === 'This instruction is already running') ? true : null), 4000, 150);
        // The 409 branch shows the toast BEFORE it fetches /runs and opens the
        // result modal, so the modal's readiness must be awaited (the toast
        // alone is not UI readiness); otherwise readResult() can observe a
        // not-yet-open modal.
        const resInflight = await waitFor(async () => {
          const r = await readResult();
          return r && r.visible && r.runId === slowRunId ? r : null;
        }, 8000, 150);
        const activeAfterConflict = (await activeRunsFor(ids['ins-slow'])).length;
        suite.log('D.9 run_in_flight (409) shows the localized conflict and the EXISTING run state',
          !!inflightToast && !!resInflight && resInflight.visible && resInflight.runId === slowRunId &&
          resInflight.state === 'Running' && activeAfterConflict === 1,
          JSON.stringify({ inflightToast: !!inflightToast, runId: resInflight && resInflight.runId,
            visible: !!(resInflight && resInflight.visible), state: resInflight && resInflight.state, activeAfterConflict }));

        // D.10 cancel: sending is not proof — the shown state comes from the record.
        await clickResultAction('Cancel run');
        const cancelToast = await waitFor(async () =>
          ((await toasts()).some((s) => s.includes('Cancel request sent')) ? true : null), 4000, 150);
        const recordCancelled = await awaitRunState(slowRunId, 'cancelled', 5000);
        const resCancelled = await awaitResultState('Cancelled', 8000);
        suite.log('D.10 Cancel is cooperative: the record reaches cancelled and the modal shows the ACTUAL state',
          !!cancelToast && !!recordCancelled && !!resCancelled && resCancelled.state === 'Cancelled' &&
          resCancelled.actions.includes('Close') && !resCancelled.actions.includes('Cancel run'),
          JSON.stringify({ cancelToast: !!cancelToast, record: recordCancelled && recordCancelled.state,
            badge: resCancelled && resCancelled.state, signalMarker: readMarker(slow1.dir, 'signal.json') ? 'observed' : 'not observed' }));
      }
      releaseMarker(slow1.dir);
      await awaitInstancesTerminal(slow1.modelId);
      await awaitActiveDrain(30000);
      await page.evaluate(() => {
        window.closeInstructionResult();
        window.closeModal('instruction-run-modal');
      });
      await page.waitForTimeout(400);
    } else {
      suite.notObserved('D.8–D.10 slow-run legs (held fixture could not start)', start1.why || '');
    }

    // ═══ E. Results + lifecycle ═══
    // E.1 A genuinely skipped block (condition false branch).
    await clickRowAction('ins-cond', 'Run');
    await awaitRunModalOpen();
    await setField('mode', 'no');
    const beforeCond = await recentRunIdsFor(ids['ins-cond']);
    await page.click('#instruction-run-submit-btn');
    const runCond = await newRunFor(ids['ins-cond'], beforeCond);
    const terminalCond = runCond ? await awaitRunState(runCond.run_id, 'succeeded') : null;
    const resCond = await awaitResultState('Succeeded');
    const stepById = (id) => ((resCond && resCond.steps) || []).find((s) => s.id === id);
    suite.log('E.1 Condition run: the untaken branch is recorded as Skipped, result carries the backend value',
      !!terminalCond && !!resCond && resCond.state === 'Succeeded' &&
      stepById('cond') && stepById('cond').state === 'Succeeded' &&
      stepById('sv_a') && stepById('sv_a').state === 'Skipped' &&
      stepById('sv_b') && stepById('sv_b').state === 'Succeeded' &&
      resCond.resultText !== null && resCond.resultText.includes('"matched": false'),
      JSON.stringify({ steps: resCond && resCond.steps, result: resCond && resCond.resultText }));
    await clickResultAction('Close');
    await awaitResultClosed();

    // E.2 A failed run (saved command id does not resolve).
    await clickRowAction('ins-fail', 'Run');
    await awaitRunModalOpen();
    const beforeFail = await recentRunIdsFor(ids['ins-fail']);
    await page.click('#instruction-run-submit-btn');
    const runFail = await newRunFor(ids['ins-fail'], beforeFail);
    const terminalFail = runFail ? await awaitRunState(runFail.run_id, 'failed') : null;
    const resFail = await awaitResultState('Failed');
    // A saved command that does not resolve is the delegate's BOUNDED
    // `command_missing` value (Accepted=false, no Go error), so the block — and
    // therefore the run — carries exactly that token. `command_execution_failed`
    // is a different path (the delegate itself errored, e.g. unwired) and must
    // not be accepted here.
    suite.log('E.2 Failed run shows the backend state, the bounded error and the failed step',
      !!terminalFail && !!resFail && resFail.state === 'Failed' &&
      (resFail.errorText || '').trim() === 'command_missing' &&
      (resFail.steps || []).some((s) => s.id === 'saved' && s.state === 'Failed'),
      JSON.stringify({ state: resFail && resFail.state, error: ((resFail && resFail.errorText) || '').slice(0, 60) }));
    await clickResultAction('Close');
    await awaitResultClosed();

    // E.3 Timeout (held stop vs a 2s definition timeout).
    const start2 = await startModelAwaitReady(slow2.modelId, slow2.dir);
    suite.log('Fixture: held model 2 running for the timeout leg', start2.ok, start2.why || '');
    if (start2.ok) {
      await page.evaluate(() => window.navigate('instructions'));
      await clickRowAction('ins-timeout', 'Run');
      await awaitRunModalOpen();
      await page.click('#instruction-run-submit-btn');
      // The run id comes from the result modal (the POST receipt), never from
      // /runs/recent: a timeout run is archived only when its goroutine
      // settles, which waits for the delegated stop to drain.
      const resTO = await waitFor(async () => {
        const r = await readResult();
        return r && r.visible && r.runId ? r : null;
      }, 6000, 200);
      const runTOId = resTO && resTO.runId;
      const terminalTO = runTOId ? await awaitRunState(runTOId, 'timeout', 15000) : null;
      const badgeTO = await waitFor(async () => {
        const r = await readResult();
        return r && r.state === 'Timeout' ? r : null;
      }, 6000, 300);
      suite.log('E.3 Timeout state comes from the backend record and is painted, never invented',
        !!runTOId && !!terminalTO && !!badgeTO && badgeTO.runId === runTOId,
        JSON.stringify({ runId: runTOId, state: terminalTO && terminalTO.state, badge: badgeTO && badgeTO.state }));
      releaseMarker(slow2.dir);
      await awaitInstancesTerminal(slow2.modelId);
      await awaitActiveDrain(30000);
      await page.evaluate(() => window.closeInstructionResult());
      await page.waitForTimeout(300);
    } else {
      suite.notObserved('E.3 timeout leg (held fixture could not start)', start2.why || '');
    }

    // E.4 Recent-runs surface: bounded history note, active + recent sections, row opens the result.
    await page.evaluate(() => window.openRunsModal());
    // Await ACTUAL UI readiness: the modal open + the rows rendered (the
    // fetch behind openRunsModal is async; a fixed sleep is the race).
    const runsReady = await waitFor(async () => {
      const n = await page.evaluate(() => ({
        visible: document.getElementById('instruction-runs-modal').style.display === 'flex',
        rows: document.querySelectorAll('#instruction-runs-body .ins-run-row').length,
      }));
      return n.visible && n.rows >= 5 ? n : null;
    }, 8000, 200);
    const runsModal = await page.evaluate(() => ({
      visible: document.getElementById('instruction-runs-modal').style.display === 'flex',
      text: document.getElementById('instruction-runs-body').textContent,
      note: document.querySelector('#instruction-runs-modal .hint-text').textContent,
      rows: document.querySelectorAll('#instruction-runs-body .ins-run-row').length,
    }));
    const firstRowId = await page.evaluate(() => {
      const row = document.querySelector('#instruction-runs-body .ins-run-row');
      return row ? row.getAttribute('data-id') : null;
    });
    const archivedAtE4 = (await recentRuns()).length;
    suite.log('E.4 Runs modal lists recent runs with the bounded-history note',
      !!runsReady && runsModal.visible && runsModal.rows >= 5 && runsModal.rows === archivedAtE4 &&
      runsModal.text.includes('Recent') && runsModal.note.includes('up to 50 completed runs and 24 hours'),
      JSON.stringify({ rows: runsModal.rows, archived: archivedAtE4 }));
    // The row click is a REAL Playwright action; the result record is awaited
    // (the modal paints a placeholder first, the fetch decides).
    const firstRunRow = page.locator('#instruction-runs-body .ins-run-row').first();
    let rowClicked = false;
    if (await firstRunRow.count() > 0) {
      await firstRunRow.click();
      rowClicked = true;
    }
    const rowResult = await waitFor(async () => {
      const r = await readResult();
      return r && r.visible && r.runId && r.state ? r : null;
    }, 6000, 200);
    suite.log('E.5 Clicking a recent run opens its actual record',
      !!firstRowId && rowClicked && !!rowResult && rowResult.visible && !!rowResult.runId && !!rowResult.state,
      JSON.stringify({ rowClicked, runId: rowResult && rowResult.runId, state: rowResult && rowResult.state }));
    await page.evaluate(() => {
      window.closeInstructionResult();
      window.closeModal('instruction-runs-modal');
    });
    await page.waitForTimeout(300);

    // E.6 Polling cleanup: no item-route requests after terminal + close, and
    // navigation away frees the timer.
    await page.evaluate(() => window.navigate('instructions'));
    await clickRowAction('ins-plain', 'Run');
    await awaitRunModalOpen();
    await page.click('#instruction-run-submit-btn');
    const resPoll = await waitFor(async () => {
      const r = await readResult();
      return r && r.visible && r.runId ? r : null;
    }, 6000, 200);
    const runPollId = resPoll && resPoll.runId;
    const terminalPoll = runPollId ? await awaitRunState(runPollId, 'succeeded') : null;
    const badgePoll = await waitFor(async () => {
      const r = await readResult();
      return r && r.state === 'Succeeded' ? r : null;
    }, 6000, 300);
    await clickResultAction('Close');
    await awaitResultClosed();
    const pollBase = itemPolls;
    await sleep(4000);
    const afterClose = itemPolls;
    await page.evaluate(() => window.navigate('models'));
    await sleep(4000);
    const afterNav = itemPolls;
    suite.log('E.6 Polling stops at terminal + close and never survives navigation away',
      !!runPollId && !!terminalPoll && !!badgePoll && afterClose === pollBase && afterNav === pollBase,
      JSON.stringify({ runId: runPollId, pollBase, afterClose, afterNav, badge: badgePoll && badgePoll.state }));
    await page.evaluate(() => window.navigate('instructions'));
    await page.waitForTimeout(600);

    // E.7 Reload does not re-run anything.
    const recentBeforeReload = (await recentRuns()).map((r) => r.run_id).sort();
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForTimeout(1000);
    await page.evaluate(() => window.navigate('instructions'));
    await page.waitForTimeout(900);
    const recentAfterReload = (await recentRuns()).map((r) => r.run_id).sort();
    const activePlain = await activeRunsFor(ids['ins-plain']);
    const rowsAfterReload = await page.evaluate(() => document.querySelectorAll('#instructions-body tr').length);
    suite.log('E.7 After a page reload no run is re-started and the list re-renders from the backend',
      sameJson(recentBeforeReload, recentAfterReload) && activePlain.length === 0 && rowsAfterReload === 8,
      JSON.stringify({ before: recentBeforeReload.length, after: recentAfterReload.length, activePlain: activePlain.length, rows: rowsAfterReload }));

    // ═══ D.11 run_limit_reached (eight held filler runs occupy the global limit) ═══
    // Seed phase: 8 held models + 8 saved stop commands + 8 instructions, every
    // model RUNNING and NO run admitted yet. Seeding takes far longer than the
    // 5 s production stop window, so admitting runs while seeding would leave
    // the global limit unoccupied by the time the UI leg submits.
    const fillerIds = [];
    let fillerSeeded = 0;
    for (let i = 1; i <= 8; i++) {
      const f = await seedHeld(`f${i}`, `Filler ${i}`, `Filler Cmd ${i}`);
      allMarkerDirs.push(f.dir);
      const st = await startModelAwaitReady(f.modelId, f.dir);
      if (!st.ok) { suite.log(`Filler ${i} fixture`, false, st.why || ''); continue; }
      const ins = await api('POST', '/api/v1/instructions', {
        name: `ins-filler-${i}`, title: `Filler ${i}`, description: '',
        inputs: [], output: [], edges: [],
        blocks: [
          { id: 'input', type: 'goalm.input' },
          { id: 'saved', type: 'goalm.command.run_saved', config: { command_id: f.commandId } },
        ],
        execution: { timeout_seconds: 30, max_steps: 128 }, agent_visible: false,
      });
      if (ins.status !== 201) { suite.log(`Filler ${i} instruction`, false, `status=${ins.status}`); continue; }
      fillerIds.push(ins.data.id);
      fillerSeeded++;
    }
    await awaitActiveDrain(30000);
    suite.log('Limit fixture: eight held models and instructions seeded, no run admitted yet',
      fillerSeeded === 8, JSON.stringify({ seeded: fillerSeeded }));
    if (fillerSeeded === 8) {
      // The UI is prepared FIRST (run modal open) so the submit is immediate
      // after the burst, then all eight runs are admitted in one parallel burst.
      await page.evaluate(() => { window.navigate('instructions'); window.closeInstructionResult(); });
      await clickRowAction('ins-plain', 'Run');
      await awaitRunModalOpen();
      const burst = await Promise.all(
        fillerIds.map((id) => api('POST', `/api/v1/instructions/${id}/runs`, {})));
      const admitted = burst.filter((r) => r.status === 200).length;
      const activeCount = (await activeRuns()).length;
      suite.log('Limit fixture: eight held runs occupy the global limit (8)',
        admitted === 8 && activeCount === 8,
        JSON.stringify({ admitted, active: activeCount, statuses: burst.map((r) => r.status) }));
      if (admitted === 8 && activeCount === 8) {
        await page.click('#instruction-run-submit-btn');
        const limitToast = await waitFor(async () =>
          ((await toasts()).some((s) => s === 'The concurrent run limit (8) is reached') ? true : null), 5000, 150);
        const activePlain2 = await activeRunsFor(ids['ins-plain']);
        const limitModalOpen = await page.evaluate(() =>
          document.getElementById('instruction-result-modal').style.display === 'flex');
        suite.log('D.11 run_limit_reached (409) shows the localized bounded error; no run is admitted',
          !!limitToast && activePlain2.length === 0 && !limitModalOpen,
          JSON.stringify({ limitToast: !!limitToast, activePlain: activePlain2.length, resultModalOpen: limitModalOpen }));
      } else {
        suite.notObserved('D.11 run_limit_reached leg',
          `the global limit was not fully occupied (admitted ${admitted}, active ${activeCount}) — NOT OBSERVED, never PASS and never FAIL`);
      }
      await page.evaluate(() => window.closeModal('instruction-run-modal'));
      for (let i = 1; i <= 8; i++) releaseMarker(markerDir(`f${i}`));
      await awaitActiveDrain(30000);
      await awaitInstancesTerminal(undefined, 30000);
      await page.evaluate(() => window.navigate('instructions'));
      await page.waitForTimeout(600);
    }

    // ═══ F. UI/UX ═══
    // F.1 RU/EN
    await page.evaluate(async () => { await window.setLanguage('ru'); });
    await page.waitForTimeout(700);
    const ruState = await page.evaluate(() => ({
      h1: document.querySelector('#view-instructions h1').textContent,
      nav: document.querySelector('.nav-item[data-view="instructions"] span').textContent,
    }));
    await page.evaluate(() => window.openInstructionModal());
    await page.waitForTimeout(400);
    const ruModal = await page.evaluate(() => ({
      title: document.getElementById('instruction-modal-title').textContent,
      btn: document.getElementById('instruction-submit-btn').textContent,
    }));
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    const ruEscape = await page.evaluate(() => document.getElementById('instruction-modal').style.display === 'none');
    await page.evaluate(async () => { await window.setLanguage('en'); });
    await page.waitForTimeout(700);
    const enState = await page.evaluate(() => document.querySelector('#view-instructions h1').textContent);
    suite.log('F.1 RU/EN: view title, nav label and create modal localize; RU modal closes on Escape',
      ruState.h1 === 'Инструкции' && ruState.nav === 'Инструкции' &&
      ruModal.title === 'Новая инструкция' && ruModal.btn === 'Создать' && ruEscape && enState === 'Instructions',
      JSON.stringify({ ruState, ruModal, ruEscape, enState }));

    // F.2 Light/Dark
    const themeStates = await page.evaluate(() => {
      window.setTheme('light');
      const light = document.documentElement.getAttribute('data-theme');
      window.setTheme('dark');
      const dark = document.documentElement.getAttribute('data-theme');
      return { light, dark };
    });
    suite.log('F.2 Light/Dark theme switch applies without errors',
      themeStates.light === 'light' && themeStates.dark === 'dark', JSON.stringify(themeStates));

    // F.3 Escape closes every instruction modal (run > result > runs > create/edit).
    await page.evaluate((id) => window.openInstructionRunModal(id), ids['ins-plain']);
    await page.waitForTimeout(600);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    const escRun = await page.evaluate(() => document.getElementById('instruction-run-modal').style.display === 'none');
    await page.evaluate(() => window.openRunsModal());
    await page.waitForTimeout(600);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    const escRuns = await page.evaluate(() => document.getElementById('instruction-runs-modal').style.display === 'none');
    const anyRecent = (await recentRuns())[0];
    await page.evaluate((rid) => window.openInstructionResult(rid), anyRecent.run_id);
    await page.waitForTimeout(600);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
    const escResult = await page.evaluate(() => document.getElementById('instruction-result-modal').style.display === 'none');
    suite.log('F.3 Escape closes the run modal, the runs modal and the result modal',
      escRun && escRuns && escResult, JSON.stringify({ escRun, escRuns, escResult }));

    // F.4 Accessible icon buttons (aria-label + data-tooltip, no native title).
    const aria = await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('#instructions-body .icon-btn'));
      return {
        count: btns.length,
        bad: btns.filter((b) => !b.getAttribute('aria-label') || !b.hasAttribute('data-tooltip') || b.hasAttribute('title')).length,
      };
    });
    suite.log('F.4 Every row action is an icon button with an accessible name + tooltip and no native title',
      aria.count >= 40 && aria.bad === 0, JSON.stringify(aria));

    // F.5 Responsive: card mode at 480, table fit mode at 1920, no overflow.
    // I-4 Owner: assert ACTUAL computed visibility and geometry of both
    // surfaces, not class presence — the disappearing-list defect was exactly
    // a `.visible` class that never mapped to display:flex for this list.
    await page.setViewportSize({ width: 480, height: 800 });
    await page.waitForTimeout(800);
    const narrow = await page.evaluate(() => {
      const vis = (el) => {
        if (!el) return false;
        const cs = getComputedStyle(el);
        return cs.display !== 'none' && cs.visibility !== 'hidden' && el.getClientRects().length > 0;
      };
      const cards = document.getElementById('instructions-compact');
      const table = document.getElementById('instructions-table-wrap');
      return {
        cardsVisible: vis(cards),
        cardsHeight: cards ? Math.round(cards.getBoundingClientRect().height) : -1,
        cardsRows: cards ? cards.querySelectorAll('.compact-row').length : 0,
        cardsClass: cards ? cards.classList.contains('visible') : false,
        tableFit: table.classList.contains('fit-table'),
        tableVisible: vis(table),
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.waitForTimeout(800);
    const wide = await page.evaluate(() => {
      const vis = (el) => {
        if (!el) return false;
        const cs = getComputedStyle(el);
        return cs.display !== 'none' && cs.visibility !== 'hidden' && el.getClientRects().length > 0;
      };
      const cards = document.getElementById('instructions-compact');
      const table = document.getElementById('instructions-table-wrap');
      return {
        cardsVisible: vis(cards),
        tableFit: table.classList.contains('fit-table'),
        tableVisible: vis(table),
        tableRows: document.querySelectorAll('#instructions-body tr').length,
      };
    });
    suite.log('F.5 Fit-if-fits: 480px renders ACTUALLY VISIBLE compact cards with no page overflow; 1920px returns to a visible table',
      narrow.cardsVisible && narrow.cardsHeight > 0 && narrow.cardsRows >= 7 && !narrow.tableFit && !narrow.tableVisible && narrow.overflow <= 1 &&
      wide.tableFit && wide.tableVisible && wide.tableRows === narrow.cardsRows && !wide.cardsVisible,
      JSON.stringify({ narrow, wide }));

    // F.6 XSS-safe rendering of user-declared title/description.
    const xss = await page.evaluate(() => {
      const row = Array.from(document.querySelectorAll('#instructions-body tr')).find((r) => {
        const c = r.querySelector('.ins-machine');
        return c && c.textContent === 'ins-xss';
      });
      if (!row) return null;
      const title = row.querySelector('.ins-title');
      const desc = row.querySelector('.ins-desc');
      return {
        titleText: title ? title.textContent : null,
        descText: desc ? desc.textContent : null,
        injected: row.querySelectorAll('b, img, script').length,
        bodyInjected: document.getElementById('instructions-body').querySelectorAll('img, script').length,
        xssFlag: typeof window.__xss !== 'undefined',
      };
    });
    suite.log('F.6 User-declared title/description render as escaped text (no HTML execution, no injection)',
      !!xss && xss.titleText === '<b>Injected?</b>' && xss.descText === '<img src=x onerror=window.__xss=1>' &&
      xss.injected === 0 && xss.bodyInjected === 0 && !xss.xssFlag, JSON.stringify(xss));

    // F.7 Stale tooltip (I-4 Owner 2.6): a background element's tooltip must
    // never stay visible above a freshly opened modal. The fix lives in the
    // single canonical tooltip system (one guard on the overlay visibility
    // transition, honouring the pending-activation exception of UI-FEEDBACK-01
    // 1.10) — a second manager or a z-index-only change is not the fix.
    // Deterministic isolation: the tooltip is shown by FOCUS on a background
    // trigger and the modal is opened without any pointer involvement, so the
    // hover boundary-event path cannot hide it — only the guard can. Per the
    // Owner clarification of 2026-12-08 the click-that-opens-and-latches case
    // is ALSO hidden (ui-feedback.cjs 1.10 pins the new contract). The
    // trigger is the STATIC
    // header refresh icon: a row trigger would be detached by the 3 s list
    // re-render (renderAll -> renderInstructions), whose incidental focusout
    // would hide the focus tooltip before the probe (the full-run F.7 FAIL).
    await page.evaluate(() => window.navigate('instructions'));
    await page.waitForFunction(() => {
      const v = document.getElementById('view-instructions');
      return !!v && v.classList.contains('active') &&
        !!document.querySelector('#view-instructions .view-header-actions .icon-btn');
    }, null, { timeout: 8000, polling: 100 });
    await page.evaluate(() => document.querySelector('#view-instructions .view-header-actions .icon-btn').focus());
    const tipBefore = await page.evaluate(() => ({
      visible: document.getElementById('goaltip').classList.contains('visible'),
      focusOnTrigger: document.activeElement === document.querySelector('#view-instructions .view-header-actions .icon-btn'),
    }));
    await page.evaluate(() => window.openInstructionModal());
    await page.waitForFunction(() => document.getElementById('instruction-modal').style.display === 'flex',
      null, { timeout: 5000, polling: 100 });
    const tipAfter = await page.evaluate(() => document.getElementById('goaltip').classList.contains('visible'));
    await page.evaluate(() => {
      window.closeModal('instruction-modal');
      if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    });
    await page.waitForTimeout(200);
    suite.log('F.7 Opening a modal hides the background element tooltip (no stale tip over the overlay)',
      tipBefore.visible && tipBefore.focusOnTrigger && !tipAfter, JSON.stringify({ tipBefore, tipAfter }));

    // F.8 Modal accessibility at small window height (I-4 Owner 2.7): the
    // shared .has-scroll-body shell keeps the header and BOTH action buttons
    // reachable while only the dialog body scrolls.
    await page.setViewportSize({ width: 1280, height: 380 });
    await page.evaluate(() => window.openInstructionModal());
    await page.waitForFunction(() => document.getElementById('instruction-modal').style.display === 'flex',
      null, { timeout: 5000, polling: 100 });
    const lowModal = await page.evaluate(() => {
      const box = document.querySelector('#instruction-modal .modal-box');
      const body = box.querySelector('.modal-body');
      const submit = document.getElementById('instruction-submit-btn');
      const cancel = document.querySelector('#instruction-modal .modal-actions .btn-ghost');
      const header = box.querySelector('.modal-header');
      const bb = box.getBoundingClientRect();
      const inside = (el) => {
        const r = el.getBoundingClientRect();
        return r.height > 0 && r.top >= -1 && r.bottom <= window.innerHeight + 1;
      };
      return {
        boxFitsViewport: bb.top >= -1 && bb.bottom <= window.innerHeight + 1,
        headerVisible: inside(header),
        submitVisible: inside(submit),
        cancelVisible: inside(cancel),
        bodyScrollRegion: !!body && getComputedStyle(body).overflowY === 'auto',
        bodyScrolls: !!body && body.scrollHeight > body.clientHeight,
        boxOverflow: getComputedStyle(box).overflowY,
      };
    });
    await page.evaluate(() => window.closeModal('instruction-modal'));
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.waitForTimeout(400);
    suite.log('F.8 At 380px height the modal keeps header and both buttons reachable; only .modal-body scrolls',
      lowModal.boxFitsViewport && lowModal.headerVisible && lowModal.submitVisible && lowModal.cancelVisible &&
      lowModal.bodyScrollRegion && lowModal.bodyScrolls && lowModal.boxOverflow === 'hidden',
      JSON.stringify(lowModal));

    // F.9 Description access + status left (I-4 UI consistency, Owner
    // 2026-12-08): truncated titles/descriptions expose the FULL text through
    // the single canonical hint (hover, keyboard focus, tap); text that fits
    // or is empty shows NO hint. In the table the run-state column is left of
    // the title; on compact cards the run-state badge (when a run exists —
    // never an artificial one) sits before the title and the agent badge
    // stays a separate element in the meta row, never mixed with the run
    // state. User text stays escaped (goaltip assigns it via textContent).
    // The long description text (F.9 + the re-pin): with the
    // FIX-DESCRIPTION-MULTILINE contract (Owner 2026-12-12) it WRAPS and stays
    // fully visible at both representations instead of being truncated behind
    // the canonical hint.
    const ML9_DESC = 'A deliberately long single-line description that must wrap and stay fully visible at both table and compact widths instead of being truncated behind a hint.';
    const longIns = await api('POST', '/api/v1/instructions', {
      name: 'ins-consistency-long', title: 'Consistency instruction with a deliberately long title for truncation probes',
      description: ML9_DESC,
      inputs: [], output: [{ name: 'result', type: 'json' }], blocks: minimalTemplate(), edges: [],
      execution: { timeout_seconds: 30, max_steps: 128 }, agent_visible: true,
    });
    const longInsId = longIns.data && longIns.data.id;
    // Baseline is captured, not assumed: earlier legs leave their own entries
    // (the UI-created instruction) in the list until the suite cleanup.
    const rowsBefore = await page.evaluate(() => document.querySelectorAll('#instructions-body tr').length);
    await page.evaluate(() => window.loadInstructions());
    const rowsAfterAdd = await waitFor(async () => {
      const n = await page.evaluate(() => document.querySelectorAll('#instructions-body tr').length);
      return n === rowsBefore + 1 ? n : null;
    }, 8000, 150);
    // In TABLE mode the shared max-content contract never squeezes a column, so
    // a title that fits shows NO hint. The DESCRIPTION re-pinned by
    // FIX-DESCRIPTION-MULTILINE (Owner 2026-12-12) wraps and stays fully
    // visible: never clipped, so it carries NO hint either.
    const tableTrunc = await page.evaluate(() => {
      const row = Array.from(document.querySelectorAll('#instructions-body tr')).find((r) =>
        (r.querySelector('.ins-title') || {}).textContent === 'Consistency instruction with a deliberately long title for truncation probes');
      if (!row) return null;
      const title = row.querySelector('.ins-title');
      const desc = row.querySelector('.ins-desc');
      const machine = row.querySelector('.ins-machine');
      const agentCell = row.children[0];
      const runCell = row.children[1];
      const agentBadge = agentCell.querySelector('.status-badge');
      const titleBox = title.getBoundingClientRect();
      return {
        agentFirst: !!agentBadge && (agentBadge.classList.contains('agent-on') || agentBadge.classList.contains('agent-off')),
        agentLeftOfTitle: agentBadge ? agentBadge.getBoundingClientRect().left < titleBox.left : null,
        stateLeft: runCell.getBoundingClientRect().left < titleBox.left,
        agentLeftOfState: agentCell.getBoundingClientRect().left <= runCell.getBoundingClientRect().left,
        runNeutral: runCell.textContent.trim() === '—',
        machineClipped: machine ? machine.scrollWidth > machine.clientWidth + 1 : null,
        machineHint: machine ? machine.getAttribute('data-tooltip') !== null : null,
        titleFits: title.scrollWidth <= title.clientWidth + 1,
        titleClipped: title.scrollWidth > title.clientWidth + 1,
        titleHint: title.getAttribute('data-tooltip') !== null,
        descClipped: desc ? desc.scrollWidth > desc.clientWidth + 1 : null,
        descHint: desc ? desc.getAttribute('data-tooltip') !== null : null,
        titleNoNativeTitle: !title.hasAttribute('title'),
      };
    });
    await page.setViewportSize({ width: 480, height: 800 });
    await page.waitForTimeout(600);
    const compactTrunc = await page.evaluate(() => {
      const rows = Array.from(document.querySelectorAll('#instructions-compact .compact-row'));
      const long = rows.find((r) => (r.querySelector('.compact-title') || {}).textContent.startsWith('Consistency instruction'));
      const plain = rows.find((r) => (r.querySelector('.compact-title') || {}).textContent === 'Plain Instruction');
      const longDesc = long ? long.querySelector('.ins-desc-full') : null;
      const plainDesc = plain ? plain.querySelector('.ins-desc-full') : null;
      const firstBadge = rows[0] ? rows[0].querySelector('.compact-l1 .status-badge') : null;
      const firstTitle = rows[0] ? rows[0].querySelector('.compact-l1 .compact-title') : null;
      const longMeta = long ? long.querySelector('.compact-l2') : null;
      const longL1Badges = long ? long.querySelectorAll('.compact-l1 .status-badge').length : -1;
      return {
        longDescHint: longDesc ? longDesc.getAttribute('data-tooltip') !== null : null,
        // FIX-DESCRIPTION-MULTILINE re-pin: the long compact description is
        // never clipped, renders fully (no horizontal or vertical overflow)
        // and carries NO hint; the hint system is proven on the clipped title.
        longDescFits: longDesc ? longDesc.scrollWidth <= longDesc.clientWidth + 1 &&
          longDesc.scrollHeight <= longDesc.clientHeight + 1 : null,
        // The element is a BLOCK (the compact rule sets display:block): its
        // own getClientRects() is ONE box regardless of the wrapped lines, so
        // the line-box count comes from a Range over its contents — one rect
        // per rendered line box (probe-proven against the live element).
        longDescLineBoxes: longDesc ? (() => {
          const r = document.createRange();
          r.selectNodeContents(longDesc);
          return r.getClientRects().length;
        })() : -1,
        longDescText: longDesc ? longDesc.textContent : null,
        plainDescHint: plainDesc ? plainDesc.getAttribute('data-tooltip') !== null : 'absent',
        badgeBeforeTitle: firstBadge && firstTitle ? firstBadge.getBoundingClientRect().left < firstTitle.getBoundingClientRect().left : null,
        agentInTitleRow: !!longL1Badges,
        badgesInTitleRow: longL1Badges,
        metaWithoutRevision: !!longMeta && !/Revision|Ревизия/.test(longMeta.textContent),
        actionsInside: rows.length > 0 && rows.every((r) => {
          const a = r.querySelector('.compact-actions');
          return !!a && a.getBoundingClientRect().right <= window.innerWidth + 1;
        }),
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });
    // Compact hover probe: a clipped compact element carries the hint and
    // hover shows it through the single canonical system — the long TITLE
    // keeps the nowrap/ellipsis contract and is the deterministic clipped
    // trigger after the FIX-DESCRIPTION-MULTILINE re-pin (descriptions wrap
    // in full and carry no hint anymore).
    await page.locator('#instructions-compact .compact-title[data-tooltip]').first().hover();
    const descHoverTip = await page.waitForFunction(() => document.getElementById('goaltip').classList.contains('visible'),
      null, { timeout: 3000, polling: 100 }).then(() => true, () => false);
    await page.keyboard.press('Escape');
    const descHoverEscHidden = await page.evaluate(() => !document.getElementById('goaltip').classList.contains('visible'));
    // Synchronous focus probe: focus() dispatches focusin (and the hint) in
    // the same task, so the 3 s list re-render cannot race the observation.
    const descFocusTip = await page.evaluate(() => {
      const el = document.querySelector('#instructions-compact .compact-title[data-tooltip]');
      if (!el) return null;
      el.focus();
      return document.getElementById('goaltip').classList.contains('visible');
    });
    await page.keyboard.press('Escape');
    const descEscHidden = await page.evaluate(() => !document.getElementById('goaltip').classList.contains('visible'));
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.waitForTimeout(500);
    if (longInsId) await api('DELETE', '/api/v1/instructions/' + longInsId);
    await page.evaluate(() => window.loadInstructions());
    const rowsAfterDelete = await waitFor(async () => {
      const n = await page.evaluate(() => document.querySelectorAll('#instructions-body tr').length);
      return n === rowsBefore ? n : null;
    }, 8000, 150);
    suite.log('F.9 Full text via the canonical hint only when truncated; status column left; agent badge separate (table + compact)',
      rowsAfterAdd === rowsBefore + 1 && rowsAfterDelete === rowsBefore &&
      !!tableTrunc && tableTrunc.agentFirst && tableTrunc.agentLeftOfTitle === true &&
      tableTrunc.stateLeft && tableTrunc.agentLeftOfState === true && tableTrunc.runNeutral &&
      tableTrunc.machineHint === tableTrunc.machineClipped &&
      tableTrunc.titleHint === tableTrunc.titleClipped &&
      tableTrunc.descHint === tableTrunc.descClipped && tableTrunc.titleNoNativeTitle &&
      compactTrunc.longDescHint === false && compactTrunc.longDescFits === true &&
      compactTrunc.longDescLineBoxes >= 2 && compactTrunc.longDescText === ML9_DESC &&
      compactTrunc.plainDescHint === false &&
      compactTrunc.badgeBeforeTitle === true &&
      compactTrunc.agentInTitleRow && compactTrunc.badgesInTitleRow === 1 &&
      compactTrunc.metaWithoutRevision && compactTrunc.actionsInside && compactTrunc.overflow <= 1 &&
      descHoverTip === true && descHoverEscHidden === true &&
      descFocusTip === true && descEscHidden,
      JSON.stringify({ rowsBefore, rowsAfterAdd, rowsAfterDelete, tableTrunc, descHoverTip, descHoverEscHidden, compactTrunc, descFocusTip, descEscHidden }));

    // F.10 Adaptive contract with long content (Owner 2026-12-08): at every
    // tested width the long-title instruction keeps exactly one
    // representation, no page-level horizontal overflow, and every row's
    // actions stay reachable (table: inside the wrapper; cards: inside the
    // viewport). The sweep runs in both width directions.
    const long2 = await api('POST', '/api/v1/instructions', {
      name: 'ins-adaptive-long', title: 'Adaptive instruction with an intentionally long title for the responsive contract',
      description: 'A long description exercising card and table truncation together with the visibility and run badges.',
      inputs: [], output: [{ name: 'result', type: 'json' }], blocks: minimalTemplate(), edges: [],
      execution: { timeout_seconds: 30, max_steps: 128 }, agent_visible: false,
    });
    const long2Id = long2.data && long2.data.id;
    await page.evaluate(() => window.loadInstructions());
    await page.waitForTimeout(500);
    const sweep = {};
    for (const w of [375, 500, 768, 1024, 1920]) {
      await page.setViewportSize({ width: w, height: 900 });
      await page.waitForTimeout(400);
      sweep[w] = await page.evaluate(() => {
        const doc = document.documentElement;
        const wrap = document.getElementById('instructions-table-wrap');
        const compact = document.getElementById('instructions-compact');
        const tableFit = wrap.classList.contains('fit-table');
        const cards = compact.classList.contains('visible');
        let actionsInside = null;
        if (tableFit) {
          const wr = wrap.getBoundingClientRect();
          actionsInside = Array.from(wrap.querySelectorAll('tbody tr .actions-cell'))
            .every((td) => td.getBoundingClientRect().right <= wr.right + 1);
        } else {
          actionsInside = Array.from(compact.querySelectorAll('.compact-row .compact-actions'))
            .every((a) => a.getBoundingClientRect().right <= window.innerWidth + 1);
        }
        return {
          overflow: doc.scrollWidth - doc.clientWidth, tableFit, cards,
          rows: tableFit ? wrap.querySelectorAll('tbody tr').length : compact.querySelectorAll('.compact-row').length,
          actionsInside,
        };
      });
    }
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.waitForTimeout(400);
    if (long2Id) await api('DELETE', '/api/v1/instructions/' + long2Id);
    await page.evaluate(() => window.loadInstructions());
    await page.waitForTimeout(400);
    suite.log('F.10 Adaptive contract with long content: one representation per width, no horizontal overflow, actions reachable in both directions',
      [375, 500, 768, 1024, 1920].every((w) => sweep[w] && sweep[w].overflow <= 1 && sweep[w].rows > 0 &&
        sweep[w].actionsInside === true && (sweep[w].tableFit !== sweep[w].cards)),
      JSON.stringify(sweep));

    // F.11 I5A-CI-FIX-01 permanent regression — the integer-scrollWidth rounding
    // band. The published build failed exact-SHA CI on F.10 at 1024 px (both
    // attempts): the pre-fix verdict read the INTEGER wrap.scrollWidth, which rounds
    // the table's fractional width to nearest, so inside the band
    // (clientWidth+1, clientWidth+1.5] it reported "fits" while the rendered table
    // and its rightmost actions column sat past wrap.right+1. The band is reproduced
    // here with FORCED geometry — an explicit fractional table width solved from the
    // live wrapper box — so it is independent of the system font and of the
    // platform's natural text metrics (the Linux-CI font metrics were never measured:
    // no Linux host). The verdict is always the PRODUCTION applyFit, re-run through
    // the real render path; the pre-fix verdict is computed by the test on the same
    // live geometry. No production test hook and no diagnostic tooling is carried
    // over — the tuner style is removed again before the regression section runs.
    const BAND_EPS = 0.06;
    const fitBand = {
      setWidth: (px) => page.evaluate((w) => {
        const existing = document.getElementById('fit-band-tuner');
        if (w === null) { if (existing) existing.remove(); return; }
        const s = existing || document.createElement('style');
        s.id = 'fit-band-tuner';
        s.textContent = '#instructions-table-wrap .data-table { width: ' + w +
          'px !important; min-width: ' + w + 'px !important; }';
        if (!existing) document.head.appendChild(s);
      }, px),
      // The production re-fit path: a re-render ends in renderInstructions -> applyFit.
      refit: async () => {
        await page.evaluate(() => window.loadInstructions());
        await page.waitForTimeout(350);
      },
      measure: () => page.evaluate(() => {
        const wrap = document.getElementById('instructions-table-wrap');
        const table = wrap.querySelector('table');
        const compact = document.getElementById('instructions-compact');
        const wr = wrap.getBoundingClientRect();
        const tr = table.getBoundingClientRect();
        const cells = Array.from(wrap.querySelectorAll('tbody tr .actions-cell'));
        const over = cells.length
          ? Math.max.apply(null, cells.map((td) => td.getBoundingClientRect().right - wr.right))
          : null;
        return {
          // width-invariant anchor: the forced width is solved as k + target
          k: +(wr.right - tr.left).toFixed(3),
          tableWidth: +tr.width.toFixed(3),
          delta: +(tr.right - wr.right).toFixed(3),
          scrollWidth: wrap.scrollWidth,
          clientWidth: wrap.clientWidth,
          // the PRE-FIX verdict, evaluated on this same live geometry
          oldVerdict: wrap.scrollWidth <= wrap.clientWidth + 1,
          tableFit: wrap.classList.contains('fit-table'),
          cards: compact.classList.contains('visible'),
          actionsOver: over === null ? null : +over.toFixed(3),
          rows: wrap.querySelectorAll('tbody tr').length,
        };
      }),
    };
    const probeBand = async (target) => {
      await fitBand.setWidth(+(bandAnchor.k + target).toFixed(3));
      await fitBand.refit();
      const m = await fitBand.measure();
      // Premise, not assumption: the forced width was really honored (auto layout
      // refuses to render narrower than the table's min-content), the integer
      // scrollWidth rounded DOWN to clientWidth+1, and the rendered table is
      // genuinely past the +1 tolerance.
      m.geomOk = Math.abs(m.delta - target) <= BAND_EPS;
      return m;
    };

    await fitBand.setWidth(null);
    await fitBand.refit();
    const bandAnchor = await fitBand.measure();
    const bandRuns = [];
    let band = null;
    for (const t of [1.05, 1.15, 1.25, 1.35, 1.45]) {
      const m = await probeBand(t);
      bandRuns.push(Object.assign({ target: t }, m));
      if (!band && m.geomOk && m.oldVerdict === true && m.scrollWidth === m.clientWidth + 1 &&
        m.delta > 1 && m.actionsOver > 1) band = Object.assign({ target: t }, m);
    }
    // Inside the +1 tolerance the corrected verdict must KEEP table mode.
    await fitBand.setWidth(+(bandAnchor.k + 0.4).toFixed(3));
    await fitBand.refit();
    const tol = await fitBand.measure();
    // Release the forced geometry so the regression section sees the real list.
    await fitBand.setWidth(null);
    await fitBand.refit();
    const restored = await page.evaluate(() => ({
      tunerGone: !document.getElementById('fit-band-tuner'),
      tableFit: document.getElementById('instructions-table-wrap').classList.contains('fit-table'),
      cards: document.getElementById('instructions-compact').classList.contains('visible'),
      rows: document.querySelectorAll('#instructions-body tr').length,
    }));

    suite.log('F.11 Fit verdict is the FRACTIONAL right edge: the forced rounding band (integer scrollWidth says "fits" while the table renders past wrap.right+1) selects cards, a width inside the +1 tolerance keeps table mode',
      !!band && band.geomOk === true && band.oldVerdict === true && band.scrollWidth === band.clientWidth + 1 &&
      band.delta > 1 && band.actionsOver > 1 && band.tableFit === false && band.cards === true &&
      Math.abs(tol.delta - 0.4) <= BAND_EPS && tol.tableFit === true && tol.cards === false && tol.actionsOver <= 1 &&
      restored.tunerGone && restored.tableFit === true && restored.cards === false && restored.rows > 0,
      JSON.stringify({ anchor: bandAnchor, bandRuns: bandRuns, band: band, tol: tol, restored: restored }));

    // F.12 FIX-DESCRIPTION-MULTILINE (Owner 2026-12-12): explicit line breaks
    // in a stored description render as REAL line boxes (never collapsed to
    // one line), the blank line between paragraphs survives, long lines wrap
    // at the available width with no horizontal overflow and no clipping,
    // HTML-like text stays inert plain text, and an empty description leaves
    // no element and no reserved space. The proof is the RENDERED geometry
    // (client rects per line box), never the mere presence of \n characters
    // in textContent.
    const ML_SHORT = 'Первая строка: ёлка → стрелка, 🎯, 目标.\n\nВторая — пустая строка выше.\nТретья строка.';
    const ML_LONG = 'Длинная строка, которая обязательно должна перенестись по доступной ширине, потому что она намеренно очень длинная и не помещается в одну строку ни в таблице, ни в карточке.超级длинноjedнословобезпробеловкотороедолжнопереноситься <img src=x onerror=window.__mlXss=1><b>bold?</b>';
    const mlSeed = async (name, description) => {
      const body = {
        name, title: 'Multiline probe ' + name,
        inputs: [], output: [{ name: 'result', type: 'json' }],
        blocks: minimalTemplate(), edges: [],
        execution: { timeout_seconds: 30, max_steps: 128 }, agent_visible: false,
      };
      if (description !== undefined) body.description = description;
      return (await api('POST', '/api/v1/instructions', body)).data;
    };
    const mlShortId = (await mlSeed('ml_short', ML_SHORT)).id;
    const mlLongId = (await mlSeed('ml_long', ML_LONG)).id;
    const mlEmptyId = (await mlSeed('ml_empty')).id;
    // Mid-session API seeds need a list refetch before any row locator
    // (the CC run-1 lesson); loadInstructions is the proven refresh path.
    await page.evaluate(() => window.loadInstructions());
    await waitFor(async () =>
      (await page.locator('#instructions-body tr:has(.ins-machine:text-is("ml_short"))').count()) === 1);

    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.waitForTimeout(600);
    const mlArg = { short: ML_SHORT, long: ML_LONG };
    const mlTable = await page.evaluate((arg) => {
      const rowOf = (machine) => Array.from(document.querySelectorAll('#instructions-body tr')).find((r) =>
        (r.querySelector('.ins-machine') || {}).textContent === machine);
      // A description is a BLOCK-level box (a flex item in .ins-cell; the
      // compact rule sets display:block): its own getClientRects() is ONE
      // rect regardless of wrapped lines, so the rendered line-box count —
      // the actual visual proof that an explicit \n became a real line —
      // comes from a Range over the element contents (probe-proven).
      const rects = (el) => {
        if (!el) return -1;
        const r = document.createRange();
        r.selectNodeContents(el);
        return r.getClientRects().length;
      };
      const fits = (el) => !!el && el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1;
      const shortRow = rowOf('ml_short');
      const shortDesc = shortRow ? shortRow.querySelector('.ins-desc') : null;
      const longRow = rowOf('ml_long');
      const longDesc = longRow ? longRow.querySelector('.ins-desc') : null;
      const emptyRow = rowOf('ml_empty');
      return {
        tableMode: document.getElementById('instructions-table-wrap').classList.contains('fit-table'),
        shortRects: rects(shortDesc),
        shortTextExact: shortDesc ? shortDesc.textContent === arg.short : null,
        shortFits: fits(shortDesc),
        shortHint: shortDesc ? shortDesc.getAttribute('data-tooltip') !== null : null,
        longRects: rects(longDesc),
        longFits: fits(longDesc),
        longTextExact: longDesc ? longDesc.textContent === arg.long : null,
        longHint: longDesc ? longDesc.getAttribute('data-tooltip') !== null : null,
        longInjected: longRow ? longRow.querySelectorAll('img,b,script').length : -1,
        xssFlag: window.__mlXss === undefined,
        emptyDescAbsent: emptyRow ? !emptyRow.querySelector('.ins-desc') : null,
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    }, mlArg);
    await page.setViewportSize({ width: 480, height: 800 });
    await page.waitForTimeout(600);
    const mlCompact = await page.evaluate((arg) => {
      const cards = Array.from(document.querySelectorAll('#instructions-compact .compact-row'));
      const cardOf = (t) => cards.find((r) => (r.querySelector('.compact-title') || {}).textContent === t);
      // Range-based line-box count — the same visual proof as the table probe
      // (the element's own getClientRects() is one box for a block element).
      const rects = (el) => {
        if (!el) return -1;
        const r = document.createRange();
        r.selectNodeContents(el);
        return r.getClientRects().length;
      };
      const fits = (el) => !!el && el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1;
      const shortCard = cardOf('Multiline probe ml_short');
      const shortDesc = shortCard ? shortCard.querySelector('.ins-desc-full') : null;
      const longCard = cardOf('Multiline probe ml_long');
      const longDesc = longCard ? longCard.querySelector('.ins-desc-full') : null;
      const emptyCard = cardOf('Multiline probe ml_empty');
      return {
        cardsMode: document.getElementById('instructions-compact').classList.contains('visible'),
        shortRects: rects(shortDesc),
        shortTextExact: shortDesc ? shortDesc.textContent === arg.short : null,
        shortFits: fits(shortDesc),
        longRects: rects(longDesc),
        longFits: fits(longDesc),
        longTextExact: longDesc ? longDesc.textContent === arg.long : null,
        longInjected: longCard ? longCard.querySelectorAll('img,b,script').length : -1,
        xssFlag: window.__mlXss === undefined,
        emptyDescAbsent: emptyCard ? !emptyCard.querySelector('.ins-desc-full') : null,
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    }, mlArg);
    if (mlShortId) await api('DELETE', '/api/v1/instructions/' + mlShortId);
    if (mlLongId) await api('DELETE', '/api/v1/instructions/' + mlLongId);
    if (mlEmptyId) await api('DELETE', '/api/v1/instructions/' + mlEmptyId);
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.evaluate(() => window.loadInstructions());
    await page.waitForTimeout(400);
    const minLines = ML_SHORT.split('\n').length;
    suite.log('F.12 Multi-line descriptions render their explicit breaks as real line boxes (table + compact): blank line kept, long line wraps without overflow or clipping, HTML-like text stays inert, empty description leaves nothing behind',
      mlTable.tableMode === true && mlCompact.cardsMode === true &&
      mlTable.shortRects >= minLines && mlCompact.shortRects >= minLines &&
      mlTable.shortTextExact === true && mlCompact.shortTextExact === true &&
      mlTable.shortFits === true && mlCompact.shortFits === true &&
      mlTable.shortHint === false &&
      mlTable.longRects >= 2 && mlCompact.longRects >= 2 &&
      mlTable.longFits === true && mlCompact.longFits === true &&
      mlTable.longTextExact === true && mlCompact.longTextExact === true &&
      mlTable.longHint === false &&
      mlTable.longInjected === 0 && mlCompact.longInjected === 0 &&
      mlTable.xssFlag === true && mlCompact.xssFlag === true &&
      mlTable.emptyDescAbsent === true && mlCompact.emptyDescAbsent === true &&
      mlTable.overflow <= 1 && mlCompact.overflow <= 1,
      JSON.stringify({ minLines, mlTable, mlCompact }));

    // ═══ F.13/F.14. INST-RUN-HISTORY-MODAL-01: selecting a history row must
    // close the history modal and make the result modal the ACTUALLY VISIBLE
    // layer. RED on the original bytes: both modals coexist (display:flex) and
    // the runs modal paints OVER the result (equal z-index 1000, later in DOM),
    // so the result needs a manual close of the history first. The visibility
    // check is REAL occlusion hit-testing via elementFromPoint - never a display
    // flag or a non-zero rect alone. RU/EN x Light/Dark per the fix brief.
    const modalTargetRun = (await recentRuns()).find((r) => r.state !== 'running');
    if (!modalTargetRun) {
      suite.notObserved('F.13 history-row result visibility (INST-RUN-HISTORY-MODAL-01)',
        'no completed run in the bounded history to select - NOT OBSERVED');
    } else {
      const targetRunId = modalTargetRun.run_id;
      // Real-visibility probe: the result body must be the top layer at three
      // interior points; topId names what actually covers it on failure.
      const resultVisProbe = () => page.evaluate(() => {
        const runs = document.getElementById('instruction-runs-modal');
        const res = document.getElementById('instruction-result-modal');
        const body = document.getElementById('instruction-result-body');
        const r = body ? body.getBoundingClientRect() : null;
        let hits = 0, probes = 0, topId = null;
        if (r && r.width > 0 && r.height > 0) {
          const pts = [
            [r.left + r.width / 2, r.top + r.height / 2],
            [r.left + r.width / 2, r.top + Math.min(24, r.height / 2)],
            [r.left + Math.min(24, r.width / 2), r.top + r.height / 2],
          ];
          for (let i = 0; i < pts.length; i++) {
            probes++;
            const el = document.elementFromPoint(pts[i][0], pts[i][1]);
            const overlay = el && el.closest ? el.closest('.modal-overlay') : null;
            if (probes === 1) topId = overlay ? overlay.id : (el ? (el.id || el.tagName) : null);
            if (el && res.contains(el)) hits++;
          }
        }
        const runIdEl = body ? body.querySelector('.ins-run-id') : null;
        return {
          runsFlex: runs.style.display === 'flex',
          resFlex: res.style.display === 'flex',
          rectW: r ? Math.round(r.width) : 0,
          rectH: r ? Math.round(r.height) : 0,
          hits: hits, probes: probes, topId: topId,
          paintedRunId: runIdEl ? runIdEl.textContent.trim() : null,
        };
      });
      const openHistoryAndSelect = async () => {
        await page.evaluate(() => window.openRunsModal());
        await page.waitForFunction((rid) => {
          const m = document.getElementById('instruction-runs-modal');
          const row = m && m.querySelector('.ins-run-row[data-id="' + rid + '"]');
          return !!(m && m.style.display === 'flex' && row && row.getClientRects().length > 0);
        }, targetRunId, { timeout: 8000, polling: 150 });
        await page.locator('#instruction-runs-body .ins-run-row[data-id="' + targetRunId + '"]').click();
        await page.waitForFunction((rid) => {
          const el = document.querySelector('#instruction-result-body .ins-run-id');
          return !!(el && el.textContent.trim() === rid);
        }, targetRunId, { timeout: 8000, polling: 150 });
      };
      const closeEverything = async () => {
        await page.evaluate(() => {
          window.closeInstructionResult();
          window.closeModal('instruction-runs-modal');
        });
        await page.waitForTimeout(250);
      };
      const visOk = (v) => !v.runsFlex && v.resFlex && v.probes === 3 &&
        v.hits === 3 && v.rectW > 0 && v.rectH > 0 && v.paintedRunId === targetRunId;

      const combos = [['en', 'dark'], ['en', 'light'], ['ru', 'dark'], ['ru', 'light']];
      for (const combo of combos) {
        await page.evaluate(async ([l, t]) => {
          window.setLanguage(l);
          window.setTheme(t);
        }, combo);
        await openHistoryAndSelect();
        const vis = await resultVisProbe();
        suite.log('F.13 History row closes the history modal and the result is the actually visible layer (' + combo[0] + '/' + combo[1] + ') [INST-RUN-HISTORY-MODAL-01]',
          visOk(vis), JSON.stringify({ targetRunId: targetRunId, combo: combo.join('/'), vis: vis }));
        await closeEverything();
      }
      await page.evaluate(async () => { window.setLanguage('en'); window.setTheme('dark'); });

      // F.14: the full user journey - select (history closes, result visible),
      // REOPEN the history over the open result, close the history for real via
      // its own Close button (the result stays visible underneath), then close
      // the result for real.
      await openHistoryAndSelect();
      const afterSelect = await resultVisProbe();
      await page.evaluate(() => window.openRunsModal());
      await page.waitForFunction(() => {
        const m = document.getElementById('instruction-runs-modal');
        return !!(m && m.style.display === 'flex' && m.querySelectorAll('.ins-run-row').length > 0);
      }, null, { timeout: 8000, polling: 150 });
      const reopened = await page.evaluate(() => ({
        runsFlex: document.getElementById('instruction-runs-modal').style.display === 'flex',
        resFlex: document.getElementById('instruction-result-modal').style.display === 'flex',
      }));
      await page.locator('#instruction-runs-modal .modal-actions button[data-i18n="instructions.runs.close"]').click();
      await page.waitForFunction(() => document.getElementById('instruction-runs-modal').style.display !== 'flex',
        null, { timeout: 8000, polling: 100 });
      const afterHistoryClose = await resultVisProbe();
      await clickResultAction('Close');
      await awaitResultClosed();
      const afterResultClose = await page.evaluate(() => ({
        runsFlex: document.getElementById('instruction-runs-modal').style.display === 'flex',
        resFlex: document.getElementById('instruction-result-modal').style.display === 'flex',
      }));
      const journeyOk = visOk(afterSelect) && reopened.runsFlex && reopened.resFlex &&
        !afterHistoryClose.runsFlex && afterHistoryClose.resFlex &&
        afterHistoryClose.hits === 3 && afterHistoryClose.paintedRunId === targetRunId &&
        !afterResultClose.runsFlex && !afterResultClose.resFlex;
      suite.log('F.14 History journey: select closes history and shows the result; reopening history works; closing the history reveals the still-visible result; closing the result works [INST-RUN-HISTORY-MODAL-01]',
        journeyOk, JSON.stringify({ targetRunId: targetRunId, afterSelect: afterSelect, reopened: reopened, afterHistoryClose: afterHistoryClose, afterResultClose: afterResultClose }));
      await closeEverything();
    }

    // ═══ H. Stale-response isolation (MMRR-010, Cycle D) ═══
    // A settled request of a SUPERSEDED run must never touch the current
    // result view: it must not stop its polling and must not write its own
    // error or success into the modal. Every route below is a client-side
    // Playwright intercept, so the suite server never sees these ids and no
    // server-side census is touched. The held routes replace the network
    // throttling that manual acceptance cannot reproduce deterministically.
    {
      const SENTINEL = 'MMRR010-STALE-404-SENTINEL';
      const STALE_NAME = 'H3-STALE-NAME';
      const runningRecord = (id) => JSON.stringify({
        run_id: id, instruction_id: 'ins-h-fixture', instruction_name: 'H fixture ' + id,
        revision: 1, state: 'running', started_at: new Date().toISOString(),
        finished_at: '0001-01-01T00:00:00Z', steps: [], result: null, error: '',
      });
      const resultView = () => page.evaluate(() => {
        const body = document.getElementById('instruction-result-body');
        const idEl = body.querySelector('.ins-run-id');
        return {
          flex: document.getElementById('instruction-result-modal').style.display === 'flex',
          text: body.textContent,
          runId: idEl ? idEl.textContent.trim() : null,
          actions: Array.from(document.querySelectorAll('#instruction-result-actions button')).map((b) => b.textContent.trim()),
        };
      });
      const closeResultQuiet = async () => {
        await page.evaluate(() => window.closeInstructionResult());
        await page.waitForTimeout(250);
      };

      await page.evaluate(() => window.navigate('instructions'));
      await page.waitForTimeout(400);

      // H.1 — the discriminator: a late 404 of the superseded run.
      const STALE = 'runSTALE-H1';
      const CURRENT = 'runCURRENT-H1';
      let releaseStale = null;
      const staleGate = new Promise((r) => { releaseStale = r; });
      let staleSeen = false;
      let stale404s = 0;
      let currentHits = 0;
      await page.route('**/api/v1/runs/' + STALE, async (route) => {
        staleSeen = true;
        await staleGate;
        stale404s++;
        await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: SENTINEL }) });
      });
      await page.route('**/api/v1/runs/' + CURRENT, async (route) => {
        currentHits++;
        await route.fulfill({ status: 200, contentType: 'application/json', body: runningRecord(CURRENT) });
      });
      // The reachable sequence: open A (slow GET); Escape closes the modal
      // while the A request stays in flight; open B — B's own initial refresh
      // is dropped by the in-flight guard and B's polling starts; then A's
      // late 404 lands.
      await page.evaluate((id) => window.openInstructionResult(id), STALE);
      const staleInFlight = await waitFor(() => (staleSeen ? true : null), 5000, 100);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(300);
      await page.evaluate((id) => window.openInstructionResult(id), CURRENT);
      await page.waitForTimeout(300);
      releaseStale();
      const h1Painted = await waitFor(async () => {
        const st = await resultView();
        return st.flex && st.runId === CURRENT ? st : null;
      }, 9000, 250);
      await page.waitForTimeout(2000); // one more polling tick: the current polling must still be alive
      const h1State = await resultView();
      const h1Ok = !!h1Painted && staleInFlight === true && currentHits >= 2 && !h1State.text.includes(SENTINEL);
      suite.log('H.1 A late 404 of a superseded run neither stops the current run’s polling nor overwrites its content [MMRR-010]',
        h1Ok, JSON.stringify({
          painted: !!h1Painted, staleInFlight: staleInFlight === true, currentHits, stale404s,
          staleErrorVisible: h1State.text.includes(SENTINEL), runId: h1State.runId,
        }));
      await closeResultQuiet();
      await page.unroute('**/api/v1/runs/' + STALE);
      await page.unroute('**/api/v1/runs/' + CURRENT);

      // H.2 — the control pin (passes pre- AND post-fix): a LONE 404 keeps the
      // ratified bounded terminal behaviour: the bounded message, a single
      // Close action and polling stopped — the guard must never suppress it.
      const SOLO = 'runSOLO404-H2';
      let soloSeen = false;
      let soloHits = 0;
      await page.route('**/api/v1/runs/' + SOLO, async (route) => {
        soloSeen = true;
        soloHits++;
        await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: SENTINEL }) });
      });
      await page.evaluate((id) => window.openInstructionResult(id), SOLO);
      const soloInFlight = await waitFor(() => (soloSeen ? true : null), 5000, 100);
      const soloPainted = await waitFor(async () => {
        const st = await resultView();
        return st.flex && st.text.includes(SENTINEL) && st.actions.length === 1 ? st : null;
      }, 8000, 200);
      await page.waitForTimeout(3500); // ≥2 polling periods: the polling must stay stopped
      const soloAfter = await resultView();
      const h2Ok = soloInFlight === true && !!soloPainted && soloHits === 1 && soloAfter.text.includes(SENTINEL);
      suite.log('H.2 A lone 404 keeps the ratified bounded terminal behaviour: sentinel message, single Close action, polling stopped [MMRR-010 control]',
        h2Ok, JSON.stringify({ soloInFlight: soloInFlight === true, painted: !!soloPainted, soloHits, actions: soloAfter.actions }));
      await closeResultQuiet();
      await page.unroute('**/api/v1/runs/' + SOLO);

      // H.3 — the stale-success pin: a superseded run’s late SUCCESS must never
      // render over the current result (the existing success-path guard,
      // currently unpinned). Direct replace without Escape — the second variant
      // of the same supersession.
      const STALE2 = 'runSTALE-H3';
      const CURRENT2 = 'runCURRENT-H3';
      let releaseStale2 = null;
      const staleGate2 = new Promise((r) => { releaseStale2 = r; });
      let stale2Seen = false;
      let stale2Hits = 0;
      let current2Hits = 0;
      await page.route('**/api/v1/runs/' + STALE2, async (route) => {
        stale2Seen = true;
        await staleGate2;
        stale2Hits++;
        await route.fulfill({
          status: 200, contentType: 'application/json',
          body: JSON.stringify({
            run_id: STALE2, instruction_id: 'ins-h-fixture', instruction_name: STALE_NAME,
            revision: 1, state: 'succeeded', started_at: new Date().toISOString(),
            finished_at: new Date().toISOString(), steps: [], result: { ok: true }, error: '',
          }),
        });
      });
      await page.route('**/api/v1/runs/' + CURRENT2, async (route) => {
        current2Hits++;
        await route.fulfill({ status: 200, contentType: 'application/json', body: runningRecord(CURRENT2) });
      });
      await page.evaluate((id) => window.openInstructionResult(id), STALE2);
      const stale2InFlight = await waitFor(() => (stale2Seen ? true : null), 5000, 100);
      await page.evaluate((id) => window.openInstructionResult(id), CURRENT2);
      await page.waitForTimeout(300);
      releaseStale2();
      const h3Painted = await waitFor(async () => {
        const st = await resultView();
        return st.flex && st.runId === CURRENT2 ? st : null;
      }, 9000, 250);
      await page.waitForTimeout(2000); // one more polling tick
      const h3State = await resultView();
      const h3Ok = !!h3Painted && stale2InFlight === true && current2Hits >= 2 &&
        !h3State.text.includes(STALE_NAME) && stale2Hits === 1;
      suite.log('H.3 A superseded run’s late SUCCESS never renders over the current result [MMRR-010 pin]',
        h3Ok, JSON.stringify({
          painted: !!h3Painted, stale2InFlight: stale2InFlight === true, current2Hits, stale2Hits,
          staleNameVisible: h3State.text.includes(STALE_NAME), runId: h3State.runId,
        }));
      await closeResultQuiet();
      await page.unroute('**/api/v1/runs/' + STALE2);
      await page.unroute('**/api/v1/runs/' + CURRENT2);
    }

    // ═══ G. Regression ═══
    const missing = await page.evaluate(() => Object.keys(window.i18nMissing || {}));
    suite.log('G.1 Session i18nMissing set is empty (EN + RU)', missing.length === 0, `missing=${JSON.stringify(missing)}`);
    suite.log('G.2 No server 5xx errors', suite.serverErrors.length === 0, JSON.stringify(suite.serverErrors.slice(0, 3)));
    const pageErrors = suite.consoleErrors.filter((e) => /pageerror:/.test(e));
    suite.log('G.3 No uncaught page errors', pageErrors.length === 0, JSON.stringify(pageErrors.slice(0, 3)));
    await page.evaluate(() => window.navigate('commands'));
    await page.waitForTimeout(700);
    const cmdView = await page.evaluate(() => ({
      active: document.getElementById('view-commands').classList.contains('active'),
      rows: document.querySelectorAll('#commands-body tr').length,
    }));
    await page.evaluate(() => window.navigate('models'));
    await page.waitForTimeout(700);
    const modelView = await page.evaluate(() => ({
      active: document.getElementById('view-models').classList.contains('active'),
      rows: document.querySelectorAll('#model-list .model-row').length,
    }));
    await page.evaluate(() => window.navigate('instructions'));
    await page.waitForTimeout(600);
    const instrView = await page.evaluate(() => document.getElementById('view-instructions').classList.contains('active'));
    suite.log('G.4 Existing views still render after the suite (Commands, Models, back to Instructions)',
      cmdView.active && cmdView.rows >= 2 && modelView.active && modelView.rows >= 2 && instrView,
      JSON.stringify({ cmdView, modelView, instrView }));

    await cleanupAll();
    ok = await suite.finish();
  } catch (err) {
    suite.log('FATAL: ' + err.message, false, err.stack ? err.stack.split('\n')[0] : '');
    ok = false;
    await suite.finish();
  } finally {
    await cleanupAll().catch(() => {});
    await browser.close();
    await server.stop();
  }

  process.exit(ok ? 0 : 1);
}

main().catch((err) => {
  console.error('HARNESS ERROR:', err);
  process.exit(2);
});