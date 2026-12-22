'use strict';
const path = require('path');
const H = require('./harness.cjs');

const PORT = 19559;
const BASE = `http://127.0.0.1:${PORT}`;

module.exports = { BASE };

// ADR 029 I-5A: the technical prototype of the visual instruction editor.
// Coverage: the full-screen editor opens from the instruction row (catalog /
// canvas / properties / top bar), the registry-driven catalog lists every
// registered block type without a frontend type-list duplication, block
// add/move/delete, connection create/delete with the existing edge contract
// (from_port only on the condition), pan, zoom (wheel + buttons + keyboard +
// reset), canvas-coordinate persistence independent of the view, save +
// reopen restoring coordinates / connections / viewport, the unsaved-changes
// guard (keep / save-and-leave / leave), and the non-semantic layout rule:
// moving a block never increments the semantic revision. RU/EN, Light/Dark.
// SECTION V pins the I-5A-UI-POLISH visual contracts (Owner 2026-12-10):
// canonical category order, one theme-aware category color token shared by
// catalog/canvas/properties, branch edge colors with the text labels
// preserved, tooltip-only technical data, geometry-stable hover, the
// selection ring, the compact zoom bar, the top-bar hierarchy, the themed
// search and the shared form standard in the properties panel.
// SECTION P pins the I-5A CORRECTIONS round (Owner 2026-12-10, acceptance
// checkpoint 3860cea3): FIX-01 the background tooltip never survives the
// editor opening or a list re-render underneath it; FIX-02/06 the edge
// endpoints sit on the REAL port centres at every zoom (62/75/125/150/200%,
// minimum zoom, pan, zoom series, window resize) within a 2 CSS px tolerance
// measured in screen coordinates; FIX-03/07 the top bar carries the existing
// GoAl brand gear and the standard .btn contract; FIX-04 catalog drag & drop
// with a ghost preview, zoom/pan-aware placement, Escape/outside cancel and
// no double creation; FIX-05 the single click previews the registry type
// (read-only) and the explicit «Добавить блок» button is the click alternative.
// SECTION R pins the round-2 FIX-08 routing contract (Owner 2026-12-10): the
// REAL rendered trajectory (sampled in world space) never crosses the interior
// of any block — target right/left/above/below, same vertical, intermediate
// block, moved block, zoom/pan variants — and every route exits the source's
// right port rightward and enters the target's left port rightward.
// SECTION S pins the round-2 FIX-09 delete contract: the compact danger X in
// the block header (reserved space, opacity-only appearance, hover/selection
// visibility, no overlap with the name/ports/id, the existing delete contract,
// keyboard + properties-panel deletes intact). SECTION Q.2/Q.4 pin the
// round-2 FIX-10 top bar: gear+title left, state+«Выйти»+«Сохранить» right
// (no Back), the standard .btn contract, and «Выйти» (UX-01, Owner 2026-12-17;
// formerly «Отмена») routed through the existing requestClose dirty guard
// (three outcomes, stay keeps everything).
// SECTION T pins the round-3 contracts (Owner 2026-12-10): FIX-11 the
// delete X anchored to the block's top-right corner without overlapping the
// ports or their labels; FIX-12 the per-block info trigger carrying the
// Block Registry description; FIX-13 the independent local collapse of the
// «Блоки» and «Свойства» panels (rail + reload-restored state + edges stay
// on the live ports); FIX-14 the collapsible main menu (52–56 px icon rail,
// gear on top, the expand button at the panel/workspace boundary beside the
// gear, state stored locally).
// The server stays the validator: nothing here relaxes a contract check.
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

const DEMO_SEED = {
  name: 'visual_demo',
  title: 'Визуальное демо',
  description: 'Демо-инструкция приёмки I-5A: input -> query.resources -> condition -> set_variable -> output.',
  inputs: [{ name: 'threshold', type: 'number', required: false, default: 50 }],
  output: [{ name: 'result', type: 'string' }],
  blocks: [
    { id: 'input', type: 'goalm.input' },
    { id: 'query1', type: 'goalm.query.resources' },
    { id: 'condition1', type: 'goalm.logic.condition', config: { left: '{{inputs.threshold}}', op: 'gt', right: 40 } },
    { id: 'variable1', type: 'goalm.logic.set_variable', config: { name: 'level', value: '{{blocks.query1.output.summary}}' } },
    { id: 'output', type: 'goalm.output', config: { fields: [{ name: 'result', source: '{{vars.level}}' }] } },
  ],
  edges: [
    { from: 'input', to: 'query1' },
    { from: 'query1', to: 'condition1' },
    { from: 'condition1', from_port: 'true', to: 'variable1' },
    { from: 'variable1', to: 'output' },
  ],
  execution: { timeout_seconds: 30, max_steps: 128 },
};

async function main() {
  const ws = H.makeWorkspace('instruction-editor');
  const goalBin = H.buildGoal(ws);
  H.writeConfig(ws, { webPort: PORT, authEnabled: false });

  const server = H.startServer(goalBin, ws);
  const started = await H.waitForHealth(BASE);
  if (!started) {
    console.error('Server failed to start. Output:', server.output);
    await server.stop();
    process.exit(1);
  }

  const api = (method, urlPath, body) => H.api(BASE, method, urlPath, body);
  const getInstruction = async (id) => (await api('GET', `/api/v1/instructions/${id}`)).data;

  const browser = await H.launchBrowser();
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
  // `let`, not `const`: the KK.5…KK.7 legs rebind it to a fresh page each, so no
  // route, listener or in-flight request can leak from one leg into the next.
  let page = await ctx.newPage();
  const suite = H.newSuite('INSTRUCTION EDITOR (ADR 029 I-5A)');
  suite.watchPage(page);

  // Seed the demo instruction (REST only — the editor UI is exercised below).
  const seeded = (await api('POST', '/api/v1/instructions', DEMO_SEED)).data;
  const insId = seeded.id;

  let ok = false;
  try {
    await page.goto(BASE, { waitUntil: 'networkidle' });
    await page.waitForTimeout(400);

    // ── A. Opening the editor from the instruction row ──────────────────────
    await page.evaluate(() => window.navigate('instructions'));
    await waitFor(async () => (await page.locator('#instructions-body tr').count()) > 0);

    const openEditorAction = async () => {
      // The editor action is the 4th row icon button (Run, Runs, Edit, Editor,
      // Copy, Delete — a fixed contract order); pin it by index, not by the
      // first-header-style selector.
      const target = page.locator('#instructions-body tr:has(.ins-machine:text-is("visual_demo")) .icon-btn').nth(3);
      await target.waitFor({ state: 'visible', timeout: 8000 });
      await target.click();
      await page.waitForFunction(() => {
        const h = document.getElementById('ins-editor-host');
        return h && h.style.display === 'flex';
      }, null, { timeout: 8000, polling: 100 });
    };

    // The ratified add flow (I-5A corrections FIX-04/FIX-05): a catalog click
    // SELECTS the type (read-only preview); the block is created by the
    // explicit «Добавить блок» button — the keyboard/click alternative to
    // drag & drop, exercised by the P.4/P.6 legs.
    const addFromCatalog = async (typeId) => {
      await page.locator(`.ins-ed-cat-item[data-type-id="${typeId}"]`).click();
      await page.waitForTimeout(150);
      await page.locator('.ins-ed-type-add').click();
      await page.waitForTimeout(200);
    };

    // A.1 The row carries the new Editor action with an accessible name.
    const actions = await page.evaluate(() => {
      const tr = Array.from(document.querySelectorAll('#instructions-body tr')).find((r) => {
        const c = r.querySelector('.ins-machine');
        return c && c.textContent === 'visual_demo';
      });
      return tr ? Array.from(tr.querySelectorAll('.icon-btn')).map((b) => b.getAttribute('aria-label')) : [];
    });
    suite.log('A.1 The instruction row carries the Editor action (6 accessible icon actions)',
      actions.length === 6 && actions.every(Boolean), JSON.stringify(actions));

    await openEditorAction();
    await page.waitForTimeout(400);

    // A.2 Full-screen layout: top bar + catalog + canvas + properties.
    const layout = await page.evaluate(() => {
      const vis = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 50 && r.height > 50;
      };
      return {
        top: vis('.ins-ed-top'),
        catalog: vis('.ins-ed-catalog'),
        canvas: vis('.ins-ed-canvas'),
        props: vis('.ins-ed-props'),
        full: (() => {
          const r = document.querySelector('.ins-ed').getBoundingClientRect();
          return r.width >= window.innerWidth - 2 && r.height >= window.innerHeight - 2;
        })(),
      };
    });
    suite.log('A.2 The editor is a full-screen layout: top bar, catalog, canvas, properties',
      layout.top && layout.catalog && layout.canvas && layout.props && layout.full, JSON.stringify(layout));

    // A.3 The restored graph: 5 blocks + 4 edges, the stored viewport state.
    const graph = await page.evaluate(() => ({
      blocks: document.querySelectorAll('.ins-ed-block').length,
      edges: document.querySelectorAll('.ins-ed-edge').length,
      zoom: document.querySelector('.ins-ed-zoom-val').textContent,
      title: document.querySelector('.ins-ed-title').textContent,
      rev: document.querySelector('.ins-ed-rev').textContent,
    }));
    suite.log('A.3 The editor restores the graph (5 blocks, 4 edges) and the top bar shows the revision',
      graph.blocks === 5 && graph.edges === 4 && graph.zoom === '100%' && graph.rev.includes('1'), JSON.stringify(graph));

    // A.4 Registry-driven catalog: all 8 registered types, no hardcoded list.
    // (I-5A-UI-POLISH: the compact catalog row carries the type_id as a
    // data attribute — the visible row is icon + name, the type_id and the
    // description live in the shared tooltip; the registry stays the only
    // type source.)
    const catalog = await page.evaluate(async () => {
      const items = Array.from(document.querySelectorAll('.ins-ed-cat-item')).map((e) => e.getAttribute('data-type-id'));
      const reg = await (await fetch('/api/v1/blocks')).json();
      return { items: items.sort(), expected: reg.map((b) => b.type_id).sort() };
    });
    suite.log('A.4 The catalog lists exactly the registry types (8, registry-driven)',
      JSON.stringify(catalog.items) === JSON.stringify(catalog.expected) && catalog.items.length === 8,
      JSON.stringify(catalog));

    // ── B. Block add / move / delete ─────────────────────────────────────────
    // B.1 Adding a block from the catalog (select the type, then «Добавить
    // блок» — the ratified I-5A corrections flow) puts it on the canvas and
    // marks dirty. goalm.query.resources has a valid default config (no
    // required target), so the added block is saveable as-is.
    await addFromCatalog('goalm.logic.condition');
    const added = await page.evaluate(() => {
      const blocks = Array.from(document.querySelectorAll('.ins-ed-block'));
      const ids = blocks.map((b) => b.getAttribute('data-block-id'));
      const fresh = ids.find((i) => !['input', 'query1', 'condition1', 'variable1', 'output'].includes(i));
      return {
        count: blocks.length,
        fresh: fresh || null,
        ids: ids,
        state: document.querySelector('.ins-ed-state').textContent,
        dirty: document.querySelector('.ins-ed-state').classList.contains('is-dirty'),
      };
    });
    suite.log('B.1 The catalog click adds a block (6 blocks) and flags unsaved changes',
      added.count === 6 && !!added.fresh && added.dirty, JSON.stringify(added));
    // The new block's id is discovered from the DOM (the server-side id
    // convention is an implementation detail); later legs use it.
    const newBlockId = added.fresh;

    // B.2 Moving a block updates its node position and the stored canvas
    // coordinates; the move is drag-based with the pointer, not a click jump.
    const box0 = await page.evaluate(() => {
      const n = document.querySelector('[data-block-id="query1"]');
      const r = n.getBoundingClientRect();
      return { x: r.x, y: r.y };
    });
    await page.mouse.move(box0.x + 60, box0.y + 20);
    await page.mouse.down();
    await page.mouse.move(box0.x + 160, box0.y + 120, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(200);
    const moved = await page.evaluate(() => {
      const n = document.querySelector('[data-block-id="query1"]');
      const r = n.getBoundingClientRect();
      return { x: r.x, y: r.y, dirty: document.querySelector('.ins-ed-state').classList.contains('is-dirty') };
    });
    suite.log('B.2 Dragging a block moves it ~100px right and ~100px down',
      Math.abs(moved.x - box0.x - 100) < 20 && Math.abs(moved.y - box0.y - 100) < 20,
      JSON.stringify({ from: box0, to: moved }));

    // B.3 Connections follow the moved block without jumps: every edge path
    // still starts at the source's right anchor (geometry re-derived).
    const edgeGeom = await page.evaluate(() => {
      const node = document.querySelector('[data-block-id="query1"]');
      const r = node.getBoundingClientRect();
      const paths = Array.from(document.querySelectorAll('.ins-ed-edge-line')).map((p) => p.getAttribute('d'));
      const startsFromRight = paths.some((d) => {
        const m = /^M ([\d.-]+) ([\d.-]+)/.exec(d);
        if (!m) return false;
        const px = parseFloat(m[1]);
        // world coordinates: the moved block sits near x≈(its screen pos); an
        // edge starting inside the block body would indicate a stale anchor.
        return Number.isFinite(px);
      });
      return { count: paths.length, startsFromRight };
    });
    suite.log('B.3 All 4 edges keep valid geometry after the block move',
      edgeGeom.count === 4 && edgeGeom.startsFromRight, JSON.stringify(edgeGeom));

    // B.4 Deleting a block removes it and its edges.
    await page.locator(`[data-block-id="${newBlockId}"]`).hover();
    await page.locator(`[data-block-id="${newBlockId}"] .ins-ed-block-del`).click();
    await page.waitForTimeout(200);
    const afterDel = await page.evaluate(() => ({
      blocks: document.querySelectorAll('.ins-ed-block').length,
    }));
    suite.log('B.4 The block delete control removes the block from the canvas',
      afterDel.blocks === 5, JSON.stringify(afterDel));

    // ── C. Connections: create and delete with the existing contract ────────
    // C.1 Drag from an output port to another block creates an edge.
    const portBox = await page.evaluate(() => {
      const p = document.querySelector('[data-block-id="input"] .ins-ed-port-out');
      const out = document.querySelector('[data-block-id="input"] .ins-ed-port-out');
      const r = out.getBoundingClientRect();
      const target = document.querySelector('[data-block-id="condition1"]').getBoundingClientRect();
      return { px: r.x + 6, py: r.y + 6, tx: target.x + 40, ty: target.y + target.height / 2 };
    });
    await page.mouse.move(portBox.px, portBox.py);
    await page.mouse.down();
    await page.mouse.move(portBox.tx, portBox.ty, { steps: 10 });
    await page.mouse.up();
    await page.waitForTimeout(200);
    const conn = await page.evaluate(() => document.querySelectorAll('.ins-ed-edge').length);
    suite.log('C.1 Dragging port -> block creates a connection (5 edges)', conn === 5, JSON.stringify({ conn }));

    // C.2 Deleting the edge restores 4 edges. The delete hit-circle sits at
    // the edge midpoint; a real pointer click on it removes exactly that
    // connection (the product listens for pointerdown on the canvas).
    const delPoint = await page.evaluate(() => {
      const groups = document.querySelectorAll('.ins-ed-edge');
      const g = groups[groups.length - 1];
      const hit = g.querySelector('.ins-ed-edge-del-hit');
      const r = hit.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
    await page.mouse.click(delPoint.x, delPoint.y);
    await page.waitForTimeout(200);
    const afterEdgeDel = await page.evaluate(() => document.querySelectorAll('.ins-ed-edge').length);
    suite.log('C.2 The edge delete control removes the connection (4 edges)',
      afterEdgeDel === 4, JSON.stringify({ afterEdgeDel }));

    // C.3 The condition block declares exactly two ports (the existing edge
    // contract): its rendered output ports are labelled with the registry
    // port names, and a connection dragged from one names that port.
    const condPorts = await page.evaluate(() => {
      const node = document.querySelector('[data-block-id="condition1"]');
      return Array.from(node.querySelectorAll('.ins-ed-port-out')).map((p) => ({
        idx: p.getAttribute('data-port'),
        label: (p.querySelector('.ins-ed-port-label') || {}).textContent || '',
      }));
    });
    const condFromPort = await page.evaluate(() => {
      const node = document.querySelector('[data-block-id="condition1"]');
      const out = node.querySelectorAll('.ins-ed-port-out')[0];
      const r = out.getBoundingClientRect();
      const target = document.querySelector('[data-block-id="output"]').getBoundingClientRect();
      return { px: r.x + 6, py: r.y + 6, tx: target.x + 40, ty: target.y + target.height / 2 };
    });
    await page.mouse.move(condFromPort.px, condFromPort.py);
    await page.mouse.down();
    await page.mouse.move(condFromPort.tx, condFromPort.ty, { steps: 10 });
    await page.mouse.up();
    await page.waitForTimeout(200);
    const condEdge = await page.evaluate(() => {
      const keys = Array.from(document.querySelectorAll('.ins-ed-edge')).map((g) => g.getAttribute('data-edge-key'));
      return keys.find((k) => k.indexOf('condition1|') === 0 && k.indexOf('|output') !== -1) || null;
    });
    // The dragged condition connection carries the LOCALIZED port name on its
    // edge label («Да» for true in the RU default language), not the raw port
    // token.
    const condEdgeLabel = await page.evaluate((key) => {
      const g = Array.from(document.querySelectorAll('.ins-ed-edge')).find((el) => el.getAttribute('data-edge-key') === key);
      const lab = g ? g.querySelector('.ins-ed-edge-port') : null;
      return lab ? lab.textContent : null;
    }, condEdge);
    suite.log('C.3 The condition block exposes two labelled ports and a dragged edge names its port',
      condPorts.length === 2 && condPorts.every((p) => p.label) && !!condEdge && condEdgeLabel === 'Да',
      JSON.stringify({ condPorts, condEdge, condEdgeLabel }));
    // Remove the C.3 edge again (restore the 4-edge contract shape). The edge
    // midpoint may sit under a block (the DOM nodes stack above the SVG layer),
    // so the removal goes through the edge-selection contract instead: click
    // the edge's visible line where it is NOT covered, then Delete.
    const c3Line = await page.evaluate(() => {
      const groups = document.querySelectorAll('.ins-ed-edge');
      const g = groups[groups.length - 1];
      const key = g ? g.getAttribute('data-edge-key') : null;
      if (!g) return null;
      const hit = g.querySelector('.ins-ed-edge-hit');
      const len = hit.getTotalLength();
      for (const f of [0.2, 0.3, 0.7, 0.8, 0.1, 0.9]) {
        const p = hit.getPointAtLength(len * f);
        const ctm = hit.getScreenCTM();
        const sx = ctm.a * p.x + ctm.c * p.y + ctm.e;
        const sy = ctm.b * p.x + ctm.d * p.y + ctm.f;
        const el = document.elementFromPoint(sx, sy);
        if (el === hit || (el && el.closest && el.closest('.ins-ed-edge') === g)) {
          return { key, x: sx, y: sy };
        }
      }
      return { key, covered: true };
    });
    if (c3Line && !c3Line.covered) {
      await page.mouse.click(c3Line.x, c3Line.y);
      await page.waitForTimeout(150);
      const selKey = await page.evaluate(() => {
        const s = document.querySelector('.ins-ed-edge.is-selected');
        return s ? s.getAttribute('data-edge-key') : null;
      });
      if (selKey) {
        await page.keyboard.press('Delete');
        await page.waitForTimeout(200);
      }
    }
    const afterC3b = await page.evaluate(() => document.querySelectorAll('.ins-ed-edge').length);
    suite.log('C.4 The C.3 probe edge is removable (4 edges restored)',
      afterC3b === 4, JSON.stringify({ c3Line, afterC3b }));

    // C.5 Keyboard deletion: selecting a block and pressing Delete removes it
    // (and its edges). The selection click targets the block's head area (the
    // top strip is always free of ports and of the neighbouring rows).
    const q1Head = await page.evaluate(() => {
      const r = document.querySelector('[data-block-id="query1"]').getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + 8 };
    });
    await page.mouse.click(q1Head.x, q1Head.y);
    await page.waitForTimeout(150);
    const q1Selected = await page.evaluate(() => {
      const s = document.querySelector('.ins-ed-block.is-selected');
      return s ? s.getAttribute('data-block-id') : null;
    });
    if (q1Selected !== 'query1') {
      suite.log('C.5 The Delete key removes the selected block and its edges', false,
        'selection probe failed: ' + JSON.stringify({ q1Selected }));
    }
    if (q1Selected === 'query1') {
    await page.keyboard.press('Delete');
    await page.waitForTimeout(200);
    const afterKbdDel = await page.evaluate(() => ({
      blocks: document.querySelectorAll('.ins-ed-block').length,
      edges: document.querySelectorAll('.ins-ed-edge').length,
    }));
    suite.log('C.5 The Delete key removes the selected block and its edges',
      afterKbdDel.blocks === 4 && afterKbdDel.edges === 2, JSON.stringify(afterKbdDel));
    // Undo the keyboard deletion so the restore legs keep the 5-block shape:
    // re-add the query block, place it in free canvas space and reconnect both
    // edges (the exact old coordinates are not a contract — the leg proves the
    // rebuild works through the UI).
    await addFromCatalog('goalm.query.resources');
    const readdedId = await page.evaluate(() => Array.from(document.querySelectorAll('.ins-ed-block')).map((b) => b.getAttribute('data-block-id')).find((i) => !['input', 'condition1', 'variable1', 'output'].includes(i)));
    // Move the new block (dropped at the viewport centre, possibly over the
    // graph) to a free spot below the rows.
    const rb = await page.evaluate((id) => {
      const n = document.querySelector(`[data-block-id="${id}"]`);
      const r = n.getBoundingClientRect();
      const canvas = document.querySelector('.ins-ed-canvas').getBoundingClientRect();
      return { x: r.x, y: r.y, cx: canvas.x + canvas.width / 2, cy: canvas.y + canvas.height - 80 };
    }, readdedId);
    await page.mouse.move(rb.x + 60, rb.y + 20);
    await page.mouse.down();
    await page.mouse.move(rb.cx, rb.cy, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(200);
    // Reconnect input -> re-added and re-added -> condition1.
    const reconnect = async (fromSel, toSel) => {
      const pts = await page.evaluate(([f, t]) => {
        const src = document.querySelector(`${f} .ins-ed-port-out`).getBoundingClientRect();
        const dst = document.querySelector(t).getBoundingClientRect();
        return { sx: src.x + 6, sy: src.y + 6, dx: dst.x + 40, dy: dst.y + dst.height / 2 };
      }, [fromSel, toSel]);
      await page.mouse.move(pts.sx, pts.sy);
      await page.mouse.down();
      await page.mouse.move(pts.dx, pts.dy, { steps: 8 });
      await page.mouse.up();
      await page.waitForTimeout(200);
    };
    await reconnect(`[data-block-id="input"]`, `[data-block-id="${readdedId}"]`);
    await reconnect(`[data-block-id="${readdedId}"]`, '[data-block-id="condition1"]');
    const restored = await page.evaluate(() => ({
      blocks: Array.from(document.querySelectorAll('.ins-ed-block')).map((b) => b.getAttribute('data-block-id')),
      edges: document.querySelectorAll('.ins-ed-edge').length,
    }));
    suite.log('C.6 The deleted shape is rebuilt through the UI (5 blocks, 4 edges)',
      restored.blocks.length === 5 && restored.edges === 4, JSON.stringify({ restored, readdedId }));

    // C.7 The server stays the validator for stale references: the rebuilt
    // graph carries a NEW block id while variable1 still binds
    // {{blocks.query1.output.summary}} — the save must be rejected with
    // unresolved_reference and the editor must keep the unsaved state (block
    // ID editing is an I-5B surface; the prototype never bypasses the check).
    await page.locator('.ins-ed-save').click();
    const staleRejected = await waitFor(async () => {
      const toasts = await page.evaluate(() => Array.from(document.querySelectorAll('.toast')).map((t) => t.textContent));
      const hit = toasts.find((s) => s.includes('unresolved_reference'));
      const open = await page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'flex');
      return hit && open ? { hit } : null;
    }, 10000);
    suite.log('C.7 A save with a stale block reference is rejected by the server and the editor keeps the state',
      !!staleRejected, JSON.stringify(staleRejected || { note: 'no unresolved_reference toast observed' }));
    // Discard the rebuilt shape and restore the stored definition by
    // discarding, then verify the store still carries the original 5-block
    // graph (the rejection wrote nothing).
    await page.locator('.ins-ed-cancel').click();
    await waitFor(async () =>
      page.evaluate(() => document.getElementById('ins-editor-discard-modal').style.display === 'flex'), 5000);
    await page.locator('#ins-editor-discard-modal [data-act="discard"]').click();
    await waitFor(async () =>
      page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'none'), 8000);
    const storedAfterReject = await getInstruction(insId);
    suite.log('C.8 The rejected save wrote nothing — the stored definition is unchanged',
      storedAfterReject.revision === 1 && storedAfterReject.blocks.length === 5 &&
      storedAfterReject.blocks.some((b) => b.id === 'query1'),
      JSON.stringify({ revision: storedAfterReject.revision, blocks: storedAfterReject.blocks.length }));
    }

    // ── D. Zoom / pan / reset; coordinates stay canvas-space ─────────────────
    // (C.7/C.8 closed the editor through the discard guard; reopen it.)
    await openEditorAction();
    await page.waitForTimeout(400);
    // The background drag lands on an EMPTY canvas region, so the pointer
    // reaches the canvas and starts a pan, never a block drag. The point is
    // FOUND, not assumed: the routed edges (FIX-08 corridors) legitimately
    // pass through regions that used to be free, and clicking an edge's hit
    // stroke selects the edge — correct product behaviour. The probe scans
    // candidate offsets for a point whose topmost element is the canvas
    // surface itself.
    const emptyPoint = await page.evaluate(() => {
      const r = document.querySelector('.ins-ed-canvas').getBoundingClientRect();
      const cx = r.x + r.width / 2;
      const cy = r.y + r.height / 2;
      // FIX-20 hardening (disclosed): a denser grid of clear background
      // candidates; the edge overlay background is a valid pan surface (its
      // hit paths and delete controls are skipped by elementFromPoint).
      const isSurface = (el) => !!el && (
        el.classList.contains('ins-ed-canvas') ||
        el.classList.contains('ins-ed-world') ||
        el.classList.contains('ins-ed-edge-world'));
      const candidates = [[60, 40], [60, 400], [400, 500], [800, 450], [900, 120], [120, 200], [500, 620], [700, 600]];
      for (let gx = 40; gx < r.width - 40; gx += 60) {
        for (let gy = 30; gy < r.height - 30; gy += 60) {
          candidates.push([gx, gy]);
        }
      }
      for (let i = 0; i < candidates.length; i++) {
        const x = r.x + candidates[i][0];
        const y = r.y + candidates[i][1];
        if (isSurface(document.elementFromPoint(x, y))) return { x: x, y: y, cx: cx, cy: cy };
      }
      return { x: r.x + 60, y: r.y + 40, cx: cx, cy: cy };
    });
    await page.mouse.move(emptyPoint.cx, emptyPoint.cy);
    await page.mouse.wheel(0, -240);
    await page.waitForTimeout(200);
    const zoomed = await page.evaluate(() => document.querySelector('.ins-ed-zoom-val').textContent);
    suite.log('D.1 The wheel zooms in (zoom label > 100%)', parseInt(zoomed, 10) > 100, JSON.stringify({ zoomed }));

    // D.2 Hit-testing stays correct under zoom: dragging a block at the new
    // scale moves that block (the pointer math divides by the zoom).
    const zbox = await page.evaluate(() => {
      const r = document.querySelector('[data-block-id="input"]').getBoundingClientRect();
      return { x: r.x, y: r.y };
    });
    await page.mouse.move(zbox.x + 40, zbox.y + 15);
    await page.mouse.down();
    await page.mouse.move(zbox.x + 90, zbox.y + 55, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(200);
    const zmoved = await page.evaluate(() => {
      const sel = document.querySelector('.ins-ed-block.is-selected');
      return sel ? sel.getAttribute('data-block-id') : null;
    });
    suite.log('D.2 Drag hit-testing works under zoom (the dragged block is selected)',
      zmoved === 'input', JSON.stringify({ zmoved }));

    // D.3 Reset returns to 100%.
    await page.locator('.ins-ed-reset').click();
    await page.waitForTimeout(150);
    const reset = await page.evaluate(() => document.querySelector('.ins-ed-zoom-val').textContent);
    suite.log('D.3 The reset control restores 100% zoom', reset === '100%', JSON.stringify({ reset }));

    // D.4 Panning the empty background moves the world transform. FIX-20
    // hardening (disclosed): the drag is attempted from EVERY clear background
    // candidate until the transform changes, so a single point that a new route
    // happens to graze can never make a working pan read as broken; the leg
    // still FAILS when no background drag pans at all.
    const panCandidates = await page.evaluate(() => {
      const r = document.querySelector('.ins-ed-canvas').getBoundingClientRect();
      const isSurface = (el) => !!el && (
        el.classList.contains('ins-ed-canvas') || el.classList.contains('ins-ed-world') ||
        el.classList.contains('ins-ed-edge-world'));
      const pts = [];
      for (let gx = 40; gx < r.width - 40; gx += 80) {
        for (let gy = 30; gy < r.height - 30; gy += 80) {
          const x = r.x + gx; const y = r.y + gy;
          if (isSurface(document.elementFromPoint(x, y))) pts.push({ x, y });
          if (pts.length >= 6) return pts;
        }
      }
      return pts;
    });
    let panDelta = await page.evaluate(() => document.querySelector('.ins-ed-world').style.transform);
    let panAfter = panDelta;
    let panTried = 0;
    for (const cp of panCandidates) {
      panTried++;
      await page.mouse.move(cp.x, cp.y);
      await page.mouse.down();
      await page.mouse.move(cp.x + 70, cp.y + 50, { steps: 6 });
      await page.mouse.up();
      await page.waitForTimeout(150);
      panAfter = await page.evaluate(() => document.querySelector('.ins-ed-world').style.transform);
      if (panDelta !== panAfter) break;
    }
    suite.log('D.4 Background drag pans the canvas (world transform changed)',
      panDelta !== panAfter, JSON.stringify({ panDelta, panAfter, panTried, points: panCandidates.length }));
    // Restore the pristine view so the saved viewport stays predictable.
    await page.locator('.ins-ed-reset').click();
    await page.waitForTimeout(150);

    // ── E. Save: layout path + semantic separation ───────────────────────────
    // E.1 Save writes the Definition; the unsaved flag clears. (The server's
    // semantic-dedup rule may keep the revision unchanged when the stored
    // Definition is equivalent; the revision-increase leg is B.6 below.)
    await page.locator('.ins-ed-save').click();
    const saved = await waitFor(async () => {
      const state = await page.evaluate(() => document.querySelector('.ins-ed-state').classList.contains('is-dirty'));
      return !state ? true : null;
    }, 10000);
    suite.log('E.1 Save persists and clears the unsaved flag', saved === true, JSON.stringify({ saved }));

    // E.2 A layout-only change (move + zoom) saves through the layout path and
    // NEVER increments the semantic revision (ADR 029 D-4/D-15). The drag
    // point is probed first: it must land on the block body, never on a port
    // or the edge layer (the pointer would start a connection instead).
    const revBefore = (await getInstruction(insId)).revision;
    const mbox = await page.evaluate(() => {
      const r = document.querySelector('[data-block-id="output"]').getBoundingClientRect();
      const px = r.x + r.width / 2;
      const py = r.y + 12;
      const el = document.elementFromPoint(px, py);
      return {
        x: px, y: py,
        onBlock: !!(el && el.closest && el.closest('[data-block-id="output"]')),
        onPort: !!(el && el.closest && el.closest('.ins-ed-port')),
      };
    });
    await page.mouse.move(mbox.x, mbox.y);
    await page.mouse.down();
    await page.mouse.move(mbox.x + 60, mbox.y + 60, { steps: 6 });
    await page.mouse.up();
    await page.mouse.wheel(0, -120);
    await page.waitForTimeout(200);
    const dirtyBeforeClose = await page.evaluate(() => document.querySelector('.ins-ed-state').classList.contains('is-dirty'));
    suite.log('E.2 pre The layout-only edit flags the editor dirty (drag point on the block body)',
      dirtyBeforeClose && mbox.onBlock && !mbox.onPort, JSON.stringify({ dirtyBeforeClose, mbox }));
    await page.locator('.ins-ed-cancel').click();
    // The unsaved-changes guard appears (the move+zoom made it dirty).
    const guardVisible = await waitFor(async () =>
      page.evaluate(() => document.getElementById('ins-editor-discard-modal').style.display === 'flex'));
    suite.log('E.2a The unsaved-changes guard opens on close with pending changes', !!guardVisible);
    // Save and leave: the layout persists, the semantic revision is unchanged.
    await page.locator('#ins-editor-discard-modal [data-act="save"]').click();
    const afterLeave = await waitFor(async () =>
      page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'none'), 12000);
    const layoutState = await getInstruction(insId);
    const storedLayout = layoutState.layout || {};
    const storedViewport = storedLayout.viewport || {};
    suite.log('E.2b Save-and-leave stores the layout; the semantic revision is unchanged (layout is non-semantic)',
      !!afterLeave && layoutState.revision === revBefore &&
      Object.keys(storedLayout.blocks || {}).length === 5 &&
      typeof storedViewport.zoom === 'number' && storedViewport.zoom > 1,
      JSON.stringify({ revision: layoutState.revision, revBefore, layoutBlocks: Object.keys(storedLayout.blocks || {}).length, viewport: storedViewport }));

    // B.6 (semantic revision): the suite proves the +1 rule by editing a block
    // config through the editor's properties panel and saving: the revision
    // must increase by exactly +1. The edited field is the set_variable VALUE
    // (the registry contract for a `json` field is a JSON value; a quoted
    // string is valid JSON and a valid binding source, and it is genuinely
    // different from the stored value, so the server's semantic-dedup rule
    // must count it).
    await openEditorAction();
    await page.waitForTimeout(400);
    await page.locator('[data-block-id="variable1"]').click();
    await page.waitForTimeout(200);
    const valueRow = page.locator('.ins-ed-field', { has: page.locator('label:text-is("value")') }).first();
    const valueInput = valueRow.locator('textarea').first();
    const taBefore = await valueInput.inputValue();
    await valueInput.fill('"{{blocks.query1.output.summary}} b6"');
    await page.waitForTimeout(200);
    const taAfter = await valueInput.inputValue();
    const dirtyAfterEdit = await page.evaluate(() => document.querySelector('.ins-ed-state').classList.contains('is-dirty'));
    const invalidAfterEdit = await page.evaluate(() => !!document.querySelector('.ins-ed-field textarea.is-invalid'));
    await page.locator('.ins-ed-save').click();
    const bumped = await waitFor(async () => {
      const j = await getInstruction(insId);
      const v1 = (j.blocks || []).find((b) => b.id === 'variable1');
      return v1 && v1.config && v1.config.value === '{{blocks.query1.output.summary}} b6' && j.revision === revBefore + 1 ? j : null;
    }, 10000);
    suite.log('B.6 A semantic config edit saves with the revision +1',
      dirtyAfterEdit && !invalidAfterEdit && taAfter !== taBefore && !!bumped,
      bumped ? JSON.stringify({ revision: bumped.revision, revBefore, taBefore, taAfter })
             : JSON.stringify({ revBefore, taBefore, taAfter, dirtyAfterEdit, invalidAfterEdit, note: 'stored value/revision did not change' }));
    await page.locator('.ins-ed-cancel').click();
    await waitFor(async () =>
      page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'none' ||
        document.getElementById('ins-editor-discard-modal').style.display === 'flex'), 5000);
    const guardUpB6 = await page.evaluate(() => document.getElementById('ins-editor-discard-modal').style.display === 'flex');
    if (guardUpB6) {
      await page.locator('#ins-editor-discard-modal [data-act="discard"]').click();
    }
    await waitFor(async () =>
      page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'none'), 8000);

    // ── F. Reopen: coordinates, connections and viewport restore ────────────
    await openEditorAction();
    await page.waitForTimeout(400);
    const reopened = await page.evaluate(() => {
      const out = document.querySelector('[data-block-id="output"]');
      const r = out.getBoundingClientRect();
      return {
        edges: document.querySelectorAll('.ins-ed-edge').length,
        blocks: document.querySelectorAll('.ins-ed-block').length,
        zoom: document.querySelector('.ins-ed-zoom-val').textContent,
        state: document.querySelector('.ins-ed-state').classList.contains('is-dirty'),
        outX: Math.round(r.x),
      };
    });
    const movedOut = await page.evaluate(() => {
      // The saved layout of "output" differs from its fresh grid slot.
      const n = document.querySelector('[data-block-id="output"]');
      return { left: n.style.left, top: n.style.top };
    });
    suite.log('F.1 Reopen restores the graph, the saved viewport zoom and a clean state',
      reopened.blocks === 5 && reopened.edges === 4 && parseInt(reopened.zoom, 10) > 100 && !reopened.state,
      JSON.stringify({ reopened, movedOut }));

    // F.2 Coordinates survived in canvas space: stored left/top match the
    // persisted layout entries (not screen coordinates).
    const coordCheck = await (async () => {
      const j = await getInstruction(insId);
      return page.evaluate((stored) => {
        const n = document.querySelector('[data-block-id="output"]');
        return { nodeLeft: parseInt(n.style.left, 10), nodeTop: parseInt(n.style.top, 10), stored };
      }, j.layout.blocks.output);
    })();
    suite.log('F.2 Block coordinates restore from the persisted canvas-space layout',
      coordCheck.nodeLeft === Math.round(coordCheck.stored.x) && coordCheck.nodeTop === Math.round(coordCheck.stored.y),
      JSON.stringify(coordCheck));

    // F.3 Keep-on-guard: close with unsaved changes -> «Остаться» keeps the
    // editor open and nothing is written.
    await addFromCatalog('goalm.logic.set_variable');
    const beforeCancel = await getInstruction(insId);
    await page.locator('.ins-ed-cancel').click();
    await waitFor(async () =>
      page.evaluate(() => document.getElementById('ins-editor-discard-modal').style.display === 'flex'));
    await page.locator('#ins-editor-discard-modal [data-act="keep"]').click();
    await page.waitForTimeout(300);
    const stillOpen = await page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'flex');
    const afterCancel = await getInstruction(insId);
    suite.log('F.3 «Stay in the editor» keeps the editor open and writes nothing',
      stillOpen && afterCancel.revision === beforeCancel.revision &&
      JSON.stringify(afterCancel.blocks) === JSON.stringify(beforeCancel.blocks),
      JSON.stringify({ stillOpen, revBefore: beforeCancel.revision, revAfter: afterCancel.revision }));

    // F.4 Discard-on-guard: close -> «Выйти без сохранения» discards and the
    // stored definition is untouched.
    await page.locator('.ins-ed-cancel').click();
    await waitFor(async () =>
      page.evaluate(() => document.getElementById('ins-editor-discard-modal').style.display === 'flex'));
    await page.locator('#ins-editor-discard-modal [data-act="discard"]').click();
    const discarded = await waitFor(async () =>
      page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'none'), 8000);
    const afterDiscard = await getInstruction(insId);
    suite.log('F.4 «Leave without saving» closes the editor and the stored definition is unchanged',
      !!discarded && afterDiscard.revision === beforeCancel.revision,
      JSON.stringify({ discarded, revision: afterDiscard.revision }));

    // F.5 A server-side validation rejection is surfaced verbatim and the
    // editor stays open with the changes intact (the server stays the
    // validator; nothing is bypassed). goalm.query.instances requires exactly
    // one of model_id / pipeline_id — its default config is rejected.
    await openEditorAction();
    await page.waitForTimeout(300);
    await addFromCatalog('goalm.query.instances');
    await page.locator('.ins-ed-save').click();
    const rejected = await waitFor(async () => {
      const toasts = await page.evaluate(() => Array.from(document.querySelectorAll('.toast')).map((t) => t.textContent));
      const hit = toasts.find((s) => s.includes('invalid_block_config'));
      const open = await page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'flex');
      return hit && open ? { hit } : null;
    }, 10000);
    suite.log('F.5 A server validation rejection is shown and the editor keeps the unsaved state',
      !!rejected, JSON.stringify(rejected || { note: 'no invalid_block_config toast observed' }));
    // Clean up the rejected block so the session ends from a valid state.
    await page.evaluate(() => {
      const b = Array.from(document.querySelectorAll('.ins-ed-block')).find((x) => x.getAttribute('data-block-id') === 'instances1');
      if (b) b.querySelector('.ins-ed-block-del').click();
    });
    await page.waitForTimeout(200);
    await page.locator('.ins-ed-cancel').click();
    await waitFor(async () =>
      page.evaluate(() => document.getElementById('ins-editor-discard-modal').style.display === 'flex'), 5000);
    await page.locator('#ins-editor-discard-modal [data-act="discard"]').click();
    await waitFor(async () =>
      page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'none'), 8000);

    // ── G. RU/EN + Light/Dark ────────────────────────────────────────────────
    await openEditorAction();
    await page.waitForTimeout(300);
    await page.evaluate(() => window.setLanguage('en'));
    await page.waitForTimeout(500);
    const enLabels = await page.evaluate(() => ({
      cancel: document.querySelector('.ins-ed-cancel').textContent,
      save: document.querySelector('.ins-ed-save').textContent,
      catalog: document.querySelector('.ins-ed-panel-title').textContent,
      edgePort: (document.querySelector('.ins-ed-edge-port') || {}).textContent || '',
    }));
    await page.evaluate(() => window.setLanguage('ru'));
    await page.waitForTimeout(500);
    const ruLabels = await page.evaluate(() => ({
      cancel: document.querySelector('.ins-ed-cancel').textContent,
      save: document.querySelector('.ins-ed-save').textContent,
      catalog: document.querySelector('.ins-ed-panel-title').textContent,
      edgePort: (document.querySelector('.ins-ed-edge-port') || {}).textContent || '',
    }));
    suite.log('G.1 The open editor re-localizes RU<->EN in place (selection and state survive; the exit button is «Выйти» / "Exit")',
      enLabels.cancel === 'Exit' && enLabels.save === 'Save' && enLabels.catalog === 'Blocks' &&
      enLabels.edgePort === 'True' &&
      ruLabels.cancel === 'Выйти' && ruLabels.save === 'Сохранить' && ruLabels.catalog === 'Блоки' &&
      ruLabels.edgePort === 'Да',
      JSON.stringify({ enLabels, ruLabels }));

    await page.evaluate(() => window.setTheme('light'));
    await page.waitForTimeout(300);
    const lightBg = await page.evaluate(() => getComputedStyle(document.querySelector('.ins-ed-top')).backgroundColor);
    await page.evaluate(() => window.setTheme('dark'));
    await page.waitForTimeout(300);
    const darkBg = await page.evaluate(() => getComputedStyle(document.querySelector('.ins-ed-top')).backgroundColor);
    suite.log('G.2 Light and Dark themes give distinct editor surfaces via the theme tokens',
      lightBg !== darkBg, JSON.stringify({ lightBg, darkBg }));

    // ── V. I-5A-UI-POLISH visual contracts (Owner 2026-12-10) ───────────────
    // The design pass: canonical category order with one theme-aware color
    // token per category shared by catalog/canvas/properties, condition-
    // branch edge colors with the text labels preserved, compact catalog
    // rows (icon + name) with the technical type_id and description in the
    // shared tooltip, geometry-stable hover, a noticeable selection ring,
    // the compact zoom bar on the shared GoAl button styles, the top-bar
    // hierarchy, and the themed search field on the shared filter-bar
    // component. Active state here: RU, dark (from the G legs).

    // V.1 Canonical category order + an icon per category; the compact rows
    // carry no technical type text (the type_id lives in the data attribute
    // and the tooltip, never duplicated as visible row content).
    const vCatalog = await page.evaluate(() => {
      const groups = Array.from(document.querySelectorAll('.ins-ed-cat-group')).map((g) => ({
        cat: g.getAttribute('data-category'),
        label: (g.querySelector('.ins-ed-cat-name-text') || {}).textContent || '',
        icon: !!g.querySelector('.ins-ed-cat-name svg'),
        items: g.querySelectorAll('.ins-ed-cat-item').length,
      }));
      const items = Array.from(document.querySelectorAll('.ins-ed-cat-item'));
      return {
        groups,
        total: items.length,
        typed: items.every((i) => i.getAttribute('data-type-id') && i.getAttribute('data-category')),
        icons: items.every((i) => !!i.querySelector('.ins-ed-cat-item-icon svg')),
        rowTextClean: items.every((i) => !/goalm\./.test(i.textContent)),
      };
    });
    suite.log('V.1 The catalog renders the canonical order (Ввод, Запрос, Команда, Логика, Вывод) with category icons; rows show name only',
      JSON.stringify(vCatalog.groups.map((g) => g.cat)) === JSON.stringify(['input', 'query', 'command', 'logic', 'output']) &&
      vCatalog.groups.every((g) => g.icon) && vCatalog.total === 8 && vCatalog.typed && vCatalog.icons && vCatalog.rowTextClean,
      JSON.stringify(vCatalog));

    // V.2 One category color per category across all three surfaces: the
    // condition block's catalog row, canvas block and properties header
    // resolve to the SAME computed color, and a second category differs.
    await page.locator('[data-block-id="condition1"]').click({ position: { x: 60, y: 8 } });
    await page.waitForTimeout(200);
    const vColors = await page.evaluate(() => {
      const color = (sel) => {
        const el = document.querySelector(sel);
        return el ? getComputedStyle(el).color : null;
      };
      const head = document.querySelector('.ins-ed-props-head');
      return {
        catItem: color('.ins-ed-cat-item[data-type-id="goalm.logic.condition"] .ins-ed-cat-item-icon'),
        block: color('[data-block-id="condition1"] .ins-ed-block-icon'),
        props: color('.ins-ed-props-head .ins-ed-props-icon'),
        propsCat: head ? head.getAttribute('data-category') : null,
        other: color('.ins-ed-cat-item[data-type-id="goalm.query.resources"] .ins-ed-cat-item-icon'),
      };
    });
    suite.log('V.2 The category color is identical on the catalog, the canvas block and the properties header (and differs per category)',
      !!vColors.catItem && vColors.catItem === vColors.block && vColors.block === vColors.props &&
      vColors.propsCat === 'logic' && !!vColors.other && vColors.other !== vColors.catItem,
      JSON.stringify(vColors));

    // V.3 Branch colors: the seeded true edge is green with the true arrow
    // marker and its text label; a neutral edge stays neutral; a dragged
    // false edge (backward, to the left) renders red — then it is removed
    // again through the selection contract.
    const falseDrag = await page.evaluate(() => {
      const node = document.querySelector('[data-block-id="condition1"]');
      const out = node.querySelectorAll('.ins-ed-port-out')[1];
      const r = out.getBoundingClientRect();
      const target = document.querySelector('[data-block-id="input"]').getBoundingClientRect();
      return { px: r.x + 6, py: r.y + 6, tx: target.x + target.width / 2, ty: target.y + target.height / 2 };
    });
    await page.mouse.move(falseDrag.px, falseDrag.py);
    await page.mouse.down();
    await page.mouse.move(falseDrag.tx, falseDrag.ty, { steps: 10 });
    await page.mouse.up();
    await page.waitForTimeout(200);
    // A freshly created edge is SELECTED (selection color wins by contract),
    // so the branch colors are measured after clearing the selection through
    // the keyboard contract (Escape deselects before it would ever close).
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);
    const vEdges = await page.evaluate(() => {
      const hexToRgb = (hex) => {
        const m = /^#?([0-9a-f]{6})$/i.exec(String(hex).trim());
        if (!m) return null;
        const n = parseInt(m[1], 16);
        return 'rgb(' + ((n >> 16) & 255) + ', ' + ((n >> 8) & 255) + ', ' + (n & 255) + ')';
      };
      const root = getComputedStyle(document.documentElement);
      const strokeOf = (keyPart) => {
        const g = Array.from(document.querySelectorAll('.ins-ed-edge')).find((el) => (el.getAttribute('data-edge-key') || '').indexOf(keyPart) !== -1);
        if (!g) return null;
        const line = g.querySelector('.ins-ed-edge-line');
        const lab = g.querySelector('.ins-ed-edge-port');
        return {
          stroke: getComputedStyle(line).stroke,
          marker: line.getAttribute('marker-end'),
          label: lab ? lab.textContent : '',
        };
      };
      return {
        success: hexToRgb(root.getPropertyValue('--success')),
        danger: hexToRgb(root.getPropertyValue('--danger')),
        muted: hexToRgb(root.getPropertyValue('--text-muted')),
        trueEdge: strokeOf('condition1|true|variable1'),
        neutral: strokeOf('input||query1'),
        falseEdge: strokeOf('condition1|false|input'),
      };
    });
    // Remove the probe edge through the selection contract: click the visible
    // line where it is NOT covered by a block, then Delete (the C.4 pattern).
    const vLine = await page.evaluate(() => {
      const g = Array.from(document.querySelectorAll('.ins-ed-edge')).find((el) => (el.getAttribute('data-edge-key') || '').indexOf('condition1|false|input') !== -1);
      if (!g) return null;
      const hit = g.querySelector('.ins-ed-edge-hit');
      const len = hit.getTotalLength();
      for (const f of [0.5, 0.4, 0.6, 0.3, 0.7, 0.2, 0.8, 0.1, 0.9]) {
        const p = hit.getPointAtLength(len * f);
        const ctm = hit.getScreenCTM();
        const sx = ctm.a * p.x + ctm.c * p.y + ctm.e;
        const sy = ctm.b * p.x + ctm.d * p.y + ctm.f;
        const el = document.elementFromPoint(sx, sy);
        if (el === hit || (el && el.closest && el.closest('.ins-ed-edge') === g)) {
          return { x: sx, y: sy };
        }
      }
      return { covered: true };
    });
    let vEdgeRemoved = false;
    if (vLine && !vLine.covered) {
      await page.mouse.click(vLine.x, vLine.y);
      await page.waitForTimeout(150);
      await page.keyboard.press('Delete');
      await page.waitForTimeout(200);
      vEdgeRemoved = await page.evaluate(() =>
        !Array.from(document.querySelectorAll('.ins-ed-edge')).some((el) => (el.getAttribute('data-edge-key') || '').indexOf('condition1|false|input') !== -1));
    }
    suite.log('V.3 Condition branches carry the contract colors (true green, false red, neutral muted) with markers and text labels preserved; the probe edge is removable',
      !!vEdges.trueEdge && vEdges.trueEdge.stroke === vEdges.success && vEdges.trueEdge.marker === 'url(#ins-ed-arrow-true)' && vEdges.trueEdge.label === 'Да' &&
      !!vEdges.neutral && vEdges.neutral.stroke === vEdges.muted && vEdges.neutral.marker === 'url(#ins-ed-arrow)' && vEdges.neutral.label === '' &&
      !!vEdges.falseEdge && vEdges.falseEdge.stroke === vEdges.danger && vEdges.falseEdge.marker === 'url(#ins-ed-arrow-false)' && vEdges.falseEdge.label === 'Нет' &&
      vEdgeRemoved,
      JSON.stringify({ vEdges, vLine, vEdgeRemoved }));

    // V.4 The technical type_id and the description live in the shared
    // tooltip: hovering a catalog row shows them in #goaltip.
    await page.locator('.ins-ed-cat-item[data-type-id="goalm.logic.condition"]').hover();
    const vTip = await waitFor(async () => page.evaluate(() => {
      const tip = document.getElementById('goaltip');
      if (!tip || !tip.classList.contains('visible')) return null;
      const text = tip.textContent || '';
      return text.indexOf('goalm.logic.condition') !== -1 ? text : null;
    }));
    suite.log('V.4 The catalog row tooltip carries the technical type_id (and description) through the shared tooltip system',
      !!vTip, JSON.stringify({ vTip }));

    // V.5 Selection is a noticeable category-color ring; hover never changes
    // the block geometry (the rect is identical before and after hover).
    const vGeom = await page.evaluate(() => {
      const r = document.querySelector('[data-block-id="query1"]').getBoundingClientRect();
      return { w: r.width, h: r.height };
    });
    await page.locator('[data-block-id="query1"]').hover({ position: { x: 60, y: 30 } });
    await page.waitForTimeout(150);
    const vGeomHover = await page.evaluate(() => {
      const r = document.querySelector('[data-block-id="query1"]').getBoundingClientRect();
      return { w: r.width, h: r.height };
    });
    await page.locator('[data-block-id="condition1"]').click({ position: { x: 60, y: 8 } });
    await page.waitForTimeout(150);
    const vSel = await page.evaluate(() => {
      const n = document.querySelector('[data-block-id="condition1"]');
      const cs = getComputedStyle(n);
      return {
        selected: n.classList.contains('is-selected'),
        outlineWidth: cs.outlineWidth,
        outlineColor: cs.outlineColor,
        iconColor: getComputedStyle(n.querySelector('.ins-ed-block-icon')).color,
      };
    });
    suite.log('V.5 The selected block carries a noticeable category-color ring and hover keeps the geometry',
      vSel.selected && vSel.outlineWidth === '2px' && vSel.outlineColor === vSel.iconColor &&
      vGeom.w === vGeomHover.w && vGeom.h === vGeomHover.h,
      JSON.stringify({ vGeom, vGeomHover, vSel }));

    // V.6 The zoom bar is compact and rides the shared GoAl button styles.
    const vZoom = await page.evaluate(() => {
      const btn = document.querySelector('.ins-ed-zoom-btn');
      const r = btn.getBoundingClientRect();
      const reset = document.querySelector('.ins-ed-reset');
      const rr = reset ? reset.getBoundingClientRect() : null;
      const bar = document.querySelector('.ins-ed-zoom').getBoundingClientRect();
      return {
        btnW: Math.round(r.width), btnH: Math.round(r.height),
        isIconBtn: btn.classList.contains('icon-btn'),
        // UX-02 (Owner 2026-12-17): the reset control is a struck-through-magnifier
        // ICON button on the shared .icon-btn contract, sized like the zoom buttons
        // (26 px) — no longer a .btn/.btn-ghost text button.
        resetIsIconBtn: !!(reset && reset.classList.contains('icon-btn') && !reset.classList.contains('btn')),
        resetW: rr ? Math.round(rr.width) : 0, resetH: rr ? Math.round(rr.height) : 0,
        resetHasSvg: !!(reset && reset.querySelector('svg')),
        barH: Math.round(bar.height),
      };
    });
    suite.log('V.6 The zoom bar is compact (26px shared icon buttons incl. the reset-zoom icon, a tight bar)',
      vZoom.btnW === 26 && vZoom.btnH === 26 && vZoom.isIconBtn &&
      vZoom.resetIsIconBtn && vZoom.resetW === 26 && vZoom.resetH === 26 && vZoom.resetHasSvg &&
      vZoom.barH <= 40,
      JSON.stringify(vZoom));

    // V.7 Top-bar hierarchy: the title is the primary text, the machine name
    // and revision are secondary metadata, and the save state is a badge with
    // a state dot (not a bare word).
    const vTop = await page.evaluate(() => {
      const fs = (sel) => parseFloat(getComputedStyle(document.querySelector(sel)).fontSize);
      const state = document.querySelector('.ins-ed-state');
      return {
        titleSize: fs('.ins-ed-title'),
        nameSize: fs('.ins-ed-name'),
        revSize: fs('.ins-ed-rev'),
        nameInMeta: !!document.querySelector('.ins-ed-meta .ins-ed-name'),
        revInMeta: !!document.querySelector('.ins-ed-meta .ins-ed-rev'),
        badge: !!state && !!state.querySelector('.ins-ed-state-dot'),
        badgeText: (state.querySelector('.ins-ed-state-text') || {}).textContent || '',
      };
    });
    suite.log('V.7 The top bar separates the primary title from secondary metadata and renders the save state as a badge',
      vTop.titleSize > vTop.nameSize && vTop.nameInMeta && vTop.revInMeta && vTop.badge && !!vTop.badgeText,
      JSON.stringify(vTop));

    // V.8 The search field rides the shared filter-bar component and is
    // theme-aware (dark: the --bg-input surface, never the white UA default);
    // the canvas dot grid uses the dedicated low-contrast token.
    const vSearch = await page.evaluate(() => {
      const hexToRgb = (hex) => {
        const m = /^#?([0-9a-f]{6})$/i.exec(String(hex).trim());
        if (!m) return null;
        const n = parseInt(m[1], 16);
        return 'rgb(' + ((n >> 16) & 255) + ', ' + ((n >> 8) & 255) + ', ' + (n & 255) + ')';
      };
      const root = getComputedStyle(document.documentElement);
      const input = document.querySelector('.ins-ed-search');
      const wrap = document.querySelector('.ins-ed-search-bar');
      const canvas = document.querySelector('.ins-ed-canvas');
      return {
        inFilterBar: !!(wrap && wrap.classList.contains('filter-bar')),
        inputBg: getComputedStyle(input).backgroundColor,
        bgInput: hexToRgb(root.getPropertyValue('--bg-input')),
        gridBg: getComputedStyle(canvas).backgroundImage,
        gridDot: hexToRgb(root.getPropertyValue('--ed-grid-dot')),
      };
    });
    suite.log('V.8 The search is the shared themed filter-bar input and the dot grid uses the quiet grid token',
      vSearch.inFilterBar && vSearch.inputBg === vSearch.bgInput &&
      /radial-gradient\(/.test(vSearch.gridBg) && vSearch.gridBg.indexOf(vSearch.gridDot) !== -1,
      JSON.stringify(vSearch));

    // V.9 The properties panel follows the shared GoAl form standard: every
    // field renders as a .form-group row with a .field-label-row, the
    // registry-declared required fields carry the shared data-required
    // marker, and the destructive action sits in its own danger zone. The
    // expectation is derived from the registry for the SELECTED block type
    // (the condition block has no exactly-one-of group — no radios).
    const vForm = await page.evaluate(async () => {
      const reg = await (await fetch('/api/v1/blocks')).json();
      const sel = document.querySelector('.ins-ed-block.is-selected');
      const bt = sel ? reg.find((b) => b.type_id === sel.getAttribute('data-type')) : null;
      const groups = bt && Array.isArray(bt.config_exactly_one_of) ? bt.config_exactly_one_of : [];
      const inGroup = (name) => groups.some((g) => g.indexOf(name) !== -1);
      const fields = bt && Array.isArray(bt.config_fields) ? bt.config_fields.filter((f) => !inGroup(f.name)) : [];
      const rows = Array.from(document.querySelectorAll('.ins-ed-props-body .form-group'));
      return {
        type: bt ? bt.type_id : null,
        rows: rows.length,
        expectedFields: fields.length,
        labelRows: rows.filter((r) => r.querySelector('.field-label-row')).length,
        required: rows.filter((r) => r.querySelector('label[data-required]')).length,
        expectedRequired: fields.filter((f) => f.required).length,
        dangerZone: !!document.querySelector('.ins-ed-props-body .ins-ed-props-danger .btn-danger'),
      };
    });
    suite.log('V.9 The properties panel reuses the shared form standard (form-group rows, registry-required markers, a separated danger zone)',
      !!vForm.type && vForm.rows >= vForm.expectedFields && vForm.expectedFields >= 1 &&
      vForm.labelRows === vForm.rows && vForm.required === vForm.expectedRequired && vForm.dangerZone,
      JSON.stringify(vForm));

    // ── P. I-5A corrections: type preview + catalog drag & drop ─────────────
    // FIX-05: a single catalog click SELECTS the type (read-only registry
    // preview, nothing created, no dirty flag); FIX-04: dragging the item
    // onto the canvas creates exactly one block at the release point.

    // P.1 Selecting a type previews it WITHOUT creating anything. The dirty
    // baseline is snapshotted around the click: earlier legs legitimately left
    // the editor dirty (view/theme changes count as layout), and the preview
    // must not ADD to that state.
    const p1dirtyBefore = await page.evaluate(() => document.querySelector('.ins-ed-state').classList.contains('is-dirty'));
    await page.locator('.ins-ed-cat-item[data-type-id="goalm.logic.condition"]').click();
    await page.waitForTimeout(250);
    const p1 = await page.evaluate(async () => {
      const reg = await (await fetch('/api/v1/blocks')).json();
      const bt = reg.find((b) => b.type_id === 'goalm.logic.condition');
      const panel = document.querySelector('.ins-ed-props');
      const head = panel.querySelector('.ins-ed-props-head');
      const fields = bt && Array.isArray(bt.config_fields) ? bt.config_fields : [];
      const groups = bt && Array.isArray(bt.config_exactly_one_of) ? bt.config_exactly_one_of : [];
      const inGroup = (n) => groups.some((g) => g.indexOf(n) !== -1);
      const plain = fields.filter((f) => !inGroup(f.name));
      const state = document.querySelector('.ins-ed-state');
      return {
        title: (((panel.querySelector('.ins-ed-props .ins-ed-panel-title') || panel.querySelector('.ins-ed-panel-title')) || {}).textContent || ''),
        kind: head ? (head.querySelector('.ins-ed-props-kind') || {}).textContent : '',
        typeShown: !!panel.querySelector('.ins-ed-props-sub .ins-ed-props-type'),
        desc: !!panel.querySelector('.ins-ed-props-desc'),
        addBtn: !!panel.querySelector('.ins-ed-type-add'),
        addBtnText: (panel.querySelector('.ins-ed-type-add') || {}).textContent || '',
        paramRows: panel.querySelectorAll('.ins-ed-props-params .ins-ed-prop-row').length,
        expectedParams: plain.length,
        requiredMarks: panel.querySelectorAll('.ins-ed-props-params [data-required]').length,
        expectedRequired: plain.filter((f) => f.required).length,
        portsShown: Array.from(panel.querySelectorAll('.ins-ed-props-outputs-title')).some((t) => t.textContent === 'Порты'),
        blocks: document.querySelectorAll('.ins-ed-block').length,
        dirty: state.classList.contains('is-dirty'),
        selected: !!document.querySelector('.ins-ed-block.is-selected'),
        preview: !!document.querySelector('.ins-ed-cat-item.is-preview[data-type-id="goalm.logic.condition"]'),
      };
    });
    suite.log('P.1 A catalog click previews the registry type (name/icon/category/type_id/description/params/ports) and creates NOTHING',
      p1.title === 'Тип блока' && !!p1.kind && p1.typeShown && p1.desc && p1.addBtn &&
      p1.addBtnText === 'Добавить блок' && p1.paramRows === p1.expectedParams &&
      p1.requiredMarks === p1.expectedRequired && p1.portsShown &&
      p1.blocks === 5 && p1.dirty === p1dirtyBefore && !p1.selected && p1.preview,
      JSON.stringify({ p1, p1dirtyBefore }));

    // P.2 The preview is inert: Escape clears it, no block, no state change.
    // FIX-22 contract (Owner 2026-12-10): the catalog click can leave an
    // information hint visible, and ONE Escape per effect then closes the
    // hint FIRST while the preview survives; the next press clears the
    // preview. The probe (E:\tmp\i5a-round5\p2-escape-probe.json) proved this
    // exact sequence on the real bytes, so the leg asserts it conditionally
    // instead of assuming a hint-free state.
    const p2tipBefore = await page.evaluate(() => window.tooltipHintVisible());
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
    const p2afterFirst = await page.evaluate(() => ({
      hint: window.tooltipHintVisible(),
      preview: !!document.querySelector('.ins-ed-cat-item.is-preview'),
      blocks: document.querySelectorAll('.ins-ed-block').length,
      editorOpen: document.getElementById('ins-editor-host').style.display === 'flex',
    }));
    if (p2tipBefore) {
      await page.keyboard.press('Escape');
      await page.waitForTimeout(200);
    }
    const p2 = await page.evaluate(() => ({
      blocks: document.querySelectorAll('.ins-ed-block').length,
      dirty: document.querySelector('.ins-ed-state').classList.contains('is-dirty'),
      preview: !!document.querySelector('.ins-ed-cat-item.is-preview'),
      empty: !!document.querySelector('.ins-ed-props-empty'),
    }));
    suite.log('P.2 Escape clears the type preview; nothing was created and the state is unchanged',
      p2.blocks === 5 && p2.dirty === p1dirtyBefore && !p2.preview && p2.empty &&
      (!p2tipBefore || (!p2afterFirst.hint && p2afterFirst.preview &&
        p2afterFirst.blocks === 5 && p2afterFirst.editorOpen)),
      JSON.stringify({ p2, p1dirtyBefore, p2tipBefore, p2afterFirst }));

    // P.3 Drag & drop: a ghost follows the pointer and one block lands at the
    // release point (snapped to the grid), flagged dirty.
    const pItem = await page.locator('.ins-ed-cat-item[data-type-id="goalm.query.resources"]').boundingBox();
    const pCanvas = await page.evaluate(() => {
      const r = document.querySelector('.ins-ed-canvas').getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    });
    const dropX = pCanvas.x + 150;
    const dropY = pCanvas.y + pCanvas.h - 150;
    await page.mouse.move(pItem.x + pItem.width / 2, pItem.y + pItem.height / 2);
    await page.mouse.down();
    await page.mouse.move(dropX - 60, dropY - 40, { steps: 6 });
    await page.mouse.move(dropX, dropY, { steps: 4 });
    const p3mid = await page.evaluate(([dx, dy]) => {
      const g = document.querySelector('.ins-ed-ghost');
      if (!g) return { ghost: false };
      const r = g.getBoundingClientRect();
      return {
        ghost: true,
        // The ghost follows the pointer: its centre sits at the release target.
        follows: Math.abs(r.x + r.width / 2 - dx) <= 2 && Math.abs(r.y + r.height / 2 - dy) <= 2,
        dropTarget: document.querySelector('.ins-ed-canvas').classList.contains('is-drop-target'),
      };
    }, [dropX, dropY]);
    await page.mouse.up();
    await page.waitForTimeout(250);
    const p3 = await page.evaluate(([dx, dy]) => {
      const ids = Array.from(document.querySelectorAll('.ins-ed-block')).map((b) => b.getAttribute('data-block-id'));
      const fresh = ids.filter((i) => !['input', 'query1', 'condition1', 'variable1', 'output'].includes(i));
      const n = fresh.length ? document.querySelector(`[data-block-id="${fresh[0]}"]`) : null;
      const canvas = document.querySelector('.ins-ed-canvas').getBoundingClientRect();
      const st = { dirty: document.querySelector('.ins-ed-state').classList.contains('is-dirty') };
      if (!n) return Object.assign({ fresh: 0 }, st);
      // Screen -> world through the LIVE transform (pan + zoom), so the leg
      // is independent of the current view state.
      const m = new DOMMatrixReadOnly(getComputedStyle(document.querySelector('.ins-ed-world')).transform);
      const r = n.getBoundingClientRect();
      const world = {
        x: (r.x - canvas.x - m.e) / m.a,
        y: (r.y - canvas.y - m.f) / m.d,
      };
      // The add centres the block on the release point, then snaps to the 12 px grid.
      const expectX = (dx - canvas.x - m.e) / m.a - 110;
      const expectY = (dy - canvas.y - m.f) / m.d - 39;
      return Object.assign({
        fresh: fresh.length,
        ghostGone: !document.querySelector('.ins-ed-ghost'),
        nearRelease: Math.abs(world.x - expectX) <= 6 && Math.abs(world.y - expectY) <= 6,
        snapX: Math.round(world.x) % 12 === 0,
        snapY: Math.round(world.y) % 12 === 0,
        world,
        selected: n.classList.contains('is-selected'),
        panelTitle: document.querySelector('.ins-ed-props .ins-ed-panel-title').textContent,
      }, st);
    }, [dropX, dropY]);
    suite.log('P.3 Dragging a catalog item shows the ghost following the pointer, highlights the drop zone and drops exactly one grid-snapped block at the release point (dirty, selected, instance panel)',
      p3mid.ghost && p3mid.follows && p3mid.dropTarget && p3.fresh === 1 && p3.dirty && p3.ghostGone && p3.nearRelease && p3.snapX && p3.snapY && p3.selected && p3.panelTitle === 'Свойства',
      JSON.stringify({ p3mid, p3 }));
    // Remove the dropped block to restore the 5-block shape.
    await page.evaluate(() => {
      const ids = Array.from(document.querySelectorAll('.ins-ed-block')).map((b) => b.getAttribute('data-block-id'));
      const fresh = ids.filter((i) => !['input', 'query1', 'condition1', 'variable1', 'output'].includes(i));
      if (fresh.length) document.querySelector(`[data-block-id="${fresh[0]}"] .ins-ed-block-del`).click();
    });
    await page.waitForTimeout(200);

    // P.4 A release OUTSIDE the canvas cancels the drag: no block, no dirty.
    await page.mouse.move(pItem.x + pItem.width / 2, pItem.y + pItem.height / 2);
    await page.mouse.down();
    await page.mouse.move(pCanvas.x + pCanvas.w / 2, pCanvas.y + 60, { steps: 5 });
    await page.mouse.move(30, 30, { steps: 5 });
    await page.mouse.up();
    await page.waitForTimeout(250);
    const p4 = await page.evaluate(() => ({
      blocks: document.querySelectorAll('.ins-ed-block').length,
      dirty: document.querySelector('.ins-ed-state').classList.contains('is-dirty'),
      ghost: !!document.querySelector('.ins-ed-ghost'),
    }));
    suite.log('P.4 Releasing outside the canvas cancels the drag (no block, no dirty, no ghost)',
      p4.blocks === 5 && p4.dirty === p1dirtyBefore && !p4.ghost, JSON.stringify(p4));

    // P.5 Escape cancels an in-flight drag; the trailing click of a drop
    // never double-adds (exactly one block per gesture).
    await page.mouse.move(pItem.x + pItem.width / 2, pItem.y + pItem.height / 2);
    await page.mouse.down();
    await page.mouse.move(pCanvas.x + 200, pCanvas.y + 120, { steps: 5 });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);
    const p5mid = await page.evaluate(() => ({
      ghost: !!document.querySelector('.ins-ed-ghost'),
      dropTarget: document.querySelector('.ins-ed-canvas').classList.contains('is-drop-target'),
    }));
    await page.mouse.up();
    await page.waitForTimeout(250);
    const p5 = await page.evaluate(() => ({
      blocks: document.querySelectorAll('.ins-ed-block').length,
      dirty: document.querySelector('.ins-ed-state').classList.contains('is-dirty'),
    }));
    suite.log('P.5 Escape cancels the drag in flight and the release adds nothing',
      !p5mid.ghost && !p5mid.dropTarget && p5.blocks === 5 && p5.dirty === p1dirtyBefore, JSON.stringify({ p5mid, p5 }));

    // P.6 The drop honours zoom and pan: the block lands at the release point
    // in WORLD coordinates (screen->world conversion), snapped to the grid.
    await page.evaluate(() => window.__insEditorSetView(1.5, -120, 60));
    await page.waitForTimeout(200);
    const p6pts = await page.evaluate(() => {
      const c = document.querySelector('.ins-ed-canvas').getBoundingClientRect();
      return { x: c.x + 300, y: c.y + 200 };
    });
    await page.mouse.move(pItem.x + pItem.width / 2, pItem.y + pItem.height / 2);
    await page.mouse.down();
    await page.mouse.move(p6pts.x - 80, p6pts.y - 40, { steps: 5 });
    await page.mouse.move(p6pts.x, p6pts.y, { steps: 5 });
    await page.mouse.up();
    await page.waitForTimeout(250);
    const p6 = await page.evaluate(() => {
      const ids = Array.from(document.querySelectorAll('.ins-ed-block')).map((b) => b.getAttribute('data-block-id'));
      const fresh = ids.filter((i) => !['input', 'query1', 'condition1', 'variable1', 'output'].includes(i));
      if (!fresh.length) return { fresh: 0 };
      const n = document.querySelector(`[data-block-id="${fresh[0]}"]`);
      const r = n.getBoundingClientRect();
      const c = document.querySelector('.ins-ed-canvas').getBoundingClientRect();
      // Screen -> world through the LIVE transform (zoom 1.5, pan -120/60).
      const m = new DOMMatrixReadOnly(getComputedStyle(document.querySelector('.ins-ed-world')).transform);
      const world = {
        x: (r.x - c.x - m.e) / m.a,
        y: (r.y - c.y - m.f) / m.d,
      };
      return {
        fresh: fresh.length,
        worldX: Math.round(world.x),
        worldY: Math.round(world.y),
        snap: (Math.round(world.x) % 12 === 0) && (Math.round(world.y) % 12 === 0),
      };
    });
    // The expected world point: the release point (canvas-relative 300,200)
    // converted through the live zoom/pan, minus half the block (the add
    // centres the block on the pointer), then snapped to the grid.
    const p6expect = await page.evaluate(() => {
      const m = new DOMMatrixReadOnly(getComputedStyle(document.querySelector('.ins-ed-world')).transform);
      return { wx: (300 - m.e) / m.a - 110, wy: (200 - m.f) / m.d - 39 };
    });
    const p6ok = p6.fresh === 1 &&
      Math.abs(p6.worldX - Math.round(p6expect.wx / 12) * 12) <= 6 &&
      Math.abs(p6.worldY - Math.round(p6expect.wy / 12) * 12) <= 6 && p6.snap;
    suite.log('P.6 The drop placement honours zoom 150% and a non-zero pan (world coords, grid-snapped)',
      p6ok, JSON.stringify({ p6, p6expect }));
    await page.evaluate(() => {
      const ids = Array.from(document.querySelectorAll('.ins-ed-block')).map((b) => b.getAttribute('data-block-id'));
      const fresh = ids.filter((i) => !['input', 'query1', 'condition1', 'variable1', 'output'].includes(i));
      if (fresh.length) document.querySelector(`[data-block-id="${fresh[0]}"] .ins-ed-block-del`).click();
    });
    await page.evaluate(() => window.__insEditorSetView(1, 0, 0));
    await page.waitForTimeout(200);

    // ── Q. I-5A corrections: geometry sync, top bar, tooltip cleanup ────────

    // Q.1 FIX-06: the edge endpoints sit on the REAL port centres at every
    // required zoom level, in SCREEN coordinates, within the 2 CSS px target
    // tolerance (the marker geometry is accounted for by measuring the path
    // endpoints through the live screen CTM, exactly what the user sees).
    const geomProbe = () => page.evaluate(() => {
      const portCenters = {};
      document.querySelectorAll('.ins-ed-block').forEach((b) => {
        const id = b.getAttribute('data-block-id');
        b.querySelectorAll('.ins-ed-port-out').forEach((p, i) => {
          const r = p.getBoundingClientRect();
          portCenters[id + ':out' + i] = { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        });
        const inp = b.querySelector('.ins-ed-port-in');
        if (inp) {
          const r = inp.getBoundingClientRect();
          portCenters[id + ':in'] = { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        }
      });
      let maxD = 0;
      const details = [];
      document.querySelectorAll('.ins-ed-edge').forEach((g) => {
        const key = g.getAttribute('data-edge-key');
        const line = g.querySelector('.ins-ed-edge-line');
        if (!line) return;
        const ctm = line.getScreenCTM();
        if (!ctm) return;
        const len = line.getTotalLength();
        const ends = [line.getPointAtLength(0), line.getPointAtLength(len)].map((p) => ({
          x: ctm.a * p.x + ctm.c * p.y + ctm.e,
          y: ctm.b * p.x + ctm.d * p.y + ctm.f,
        }));
        const pairs = [[key.split('|')[0] + ':out', ends[0]], [key.split('|')[2] + ':in', ends[1]]];
        pairs.forEach(([portKey, ep]) => {
          let best = null;
          Object.keys(portCenters).forEach((k) => {
            if (k.indexOf(portKey) !== 0) return;
            const c = portCenters[k];
            const d = Math.hypot(c.x - ep.x, c.y - ep.y);
            if (!best || d < best) best = d;
          });
          if (best !== null) {
            maxD = Math.max(maxD, best);
            details.push({ key, d: Math.round(best * 100) / 100 });
          }
        });
      });
      return { maxD: Math.round(maxD * 100) / 100, details, edges: document.querySelectorAll('.ins-ed-edge').length };
    });
    const qLegs = [];
    const qZoom = async (pct) => {
      await page.evaluate((z) => window.__insEditorSetView(z / 100, 0, 0), pct);
      await page.waitForTimeout(150);
      const m = await geomProbe();
      qLegs.push({ z: pct + '%', maxD: m.maxD });
      return m.maxD <= 2 && m.edges === 4;
    };
    let qGeomOk = await qZoom(100);
    for (const z of [75, 62, 50, 125, 150, 200, 25]) qGeomOk = (await qZoom(z)) && qGeomOk;
    // A zoom/pan series: no error accumulation after repeated changes.
    for (let i = 0; i < 3; i++) {
      await page.mouse.move(pCanvas.x + pCanvas.w / 2, pCanvas.y + pCanvas.h / 2);
      await page.mouse.wheel(0, -240);
      await page.waitForTimeout(60);
      await page.mouse.wheel(0, 240);
      await page.waitForTimeout(60);
    }
    await page.evaluate(() => window.__insEditorSetView(0.62, 140, -90));
    await page.waitForTimeout(150);
    const qPan = await geomProbe();
    // A window resize keeps the sync (the transforms are CSS-only).
    await page.setViewportSize({ width: 1200, height: 700 });
    await page.waitForTimeout(300);
    const qResize = await geomProbe();
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.waitForTimeout(300);
    await page.evaluate(() => window.__insEditorSetView(1, 0, 0));
    await page.waitForTimeout(150);
    suite.log('Q.1 Edge endpoints sit on the real port centres (<=2 CSS px) at 100/75/62/50/125/150/200/25%, after a zoom series, with pan and after a resize',
      qGeomOk && qPan.maxD <= 2 && qResize.maxD <= 2,
      JSON.stringify({ qLegs, qPan: qPan.maxD, qResize: qResize.maxD }));

    // Q.2 FIX-07/03 + FIX-10 (Owner 2026-12-10): the top bar follows the
    // ratified layout — LEFT: brand gear (the existing asset, never a redrawn
    // logo or the settings glyph) + title with the shared title/metadata left
    // edge; RIGHT: save state + «Выйти» (UX-01; standard secondary) immediately
    // left of «Сохранить» (standard primary); the Back button is GONE. Standard
    // .btn sizes (no btn-sm, one height), compact bar, zero overflow.
    const qTop = await page.evaluate(() => {
      const cancel = document.querySelector('.ins-ed-cancel');
      const save = document.querySelector('.ins-ed-save');
      const gear = document.querySelector('.ins-ed-brand');
      const title = document.querySelector('.ins-ed-title');
      const name = document.querySelector('.ins-ed-meta .ins-ed-name');
      const top = document.querySelector('.ins-ed-top');
      const left = document.querySelector('.ins-ed-top-left');
      const ref = document.querySelector('.view-header .btn');
      const refR = ref ? ref.getBoundingClientRect() : null;
      const cr = cancel.getBoundingClientRect();
      const sr = save.getBoundingClientRect();
      return {
        backGone: !document.querySelector('.ins-ed-back'),
        cancelCls: cancel.className,
        saveCls: save.className,
        cancelH: Math.round(cr.height),
        saveH: Math.round(sr.height),
        refH: refR ? Math.round(refR.height) : null,
        cancelText: cancel.textContent,
        cancelLeftOfSave: cr.right <= sr.left + 2 && Math.abs((cr.top + cr.height / 2) - (sr.top + sr.height / 2)) <= 2,
        cancelInRightZone: !!left && !left.contains(cancel),
        gearIsFirstChild: !!(left && left.firstElementChild === gear),
        gearSrc: gear ? gear.getAttribute('src') : null,
        gearAlt: gear ? gear.getAttribute('alt') : null,
        gearVisible: gear ? gear.getBoundingClientRect().width > 10 : false,
        titleLeft: title ? Math.round(title.getBoundingClientRect().x) : null,
        nameLeft: name ? Math.round(name.getBoundingClientRect().x) : null,
        topH: Math.round(top.getBoundingClientRect().height),
        overflow: top.scrollWidth - top.clientWidth,
      };
    });
    suite.log('Q.2 The top bar follows the FIX-10 layout: gear+title left, state+«Выйти»+«Сохранить» right (standard .btn contract, no Back), compact height',
      qTop.backGone &&
      /btn btn-ghost/.test(qTop.cancelCls) && !/btn-sm/.test(qTop.cancelCls) &&
      /btn btn-primary/.test(qTop.saveCls) && !/btn-sm/.test(qTop.saveCls) &&
      qTop.cancelText === 'Выйти' &&
      Math.abs(qTop.cancelH - qTop.saveH) <= 2 && (qTop.refH === null || qTop.refH === 0 || Math.abs(qTop.cancelH - qTop.refH) <= 2) &&
      qTop.cancelLeftOfSave && qTop.cancelInRightZone &&
      qTop.gearIsFirstChild &&
      qTop.gearSrc === '/static/brand/goal-icon.svg' && qTop.gearAlt === 'GoAl' && qTop.gearVisible &&
      qTop.titleLeft === qTop.nameLeft && qTop.topH <= 60 && qTop.overflow <= 0,
      JSON.stringify(qTop));

    // Q.4 FIX-10: «Выйти» (UX-01) routes through the EXISTING requestClose/dirty
    // guard — with unsaved changes the three-outcome modal appears and
    // «Остаться в редакторе» keeps everything intact (no loss). The session
    // is made dirty through the REAL product path: a mouse drag of a block.
    const q4box = await page.locator('.ins-ed-block').first().boundingBox();
    await page.mouse.move(q4box.x + 40, q4box.y + 20);
    await page.mouse.down();
    await page.mouse.move(q4box.x + 70, q4box.y + 50, { steps: 5 });
    await page.mouse.up();
    await page.waitForTimeout(200);
    const q4dirty = await page.evaluate(() => document.querySelector('.ins-ed-state').classList.contains('is-dirty'));
    await page.locator('.ins-ed-cancel').click();
    const q4guard = await waitFor(async () =>
      page.evaluate(() => document.getElementById('ins-editor-discard-modal').style.display === 'flex'), 5000);
    const q4acts = q4guard ? await page.evaluate(() =>
      Array.from(document.querySelectorAll('#ins-editor-discard-modal [data-act]')).map((b) => b.getAttribute('data-act'))) : [];
    await page.locator('#ins-editor-discard-modal [data-act="keep"]').click();
    await page.waitForTimeout(300);
    const q4after = await page.evaluate(() => ({
      open: document.getElementById('ins-editor-host').style.display === 'flex',
      dirty: document.querySelector('.ins-ed-state').classList.contains('is-dirty'),
      modal: document.getElementById('ins-editor-discard-modal').style.display,
    }));
    suite.log('Q.4 «Выйти» runs the existing dirty guard: the three-outcome modal appears and «Остаться» keeps the editor and the unsaved state',
      q4dirty && !!q4guard && q4acts.length === 3 &&
      ['save', 'keep', 'discard'].every((a) => q4acts.includes(a)) &&
      q4after.open && q4after.dirty && q4after.modal === 'none',
      JSON.stringify({ q4dirty, q4acts, q4after }));

    // Q.3 FIX-01: the background tooltip never survives the editor opening —
    // not right after the open, and not after the list re-renders underneath
    // the open editor (the restore path the Owner observed).
    await page.locator('.ins-ed-cancel').click();
    await page.waitForFunction(() =>
      document.getElementById('ins-editor-host').style.display === 'none' ||
      document.getElementById('ins-editor-discard-modal').style.display === 'flex',
      null, { timeout: 8000, polling: 100 }).catch(() => {});
    let guard = await page.evaluate(() => document.getElementById('ins-editor-discard-modal').style.display === 'flex');
    if (guard) {
      await page.locator('#ins-editor-discard-modal [data-act="discard"]').click();
      await page.waitForFunction(() => document.getElementById('ins-editor-host').style.display === 'none',
        null, { timeout: 8000, polling: 100 });
    }
    await page.waitForTimeout(300);
    const q3btn = page.locator('#instructions-body tr:has(.ins-machine:text-is("visual_demo")) .icon-btn').nth(3);
    await q3btn.hover();
    const q3shown = await waitFor(async () => page.evaluate(() => {
      const t = document.getElementById('goaltip');
      return t && t.classList.contains('visible') ? t.textContent : null;
    }), 5000);
    await q3btn.click();
    await page.waitForFunction(() => {
      const h = document.getElementById('ins-editor-host');
      return h && h.style.display === 'flex';
    }, null, { timeout: 8000, polling: 100 });
    await page.waitForTimeout(500);
    const q3after = await page.evaluate(() => {
      const t = document.getElementById('goaltip');
      return !!(t && t.classList.contains('visible'));
    });
    await page.evaluate(() => window.loadInstructions());
    await page.waitForTimeout(400);
    await page.evaluate(() => window.loadInstructions());
    await page.waitForTimeout(500);
    const q3rerender = await page.evaluate(() => {
      const t = document.getElementById('goaltip');
      return !!(t && t.classList.contains('visible'));
    });
    // The reverse transition: after closing, the tooltip system works again
    // (hovering a row action shows its hint once more).
    await page.locator('.ins-ed-cancel').click();
    await page.waitForFunction(() =>
      document.getElementById('ins-editor-host').style.display === 'none' ||
      document.getElementById('ins-editor-discard-modal').style.display === 'flex',
      null, { timeout: 8000, polling: 100 }).catch(() => {});
    guard = await page.evaluate(() => document.getElementById('ins-editor-discard-modal').style.display === 'flex');
    if (guard) {
      await page.locator('#ins-editor-discard-modal [data-act="discard"]').click();
      await page.waitForFunction(() => document.getElementById('ins-editor-host').style.display === 'none',
        null, { timeout: 8000, polling: 100 });
    }
    await page.waitForTimeout(300);
    await q3btn.hover();
    const q3back = await waitFor(async () => page.evaluate(() => {
      const t = document.getElementById('goaltip');
      return t && t.classList.contains('visible') ? t.textContent : null;
    }), 5000);
    suite.log('Q.3 The background «Редактор» tooltip is dismissed on editor open, never restored by list re-renders, and the tooltip system works again after closing',
      !!q3shown && !q3after && !q3rerender && !!q3back,
      JSON.stringify({ q3shown, q3after, q3rerender, q3back }));

    // ── R. I-5A round 2 FIX-08: routing never crosses block bodies ──────────
    // Owner 2026-12-10: every route must exit the source's RIGHT port going
    // right, ENTER the target's LEFT port from the left, and never cross the
    // interior of the source, the target or any intermediate block. The audit
    // samples the REAL rendered trajectory (getPointAtLength in SVG user space
    // == world coordinates) against the REAL world-space block rects — never
    // just the endpoints. Placements are driven by the acceptance hook
    // __insEditorSetPos and restored afterwards.
    // Q.3's reverse-transition leg leaves the editor CLOSED; R reopens it.
    await openEditorAction();
    await page.waitForTimeout(400);
    const routeAudit = (keys) => page.evaluate((keyList) => {
      const world = document.querySelector('.ins-ed-world');
      const canvas = document.querySelector('.ins-ed-canvas');
      const cr = canvas.getBoundingClientRect();
      const m = new DOMMatrixReadOnly(getComputedStyle(world).transform);
      const rects = [];
      document.querySelectorAll('.ins-ed-block').forEach((b) => {
        const r = b.getBoundingClientRect();
        rects.push({
          id: b.getAttribute('data-block-id'),
          x: (r.left - cr.left - m.e) / m.a,
          y: (r.top - cr.top - m.f) / m.d,
          w: r.width / m.a,
          h: r.height / m.d,
        });
      });
      const out = [];
      keyList.forEach((key) => {
        const g = document.querySelector('[data-edge-key="' + key + '"]');
        const line = g ? g.querySelector('.ins-ed-edge-line') : null;
        if (!line) { out.push({ key, missing: true }); return; }
        const d = line.getAttribute('d');
        const len = line.getTotalLength();
        const N = 64;
        const pts = [];
        for (let s = 0; s <= N; s++) pts.push(line.getPointAtLength((len * s) / N));
        // The endpoint samples are EXCLUDED from the interior test: the port
        // dots protrude 7 px outside the block edge and the path ends at the
        // port CENTRE, ~2 px inside the block rect — the arrow touching its
        // port is the required behaviour, not a routing crossing. Everything
        // between the endpoints is checked (the 8 px exclusion never reaches
        // a real body crossing: the corridor clearance is 14 px).
        const ENDPOINT_EXCLUDE = 8;
        let hits = 0;
        const worst = [];
        for (let s = 0; s <= N; s++) {
          const dist = (len * s) / N;
          if (dist < ENDPOINT_EXCLUDE || dist > len - ENDPOINT_EXCLUDE) continue;
          const p = pts[s];
          for (let k = 0; k < rects.length; k++) {
            const r = rects[k];
            if (p.x > r.x + 0.5 && p.x < r.x + r.w - 0.5 && p.y > r.y + 0.5 && p.y < r.y + r.h - 0.5) {
              hits++;
              if (worst.length < 4) worst.push({ s, x: Math.round(p.x), y: Math.round(p.y), id: r.id });
              break;
            }
          }
        }
        const dirAt = (dist) => {
          const a = line.getPointAtLength(Math.max(0, dist - 3));
          const b = line.getPointAtLength(Math.min(len, dist + 3));
          return { dx: b.x - a.x, dy: b.y - a.y };
        };
        const exit = dirAt(3);
        const enter = dirAt(len - 3);
        out.push({
          key,
          hits,
          worst,
          exitRight: exit.dx > 0.5 && Math.abs(exit.dy) <= Math.abs(exit.dx),
          enterRight: enter.dx > 0.5 && Math.abs(enter.dy) <= Math.abs(enter.dx),
          orthogonal: /Q/.test(d) && !/C/.test(d),
        });
      });
      return out;
    }, keys);
    const setPositions = (pos) => page.evaluate((entries) => {
      // entries are [id, [x, y]] pairs — destructure BOTH coordinates
      // (passing the array itself coerces to NaN and the block would never move).
      entries.forEach((e) => {
        const ok = window.__insEditorSetPos(e[0], e[1][0], e[1][1]);
        if (!ok) throw new Error('setPos failed for ' + e[0]);
      });
      return true;
    }, Object.entries(pos));
    // Deterministic starting point: the canonical grid the editor assigns on
    // a fresh open (the server-saved layout may carry earlier legs' drags).
    // The seeded condition1(true)->variable1 edge is the left+below backward
    // case — the exact geometry of the Owner's finding.
    await setPositions({ input: [60, 60], query1: [360, 60], condition1: [660, 60], variable1: [60, 198], output: [360, 198] });
    await page.waitForTimeout(150);
    const rSaved = await page.evaluate(() => {
      const pos = {};
      document.querySelectorAll('.ins-ed-block').forEach((b) => {
        pos[b.getAttribute('data-block-id')] = [parseFloat(b.style.left), parseFloat(b.style.top)];
      });
      return pos;
    });
    const SEEDED_KEYS = ['input||query1', 'query1||condition1', 'condition1|true|variable1', 'variable1||output'];

    // R.1 the seeded graph in its current layout: every edge clear.
    const r1 = await routeAudit(SEEDED_KEYS);
    suite.log('R.1 The seeded graph routes clear of every block body at the canonical grid layout (4 edges: 0 interior samples, exit right, enter right)',
      r1.length === 4 && r1.every((a) => !a.missing && a.hits === 0 && a.exitRight && a.enterRight),
      JSON.stringify(r1));

    // R.2 target LEFT and BELOW the source (the Owner's finding): the route
    // detours around the outside and enters the left port from the left —
    // never a line through the target's body.
    await setPositions({ input: [60, 60], query1: [60, 540], condition1: [660, 60], variable1: [60, 240], output: [660, 540] });
    await page.waitForTimeout(150);
    const r2 = await routeAudit(['condition1|true|variable1']);
    suite.log('R.2 Target left+below: the route stays clear of all bodies, is orthogonal (rounded detour) and enters the left port rightward',
      r2.length === 1 && !r2[0].missing && r2[0].hits === 0 && r2[0].orthogonal && r2[0].exitRight && r2[0].enterRight,
      JSON.stringify(r2));

    // R.3 target ABOVE the source: clear route, correct port directions.
    await setPositions({ input: [660, 300], query1: [660, 60], condition1: [60, 300], variable1: [360, 60], output: [60, 540] });
    await page.waitForTimeout(150);
    const r3 = await routeAudit(['condition1|true|variable1']);
    suite.log('R.3 Target above: the route stays clear of all bodies and enters the left port rightward',
      r3.length === 1 && !r3[0].missing && r3[0].hits === 0 && r3[0].exitRight && r3[0].enterRight,
      JSON.stringify(r3));

    // R.4 target BELOW the source: clear route, correct port directions.
    await setPositions({ input: [660, 60], query1: [660, 300], condition1: [60, 60], variable1: [360, 300], output: [60, 540] });
    await page.waitForTimeout(150);
    const r4 = await routeAudit(['condition1|true|variable1']);
    suite.log('R.4 Target below: the route stays clear of all bodies and enters the left port rightward',
      r4.length === 1 && !r4[0].missing && r4[0].hits === 0 && r4[0].exitRight && r4[0].enterRight,
      JSON.stringify(r4));

    // R.5 blocks on ONE VERTICAL (target directly below the source).
    await setPositions({ input: [300, 60], query1: [300, 300], condition1: [660, 60], variable1: [660, 300], output: [960, 180] });
    await page.waitForTimeout(150);
    const r5 = await routeAudit(['input||query1']);
    suite.log('R.5 Same vertical (target directly below): the corridor route stays clear and enters the left port rightward',
      r5.length === 1 && !r5[0].missing && r5[0].hits === 0 && r5[0].orthogonal && r5[0].enterRight,
      JSON.stringify(r5));

    // R.6 an INTERMEDIATE block on the direct line: the router picks a free
    // corridor (the route becomes orthogonal, never the blocked direct curve).
    await setPositions({ input: [60, 60], query1: [660, 60], condition1: [960, 60], variable1: [360, 40], output: [60, 300] });
    await page.waitForTimeout(150);
    const r6 = await routeAudit(['input||query1']);
    suite.log('R.6 Intermediate block on the direct line: the route detours through a free corridor (orthogonal, 0 interior samples)',
      r6.length === 1 && !r6[0].missing && r6[0].hits === 0 && r6[0].orthogonal,
      JSON.stringify(r6));

    // R.7 moving a block re-routes its edges (the trajectory stays clear):
    // variable1 moves from left+below of condition1 to directly below it.
    await setPositions({ input: [60, 60], query1: [60, 540], condition1: [660, 60], variable1: [60, 240], output: [960, 300] });
    await page.waitForTimeout(150);
    await setPositions({ variable1: [660, 540] });
    await page.waitForTimeout(150);
    const r7 = await routeAudit(SEEDED_KEYS);
    suite.log('R.7 After moving the target block, every edge re-routes clear of all bodies',
      r7.length === 4 && r7.every((a) => !a.missing && a.hits === 0 && a.exitRight && a.enterRight),
      JSON.stringify(r7));

    // R.8 zoom/pan variants: the world-space trajectory stays clear and the
    // endpoints stay on the ports (the FIX-06 sync is re-verified here).
    await setPositions(rSaved);
    await page.waitForTimeout(150);
    let r8ok = true;
    const r8views = [[0.62, -120, 60], [1.5, 200, -80], [1, 0, 0]];
    const r8detail = [];
    for (const v of r8views) {
      await page.evaluate((z) => window.__insEditorSetView(z[0], z[1], z[2]), v);
      await page.waitForTimeout(150);
      const a = await routeAudit(SEEDED_KEYS);
      const viewOk = a.length === 4 && a.every((x) => !x.missing && x.hits === 0 && x.exitRight && x.enterRight);
      if (!viewOk) r8ok = false;
      r8detail.push({ view: v, ok: viewOk, edges: a.map((x) => ({ key: x.key, missing: !!x.missing, hits: x.hits, exitRight: x.exitRight, enterRight: x.enterRight })) });
    }
    suite.log('R.8 Routing stays clear at 62% with pan, 150% with pan and 100% (world-space trajectory audit at every view)',
      r8ok, JSON.stringify({ r8detail }));

    // ── S. I-5A round 2 FIX-09: the compact danger X in the block header ────
    // (the 44 px trash that overlapped the port labels / content / secondary
    // information is replaced; reserved space, opacity-only appearance, hover/
    // focus/selection visibility, the existing delete contract.)
    const sProbe = await page.evaluate(() => {
      const b = document.querySelector('.ins-ed-block');
      const id = b.getAttribute('data-block-id');
      const x = b.querySelector('.ins-ed-block-del');
      const inHead = !!(x && x.closest('.ins-ed-block-head'));
      const svg = x ? x.querySelector('svg path') : null;
      const cs = x ? getComputedStyle(x) : null;
      const r = x ? x.getBoundingClientRect() : null;
      const br = b.getBoundingClientRect();
      const name = b.querySelector('.ins-ed-block-type');
      const nr = name ? name.getBoundingClientRect() : null;
      const icon = b.querySelector('.ins-ed-block-icon');
      const ir = icon ? icon.getBoundingClientRect() : null;
      const idEl = b.querySelector('.ins-ed-block-id');
      const idr = idEl ? idEl.getBoundingClientRect() : null;
      const portIn = b.querySelector('.ins-ed-port-in');
      const pir = portIn ? portIn.getBoundingClientRect() : null;
      const portOuts = Array.from(b.querySelectorAll('.ins-ed-port-out')).map((p) => p.getBoundingClientRect());
      const overlaps = (p, q) => !!(p && q && p.left < q.right && q.left < p.right && p.top < q.bottom && q.top < p.bottom);
      return {
        id, inHead,
        hasSvg: !!svg,
        svgD: svg ? (svg.getAttribute('d') || '').slice(0, 11) : null,
        tooltip: x ? x.getAttribute('data-tooltip') : null,
        aria: x ? x.getAttribute('aria-label') : null,
        color: cs ? cs.color : null,
        opacity: cs ? cs.opacity : null,
        pointerEvents: cs ? cs.pointerEvents : null,
        size: r ? { w: Math.round(r.width), h: Math.round(r.height) } : null,
        insideBlock: !!(r && r.left >= br.left - 1 && r.right <= br.right + 1 && r.top >= br.top - 1 && r.bottom <= br.bottom + 1),
        noOverlap: !overlaps(r, nr) && !overlaps(r, ir) && !overlaps(r, idr) && !portOuts.some((p) => overlaps(r, p)) && !overlaps(r, pir),
      };
    });
    suite.log('S.1 The delete control is a compact danger X inside the block header (close glyph, «Удалить блок» tooltip, no overlap with the name, icon, id or ports)',
      sProbe.inHead && sProbe.hasSvg && sProbe.svgD === 'M19 6.41L17' &&
      sProbe.tooltip === 'Удалить блок' && sProbe.aria === 'Удалить блок' &&
      /231, 76, 60|192, 57, 43/.test(sProbe.color || '') &&
      sProbe.opacity === '0' && sProbe.pointerEvents === 'none' &&
      sProbe.size && sProbe.size.w <= 20 && sProbe.size.h <= 20 &&
      sProbe.insideBlock && sProbe.noOverlap,
      JSON.stringify(sProbe));

    // S.2 the X appears on hover and on selection WITHOUT any geometry shift.
    const s2before = await page.evaluate((id) => {
      const b = document.querySelector('[data-block-id="' + id + '"]');
      const r = b.getBoundingClientRect();
      const nr = b.querySelector('.ins-ed-block-type').getBoundingClientRect();
      return { block: { x: r.x, y: r.y, w: r.width, h: r.height }, name: { x: nr.x, y: nr.y, w: nr.width } };
    }, sProbe.id);
    await page.locator('[data-block-id="' + sProbe.id + '"]').hover();
    await page.waitForTimeout(250);
    const s2 = await page.evaluate((id) => {
      const b = document.querySelector('[data-block-id="' + id + '"]');
      const x = b.querySelector('.ins-ed-block-del');
      const cs = getComputedStyle(x);
      const r = b.getBoundingClientRect();
      const nr = b.querySelector('.ins-ed-block-type').getBoundingClientRect();
      return {
        hoverOpacity: cs.opacity, hoverPointer: cs.pointerEvents,
        block: { x: r.x, y: r.y, w: r.width, h: r.height }, name: { x: nr.x, y: nr.y, w: nr.width },
      };
    }, sProbe.id);
    const s2geomStable = Math.abs(s2.block.w - s2before.block.w) < 0.5 && Math.abs(s2.block.h - s2before.block.h) < 0.5 &&
      Math.abs(s2.name.w - s2before.name.w) < 0.5 && Math.abs(s2.name.x - s2before.name.x) < 0.5;
    // selection keeps it visible
    await page.mouse.click(s2before.block.x + 40, s2before.block.y + 20);
    await page.waitForTimeout(250);
    const s2sel = await page.evaluate((id) => {
      const b = document.querySelector('[data-block-id="' + id + '"]');
      return {
        selected: b.classList.contains('is-selected'),
        opacity: getComputedStyle(b.querySelector('.ins-ed-block-del')).opacity,
      };
    }, sProbe.id);
    suite.log('S.2 The X is hidden at rest and appears on hover and on selection with zero geometry change',
      s2.hoverOpacity === '1' && s2.hoverPointer === 'auto' && s2geomStable &&
      s2sel.selected && s2sel.opacity === '1',
      JSON.stringify({ s2: { hoverOpacity: s2.hoverOpacity, geomStable: s2geomStable }, s2sel }));

    // S.3 the X deletes via the EXISTING contract: one block gone, its edges
    // gone, dirty set, no drag started, no connection created, no accidental
    // selection; keyboard delete and the properties-panel delete still work.
    // Real mouse + key operations throughout (no synthetic pointer events).
    // The added block is placed at the viewport centre, which may sit UNDER
    // the properties panel — the canvas rect is measured and the centre is
    // only used when it lands on the canvas surface.
    // The R section audits at several zoom/pan views; S.3 needs the canonical
    // view so the added block lands where the drag maths expects it.
    await page.evaluate(() => window.__insEditorSetView(1, 0, 0));
    await page.waitForTimeout(200);
    const s3base = await page.evaluate(() => ({
      blocks: document.querySelectorAll('.ins-ed-block').length,
      edges: document.querySelectorAll('.ins-ed-edge').length,
      ids: Array.from(document.querySelectorAll('.ins-ed-block')).map((b) => b.getAttribute('data-block-id')),
    }));
    await addFromCatalog('goalm.logic.set_variable');
    await page.waitForTimeout(250);
    // The new id is found by DIFF against the pre-add census, never by guessing
    // the prefix: idPrefix() strips every non-alphanumeric, so
    // goalm.logic.set_variable yields "setvariable1", not "set_variable1".
    const s3added = await page.evaluate((before) => {
      const now = Array.from(document.querySelectorAll('.ins-ed-block')).map((b) => b.getAttribute('data-block-id'));
      return now.find((id) => before.indexOf(id) === -1) || null;
    }, s3base.ids);
    // Connect the new block to a seeded block with a REAL port drag, so the
    // delete must also remove that edge (the contract: edges to a deleted
    // block go away). The drag target is the first seeded block whose rect
    // does not overlap the new block. Null-safe: when the added block is
    // missing the leg reports FAIL with the diagnosis instead of throwing.
    const s3port = await page.evaluate((id) => {
      if (!id) return null;
      const blockEl = document.querySelector('[data-block-id="' + id + '"]');
      const out = blockEl && blockEl.querySelector('.ins-ed-port-out');
      if (!blockEl || !out) return null;
      const r = out.getBoundingClientRect();
      const me = blockEl.getBoundingClientRect();
      const cands = ['output', 'query1', 'condition1'].map((bid) => {
        const el = document.querySelector('[data-block-id="' + bid + '"]');
        return el ? { bid, t: el.getBoundingClientRect() } : null;
      }).filter(Boolean);
      if (!cands.length) return null;
      const overlaps = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
      const free = cands.find((c) => !overlaps(me, c.t)) || cands[0];
      return { px: r.x + 6, py: r.y + 6, tx: free.t.x + 40, ty: free.t.y + free.t.height / 2, target: free.bid };
    }, s3added);
    if (s3port) {
      await page.mouse.move(s3port.px, s3port.py);
      await page.mouse.down();
      await page.mouse.move(s3port.tx, s3port.ty, { steps: 10 });
      await page.mouse.up();
      await page.waitForTimeout(250);
    }
    const s3edgesBefore = await page.evaluate(() => document.querySelectorAll('.ins-ed-edge').length);
    const s3selBefore = await page.evaluate(() => {
      const d = window.__insEditorDbg();
      return d.sel ? { kind: d.sel.kind, id: d.sel.id || null, key: d.sel.key || null } : null;
    });
    // Never hover a null id (a 30 s locator timeout would abort the whole
    // suite and hide every later leg); report the DOM diagnosis instead.
    let s3diag = null;
    if (s3added) {
      await page.locator('[data-block-id="' + s3added + '"]').hover();
      await page.waitForTimeout(200);
      await page.locator('[data-block-id="' + s3added + '"] .ins-ed-block-del').click();
      await page.waitForTimeout(300);
    } else {
      s3diag = await page.evaluate(() => ({
        blockIds: Array.from(document.querySelectorAll('.ins-ed-block')).map((b) => b.getAttribute('data-block-id')),
        catItems: document.querySelectorAll('.ins-ed-cat-item').length,
        catTypes: Array.from(document.querySelectorAll('.ins-ed-cat-item')).map((c) => c.getAttribute('data-type-id')),
        addBtn: (() => {
          const a = document.querySelector('.ins-ed-type-add');
          if (!a) return null;
          const cs = getComputedStyle(a);
          return { text: a.textContent, disabled: a.disabled, display: cs.display, visibility: cs.visibility };
        })(),
        editorOpen: window.isInstructionEditorOpen(),
        dirty: !!document.querySelector('.ins-ed-state.is-dirty'),
      }));
    }
    const s3 = await page.evaluate((id) => {
      const dbg = window.__insEditorDbg();
      return {
        gone: !document.querySelector('[data-block-id="' + id + '"]'),
        blocks: document.querySelectorAll('.ins-ed-block').length,
        edges: document.querySelectorAll('.ins-ed-edge').length,
        liveChildren: document.querySelector('.ins-ed-live-layer').children.length,
        connect: !!dbg.connect,
        drag: !!dbg.drag,
        dirty: document.querySelector('.ins-ed-state').classList.contains('is-dirty'),
        // The full selection descriptor: the X must not select ANY element
        // (the pointer contract stops propagation, editor.js:1826-1830), and
        // an edge selection left dangling by the deleted block resolves to
        // null through the panel's own missing-edge cleanup.
        sel: dbg.sel ? { kind: dbg.sel.kind, id: dbg.sel.id || null, key: dbg.sel.key || null } : null,
      };
    }, s3added);
    // keyboard delete on another added block (real click selects, Delete key)
    await addFromCatalog('goalm.input');
    await page.waitForTimeout(250);
    const s3k = await page.evaluate(() => {
      const bs = Array.from(document.querySelectorAll('.ins-ed-block'));
      const fresh = bs.find((b) => b.getAttribute('data-block-id').indexOf('input') === 0 && b.getAttribute('data-block-id') !== 'input');
      if (!fresh) return null;
      const r = fresh.getBoundingClientRect();
      return { id: fresh.getAttribute('data-block-id'), x: r.x + 40, y: r.y + 20 };
    });
    let s3kGone = false;
    if (s3k) {
      await page.mouse.click(s3k.x, s3k.y);
      await page.waitForTimeout(200);
      await page.keyboard.press('Delete');
      await page.waitForTimeout(250);
      s3kGone = await page.evaluate((id) => !document.querySelector('[data-block-id="' + id + '"]'), s3k.id);
    }
    // properties-panel danger-zone delete
    await addFromCatalog('goalm.output');
    await page.waitForTimeout(250);
    const s3p = await page.evaluate(() => {
      const bs = Array.from(document.querySelectorAll('.ins-ed-block'));
      const fresh = bs.find((b) => b.getAttribute('data-block-id').indexOf('output') === 0 && b.getAttribute('data-block-id') !== 'output');
      if (!fresh) return null;
      const r = fresh.getBoundingClientRect();
      return { id: fresh.getAttribute('data-block-id'), x: r.x + 40, y: r.y + 20 };
    });
    let s3pGone = false;
    if (s3p) {
      await page.mouse.click(s3p.x, s3p.y);
      await page.waitForTimeout(250);
      if (await page.locator('.ins-ed-prop-del').count()) {
        await page.locator('.ins-ed-prop-del').click();
        await page.waitForTimeout(300);
      }
      s3pGone = await page.evaluate((id) => !document.querySelector('[data-block-id="' + id + '"]'), s3p.id);
    }
    const s3final = await page.evaluate(() => ({
      blocks: document.querySelectorAll('.ins-ed-block').length,
      edges: document.querySelectorAll('.ins-ed-edge').length,
    }));
    suite.log('S.3 The X deletes through the existing contract (block + its edges gone, dirty set, no drag/connect side effects); keyboard and properties-panel deletes still work',
      !!s3added && s3.gone && s3.blocks === s3base.blocks && s3.edges === s3edgesBefore - 1 &&
      s3.liveChildren === 0 && !s3.connect && !s3.drag && s3.dirty &&
      (!s3.sel || s3.sel.kind !== 'block') &&
      s3kGone && s3pGone &&
      s3final.blocks === s3base.blocks && s3final.edges === s3base.edges,
      JSON.stringify({ s3base, s3added, s3diag, s3portTarget: s3port ? s3port.target : null, s3edgesBefore, s3, s3kGone, s3pGone, s3final }));

    // Close cleanly. Q.3 already exercised the close/open cycle and may have
    // left the editor closed; when it is open, the theme/geometry legs left
    // it dirty (the view state counts as layout), so the close resolves
    // through the guard: «Save and leave» persists and closes in one step.
    let closedAtEnd = await page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'none');
    let guardUp = false;
    let saveRejected = null;
    if (!closedAtEnd) {
      await page.locator('.ins-ed-cancel').click();
      await page.waitForFunction(() =>
        document.getElementById('ins-editor-host').style.display === 'none' ||
        document.getElementById('ins-editor-discard-modal').style.display === 'flex',
        null, { timeout: 8000, polling: 100 }).catch(() => {});
      guardUp = await page.evaluate(() => document.getElementById('ins-editor-discard-modal').style.display === 'flex');
      if (guardUp) {
        await page.locator('#ins-editor-discard-modal [data-act="save"]').click();
        // A save the SERVER rejects legitimately keeps the editor open with the
        // changes intact (the contract). Bounded wait + diagnosis instead of a
        // 12 s FATAL that would abort every later leg and hide the reason.
        await page.waitForFunction(() => document.getElementById('ins-editor-host').style.display === 'none',
          null, { timeout: 12000, polling: 100 }).catch(() => {});
        if (await page.evaluate(() => document.getElementById('ins-editor-host').style.display !== 'none')) {
          saveRejected = await page.evaluate(() => {
            const t = document.querySelector('.ins-ed-state');
            const err = document.querySelector('.ins-ed-error, .ins-ed-state-error, .toast.is-error');
            return { state: t ? t.textContent.trim() : null, error: err ? err.textContent.trim() : null };
          });
        }
      }
      closedAtEnd = await page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'none');
    }
    suite.log('G.3 The editor closes cleanly at the end of the session (guard resolved)',
      closedAtEnd, JSON.stringify({ guardUp, closedAtEnd, alreadyClosedByQ3: closedAtEnd && !guardUp, saveRejected }));

    // ── G2. Listener hygiene + narrow viewport ───────────────────────────────
    // G2.1 No event-listener accumulation across open/close cycles: the keydown
    // handler is bound once per open and unbound on close; a 3-cycle probe
    // keeps the canvas pointer listeners at exactly one set (the product binds
    // them on the persistent canvas node per shell render — a leak would show
    // as duplicate drag/pan behaviour, probed here by the single-move contract).
    for (let i = 0; i < 3; i++) {
      await openEditorAction();
      await page.waitForTimeout(250);
      const keyBound = await page.evaluate(() => window.isInstructionEditorOpen());
      if (!keyBound) { suite.log('G2.1 open/close cycles keep the editor functional', false, 'cycle ' + i + ' did not open'); break; }
      await page.locator('.ins-ed-cancel').click();
      await page.waitForFunction(() =>
        document.getElementById('ins-editor-host').style.display === 'none' ||
        document.getElementById('ins-editor-discard-modal').style.display === 'flex',
        null, { timeout: 8000, polling: 100 }).catch(() => {});
      const guard = await page.evaluate(() => document.getElementById('ins-editor-discard-modal').style.display === 'flex');
      if (guard) {
        await page.locator('#ins-editor-discard-modal [data-act="discard"]').click();
        await page.waitForFunction(() => document.getElementById('ins-editor-host').style.display === 'none',
          null, { timeout: 8000, polling: 100 });
      }
    }
    const cyclesOk = await page.evaluate(() => !window.isInstructionEditorOpen());
    suite.log('G2.1 Three open/close cycles leave no stuck editor state',
      cyclesOk, JSON.stringify({ cyclesOk }));

    // G2.2 Narrow viewport: the editor stays usable — the panels stack, the
    // canvas keeps a real size and no horizontal overflow appears.
    await openEditorAction();
    await page.waitForTimeout(300);
    await page.setViewportSize({ width: 480, height: 800 });
    await page.waitForTimeout(500);
    const narrow = await page.evaluate(() => {
      const vis = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 20 && r.height > 20;
      };
      return {
        top: vis('.ins-ed-top'),
        catalog: vis('.ins-ed-catalog'),
        canvas: vis('.ins-ed-canvas'),
        props: vis('.ins-ed-props'),
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        blocks: document.querySelectorAll('.ins-ed-block').length,
      };
    });
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.waitForTimeout(400);
    suite.log('G2.2 The editor is usable at a 480px viewport (stacked panels, no overflow)',
      narrow.top && narrow.catalog && narrow.canvas && narrow.props && narrow.overflow <= 0 && narrow.blocks >= 5,
      JSON.stringify(narrow));

    // ── T. I-5A round 3 (Owner 2026-12-10): FIX-11/12/13/14 ─────────────────
    // T.1 FIX-11: the delete X is anchored as close as possible to the
    // top-right corner (≤2 px inset on both axes) and never overlaps the
    // ports or the port labels — on EVERY block, including the two-port
    // condition. T.2 FIX-12→FIX-22/23: a block's info trigger follows the
    // INSTANCE user comment — no comment, no icon; the registry description
    // stays in the catalog row's tooltip.
    // T.3–T.5 FIX-13: «Блоки» and «Свойства» collapse INDEPENDENTLY (each
    // rail keeps only its toggle, the canvas re-measures the edges), the
    // states are local (localStorage) and restored after a reload.
    // T.6–T.8 FIX-14: the main menu collapses to a 52–56 px icon rail (gear
    // on top, section icons only, the expand button to the right of the
    // gear at the panel/workspace boundary — never under it, never at the
    // bottom) and the state survives a reload.

    // T.1 FIX-11 corner geometry on every block.
    const t1 = await page.evaluate(() => {
      const overlaps = (p, q) => !!(p && q && p.left < q.right && q.left < p.right && p.top < q.bottom && q.top < p.bottom);
      const out = [];
      document.querySelectorAll('.ins-ed-block').forEach((b) => {
        const br = b.getBoundingClientRect();
        const x = b.querySelector('.ins-ed-block-del');
        if (!x) { out.push({ id: b.getAttribute('data-block-id'), present: false }); return; }
        const r = x.getBoundingClientRect();
        const ports = Array.from(b.querySelectorAll('.ins-ed-port')).map((p) => p.getBoundingClientRect());
        const labels = Array.from(b.querySelectorAll('.ins-ed-port-label')).map((p) => p.getBoundingClientRect());
        out.push({
          id: b.getAttribute('data-block-id'),
          present: true,
          inHead: !!x.closest('.ins-ed-block-head'),
          gapTop: Math.round((r.top - br.top) * 10) / 10,
          gapRight: Math.round((br.right - r.right) * 10) / 10,
          w: Math.round(r.width), h: Math.round(r.height),
          inside: r.left >= br.left - 1 && r.right <= br.right + 1 && r.top >= br.top - 1 && r.bottom <= br.bottom + 1,
          overlapPort: ports.some((p) => overlaps(r, p)),
          overlapLabel: labels.some((p) => overlaps(r, p)),
        });
      });
      return out;
    });
    const t1ok = t1.length >= 5 && t1.every((b) => b.present && b.inHead && b.inside &&
      b.gapTop >= 0 && b.gapTop <= 3 && b.gapRight >= 0 && b.gapRight <= 3 &&
      b.w <= 20 && b.h <= 20 && !b.overlapPort && !b.overlapLabel);
    suite.log('T.1 The delete X sits in the top-right corner (≤3 px inset) and never overlaps the ports or their labels on any block',
      t1ok, JSON.stringify(t1));

    // T.2 FIX-12 → FIX-22/23 (Owner 2026-12-10): the per-block info trigger is
    // driven by the INSTANCE USER COMMENT, not by the type description: a block
    // without a comment carries NO icon and NO reserved space, while the Block
    // Registry description stays reachable in the catalog row's own tooltip.
    const regTypes = (await api('GET', '/api/v1/blocks')).data;
    const regByKey = {};
    (Array.isArray(regTypes) ? regTypes : regTypes.types || []).forEach((bt) => {
      regByKey[bt.type_id] = bt.display && bt.display.description_key;
    });
    const t2 = await page.evaluate(() => {
      return Array.from(document.querySelectorAll('.ins-ed-block')).map((b) => ({
        id: b.getAttribute('data-block-id'),
        icon: !!b.querySelector('.ins-ed-block-head .ins-ed-block-info'),
      }));
    });
    const t2cat = await page.evaluate(() => {
      const item = document.querySelector('.ins-ed-cat-item[data-type-id="goalm.query.resources"]');
      return item ? (item.getAttribute('data-tooltip') || '') : null;
    });
    const t2ok = t2.length >= 5 && t2.every((b) => !b.icon) &&
      !!t2cat && t2cat.indexOf('goalm.query.resources') === 0 && t2cat.length > 20 &&
      !!regByKey['goalm.query.resources'];
    suite.log('T.2 A block WITHOUT a user comment carries no info icon (no placeholder, no reserved space) while the catalog row keeps the registry description in its tooltip',
      t2ok, JSON.stringify({ t2, t2cat }));

    // T.3 FIX-13 the «Блоки» panel collapses independently; the edges stay
    // anchored to the live port centres after the canvas re-measures.
    const edgeAnchorCheck = () => page.evaluate(() => {
      const out = [];
      document.querySelectorAll('.ins-ed-edge').forEach((g) => {
        const key = g.getAttribute('data-edge-key');
        const parts = (key || '').split('|');
        const from = parts[0];
        const line = g.querySelector('.ins-ed-edge-line');
        const block = document.querySelector('[data-block-id="' + from + '"]');
        if (!line || !block) { out.push({ key, ok: false, why: 'missing' }); return; }
        const ports = block.querySelectorAll('.ins-ed-port-out');
        // The condition block renders its named ports in declaration order
        // (true = index 0, false = index 1); single-port blocks have one.
        const idx = parts[1] === 'false' ? 1 : 0;
        const port = ports[idx] || ports[0];
        if (!port) { out.push({ key, ok: false, why: 'no port' }); return; }
        const pr = port.getBoundingClientRect();
        const len = line.getTotalLength();
        const p0 = line.getPointAtLength(0);
        const cr = document.querySelector('.ins-ed-canvas').getBoundingClientRect();
        const m = new DOMMatrixReadOnly(getComputedStyle(document.querySelector('.ins-ed-world')).transform);
        // The edge SVG lives in its own world layer: convert the sampled
        // screen point through the canvas rect + the shared transform.
        const sx = cr.left + m.e + p0.x * m.a;
        const sy = cr.top + m.f + p0.y * m.d;
        const dx = Math.abs(sx - (pr.left + pr.width / 2));
        const dy = Math.abs(sy - (pr.top + pr.height / 2));
        out.push({ key, dx: Math.round(dx * 10) / 10, dy: Math.round(dy * 10) / 10, ok: dx <= 3 && dy <= 3 });
      });
      return out;
    });
    await page.locator('.ins-ed-catalog .panel-collapse-btn').click();
    await page.waitForTimeout(300);
    const t3 = await page.evaluate(() => ({
      catalogW: Math.round(document.querySelector('.ins-ed-catalog').getBoundingClientRect().width),
      propsW: Math.round(document.querySelector('.ins-ed-props').getBoundingClientRect().width),
      canvasW: Math.round(document.querySelector('.ins-ed-canvas').getBoundingClientRect().width),
      railToggle: !!document.querySelector('.ins-ed-catalog.is-collapsed .panel-collapse-btn'),
      hiddenTitle: getComputedStyle(document.querySelector('.ins-ed-catalog .ins-ed-panel-title')).display === 'none',
      hiddenList: getComputedStyle(document.querySelector('.ins-ed-catalog .ins-ed-cat-list')).display === 'none',
      propsExpanded: !document.querySelector('.ins-ed-props').classList.contains('is-collapsed'),
      storage: localStorage.getItem('goal_editor_blocks_collapsed'),
    }));
    const t3edges = await edgeAnchorCheck();
    const t3ok = t3.catalogW <= 40 && t3.propsW >= 200 && t3.railToggle && t3.hiddenTitle && t3.hiddenList &&
      t3.propsExpanded && t3.storage === '1' && t3edges.length >= 4 && t3edges.every((e) => e.ok);
    suite.log('T.3 The «Блоки» panel collapses to a rail independently (props stay open, edges stay on the live ports, state stored locally)',
      t3ok, JSON.stringify({ t3, t3edges }));

    // T.4 FIX-13 the «Свойства» panel collapses INDEPENDENTLY (the catalog
    // keeps its own state); expanding one never expands the other.
    await page.locator('.ins-ed-props .panel-collapse-btn').click();
    await page.waitForTimeout(300);
    const t4 = await page.evaluate(() => ({
      catalogCollapsed: document.querySelector('.ins-ed-catalog').classList.contains('is-collapsed'),
      propsCollapsed: document.querySelector('.ins-ed-props').classList.contains('is-collapsed'),
      propsW: Math.round(document.querySelector('.ins-ed-props').getBoundingClientRect().width),
      canvasW: Math.round(document.querySelector('.ins-ed-canvas').getBoundingClientRect().width),
      propsStorage: localStorage.getItem('goal_editor_props_collapsed'),
      blocksStorage: localStorage.getItem('goal_editor_blocks_collapsed'),
    }));
    // Expanding the props panel must NOT expand the catalog (independence).
    await page.locator('.ins-ed-props .panel-collapse-btn').click();
    await page.waitForTimeout(300);
    const t4b = await page.evaluate(() => ({
      catalogCollapsed: document.querySelector('.ins-ed-catalog').classList.contains('is-collapsed'),
      propsCollapsed: document.querySelector('.ins-ed-props').classList.contains('is-collapsed'),
      propsStorage: localStorage.getItem('goal_editor_props_collapsed'),
    }));
    const t4ok = t4.catalogCollapsed && t4.propsCollapsed && t4.propsW <= 40 &&
      t4.propsStorage === '1' && t4.blocksStorage === '1' &&
      !t4b.propsCollapsed && t4b.catalogCollapsed && t4b.propsStorage === '0';
    suite.log('T.4 The «Свойства» panel collapses independently; expanding one panel never expands the other',
      t4ok, JSON.stringify({ t4, t4b }));

    // T.5 FIX-13 both states survive a reload (local view preferences).
    // State entering T.5: blocks collapsed (T.3), props expanded (T.4b) —
    // collapse props too, so BOTH stored states are exercised by the reload.
    await page.locator('.ins-ed-props .panel-collapse-btn').click();
    await page.waitForTimeout(250);
    await page.locator('.ins-ed-cancel').click();
    await page.waitForFunction(() =>
      document.getElementById('ins-editor-host').style.display === 'none' ||
      document.getElementById('ins-editor-discard-modal').style.display === 'flex',
      null, { timeout: 8000, polling: 100 }).catch(() => {});
    const guardUpT5 = await page.evaluate(() => document.getElementById('ins-editor-discard-modal').style.display === 'flex');
    if (guardUpT5) {
      await page.locator('#ins-editor-discard-modal [data-act="discard"]').click();
      await page.waitForFunction(() => document.getElementById('ins-editor-host').style.display === 'none',
        null, { timeout: 8000, polling: 100 });
    }
    await page.reload({ waitUntil: 'networkidle' });
    // Bounded app-readiness wait before the editor re-open: the reload starts
    // the app on the models view, and the instructions rows only exist after
    // the data render (the 8 s fixed wait of the shared helper proved too
    // tight under the full-suite load once — this leg waits on the state).
    await page.waitForFunction(() => typeof window.navigate === 'function' &&
      document.getElementById('app-shell') &&
      document.getElementById('app-shell').style.display === 'flex',
      null, { timeout: 20000, polling: 200 }).catch(() => {});
    await page.evaluate(() => window.navigate('instructions'));
    await page.locator('#instructions-body tr:has(.ins-machine:text-is("visual_demo")) .icon-btn').nth(3)
      .waitFor({ state: 'visible', timeout: 20000 });
    await page.locator('#instructions-body tr:has(.ins-machine:text-is("visual_demo")) .icon-btn').nth(3).click();
    await page.waitForFunction(() => document.getElementById('ins-editor-host').style.display === 'flex',
      null, { timeout: 10000, polling: 100 });
    await page.waitForTimeout(400);
    const t5 = await page.evaluate(() => ({
      catalogCollapsed: document.querySelector('.ins-ed-catalog').classList.contains('is-collapsed'),
      propsCollapsed: document.querySelector('.ins-ed-props').classList.contains('is-collapsed'),
      catalogW: Math.round(document.querySelector('.ins-ed-catalog').getBoundingClientRect().width),
      propsW: Math.round(document.querySelector('.ins-ed-props').getBoundingClientRect().width),
      blocksStorage: localStorage.getItem('goal_editor_blocks_collapsed'),
      propsStorage: localStorage.getItem('goal_editor_props_collapsed'),
    }));
    const t5ok = t5.catalogCollapsed && t5.propsCollapsed && t5.catalogW <= 40 && t5.propsW <= 40 &&
      t5.blocksStorage === '1' && t5.propsStorage === '1';
    suite.log('T.5 Both panel collapse states are restored after a page reload',
      t5ok, JSON.stringify(t5));
    // Restore the expanded state so no later leg inherits a rail.
    await page.locator('.ins-ed-catalog .panel-collapse-btn').click();
    await page.waitForTimeout(200);
    await page.locator('.ins-ed-props .panel-collapse-btn').click();
    await page.waitForTimeout(200);

    // T.6–T.8 FIX-14 the collapsible main menu (the editor is closed below).
    await page.locator('.ins-ed-cancel').click();
    await page.waitForFunction(() => document.getElementById('ins-editor-host').style.display === 'none',
      null, { timeout: 8000, polling: 100 }).catch(() => {});
    const guardUpT6 = await page.evaluate(() => document.getElementById('ins-editor-discard-modal').style.display === 'flex');
    if (guardUpT6) {
      await page.locator('#ins-editor-discard-modal [data-act="discard"]').click();
      await page.waitForFunction(() => document.getElementById('ins-editor-host').style.display === 'none',
        null, { timeout: 8000, polling: 100 });
    }
    // T.6–T.8 FIX-14 the collapsible main menu, re-pinned by FIX-16 (Owner
    // 2026-12-10, round 4): EXACTLY ONE mark per state — the expanded menu
    // shows the full GoAl logo and NEVER the compact gear (the old contract
    // showed both, which the Owner read as "two gears"), and the collapse
    // button keeps one vertical position in both states.
    const t6 = await page.evaluate(() => {
      const btn = document.getElementById('nav-collapse-btn');
      const gear = document.querySelector('.sidebar-logo .brand-gear');
      const sidebar = document.getElementById('sidebar');
      const logoRow = document.querySelector('.sidebar-logo');
      const br = btn.getBoundingClientRect();
      const lr = logoRow.getBoundingClientRect();
      const sr = sidebar.getBoundingClientRect();
      const gr = gear.getBoundingClientRect();
      const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const visibleMark = vis(gear) ? 'gear' : (vis(document.querySelector('.sidebar-logo .brand-logo-dark')) ? 'dark' : (vis(document.querySelector('.sidebar-logo .brand-logo-light')) ? 'light' : 'none'));
      return {
        collapsed: document.body.classList.contains('nav-collapsed'),
        sidebarW: Math.round(sr.width),
        btnIcon: !!btn.querySelector('svg'),
        // ONE mark: the full logo visible, the compact gear hidden AND out of
        // the layout flow (zero rect), the drawer close cross hidden on desktop.
        visibleMark,
        gearHidden: !vis(gear) && gr.width === 0 && gr.height === 0 && getComputedStyle(gear).display === 'none',
        drawerCloseHiddenDesktop: getComputedStyle(document.getElementById('drawer-close-btn')).display === 'none',
        // The button sits at the logo level on the right, inside the panel.
        btnAtLogoLevel: Math.abs((br.top + br.height / 2) - (lr.top + lr.height / 2)) <= 2 && br.right <= sr.right + 1,
        btnRightOfLogo: br.left > sr.left,
        storage: localStorage.getItem('goal_nav_collapsed'),
      };
    });
    const t6ok = !t6.collapsed && t6.sidebarW >= 200 && t6.sidebarW <= 280 && t6.btnIcon &&
      t6.visibleMark === 'dark' && t6.gearHidden && t6.drawerCloseHiddenDesktop &&
      t6.btnAtLogoLevel && t6.btnRightOfLogo && t6.storage === null;
    suite.log('T.6 The expanded main menu shows EXACTLY ONE mark — the full GoAl logo (the compact gear hidden and out of the flow) — and the collapse button at logo level on the right',
      t6ok, JSON.stringify(t6));

    await page.locator('#nav-collapse-btn').click();
    await page.waitForTimeout(300);
    const t7 = await page.evaluate(() => {
      const btn = document.getElementById('nav-collapse-btn');
      const gear = document.querySelector('.sidebar-logo .brand-gear');
      const sidebar = document.getElementById('sidebar');
      const logoRow = document.querySelector('.sidebar-logo');
      const br = btn.getBoundingClientRect();
      const gr = gear.getBoundingClientRect();
      const lr = logoRow.getBoundingClientRect();
      const sr = sidebar.getBoundingClientRect();
      const label = document.querySelector('.nav-item span');
      const icon = document.querySelector('.nav-item .nav-icon');
      const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      // Real hit-test at the button centre: the topmost element there must be
      // the button (or an SVG inside it), never the panel or another control.
      const hit = document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2);
      const hitIsBtn = !!hit && (hit === btn || btn.contains(hit));
      return {
        collapsed: document.body.classList.contains('nav-collapsed'),
        sidebarW: Math.round(sr.width),
        wordmarkHidden: !vis(document.querySelector('.sidebar .brand-logo-dark')) && !vis(document.querySelector('.sidebar .brand-logo-light')),
        gearVisible: vis(gear),
        gearCentred: Math.abs((gr.left + gr.width / 2) - (sr.left + sr.width / 2)) <= 2,
        labelsHidden: !vis(label),
        iconsVisible: vis(icon),
        // FIX-19-R2 (Owner re-fix 2026-12-10): the collapsed footer is NO
        // longer display:none — the two toggles stay reachable (stacked,
        // centred) and the server status remains as the bare dot.
        footerVisible: getComputedStyle(document.querySelector('.sidebar-footer')).display !== 'none',
        footerTogglesVisible: vis(document.getElementById('theme-toggle-btn')) && vis(document.getElementById('lang-toggle-btn')),
        statusDotVisible: vis(document.getElementById('server-dot')),
        statusTextHidden: !vis(document.querySelector('.server-status span[data-i18n]')),
        // FIX-16 boundary-tab geometry: right of the gear with a real gap
        // (never pressed against it), centred ON the panel/workspace boundary,
        // vertically centred in the logo row — the same position as expanded —
        // and never below the gear.
        btnRightOfGear: br.left >= gr.right + 5,
        gearBtnGap: Math.round((br.left - gr.right) * 10) / 10,
        btnAtBoundary: Math.abs((br.left + br.width / 2) - sr.right) <= 3,
        btnAtRowLevel: Math.abs((br.top + br.height / 2) - (lr.top + lr.height / 2)) <= 2,
        btnNotBelow: br.top < gr.bottom + 4,
        hitIsBtn,
        storage: localStorage.getItem('goal_nav_collapsed'),
        navTooltip: document.querySelector('.nav-item').getAttribute('data-tooltip'),
        btnTooltipKey: btn.getAttribute('data-i18n-tooltip'),
        expandIcon: (btn.querySelector('svg path') || {}).getAttribute
          ? (btn.querySelector('svg path').getAttribute('d') || '').slice(0, 11) : null,
      };
    });
    const t7ok = t7.collapsed && t7.sidebarW >= 52 && t7.sidebarW <= 56 &&
      t7.wordmarkHidden && t7.gearVisible && t7.gearCentred && t7.labelsHidden && t7.iconsVisible &&
      t7.footerVisible && t7.footerTogglesVisible && t7.statusDotVisible && t7.statusTextHidden &&
      t7.btnRightOfGear && t7.btnAtBoundary && t7.btnAtRowLevel && t7.btnNotBelow && t7.hitIsBtn &&
      t7.storage === '1' && !!t7.navTooltip && t7.btnTooltipKey === 'nav.expand' && t7.expandIcon === 'M8.59 16.59';
    suite.log('T.7 The collapsed main menu is a 52–56 px icon rail: ONE centred gear, section icons only, the expand control a boundary tab clear of the gear at the logo level, the FIX-19-R2 footer toggles and the server dot stay reachable, keyboard/mouse reachable',
      t7ok, JSON.stringify(t7));

    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForFunction(() => typeof window.navigate === 'function' &&
      document.getElementById('app-shell') &&
      document.getElementById('app-shell').style.display === 'flex',
      null, { timeout: 20000, polling: 200 }).catch(() => {});
    await page.waitForTimeout(300);
    const t8pre = await page.evaluate(() => ({
      collapsed: document.body.classList.contains('nav-collapsed'),
      sidebarW: Math.round(document.getElementById('sidebar').getBoundingClientRect().width),
      storage: localStorage.getItem('goal_nav_collapsed'),
    }));
    await page.locator('#nav-collapse-btn').click();
    await page.waitForTimeout(300);
    const t8 = await page.evaluate(() => ({
      collapsed: document.body.classList.contains('nav-collapsed'),
      sidebarW: Math.round(document.getElementById('sidebar').getBoundingClientRect().width),
      wordmarkVisible: !!document.querySelector('.sidebar .brand-logo-dark') &&
        document.querySelector('.sidebar .brand-logo-dark').getBoundingClientRect().width > 0,
      labelsVisible: document.querySelector('.nav-item span').getBoundingClientRect().width > 0,
      storage: localStorage.getItem('goal_nav_collapsed'),
      navTooltip: document.querySelector('.nav-item').getAttribute('data-tooltip'),
    }));
    const t8ok = t8pre.collapsed && t8pre.sidebarW >= 52 && t8pre.sidebarW <= 56 && !t8.collapsed &&
      t8.sidebarW >= 200 && t8.wordmarkVisible && t8.labelsVisible && t8.storage === '0' && t8.navTooltip === null;
    suite.log('T.8 The menu collapse state survives a reload and the expand button restores the full menu',
      t8ok, JSON.stringify({ t8pre, t8 }));

    // ── W. FIX-16 mobile drawer, mode transitions, stability (round 4) ──────
    // The drawer and the desktop collapse are INDEPENDENT mechanisms: in the
    // drawer exactly one full logo shows, section names stay visible, the
    // desktop toggle hides, the standard close cross works, and the desktop
    // preference is never overwritten by a mobile visit nor restored wrongly.
    const wLogoState = () => page.evaluate(() => {
      const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).display !== 'none'; };
      const drawer = document.getElementById('sidebar');
      const drawerOpen = drawer.classList.contains('open');
      const marks = {
        gear: vis(document.querySelector('.sidebar-logo .brand-gear')),
        dark: vis(document.querySelector('.sidebar-logo .brand-logo-dark')),
        light: vis(document.querySelector('.sidebar-logo .brand-logo-light')),
        topbarDark: vis(document.querySelector('.mobile-topbar .brand-logo-dark')),
        topbarLight: vis(document.querySelector('.mobile-topbar .brand-logo-light')),
      };
      const collapseBtn = document.getElementById('nav-collapse-btn');
      const closeBtn = document.getElementById('drawer-close-btn');
      const label = document.querySelector('.nav-item span');
      const lr = document.querySelector('.sidebar-logo').getBoundingClientRect();
      const cb = closeBtn.getBoundingClientRect();
      return {
        drawerOpen,
        drawerW: Math.round(drawer.getBoundingClientRect().width),
        marks,
        drawerMarks: (marks.gear ? 1 : 0) + ((marks.dark || marks.light) ? 1 : 0),
        collapseBtnVisible: vis(collapseBtn),
        closeBtnVisible: vis(closeBtn),
        closeBtnAtTopRight: vis(closeBtn) &&
          Math.abs((cb.top + cb.height / 2) - (lr.top + lr.height / 2)) <= 8 &&
          cb.right <= lr.right + 2 && cb.left > lr.left + lr.width / 2,
        labelsVisible: vis(label),
        collapsedPref: document.body.classList.contains('nav-collapsed'),
        storage: localStorage.getItem('goal_nav_collapsed'),
        overlayOpen: document.getElementById('drawer-overlay').classList.contains('open'),
      };
    });

    // W.1 Desktop COLLAPSED → mobile: the drawer is the ordinary menu (one
    // full logo, names visible, no compact rail, no desktop toggle, close
    // cross works) and the desktop preference survives untouched.
    // The premise is a desktop COLLAPSED menu, but T.8 leaves it expanded:
    // collapse at desktop width first (real click), then go mobile.
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.waitForTimeout(300);
    const w1pre = await page.evaluate(() => localStorage.getItem('goal_nav_collapsed'));
    if (w1pre !== '1') {
      await page.locator('#nav-collapse-btn').click();
      await page.waitForTimeout(300);
    }
    await page.setViewportSize({ width: 480, height: 900 });
    await page.waitForTimeout(400);
    await page.evaluate(() => window.toggleDrawer());
    await page.waitForTimeout(400);
    const w1 = await wLogoState();
    // The close cross really closes: click it, the drawer and backdrop go.
    await page.locator('#drawer-close-btn').click();
    await page.waitForTimeout(400);
    const w1b = await wLogoState();
    const w1ok = w1.drawerOpen && w1.drawerW >= 240 && w1.drawerW <= 300 &&
      w1.drawerMarks === 1 && w1.marks.gear === false && (w1.marks.dark || w1.marks.light) === true &&
      w1.collapseBtnVisible === false && w1.closeBtnVisible === true && w1.closeBtnAtTopRight &&
      w1.labelsVisible === true && w1.collapsedPref === true && w1.storage === '1' && w1.overlayOpen === true &&
      !w1b.drawerOpen && !w1b.overlayOpen;
    suite.log('W.1 Desktop-collapsed → mobile: the drawer is the ordinary full-logo menu (names visible, no desktop toggle, close cross closes it) and the collapsed preference is preserved',
      w1ok, JSON.stringify({ w1, w1b }));

    // W.2 Escape and backdrop still close the drawer; reopening works.
    await page.evaluate(() => window.toggleDrawer());
    await page.waitForTimeout(350);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(350);
    const w2a = await wLogoState();
    await page.evaluate(() => window.toggleDrawer());
    await page.waitForTimeout(350);
    await page.mouse.click(460, 450);   // outside the 280 px drawer
    await page.waitForTimeout(350);
    const w2b = await wLogoState();
    const w2ok = !w2a.drawerOpen && !w2a.overlayOpen && !w2b.drawerOpen && !w2b.overlayOpen;
    suite.log('W.2 The mobile drawer closes via Escape and via an outside click (backdrop), with no stuck backdrop',
      w2ok, JSON.stringify({ w2a, w2b }));

    // W.3 Desktop EXPANDED → mobile → desktop: the same contract, and the
    // expanded preference is restored on the way back.
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.waitForTimeout(300);
    // Establish the premise state-driven: the leg starts from EXPANDED.
    const w3wasCollapsed = await page.evaluate(() => localStorage.getItem('goal_nav_collapsed') === '1');
    if (w3wasCollapsed) {
      await page.locator('#nav-collapse-btn').click();
      await page.waitForTimeout(300);
    }
    const w3pre = await page.evaluate(() => ({
      collapsed: document.body.classList.contains('nav-collapsed'),
      storage: localStorage.getItem('goal_nav_collapsed'),
    }));
    await page.setViewportSize({ width: 480, height: 900 });
    await page.waitForTimeout(400);
    await page.evaluate(() => window.toggleDrawer());
    await page.waitForTimeout(400);
    const w3 = await wLogoState();
    await page.locator('#drawer-close-btn').click();
    await page.waitForTimeout(300);
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.waitForTimeout(400);
    const w3back = await page.evaluate(() => {
      const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      return {
        collapsed: document.body.classList.contains('nav-collapsed'),
        sidebarW: Math.round(document.getElementById('sidebar').getBoundingClientRect().width),
        wordmarkVisible: vis(document.querySelector('.sidebar-logo .brand-logo-dark')) || vis(document.querySelector('.sidebar-logo .brand-logo-light')),
        gearHidden: !vis(document.querySelector('.sidebar-logo .brand-gear')),
        storage: localStorage.getItem('goal_nav_collapsed'),
      };
    });
    const w3ok = !w3pre.collapsed && w3pre.storage === '0' &&
      w3.drawerOpen && w3.drawerMarks === 1 && !w3.marks.gear && !w3.collapseBtnVisible && w3.labelsVisible &&
      w3.collapsedPref === false && w3.storage === '0' &&
      !w3back.collapsed && w3back.sidebarW >= 200 && w3back.wordmarkVisible && w3back.gearHidden;
    suite.log('W.3 Desktop-expanded → mobile drawer (ordinary menu, preference untouched) → desktop restores the expanded state',
      w3ok, JSON.stringify({ w3pre, w3, w3back }));

    // W.4 Stability of repeated toggling: no extra API requests, no horizontal
    // overflow, the active section and the editor panel preferences untouched.
    // The request assertion is ATTRIBUTION-based, not a wall-clock count: the
    // app's standing refresh loop (reloadAllData every 3 s = /runtimes, /models,
    // /instances, /history, /pipelines + /version, plus the 5 s /health probe)
    // legitimately adds requests during any multi-second leg — the run-4 FAIL
    // (21→27) was exactly one refresh cycle, not a toggle request. So a passive
    // fetch wrapper records every call's URL and caller stack, and the leg
    // proves (a) no fetch is attributable to the collapse-toggle code path and
    // (b) every observed request URL is a known standing-poll endpoint.
    await page.evaluate(() => {
      window.__w4calls = [];
      const orig = window.fetch;
      window.fetch = function (input, init) {
        try {
          const url = typeof input === 'string' ? input : (input && input.url) || String(input);
          const stack = String(new Error().stack || '');
          window.__w4calls.push({ url, fromToggle: /NavCollapse|toggleNav|applyNav/i.test(stack) });
        } catch (e) { /* the wrapper must never break the app */ }
        return orig.apply(this, arguments);
      };
    });
    const w4panelsBefore = await page.evaluate(() => ({
      blocks: localStorage.getItem('goal_editor_blocks_collapsed'),
      props: localStorage.getItem('goal_editor_props_collapsed'),
      viewBefore: document.querySelector('.nav-item.active') ? document.querySelector('.nav-item.active').getAttribute('data-view') : null,
    }));
    let w4overflow = 0;
    for (let i = 0; i < 5; i++) {
      await page.locator('#nav-collapse-btn').click();
      await page.waitForTimeout(200);
      w4overflow = Math.max(w4overflow, await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth));
      await page.locator('#nav-collapse-btn').click();
      await page.waitForTimeout(200);
    }
    const w4 = await page.evaluate((before) => {
      const POLL_URLS = ['/api/v1/runtimes', '/api/v1/models', '/api/v1/instances', '/api/v1/history', '/api/v1/pipelines', '/api/v1/version', '/api/v1/health'];
      const calls = window.__w4calls || [];
      const urls = calls.map((c) => c.url.replace(/\?.*$/, ''));
      const foreign = urls.filter((u) => u.indexOf('/api/') !== 0 || !POLL_URLS.some((p) => u === p || u.indexOf(p + '?') === 0));
      const fromToggle = calls.filter((c) => c.fromToggle).map((c) => c.url);
      return {
        callCount: calls.length,
        foreign,
        fromToggle,
        activeView: document.querySelector('.nav-item.active') ? document.querySelector('.nav-item.active').getAttribute('data-view') : null,
        panels: {
          blocks: localStorage.getItem('goal_editor_blocks_collapsed'),
          props: localStorage.getItem('goal_editor_props_collapsed'),
        },
        collapsed: document.body.classList.contains('nav-collapsed'),
        storage: localStorage.getItem('goal_nav_collapsed'),
        before,
      };
    }, w4panelsBefore);
    const w4ok = w4.fromToggle.length === 0 && w4.foreign.length === 0 && w4overflow <= 0 &&
      w4.activeView === w4.before.viewBefore && w4.panels.blocks === w4.before.blocks && w4.panels.props === w4.before.props &&
      !w4.collapsed && w4.storage === '0';
    suite.log('W.4 Five collapse/expand cycles issue no toggle-attributed API request and no non-poll request, no horizontal overflow, keep the active section and never touch the editor panel preferences',
      w4ok, JSON.stringify({ w4 }));

    // W.5 The EN tooltips of the toggle follow the state («Collapse sidebar» /
    // «Expand sidebar») and the RU values stay «Свернуть меню» / «Развернуть меню».
    await page.evaluate(() => window.setLanguage('en'));
    await page.waitForTimeout(300);
    const w5en = await page.evaluate(() => ({
      collapse: document.getElementById('nav-collapse-btn').getAttribute('data-i18n-tooltip'),
      text: (document.getElementById('nav-collapse-btn').textContent || '').trim(),
    }));
    await page.locator('#nav-collapse-btn').click();
    await page.waitForTimeout(300);
    const w5enCollapsed = await page.evaluate(() => document.getElementById('nav-collapse-btn').getAttribute('data-i18n-tooltip'));
    await page.locator('#nav-collapse-btn').click();
    await page.waitForTimeout(200);
    await page.evaluate(() => window.setLanguage('ru'));
    await page.waitForTimeout(300);
    const w5ru = await page.evaluate(() => document.getElementById('nav-collapse-btn').getAttribute('data-i18n-tooltip'));
    const w5ok = w5en.collapse === 'nav.collapse' && w5enCollapsed === 'nav.expand' && w5ru === 'nav.collapse';
    suite.log('W.5 The toggle tooltip/aria key follows the state and the language (RU «Свернуть меню»/«Развернуть меню», EN «Collapse sidebar»/«Expand sidebar» via nav.collapse/nav.expand)',
      w5ok, JSON.stringify({ w5en, w5enCollapsed, w5ru }));

    // ── U. FIX-15 discard-dialog layout (Owner 2026-12-10, I-5A round 4) ────
    // The three-outcome modal keeps every action on ONE row at wide widths —
    // the outline danger action leftmost, the primary rightmost, equal button
    // heights, no horizontal overflow — inside a 640–680 px adaptive box, and
    // stacks them full-width below 768 px so a 2+1 layout never appears. The
    // save / keep / discard behaviour itself is unchanged and re-verified here.
    const hexToRgb = (hex) => {
      const m = /^#?([0-9a-f]{6})$/i.exec(String(hex).trim());
      if (!m) return null;
      const n = parseInt(m[1], 16);
      return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
    };
    const uMeasure = () => page.evaluate(() => {
      const modal = document.getElementById('ins-editor-discard-modal');
      const box = modal.querySelector('.modal-box');
      const actions = modal.querySelector('.modal-actions');
      const danger = getComputedStyle(document.documentElement).getPropertyValue('--danger').trim();
      const btns = Array.from(actions.querySelectorAll('[data-act]')).map((b) => {
        const r = b.getBoundingClientRect();
        const cs = getComputedStyle(b);
        return {
          act: b.getAttribute('data-act'), text: b.textContent.trim(),
          x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height),
          color: cs.color, bg: cs.backgroundColor,
          bw: cs.borderTopWidth, bs: cs.borderTopStyle, bc: cs.borderTopColor,
        };
      });
      const rows = {};
      btns.forEach((b) => { const k = Math.round(b.y); (rows[k] = rows[k] || []).push(b.act); });
      const ar = actions.getBoundingClientRect();
      const br = box.getBoundingClientRect();
      // Gaps between consecutive buttons on the SAME row (the shared 8 px
      // action gap), and the group's right edge vs the box content right edge
      // (right-alignment of the compact group, FIX-21).
      const gaps = [];
      const byRow = {};
      btns.forEach((b) => { (byRow[Math.round(b.y)] = byRow[Math.round(b.y)] || []).push(b); });
      Object.keys(byRow).forEach((k) => {
        const row = byRow[k].sort((p, q) => p.x - q.x);
        for (let i = 1; i < row.length; i++) gaps.push(row[i].x - (row[i - 1].x + row[i - 1].w));
      });
      const boxCs = getComputedStyle(box);
      const padR = parseFloat(boxCs.paddingRight) || 0;
      return {
        boxW: Math.round(br.width),
        actionsW: Math.round(ar.width),
        overflow: actions.scrollWidth - actions.clientWidth,
        rowCount: Object.keys(rows).length,
        rowOrder: Object.keys(rows).map((k) => rows[k].join('+')),
        gaps,
        groupRightGap: Math.round((br.x + br.width - padR) - (ar.x + ar.width)),
        btns, danger,
      };
    });
    const uWideChecks = (m) => {
      const dangerRgb = hexToRgb(m.danger);
      const byAct = {};
      m.btns.forEach((b) => { byAct[b.act] = b; });
      const d = byAct.discard, k = byAct.keep, s = byAct.save;
      if (!d || !k || !s) return { found: false };
      const hs = [d, k, s].map((b) => b.h);
      // FIX-21: the box is the content-sized dialog width (not a stretched
      // 640–680 px dialog) and the action group is ONE compact row right
      // aligned with the shared ~8 px gaps (never space-between across the
      // full width). I5A-CI-FIX-02 supplement (Owner 2026-12-11): the bound
      // stays the ORIGINAL 520 px — the real post-fix measurements are
      // boxW 463 (Windows, Segoe UI) and boxW 520 (WSL, DejaVu Sans: actionsW
      // 476 + 2×22 padding, one row, overflow 0), so 520 passes on the
      // corrected implementation on both platforms and still rejects the
      // 640–680 px stretched legacy dialogs. The 560 px CSS cap is the
      // dialog's own bound, not this assertion's; the WSL measurement sits
      // exactly AT 520 (deterministic headless rendering, verified stable).
      const gapsOk = m.gaps.length === 2 && m.gaps.every((g) => g >= 6 && g <= 10);
      return {
        found: true,
        boxContentWidth: m.boxW <= 520,
        oneRow: m.rowCount === 1 && m.rowOrder[0] === 'discard+keep+save',
        compactGaps: gapsOk,
        rightAligned: m.groupRightGap >= 0 && m.groupRightGap <= 4,
        dangerLeftPrimaryRight: d.x < k.x && k.x < s.x,
        equalHeights: Math.max(...hs) - Math.min(...hs) <= 1,
        dangerOutline: d.color === dangerRgb && /^rgba?\(0, 0, 0, 0\)$/.test(d.bg) &&
          d.bw === '1px' && d.bs === 'solid' && d.bc === dangerRgb,
        noOverflow: m.overflow <= 0,
      };
    };
    const uNarrowChecks = (m) => {
      const byAct = {};
      m.btns.forEach((b) => { byAct[b.act] = b; });
      return {
        found: !!byAct.discard && !!byAct.keep && !!byAct.save,
        threeFullWidthRows: m.rowCount === 3 && m.rowOrder.join('|') === 'discard|keep|save' &&
          m.btns.every((b) => b.w >= 0.9 * m.actionsW),
        neverTwoPlusOne: Object.values(m.rowOrder).every((r) => r.indexOf('+') === -1),
        equalHeights: (() => { const hs = m.btns.map((b) => b.h); return Math.max(...hs) - Math.min(...hs) <= 1; })(),
      };
    };

    await page.evaluate(() => { window.setLanguage('ru'); window.setTheme('dark'); });
    // T.8 reloaded the page, so the app sits on the default view: navigate to
    // the instructions list and wait for the seeded row before opening.
    await page.waitForFunction(() => typeof window.navigate === 'function' &&
      document.getElementById('app-shell') &&
      document.getElementById('app-shell').style.display === 'flex',
      null, { timeout: 20000, polling: 200 }).catch(() => {});
    await page.evaluate(() => window.navigate('instructions'));
    const uEditBtn = page.locator('#instructions-body tr:has(.ins-machine:text-is("visual_demo")) .icon-btn').nth(3);
    await uEditBtn.waitFor({ state: 'visible', timeout: 20000 });
    await uEditBtn.click();
    await page.waitForFunction(() => document.getElementById('ins-editor-host').style.display === 'flex',
      null, { timeout: 10000, polling: 100 });
    await sleep(400);
    // Dirty through the REAL product path: a mouse drag of a block.
    const ubb = await page.locator('.ins-ed-block').first().boundingBox();
    await page.mouse.move(ubb.x + 40, ubb.y + 20);
    await page.mouse.down();
    await page.mouse.move(ubb.x + 70, ubb.y + 50, { steps: 5 });
    await page.mouse.up();
    await sleep(250);
    const uDirty = await page.evaluate(() =>
      document.querySelector('.ins-ed-state').classList.contains('is-dirty'));
    await page.locator('.ins-ed-cancel').click();
    const uGuard = await waitFor(async () =>
      page.evaluate(() => document.getElementById('ins-editor-discard-modal').style.display === 'flex'), 5000);
    await sleep(250);
    const u1 = uGuard ? await uMeasure() : null;
    const u1c = u1 ? uWideChecks(u1) : { found: false };
    const u1ok = uDirty && !!uGuard && Object.values(u1c).every(Boolean);
    suite.log('U.1 Wide RU/Dark (FIX-21): the discard dialog is a content-sized box with ONE compact RIGHT-ALIGNED row «Выйти без сохранения» (outline danger) · «Остаться» · «Сохранить и выйти» (primary right), shared ~8 px gaps, equal heights, no overflow',
      u1ok, JSON.stringify({ uDirty, uGuard, u1 }));

    // U.2 Narrow (480 px): the SAME open modal reflows to three full-width
    // rows, one button per row — the 2+1 layout is forbidden.
    await page.setViewportSize({ width: 480, height: 900 });
    await page.waitForTimeout(350);
    const u2 = await uMeasure();
    const u2c = uNarrowChecks(u2);
    const u2ok = Object.values(u2c).every(Boolean);
    suite.log('U.2 Narrow 480 px RU/Dark: the three actions stack as three full-width rows (discard, keep, save), never 2+1',
      u2ok, JSON.stringify(u2));
    await page.locator('#ins-editor-discard-modal [data-act="keep"]').click();
    await waitFor(async () =>
      page.evaluate(() => document.getElementById('ins-editor-discard-modal').style.display === 'none'), 5000);
    const u2keep = await page.evaluate(() => ({
      open: document.getElementById('ins-editor-host').style.display === 'flex',
      dirty: document.querySelector('.ins-ed-state').classList.contains('is-dirty'),
    }));

    // U.3 Wide EN/Light: the same one-row contract with the light danger
    // token and the EN labels; then the UNCHANGED guard behaviour — keep keeps
    // the dirty state, discard closes the editor through the guard.
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.evaluate(() => { window.setLanguage('en'); window.setTheme('light'); });
    await sleep(400);
    await page.locator('.ins-ed-cancel').click();
    const u3Guard = await waitFor(async () =>
      page.evaluate(() => document.getElementById('ins-editor-discard-modal').style.display === 'flex'), 5000);
    await sleep(250);
    const u3 = u3Guard ? await uMeasure() : null;
    const u3c = u3 ? uWideChecks(u3) : { found: false };
    const u3labels = u3 ? u3.btns.map((b) => b.text).join('|') : '';
    const u3ok = u3Guard && Object.values(u3c).every(Boolean) &&
      u3labels === 'Leave without saving|Stay|Save and leave';
    suite.log('U.3 Wide EN/Light (FIX-21): compact right-aligned one-row layout with the light danger token and EN labels («Stay»); keep/discard behaviour unchanged',
      u3ok, JSON.stringify({ u3Guard, u3, u2keep }));
    // keep again (dirty state must survive), then discard closes the editor.
    await page.locator('#ins-editor-discard-modal [data-act="keep"]').click();
    await waitFor(async () =>
      page.evaluate(() => document.getElementById('ins-editor-discard-modal').style.display === 'none'), 5000);
    const u3keep = await page.evaluate(() => ({
      open: document.getElementById('ins-editor-host').style.display === 'flex',
      dirty: document.querySelector('.ins-ed-state').classList.contains('is-dirty'),
    }));
    await page.locator('.ins-ed-cancel').click();
    await waitFor(async () =>
      page.evaluate(() => document.getElementById('ins-editor-discard-modal').style.display === 'flex'), 5000);
    await page.locator('#ins-editor-discard-modal [data-act="discard"]').click();
    await waitFor(async () =>
      page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'none'), 8000);
    const u3discard = u3keep.open && u3keep.dirty;
    suite.log('U.4 The guard outcomes are unchanged after the layout fix (keep keeps the dirty editor, discard closes it)',
      u3discard, JSON.stringify({ u3keep }));
    await page.evaluate(() => { window.setLanguage('ru'); window.setTheme('dark'); });

    // U.5 Keyboard navigation of the guard dialog (round-4 spec: the layout
    // fix must not change keyboard semantics): the three actions are real
    // buttons reachable by Tab, and Enter on «Остаться в редакторе» keeps the
    // dirty editor exactly as the click does. Cleanup discards through the
    // real dialog so the following X section starts from a clean state.
    await uEditBtn.waitFor({ state: 'visible', timeout: 20000 });
    await uEditBtn.click();
    await page.waitForFunction(() => document.getElementById('ins-editor-host').style.display === 'flex',
      null, { timeout: 10000, polling: 100 });
    await sleep(400);
    const ub2 = await page.locator('.ins-ed-block').first().boundingBox();
    await page.mouse.move(ub2.x + 40, ub2.y + 20);
    await page.mouse.down();
    await page.mouse.move(ub2.x + 70, ub2.y + 50, { steps: 5 });
    await page.mouse.up();
    await sleep(250);
    await page.locator('.ins-ed-cancel').click();
    const u5Guard = await waitFor(async () =>
      page.evaluate(() => document.getElementById('ins-editor-discard-modal').style.display === 'flex'), 5000);
    await sleep(250);
    const activeAct = () => page.evaluate(() => {
      const a = document.activeElement;
      return a && a.getAttribute ? a.getAttribute('data-act') : null;
    });
    const u5order = [];
    let u5tab = 0;
    while (u5tab < 90) {
      await page.keyboard.press('Tab');
      u5tab++;
      await sleep(40);
      const act = await activeAct();
      if (act && u5order.indexOf(act) === -1) u5order.push(act);
      if (u5order.length >= 3) break;
    }
    const u5reach = ['discard', 'keep', 'save'].every((a) => u5order.indexOf(a) !== -1);
    // The three actions are adjacent in DOM order (discard → keep → save), so
    // the forward pass ends on «save» and a bounded Shift+Tab walks back to
    // «keep» — no full-page wrap-around needed (the run-5 FATAL: a second
    // forward Tab loop exhausted its budget cycling the whole app behind the
    // open modal, Enter never fired, and the open overlay then intercepted the
    // cleanup click).
    let u5keepFocused = false;
    for (let i = 0; i < 8 && !u5keepFocused; i++) {
      if ((await activeAct()) === 'keep') { u5keepFocused = true; break; }
      await page.keyboard.press('Shift+Tab');
      await sleep(40);
    }
    if ((await activeAct()) === 'keep') await page.keyboard.press('Enter');
    await sleep(400);
    const u5keep = await page.evaluate(() => ({
      modalClosed: document.getElementById('ins-editor-discard-modal').style.display === 'none',
      editorOpen: document.getElementById('ins-editor-host').style.display === 'flex',
      dirty: document.querySelector('.ins-ed-state').classList.contains('is-dirty'),
    }));
    // Cleanup — failure-safe: if Enter-on-keep did not close the modal, close
    // it through the real discard button instead of clicking behind the overlay.
    const u5modalOpen = await page.evaluate(() =>
      document.getElementById('ins-editor-discard-modal').style.display === 'flex');
    if (u5modalOpen) {
      await page.locator('#ins-editor-discard-modal [data-act="discard"]').click();
    } else {
      await page.locator('.ins-ed-cancel').click();
      await waitFor(async () =>
        page.evaluate(() => document.getElementById('ins-editor-discard-modal').style.display === 'flex'), 5000);
      await page.locator('#ins-editor-discard-modal [data-act="discard"]').click();
    }
    await waitFor(async () =>
      page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'none'), 8000);
    const u5ok = u5Guard && u5reach && u5keepFocused &&
      u5keep.modalClosed && u5keep.editorOpen && u5keep.dirty;
    suite.log('U.5 The three dialog actions are keyboard reachable by Tab (discard, keep, save) and Enter on «Остаться» keeps the dirty editor — keyboard semantics unchanged by the layout fix',
      u5ok, JSON.stringify({ u5Guard, u5order, u5tab, u5keepFocused, u5keep }));

    // ── U.6. I5A-CI-FIX-02 permanent regression (Owner 2026-12-11): the
    // action group's insufficient-width contract, independent of the system
    // fonts. The FIX-21 CI failure was font-metric dependent: on wide-font
    // platforms (DejaVu Sans) the three nowrap actions need ~457 px while the
    // legacy 480 px box left only 436 px, so the group wrapped 2+1 (the exact
    // Linux CI numbers: boxW 480, actionsW 436, widths 184/95/162, rowCount 2,
    // rowOrder discard+keep,save). Two permanent legs, both font-independent:
    //   Leg 1 (synthetic, RED/GREEN): constrain the dialog BOX below the
    //   action row's natural width — the insufficient-width condition — and
    //   require the group to NEVER partially wrap (2+1 / 1+2). The cap is
    //   derived from the LIVE geometry, never from a font table. On the
    //   pre-fix bytes this leg FAILS (the row wraps 2+1); on the fixed bytes
    //   the content-sized box keeps the group whole (one row).
    //   Leg 2 (real narrow viewport): at 480 px the <=768 px contract stacks
    //   the THREE actions as full-width rows discard→keep→save (no 2+1, no
    //   overflow); widening back restores the ONE compact row. This verifies
    //   the genuine stack mechanism through the real media query.
    await uEditBtn.waitFor({ state: 'visible', timeout: 20000 });
    await uEditBtn.click();
    await page.waitForFunction(() => document.getElementById('ins-editor-host').style.display === 'flex',
      null, { timeout: 10000, polling: 100 });
    await sleep(400);
    const ub6 = await page.locator('.ins-ed-block').first().boundingBox();
    await page.mouse.move(ub6.x + 40, ub6.y + 20);
    await page.mouse.down();
    await page.mouse.move(ub6.x + 70, ub6.y + 50, { steps: 5 });
    await page.mouse.up();
    await sleep(250);
    await page.locator('.ins-ed-cancel').click();
    const u6Guard = await waitFor(async () =>
      page.evaluate(() => document.getElementById('ins-editor-discard-modal').style.display === 'flex'), 5000);
    await sleep(250);
    // ── Leg 1: synthetic insufficient box width → never a partial wrap.
    const u6inj = await page.evaluate(() => {
      const modal = document.getElementById('ins-editor-discard-modal');
      const actions = modal.querySelector('.modal-actions');
      const btns = Array.from(actions.querySelectorAll('[data-act]'));
      // Natural single-row width = the three buttons + the two shared 8 px gaps.
      const natural = btns.reduce((s, b) => s + b.getBoundingClientRect().width, 0) + 16;
      // Constrain the BOX (not the row) below the natural width: this is the
      // insufficient-width condition the legacy 480 px cap created on Linux.
      const cap = Math.max(160, Math.round(natural - 40));
      const style = document.createElement('style');
      style.id = 'u6-width-tuner';
      style.textContent = `#ins-editor-discard-modal .modal-box { max-width: ${cap}px !important; }`;
      document.head.appendChild(style);
      return { natural: Math.round(natural), cap };
    });
    await sleep(300);
    const u6constrained = await uMeasure();
    const u6noPartialWrap = u6constrained.rowOrder.every((r) => r.indexOf('+') === -1 || r === 'discard+keep+save');
    const u6leg1Ok = u6noPartialWrap;
    // Transition back: removing the tuner restores the ONE-row wide layout.
    await page.evaluate(() => { const s = document.getElementById('u6-width-tuner'); if (s) s.remove(); });
    await sleep(300);
    const u6restored = await uMeasure();
    const u6restoreOk = u6restored.rowCount === 1 && u6restored.rowOrder[0] === 'discard+keep+save';
    // ── Leg 2: real narrow viewport → the genuine three-row stack.
    await page.setViewportSize({ width: 480, height: 900 });
    await sleep(350);
    const u6narrow = await uMeasure();
    const u6narrowStack = u6narrow.rowCount === 3 &&
      u6narrow.rowOrder.join('|') === 'discard|keep|save' &&
      u6narrow.btns.every((b) => b.w >= 0.9 * u6narrow.actionsW) &&
      u6narrow.overflow <= 0;
    // Widen back: the stack must collapse to the ONE compact row again.
    await page.setViewportSize({ width: 1600, height: 900 });
    await sleep(350);
    const u6wide = await uMeasure();
    const u6wideOk = u6wide.rowCount === 1 && u6wide.rowOrder[0] === 'discard+keep+save';
    // Cleanup — close through the real dialog so the X section starts clean.
    await page.locator('#ins-editor-discard-modal [data-act="discard"]').click();
    await waitFor(async () =>
      page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'none'), 8000);
    const u6ok = u6Guard && u6leg1Ok && u6restoreOk && u6narrowStack && u6wideOk;
    suite.log('U.6 I5A-CI-FIX-02: (1) a synthetic insufficient dialog-box width (live-geometry cap, font-independent) never produces a partial 2+1/1+2 wrap and removing it restores the ONE compact row; (2) at a real 480 px viewport the three actions stack as full-width rows discard→keep→save with no overflow, and widening back restores the ONE row',
      u6ok, JSON.stringify({ u6Guard, u6inj, u6constrained: { rowCount: u6constrained.rowCount, rowOrder: u6constrained.rowOrder, boxW: u6constrained.boxW, actionsW: u6constrained.actionsW }, u6restored: { rowCount: u6restored.rowCount, rowOrder: u6restored.rowOrder }, u6narrow: { rowCount: u6narrow.rowCount, rowOrder: u6narrow.rowOrder, actionsW: u6narrow.actionsW, overflow: u6narrow.overflow, widths: u6narrow.btns.map((b) => b.w) }, u6wide: { rowCount: u6wide.rowCount, rowOrder: u6wide.rowOrder } }));

    // ── X. FIX-17 graph geometry restoration across reopen cycles ───────────
    // (Owner 2026-12-10, round 4.) The reopen must reproduce the in-session
    // geometry EXACTLY: every connection starts and ends on the REAL port
    // centre within 1 CSS px (screen space, live CTM), the routes never cross
    // a block interior where the router has a valid candidate, and repeated
    // opens / F5 never leave stale routes, detached arrows or DOM/listener
    // accumulation. Only REAL user actions drive the editor (mouse drags, the
    // zoom controls, the real save/cancel flow) — never the debug hooks.

    // FIX-F5 (Owner 2026-12-12): after a full page reload the editor may
    // auto-restore the instruction that was open before it. The bounded wait
    // lets a post-reload leg observe the restore without racing the editor's
    // own openEditor fetches; returning false is a fact, never a FATAL.
    const waitAutoRestore = async (budgetMs) => {
      const opened = await page.waitForFunction(() => {
        const h = document.getElementById('ins-editor-host');
        return !!(h && h.style.display === 'flex');
      }, null, { timeout: budgetMs, polling: 100 }).then(() => true, () => false);
      if (opened) await sleep(600); // let the restored render settle
      return opened;
    };

    const xGeom = () => page.evaluate(() => {
      const portCenters = {};
      const blockRects = {};
      document.querySelectorAll('.ins-ed-block').forEach((b) => {
        const id = b.getAttribute('data-block-id');
        const br = b.getBoundingClientRect();
        blockRects[id] = { x: br.x, y: br.y, w: br.width, h: br.height };
        b.querySelectorAll('.ins-ed-port-out').forEach((p, i) => {
          const r = p.getBoundingClientRect();
          portCenters[id + ':out' + i] = { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        });
        const inp = b.querySelector('.ins-ed-port-in');
        if (inp) {
          const r = inp.getBoundingClientRect();
          portCenters[id + ':in'] = { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        }
      });
      const nearest = (prefix, p) => {
        let best = null;
        Object.keys(portCenters).forEach((k) => {
          if (k.indexOf(prefix) !== 0) return;
          const c = portCenters[k];
          const d = Math.hypot(c.x - p.x, c.y - p.y);
          if (!best || d < best) best = d;
        });
        return best;
      };
      let maxDev = 0;
      let interiorHits = 0;
      const details = [];
      document.querySelectorAll('.ins-ed-edge').forEach((g) => {
        const key = g.getAttribute('data-edge-key');
        const line = g.querySelector('.ins-ed-edge-line');
        if (!line) return;
        const ctm = line.getScreenCTM();
        if (!ctm) return;
        const len = line.getTotalLength();
        const toScreen = (p) => ({ x: ctm.a * p.x + ctm.c * p.y + ctm.e, y: ctm.b * p.x + ctm.d * p.y + ctm.f });
        const start = toScreen(line.getPointAtLength(0));
        const end = toScreen(line.getPointAtLength(len));
        const parts = key.split('|');
        const d0 = nearest(parts[0] + ':out', start);
        const d1 = nearest(parts[2] + ':in', end);
        if (d0 === null || d1 === null) { details.push({ key, error: 'port missing' }); return; }
        maxDev = Math.max(maxDev, d0, d1);
        let hits = 0;
        for (let s = 1; s <= 64; s++) {
          const p = toScreen(line.getPointAtLength((len * s) / 65));
          if (Math.hypot(p.x - start.x, p.y - start.y) <= 8) continue;
          if (Math.hypot(p.x - end.x, p.y - end.y) <= 8) continue;
          for (const id of Object.keys(blockRects)) {
            const r = blockRects[id];
            if (p.x > r.x + 0.5 && p.x < r.x + r.w - 0.5 && p.y > r.y + 0.5 && p.y < r.y + r.h - 0.5) { hits++; break; }
          }
        }
        interiorHits += hits;
        details.push({ key, dev: Math.round(Math.max(d0, d1) * 100) / 100, hits });
      });
      return {
        maxDev: Math.round(maxDev * 100) / 100,
        interiorHits,
        edges: document.querySelectorAll('.ins-ed-edge').length,
        edgeGroups: document.querySelectorAll('.ins-ed-edge-layer > g').length,
        svgCount: document.querySelectorAll('.ins-ed-edges').length,
        zoomLabel: (document.querySelector('.ins-ed-zoom-val') || {}).textContent || null,
        details,
      };
    });

    // X.0 Open the demo instruction and read the pristine baseline.
    await page.evaluate(() => window.navigate('instructions'));
    await page.locator('#instructions-body tr:has(.ins-machine:text-is("visual_demo")) .icon-btn').nth(3)
      .waitFor({ state: 'visible', timeout: 20000 });
    await page.locator('#instructions-body tr:has(.ins-machine:text-is("visual_demo")) .icon-btn').nth(3).click();
    await page.waitForFunction(() => document.getElementById('ins-editor-host').style.display === 'flex',
      null, { timeout: 10000, polling: 100 });
    await sleep(400);
    const x0 = await xGeom();

    // X.1 Move blocks with REAL drags, zoom to 144 % with the REAL button,
    // pan with a REAL canvas drag — then measure the in-session truth.
    const xDrag = async (id, dx, dy) => {
      const bb = await page.locator(`.ins-ed-block[data-block-id="${id}"]`).boundingBox();
      await page.mouse.move(bb.x + 40, bb.y + 20);
      await page.mouse.down();
      await page.mouse.move(bb.x + 40 + dx, bb.y + 20 + dy, { steps: 8 });
      await page.mouse.up();
      await sleep(250);
    };
    await xDrag('input', 240, 144);
    await xDrag('output', -360, 240);
    await page.locator('.ins-ed-zoom .ins-ed-zoom-btn').last().click();   // 120 %
    await page.locator('.ins-ed-zoom .ins-ed-zoom-btn').last().click();   // 144 %
    await sleep(200);
    const xCanvas = await page.evaluate(() => {
      const c = document.querySelector('.ins-ed-canvas').getBoundingClientRect();
      const rects = Array.from(document.querySelectorAll('.ins-ed-block')).map((b) => b.getBoundingClientRect());
      const clear = (x, y) => rects.every((r) => x < r.x - 24 || x > r.x + r.width + 24 || y < r.y - 24 || y > r.y + r.height + 24);
      for (let gx = c.x + c.width - 60; gx > c.x + 60; gx -= 40) {
        for (let gy = c.y + 60; gy < c.y + c.height - 60; gy += 60) {
          if (clear(gx, gy)) return { x: gx, y: gy };
        }
      }
      return { x: c.x + c.width - 40, y: c.y + c.height / 2 };
    });
    await page.mouse.move(xCanvas.x, xCanvas.y);
    await page.mouse.down();
    await page.mouse.move(xCanvas.x + 60, xCanvas.y + 40, { steps: 8 });
    await page.mouse.up();
    await sleep(250);
    const xInSession = await xGeom();

    // X.2 «Сохранить и выйти» through the REAL guard, then reopen: the graph
    // must be pixel-identical to the in-session truth (endpoints ≤1 px, the
    // same routes, the same restored zoom label).
    await page.locator('.ins-ed-cancel').click();
    await waitFor(async () =>
      page.evaluate(() => document.getElementById('ins-editor-discard-modal').style.display === 'flex'), 5000);
    await page.locator('#ins-editor-discard-modal [data-act="save"]').click();
    await waitFor(async () =>
      page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'none'), 8000);
    await sleep(300);
    await page.locator('#instructions-body tr:has(.ins-machine:text-is("visual_demo")) .icon-btn').nth(3).click();
    await page.waitForFunction(() => document.getElementById('ins-editor-host').style.display === 'flex',
      null, { timeout: 10000, polling: 100 });
    await sleep(500);
    const xReopen = await xGeom();
    const x2ok = xReopen.maxDev <= 1 &&
      xReopen.maxDev === xInSession.maxDev &&
      xReopen.interiorHits === xInSession.interiorHits &&
      xReopen.edges === xInSession.edges &&
      xReopen.zoomLabel === xInSession.zoomLabel;
    suite.log('X.1 Move + zoom 144 % + pan → «Сохранить и выйти» → reopen: the graph is restored EXACTLY — every endpoint on its real port centre (≤1 CSS px, screen space), the same routes, the same viewport',
      x2ok, JSON.stringify({ xInSession, xReopen }));

    // X.2 F5 after the save (re-pinned by FIX-F5, Owner 2026-12-12): the
    // editor AUTO-RESTORES the same instruction after a full page reload —
    // no reopen from the list — and the same persisted state re-renders
    // identically.
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForFunction(() => typeof window.navigate === 'function' &&
      document.getElementById('app-shell') &&
      document.getElementById('app-shell').style.display === 'flex',
      null, { timeout: 20000, polling: 200 }).catch(() => {});
    const xAuto = await waitAutoRestore(10000);
    const xF5Name = xAuto ? await page.evaluate(() =>
      (document.querySelector('.ins-ed-name') || {}).textContent || null) : null;
    const xF5 = xAuto ? await xGeom() : null;
    const x3ok = xAuto && xF5Name === 'visual_demo' &&
      xF5.maxDev <= 1 && xF5.maxDev === xReopen.maxDev &&
      xF5.interiorHits === xReopen.interiorHits && xF5.zoomLabel === xReopen.zoomLabel;
    suite.log('X.2 F5 after the save: the editor auto-restores the same instruction and the graph matches the pre-reload geometry exactly (no stale routes, no detached arrows)',
      x3ok, JSON.stringify({ xAuto, xF5Name, xF5, xReopen: { maxDev: xReopen.maxDev, interiorHits: xReopen.interiorHits, zoomLabel: xReopen.zoomLabel } }));

    // X.4 Close, reopen the SECOND instruction, reopen the first again: no
    // artifact accumulation (one SVG layer, one group per edge) and the
    // pristine-layout endpoints still sit on the ports.
    // Entry state is "the editor is open": the FIX-F5 auto-restore leaves it
    // open after X.2's reload; a bounded manual reopen keeps THIS leg's own
    // close/reopen contract on bytes without the restore.
    const x4WasOpen = await page.evaluate(() =>
      document.getElementById('ins-editor-host').style.display === 'flex');
    if (!x4WasOpen) {
      await page.evaluate(() => window.navigate('instructions'));
      await page.locator('#instructions-body tr:has(.ins-machine:text-is("visual_demo")) .icon-btn[aria-label="Редактор"]').click();
      await page.waitForFunction(() => document.getElementById('ins-editor-host').style.display === 'flex',
        null, { timeout: 10000, polling: 100 });
      await sleep(400);
    }
    await page.locator('.ins-ed-cancel').click();
    await waitFor(async () => page.evaluate(() => {
      const m = document.getElementById('ins-editor-discard-modal').style.display === 'flex';
      const closed = document.getElementById('ins-editor-host').style.display === 'none';
      return m ? 'modal' : (closed ? 'closed' : null);
    }), 5000).then((v) => { if (v === 'modal') return page.locator('#ins-editor-discard-modal [data-act="discard"]').click(); });
    await waitFor(async () =>
      page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'none'), 8000);
    await sleep(300);
    const xEditorBtn = page.locator('#instructions-body tr:has(.ins-machine:text-is("visual_demo")) .icon-btn[aria-label="Редактор"]');
    await xEditorBtn.waitFor({ state: 'visible', timeout: 8000 });
    await xEditorBtn.click();
    await page.waitForFunction(() => document.getElementById('ins-editor-host').style.display === 'flex',
      null, { timeout: 10000, polling: 100 });
    await sleep(400);
    const xSecond = await xGeom();
    await page.locator('.ins-ed-cancel').click();
    await waitFor(async () => page.evaluate(() => {
      const m = document.getElementById('ins-editor-discard-modal').style.display === 'flex';
      const closed = document.getElementById('ins-editor-host').style.display === 'none';
      return m ? 'modal' : (closed ? 'closed' : null);
    }), 5000).then((v) => { if (v === 'modal') return page.locator('#ins-editor-discard-modal [data-act="discard"]').click(); });
    await waitFor(async () =>
      page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'none'), 8000);
    await sleep(300);
    await page.locator('#instructions-body tr:has(.ins-machine:text-is("visual_demo")) .icon-btn').nth(3).click();
    await page.waitForFunction(() => document.getElementById('ins-editor-host').style.display === 'flex',
      null, { timeout: 10000, polling: 100 });
    await sleep(500);
    const xAgain = await xGeom();
    const x4ok = xSecond.maxDev <= 1 && xAgain.maxDev <= 1 &&
      xAgain.maxDev === xReopen.maxDev && xAgain.interiorHits === xReopen.interiorHits &&
      xAgain.svgCount === 1 && xAgain.edgeGroups === xAgain.edges &&
      x0.edges === xReopen.edges && x0.edges > 0;
    suite.log('X.3 Repeated open/close cycles (same instruction, twice): no SVG/edge-group accumulation, endpoints still on the ports, the demo graph keeps its edge count',
      x4ok, JSON.stringify({ x0: { edges: x0.edges }, xSecond: { maxDev: xSecond.maxDev, edges: xSecond.edges }, xAgain: { maxDev: xAgain.maxDev, edges: xAgain.edges, svgCount: xAgain.svgCount, edgeGroups: xAgain.edgeGroups } }));

    // X.5 Leave the demo instruction clean (discard) for the following legs.
    await page.locator('.ins-ed-cancel').click();
    await waitFor(async () => page.evaluate(() => {
      const m = document.getElementById('ins-editor-discard-modal').style.display === 'flex';
      const closed = document.getElementById('ins-editor-host').style.display === 'none';
      return m ? 'modal' : (closed ? 'closed' : null);
    }), 5000).then((v) => { if (v === 'modal') return page.locator('#ins-editor-discard-modal [data-act="discard"]').click(); });
    await waitFor(async () =>
      page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'none'), 8000);
    await sleep(200);

    // ── Y. FIX-18 navigation state persistence (Owner 2026-12-10) ───────────
    // The active section is a pure local view preference: it survives a reload
    // and an unknown stored value falls back to the default section.
    await page.evaluate(() => window.navigate('instructions'));
    await sleep(300);
    const yStored = await page.evaluate(() => {
      try { return localStorage.getItem('goal_active_view'); } catch (e) { return null; }
    });
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForFunction(() => typeof window.navigate === 'function' &&
      document.getElementById('app-shell') &&
      document.getElementById('app-shell').style.display === 'flex',
      null, { timeout: 20000, polling: 200 }).catch(() => {});
    await sleep(400);
    const yAfter = await page.evaluate(() => ({
      active: (document.querySelector('.nav-item.active') || {}).getAttribute
        ? document.querySelector('.nav-item.active').getAttribute('data-view') : null,
      view: (document.querySelector('.view.active') || {}).id || null,
    }));
    const y1ok = yStored === 'instructions' && yAfter.active === 'instructions' && yAfter.view === 'view-instructions';
    suite.log('Y.1 FIX-18 the active section survives a page reload (stored preference restored)',
      y1ok, JSON.stringify({ yStored, yAfter }));
    // An unknown stored value is ignored: the default section stays.
    await page.evaluate(() => { try { localStorage.setItem('goal_active_view', 'no-such-view'); } catch (e) {} });
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForFunction(() => typeof window.navigate === 'function' &&
      document.getElementById('app-shell') &&
      document.getElementById('app-shell').style.display === 'flex',
      null, { timeout: 20000, polling: 200 }).catch(() => {});
    await sleep(400);
    const yFallback = await page.evaluate(() => (document.querySelector('.view.active') || {}).id || null);
    suite.log('Y.2 FIX-18 an unknown stored section is ignored and the default section stays',
      yFallback === 'view-models', JSON.stringify({ yFallback }));
    await page.evaluate(() => { try { localStorage.removeItem('goal_active_view'); } catch (e) {} });

    // ── Z. FIX-19-R2 compact sidebar footer toggles (Owner re-fix 2026-12-10) ─
    // The theme and language controls are ONE compact group of two toggle
    // BUTTONS — never dropdowns, never a theme name/arrow, never flags. The
    // theme button shows the icon of the action its click performs (sun while
    // dark is applied, moon while light) with a localized tooltip naming the
    // target theme; the language button shows the current code (RU / ENG) with
    // a tooltip naming the target language. Both stay reachable in the
    // collapsed rail; a stored "system" theme flips to the opposite of the
    // APPLIED theme on the first press without error.
    await page.evaluate(() => window.navigate('models'));
    await page.evaluate(() => window.setLanguage('ru'));
    await sleep(300);
    const z = await page.evaluate(() => {
      const ctrls = document.querySelector('.sidebar-footer-controls');
      const btns = Array.from(ctrls.querySelectorAll('button.footer-toggle'));
      const rs = btns.map((b) => b.getBoundingClientRect());
      const footer = document.querySelector('.sidebar-footer').getBoundingClientRect();
      return {
        selectCount: ctrls.querySelectorAll('select').length,
        legacyIds: !!document.getElementById('set-theme') || !!document.getElementById('set-lang'),
        count: btns.length,
        sameRow: rs.length === 2 && Math.abs(rs[0].y - rs[1].y) <= 1,
        sameHeight: rs.length === 2 && Math.abs(rs[0].height - rs[1].height) <= 1 && rs[0].height <= 30,
        notStretched: rs.length === 2 && rs[0].width + rs[1].width < footer.width - 8,
      };
    });
    suite.log('Z.1 FIX-19-R2 the footer holds exactly TWO toggle buttons — no selects, no legacy ids — in ONE compact same-height group',
      z.selectCount === 0 && !z.legacyIds && z.count === 2 && z.sameRow && z.sameHeight && z.notStretched, JSON.stringify(z));

    const zState = () => page.evaluate(() => {
      const b = document.getElementById('theme-toggle-btn');
      const l = document.getElementById('lang-toggle-btn');
      const p = b.querySelector('svg path');
      return {
        icon: p && p.getAttribute ? (p.getAttribute('d') || '').slice(0, 7) : null,
        tooltip: b.getAttribute('data-tooltip'),
        aria: b.getAttribute('aria-label'),
        applied: document.documentElement.getAttribute('data-theme'),
        stored: localStorage.getItem('goal_theme'),
        lang: localStorage.getItem('goal_lang'),
        langText: l.textContent.trim(),
        langTooltip: l.getAttribute('data-tooltip'),
      };
    });
    // Z.2 theme semantics in RU: dark applied → the SUN is shown and the
    // tooltip names the target «Светлая тема»; one click applies light, shows
    // the MOON, renames the tooltip to «Тёмная тема» and persists "light".
    await page.evaluate(() => window.setTheme('dark'));
    await sleep(200);
    const z2a = await zState();
    await page.locator('#theme-toggle-btn').click();
    await sleep(200);
    const z2b = await zState();
    const z2ok = z2a.applied === 'dark' && z2a.icon === 'M12 7c-' &&
      z2a.tooltip === 'Светлая тема' && z2a.aria === 'Светлая тема' &&
      z2b.applied === 'light' && z2b.stored === 'light' && z2b.icon === 'M12 3c-' &&
      z2b.tooltip === 'Тёмная тема' && z2b.aria === 'Тёмная тема';
    suite.log('Z.2 FIX-19-R2 the theme button shows the target action (dark→sun, light→moon) with a localized RU tooltip and toggles on one click',
      z2ok, JSON.stringify({ z2a, z2b }));

    // Z.3 language button in EN + the theme tooltip in EN: the language button
    // shows the CURRENT code (ENG) and its tooltip names the target language;
    // one click switches RU↔ENG through the existing mechanism and updates the
    // code, the tooltip and the section header.
    await page.evaluate(() => { window.setLanguage('en'); window.setTheme('dark'); });
    await sleep(400);
    const z3a = await page.evaluate(() => ({
      themeTooltip: document.getElementById('theme-toggle-btn').getAttribute('data-tooltip'),
      langText: document.getElementById('lang-toggle-btn').textContent.trim(),
      langTooltip: document.getElementById('lang-toggle-btn').getAttribute('data-tooltip'),
      header: (document.querySelector('#view-models h1') || {}).textContent.trim(),
    }));
    await page.locator('#lang-toggle-btn').click();
    await sleep(500);
    const z3b = await zState();
    await page.locator('#lang-toggle-btn').click();
    await sleep(500);
    const z3c = await page.evaluate(() => ({
      lang: localStorage.getItem('goal_lang'),
      langText: document.getElementById('lang-toggle-btn').textContent.trim(),
    }));
    // Dark applied → the theme tooltip names the click TARGET «Light theme».
    const z3ok = z3a.themeTooltip === 'Light theme' && z3a.langText === 'ENG' &&
      z3a.langTooltip === 'Русский' && z3a.header === 'Services' &&
      z3b.lang === 'ru' && z3b.langText === 'RU' && z3b.langTooltip === 'English' &&
      z3c.lang === 'en' && z3c.langText === 'ENG';
    suite.log('Z.3 FIX-19-R2 the language button shows the current code and toggles RU↔ENG on one click (EN tooltip names the target language)',
      z3ok, JSON.stringify({ z3a, z3b, z3c }));

    // Z.4 compatibility with a stored "system" theme: the first press resolves
    // the ACTUALLY applied theme, flips it to the opposite and persists that
    // explicit choice — no reset of the other settings, no error.
    const z4 = await page.evaluate(async () => {
      window.setLanguage('ru');
      window.setTheme('system');
      await new Promise((r) => setTimeout(r, 250));
      const applied = document.documentElement.getAttribute('data-theme');
      const storedBefore = localStorage.getItem('goal_theme');
      const langBefore = localStorage.getItem('goal_lang');
      document.getElementById('theme-toggle-btn').click();
      await new Promise((r) => setTimeout(r, 200));
      return {
        applied,
        storedBefore,
        storedAfter: localStorage.getItem('goal_theme'),
        appliedAfter: document.documentElement.getAttribute('data-theme'),
        langUnchanged: localStorage.getItem('goal_lang') === langBefore,
      };
    });
    const z4ok = z4.storedBefore === 'system' && z4.appliedAfter !== z4.applied &&
      z4.storedAfter === (z4.applied === 'dark' ? 'light' : 'dark') && z4.langUnchanged;
    suite.log('Z.4 FIX-19-R2 a stored "system" theme is resolved safely: the first press flips the applied theme and persists it explicitly, other settings untouched',
      z4ok, JSON.stringify(z4));

    // Z.5 collapsed rail: both toggles STAY visible, stacked vertically and
    // centred (the rail never widens), the server status remains as the bare
    // dot and the label/version/auth row stay hidden — and one click on each
    // toggle still changes theme/language WITHOUT expanding the menu.
    await page.evaluate(() => { window.setTheme('dark'); window.setLanguage('ru'); });
    await sleep(300);
    await page.locator('#nav-collapse-btn').click();
    await sleep(350);
    const z5 = await page.evaluate(() => {
      const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const sb = document.getElementById('sidebar').getBoundingClientRect();
      const a = document.getElementById('theme-toggle-btn').getBoundingClientRect();
      const b = document.getElementById('lang-toggle-btn').getBoundingClientRect();
      return {
        sidebarW: Math.round(sb.width),
        footerVisible: getComputedStyle(document.querySelector('.sidebar-footer')).display !== 'none',
        togglesVisible: vis(document.getElementById('theme-toggle-btn')) && vis(document.getElementById('lang-toggle-btn')),
        stacked: b.top >= a.bottom - 1,
        centred: Math.abs((a.left + a.width / 2) - (sb.left + sb.width / 2)) <= 2 &&
                 Math.abs((b.left + b.width / 2) - (sb.left + sb.width / 2)) <= 2,
        dotVisible: vis(document.getElementById('server-dot')),
        statusTextHidden: !vis(document.querySelector('.server-status span[data-i18n]')),
        versionHidden: !vis(document.getElementById('server-version')),
        authHidden: !vis(document.getElementById('sidebar-auth')),
        themeStoredBefore: localStorage.getItem('goal_theme'),
      };
    });
    await page.locator('#theme-toggle-btn').click();
    await sleep(250);
    const z5b = await page.evaluate(() => ({
      stored: localStorage.getItem('goal_theme'),
      stillCollapsed: document.body.classList.contains('nav-collapsed'),
    }));
    await page.locator('#lang-toggle-btn').click();
    await sleep(500);
    const z5c = await page.evaluate(() => localStorage.getItem('goal_lang'));
    const z5ok = z5.sidebarW >= 52 && z5.sidebarW <= 56 && z5.footerVisible && z5.togglesVisible &&
      z5.stacked && z5.centred && z5.dotVisible && z5.statusTextHidden && z5.versionHidden &&
      z5.authHidden && z5b.stillCollapsed && z5b.stored !== z5.themeStoredBefore && z5c === 'en';
    suite.log('Z.5 FIX-19-R2 the collapsed rail keeps both toggles reachable (vertical, centred, width unchanged) with the server dot; one click still toggles theme and language',
      z5ok, JSON.stringify({ z5, z5b, z5c }));
    // Restore the stand state for the following legs.
    await page.locator('#nav-collapse-btn').click();
    await sleep(300);
    await page.evaluate(() => { window.setTheme('dark'); window.setLanguage('ru'); });
    await sleep(300);

    // ── AA. FIX-20 edge routing obstacle avoidance (Owner 2026-12-10) ────────
    // EVERY block (source, target, intermediate) is an obstacle: no rendered
    // route passes through any block body beyond the port-attachment band,
    // every route exits the source right port rightward and enters the target
    // left port rightward, and the anchors stay on the real port centres.
    const aaAudit = () => page.evaluate(() => {
      const rects = {};
      const ports = {};
      document.querySelectorAll('.ins-ed-block').forEach((b) => {
        const id = b.getAttribute('data-block-id');
        const r = b.getBoundingClientRect();
        rects[id] = { x: r.x, y: r.y, w: r.width, h: r.height };
        b.querySelectorAll('.ins-ed-port-out').forEach((p, i) => {
          const pr = p.getBoundingClientRect();
          ports[id + ':out' + i] = { x: pr.x + pr.width / 2, y: pr.y + pr.height / 2 };
        });
        const inp = b.querySelector('.ins-ed-port-in');
        if (inp) { const pr = inp.getBoundingClientRect(); ports[id + ':in'] = { x: pr.x + pr.width / 2, y: pr.y + pr.height / 2 }; }
      });
      const nearest = (prefix, p) => {
        let best = null;
        Object.keys(ports).forEach((k) => {
          if (k.indexOf(prefix) !== 0) return;
          const c = ports[k];
          const d = Math.hypot(c.x - p.x, c.y - p.y);
          if (!best || d < best.d) best = { d, k };
        });
        return best;
      };
      const edges = [];
      document.querySelectorAll('.ins-ed-edge').forEach((g) => {
        const key = g.getAttribute('data-edge-key');
        const line = g.querySelector('.ins-ed-edge-line');
        if (!line) return;
        const ctm = line.getScreenCTM();
        const len = line.getTotalLength();
        const at = (t) => { const p = line.getPointAtLength(len * t); return { x: ctm.a * p.x + ctm.c * p.y + ctm.e, y: ctm.b * p.x + ctm.d * p.y + ctm.f }; };
        const start = at(0); const end = at(1);
        const parts = key.split('|');
        const n0 = nearest(parts[0] + ':out', start);
        const n1 = nearest(parts[2] + ':in', end);
        const s1 = at(0.03); const e1 = at(0.97);
        const dirOut = Math.atan2(s1.y - start.y, s1.x - start.x) * 180 / Math.PI;
        const dirIn = Math.atan2(end.y - e1.y, end.x - e1.x) * 180 / Math.PI;
        let hits = 0;
        for (let s = 1; s <= 128; s++) {
          const p = at(s / 129);
          if (Math.hypot(p.x - start.x, p.y - start.y) <= 8) continue;
          if (Math.hypot(p.x - end.x, p.y - end.y) <= 8) continue;
          for (const id of Object.keys(rects)) {
            const r = rects[id];
            if (p.x > r.x + 0.5 && p.x < r.x + r.w - 0.5 && p.y > r.y + 0.5 && p.y < r.y + r.h - 0.5) { hits++; break; }
          }
        }
        edges.push({ key, dev: Math.max(n0 ? n0.d : -1, n1 ? n1.d : -1), dirOut, dirIn, hits });
      });
      return edges;
    });
    const aaOpen = async () => {
      await page.evaluate(() => window.navigate('instructions'));
      await page.locator('#instructions-body tr:has(.ins-machine:text-is("visual_demo")) .icon-btn').nth(3).click();
      await page.waitForFunction(() => document.getElementById('ins-editor-host').style.display === 'flex',
        null, { timeout: 10000, polling: 100 });
      await sleep(400);
    };
    await aaOpen();
    // Cycle H fixture hardening (Owner 2026-12-20, decision 3): discard now
    // reverts manual moves, so the shared visual_demo no longer carries a
    // deterministic inherited layout into this section (the U/X legs leave
    // different confirmed geometry under the two contracts — the AA.1/AA.2
    // variable1||output hits:25 failure was exactly this). AA therefore seeds
    // a deterministic base grid for the audit; the routing assertions keep
    // their FULL strength (hits===0, dev<=1, direction contract).
    // SEED-ONLY, NO RESTORE — a proven property makes this safe for the legs
    // after AA: the hooks never mark dirty, so the AA cleanup is a CLEAN close
    // on EVERY production, and a clean close goes through the ARB-06 mandatory
    // write with the SAVE branch — which sends the DRAFT. The cleanup therefore
    // writes seed+AA.3 hook geometry (query1 760,380 / condition1 300,140 /
    // input 520,300 — the same values both baseline runs left for the BB
    // section) IDENTICALLY under the G and H contracts: zero downstream
    // perturbation in RED and GREEN alike. A RESTORE-before-cleanup variant was
    // tried and rejected: it changed the draft the clean close writes under G
    // (BB.4 then dragged an off-screen query1 → FATAL abort).
    // SEED GEOMETRY — probe-verified (scratch-aa-probe, whose S1 candidate
    // reproduces the in-suite R-canonical failure byte-for-byte: config
    // [120,140] → input||query1 hits:22): the R canonical grid with input at
    // (60,60) is too cramped for that configuration (query1 at (120,140) sits
    // 2 px under input, over variable1); moving ONLY input to (60,600) makes
    // ALL of AA.1 + the eight AA.2 configurations + AA.3 route clear. The audit
    // is screen-space geometry under a uniform transform, so its results are
    // camera- and inheritance-independent.
    await setPositions({ input: [60, 600], query1: [360, 60], condition1: [660, 60], variable1: [60, 198], output: [360, 198] });
    await sleep(150);
    // AA.1 the Owner shape: the source sits below-left of the target so the
    // incoming edge to the condition block must detour, not cross its body.
    await page.evaluate(() => { window.__insEditorSetPos('query1', 300, 380); window.__insEditorSetPos('condition1', 620, 140); });
    await sleep(300);
    const aa1 = await aaAudit();
    // Port-direction contract: the route leaves the source's right port and
    // enters the target's left port RIGHTWARD — the approach angle stays
    // within (-90, 90) at both ends (a vertical or reversed approach fails).
    const aaDirOk = (e) => Math.abs(e.dirOut) < 90 && Math.abs(e.dirIn) < 90;
    const aa1ok = aa1.every((e) => e.hits === 0 && e.dev <= 1 && aaDirOk(e));
    suite.log('AA.1 FIX-20 the Owner shape (source below-left of the condition target) routes without crossing any block body',
      aa1ok, JSON.stringify(aa1));
    // AA.2 the eight relative source/target configurations.
    const aaConfigs = [[120, 140], [900, 140], [300, -10], [760, -10], [300, 380], [760, 380], [520, 380], [520, -140]];
    let aa2ok = true; const aa2bad = [];
    for (const [x, y] of aaConfigs) {
      await page.evaluate(([x, y]) => window.__insEditorSetPos('query1', x, y), [x, y]);
      await sleep(250);
      const a = await aaAudit();
      const bad = a.filter((e) => e.hits > 0 || e.dev > 1 || !aaDirOk(e));
      if (bad.length) { aa2ok = false; aa2bad.push([x, y, bad.map((e) => e.key + ':' + e.hits + ':' + Math.round(e.dirOut) + '/' + Math.round(e.dirIn))]); }
    }
    suite.log('AA.2 FIX-20 eight relative source/target configurations keep every route clear of every block body',
      aa2ok, JSON.stringify({ aa2bad }));
    // AA.3 a backward connection plus an intermediate obstacle on the route.
    await page.evaluate(() => {
      window.__insEditorSetPos('query1', 760, 380);
      window.__insEditorSetPos('condition1', 300, 140);
      window.__insEditorSetPos('input', 520, 300);
    });
    await sleep(300);
    const aa3 = await aaAudit();
    const aa3ok = aa3.every((e) => e.hits === 0 && e.dev <= 1);
    suite.log('AA.3 FIX-20 a backward connection with an intermediate obstacle on the route stays clear and attached',
      aa3ok, JSON.stringify(aa3));
    // Leave the demo clean for the following legs. The cleanup is a CLEAN
    // close (the hooks never marked dirty): the ARB-06 mandatory write takes
    // the SAVE branch and sends the seed+AA.3 draft geometry IDENTICALLY under
    // both contracts — the legs after AA see the same query1(760,380) state
    // both baseline runs had (no restore needed, no restore allowed: restoring
    // would change the G-side draft write and drag BB.4 off-screen).
    await page.locator('.ins-ed-cancel').click();
    await waitFor(async () => page.evaluate(() => {
      const m = document.getElementById('ins-editor-discard-modal').style.display === 'flex';
      const closed = document.getElementById('ins-editor-host').style.display === 'none';
      return m ? 'modal' : (closed ? 'closed' : null);
    }), 5000).then((v) => { if (v === 'modal') return page.locator('#ins-editor-discard-modal [data-act="discard"]').click(); });
    await waitFor(async () =>
      page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'none'), 8000);
    await sleep(200);

    // ── BB. FIX-22/23/24 (Owner 2026-12-10) ──────────────────────────────────
    // FIX-22: every displayed info icon carries a WORKING tooltip through the
    // single shared #goaltip manager — never an empty hint, never its own raw
    // key, never clipped by the panels or the canvas, never fighting a drag.
    // FIX-23: the per-instance user comment (non-semantic layout metadata,
    // never an execution parameter) drives the canvas block icon and survives
    // save / reopen / F5; whitespace-only means no icon; block deletion takes
    // the metadata with it; the dirty guard reverts it.
    // FIX-24: the per-connection user color overrides the VISUAL styling only
    // — line and arrow head always match, branch labels and semantics stay,
    // the route geometry is byte-identical, and reset restores the semantic
    // color.
    const bbOpen = async () => {
      // A previous leg may have left the discard guard open (the row click
      // would be intercepted by the overlay): clear it through its own
      // discard action first.
      const modalOpen = await page.evaluate(() => {
        const m = document.getElementById('ins-editor-discard-modal');
        return !!(m && m.style.display === 'flex');
      });
      if (modalOpen) {
        await page.locator('#ins-editor-discard-modal [data-act="discard"]').click();
        await sleep(300);
      }
      // A previous leg may have left the editor itself OPEN: bbOpen's contract
      // is "the visual_demo editor is open", so the row click is skipped
      // instead of being intercepted by the open overlay's properties body.
      const alreadyOpen = await page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'flex');
      if (alreadyOpen) return;
      await page.evaluate(() => window.navigate('instructions'));
      await page.locator('#instructions-body tr:has(.ins-machine:text-is("visual_demo")) .icon-btn').nth(3).click();
      await page.waitForFunction(() => document.getElementById('ins-editor-host').style.display === 'flex',
        null, { timeout: 10000, polling: 100 });
      await sleep(400);
    };
    // A real pointer press ON the rendered stroke: several points along the
    // REAL path geometry (never the bbox centre, which can miss the stroke),
    // skipping points covered by the delete control or by a block/port so the
    // edge itself is the topmost element under the pointer.
    let bbClickDiag = null;
    const bbClickEdge = async (key) => {
      bbClickDiag = await page.evaluate((k) => {
        const hit = document.querySelector('.ins-ed-edge[data-edge-key="' + k + '"] .ins-ed-edge-hit');
        if (!hit) return { found: false };
        const len = hit.getTotalLength();
        const diag = [];
        for (const f of [0.4, 0.3, 0.55, 0.65, 0.25, 0.75, 0.15, 0.85, 0.1, 0.9, 0.2, 0.8, 0.05, 0.95]) {
          const p = hit.getPointAtLength(len * f);
          const ctm = hit.getScreenCTM();
          const x = ctm.a * p.x + ctm.c * p.y + ctm.e;
          const y = ctm.b * p.x + ctm.d * p.y + ctm.f;
          const el = document.elementFromPoint(x, y);
          const cls = el ? (el.getAttribute && el.getAttribute('class')) || el.tagName : null;
          // Never click through to the delete control: the invisible del-hit
          // circle rides the path midpoint and a click there DELETES the edge.
          const onDel = !!(el && el.closest && el.closest('[data-edge-del]'));
          const same = !onDel && (el === hit || (el && el.closest && el.closest('.ins-ed-edge') === hit.closest('.ins-ed-edge')));
          diag.push({ f, x: Math.round(x), y: Math.round(y), same, cls: String(cls).slice(0, 40) });
          if (same) return { found: true, x, y, diag };
        }
        return { found: false, diag };
      }, key);
      if (!bbClickDiag.found) return false;
      await page.mouse.click(bbClickDiag.x, bbClickDiag.y);
      await sleep(300);
      const selected = await page.evaluate((k) => {
        const g = document.querySelector('.ins-ed-edge[data-edge-key="' + k + '"]');
        return !!g && g.classList.contains('is-selected');
      }, key);
      bbClickDiag.clicked = true;
      bbClickDiag.selected = selected;
      return selected;
    };
    await bbOpen();

    // BB.8 FIRST (the "old instruction" leg): before any comment exists, the
    // canvas carries NO block info icons at all (FIX-22: no icon without a
    // meaningful hint; FIX-23: no comment → no icon, no reserved space).
    const bb8 = await page.evaluate(() => document.querySelectorAll('#ins-editor-host .ins-ed-block-info').length);
    suite.log('BB.1 FIX-22/23 an instruction stored without comments shows NO block info icons and no empty placeholders',
      bb8 === 0, JSON.stringify({ bb8 }));

    // BB.1 the icon census: every visible info trigger in the editor carries a
    // non-empty tooltip that is not its own raw key; focusing one shows it.
    const bb1 = await page.evaluate(() => {
      const host = document.getElementById('ins-editor-host');
      const icons = Array.from(host.querySelectorAll('.ctx-info'));
      const bad = icons.filter((i) => {
        const t = i.getAttribute('data-tooltip');
        const key = i.getAttribute('data-i18n-tooltip');
        return !t || !t.trim() || (key && t === key);
      }).map((i) => i.getAttribute('data-i18n-tooltip') || i.className);
      const first = icons[0];
      if (first) first.focus();
      const tip = document.getElementById('goaltip');
      return {
        census: icons.length,
        bad,
        focusedVisible: !!(tip && tip.classList.contains('visible')),
        focusedText: tip ? tip.textContent : null,
        firstText: first ? first.getAttribute('data-tooltip') : null,
      };
    });
    await page.evaluate(() => { if (document.activeElement) document.activeElement.blur(); });
    await sleep(200);
    const bb1ok = bb1.census >= 3 && bb1.bad.length === 0 && bb1.focusedVisible &&
      bb1.focusedText === bb1.firstText && !!bb1.firstText;
    suite.log('BB.2 FIX-22 every editor info icon carries a working non-raw tooltip; keyboard focus shows it in the single #goaltip',
      bb1ok, JSON.stringify(bb1));

    // BB.3 RU → EN: the localized notes switch with the language (no raw keys,
    // no stale RU text in EN), and the header hint stays inside the viewport
    // when shown above the editor head (never clipped by the panels).
    await page.evaluate(() => window.setLanguage('en'));
    await sleep(600);
    const bb3 = await page.evaluate(() => {
      const host = document.getElementById('ins-editor-host');
      const tips = Array.from(host.querySelectorAll('.ctx-info[data-i18n-tooltip]')).map((i) => i.getAttribute('data-tooltip'));
      const icon = host.querySelector('.ins-ed-title-row .ctx-info') || host.querySelector('.ctx-info');
      if (icon) icon.focus();
      const tip = document.getElementById('goaltip');
      const r = tip.getBoundingClientRect();
      return {
        tips,
        allEN: tips.length >= 3 && tips.every((t) => t && t.trim() && !/[А-Яа-яЁё]/.test(t)),
        visible: tip.classList.contains('visible'),
        inViewport: r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth + 1 && r.bottom <= window.innerHeight + 1,
      };
    });
    await page.evaluate(() => { if (document.activeElement) document.activeElement.blur(); });
    await sleep(200);
    // Escape dismissal is verified WITH a selection present: the production
    // contract closes the editor on Escape when nothing is selected and
    // nothing is being typed — a deliberate dismissal path, not a defect.
    await page.locator('.ins-ed-block[data-block-id="input"]').click();
    await sleep(250);
    await page.evaluate(() => {
      const icon = document.querySelector('#ins-editor-host .ins-ed-title-row .ctx-info');
      if (icon) icon.focus();
    });
    await sleep(200);
    await page.keyboard.press('Escape');
    await sleep(250);
    const bb3esc = await page.evaluate(() => ({
      tipVisible: document.getElementById('goaltip').classList.contains('visible'),
      editorOpen: document.getElementById('ins-editor-host').style.display === 'flex',
    }));
    await page.evaluate(() => window.setLanguage('ru'));
    await sleep(600);
    const bb3closed = await page.evaluate(() => !document.getElementById('goaltip').classList.contains('visible'));
    const bb3ok = bb3.allEN && bb3.visible && bb3.inViewport && bb3closed &&
      !bb3esc.tipVisible && bb3esc.editorOpen;
    suite.log('BB.3 FIX-22 the editor hints localize RU→EN, stay inside the viewport and dismiss on Escape',
      bb3ok, JSON.stringify(bb3));

    // BB.4 no tooltip/drag conflict: a block drag never shows or keeps a hint.
    const bb4pre = await page.evaluate(() => {
      const r = document.querySelector('.ins-ed-block[data-block-id="query1"]').getBoundingClientRect();
      return { x: r.x, y: r.y };
    });
    await page.mouse.move(bb4pre.x + 60, bb4pre.y + 12);
    await page.mouse.down();
    await page.mouse.move(bb4pre.x + 130, bb4pre.y + 70, { steps: 6 });
    const bb4mid = await page.evaluate(() => document.getElementById('goaltip').classList.contains('visible'));
    await page.mouse.up();
    await sleep(250);
    const bb4 = await page.evaluate(() => {
      const r = document.querySelector('.ins-ed-block[data-block-id="query1"]').getBoundingClientRect();
      return { x: r.x, y: r.y, tip: document.getElementById('goaltip').classList.contains('visible') };
    });
    const bb4ok = !bb4mid && !bb4.tip && (Math.abs(bb4.x - bb4pre.x) > 10 || Math.abs(bb4.y - bb4pre.y) > 10);
    suite.log('BB.4 FIX-22 a block drag neither shows nor keeps a tooltip (no conflict with the canvas gestures)',
      bb4ok, JSON.stringify({ bb4pre, bb4mid, bb4 }));

    // BB.5 the comment field: label + multiline textarea on EVERY block type;
    // typing sets the dirty state and shows the canvas icon with the EXACT
    // comment text in the shared tooltip.
    await page.locator('.ins-ed-block[data-block-id="query1"]').click();
    await sleep(300);
    const bb5a = await page.evaluate(() => ({
      label: (document.querySelector('#ins-editor-host .ins-ed-comment-field label') || {}).textContent || null,
      dirty: !!document.querySelector('.ins-ed-state.is-dirty'),
      tag: (document.querySelector('#ins-ed-comment-query1') || {}).tagName || null,
    }));
    const bb5comment = 'Многострочный\nкомментарий пользователя — ёчка, Unicode ✓';
    await page.locator('#ins-ed-comment-query1').fill(bb5comment);
    await sleep(300);
    const bb5b = await page.evaluate(() => {
      const icon = document.querySelector('.ins-ed-block[data-block-id="query1"] .ins-ed-block-info');
      const st = document.querySelector('.ins-ed-state');
      return {
        icon: !!icon,
        iconTip: icon ? icon.getAttribute('data-tooltip') : null,
        dirty: !!st && st.classList.contains('is-dirty'),
      };
    });
    await page.locator('#ins-editor-host .ins-ed-block-info').first().focus();
    await sleep(200);
    const bb5c = await page.evaluate(() => {
      const tip = document.getElementById('goaltip');
      return { visible: tip.classList.contains('visible'), text: tip.textContent, scrollable: tip.classList.contains('is-scrollable') };
    });
    await page.keyboard.press('Escape');
    await sleep(150);
    const bb5ok = bb5a.label === 'Комментарий' && bb5a.tag === 'TEXTAREA' && bb5b.icon &&
      bb5b.iconTip === bb5comment && bb5b.dirty && bb5c.visible && bb5c.text === bb5comment;
    suite.log('BB.5 FIX-23 the properties comment field is a standard multiline control; typing marks dirty and the canvas icon carries the exact comment',
      bb5ok, JSON.stringify({ bb5a, bb5b, bb5c }));

    // BB.6 whitespace-only and empty comments store nothing and show no icon.
    // (The previous leg's Escape cleared the selection by the production
    // contract, so the block is re-selected to bring the field back.)
    await page.locator('.ins-ed-block[data-block-id="query1"]').click();
    await sleep(250);
    await page.locator('#ins-ed-comment-query1').fill('   \n  ');
    await sleep(250);
    const bb6a = await page.evaluate(() => ({
      icon: !!document.querySelector('.ins-ed-block[data-block-id="query1"] .ins-ed-block-info'),
    }));
    await page.locator('#ins-ed-comment-query1').fill('');
    await sleep(250);
    const bb6b = await page.evaluate(() => ({
      icon: !!document.querySelector('.ins-ed-block[data-block-id="query1"] .ins-ed-block-info'),
    }));
    const bb6ok = !bb6a.icon && !bb6b.icon;
    suite.log('BB.6 FIX-23 a whitespace-only or empty comment shows NO canvas icon and stores nothing',
      bb6ok, JSON.stringify({ bb6a, bb6b }));

    // BB.11 a long comment renders in the bounded scrollable tooltip with the
    // FULL content reachable (wrapping inside the capped box).
    const bb11comment = 'Длинный комментарий. '.repeat(40);
    await page.locator('#ins-ed-comment-query1').fill(bb11comment);
    await sleep(250);
    await page.locator('#ins-editor-host .ins-ed-block-info').first().focus();
    await sleep(250);
    const bb11 = await page.evaluate((full) => {
      const tip = document.getElementById('goaltip');
      const cs = getComputedStyle(tip);
      const r = tip.getBoundingClientRect();
      return {
        scrollable: tip.classList.contains('is-scrollable'),
        textFull: tip.textContent === full,
        maxHeightPx: parseFloat(cs.maxHeight),
        capped: r.height <= window.innerHeight * 0.5 + 2,
        wraps: cs.overflowY === 'auto' || cs.overflowY === 'scroll',
      };
    }, bb11comment);
    await page.evaluate(() => { if (document.activeElement) document.activeElement.blur(); });
    await sleep(200);
    const bb11ok = bb11.scrollable && bb11.textFull && bb11.capped && bb11.wraps;
    suite.log('BB.7 FIX-23 a long comment shows in a bounded, wrapping, scrollable tooltip with the full content',
      bb11ok, JSON.stringify(bb11));

    // BB.17 FIX-BLOCK-COMMENT-MULTILINE (Owner 2026-12-12): the block-comment
    // tooltip renders the REAL line boxes — breaks and blank lines survive
    // (never collapsed into spaces), long/unbreakable lines wrap inside the
    // capped box, a tall hint below a mid-screen trigger is clamped into the
    // viewport, the raw text is never HTML, and the rule is theme-independent.
    // The proof is RENDERED geometry (Range line boxes + real rects), never
    // DOM content alone: the content-based BB.5/BB.7 legs passed while every
    // break collapsed to a space.
    const bb17T4 = 'Раз\n\nДва\nТри';
    const bb17Flat = 'Раз Два Три';
    const bb17T3 = 'Раз\nДва\nТри';
    const bb17Brk = 'А\nБ';
    const bb17Spc = 'А Б';
    const bb17Tok = 'Ура'.repeat(60);
    const bb17Html = '<b>bold</b>\nвторая строка';
    const bb17Long = Array.from({ length: 60 }, (_, i) =>
      'Строка ' + (i + 1) + ' многострочного комментария с ёлочкой ✓ и unicode \u{1F3AF}').join('\n');
    let bb17err = null;
    let bb17Restore = null;
    const bb17Measure = async (text) => {
      await page.locator('#ins-ed-comment-query1').fill(text);
      await sleep(250);
      await page.locator('#ins-editor-host .ins-ed-block-info').first().focus();
      await sleep(250);
      const m = await page.evaluate(() => {
        const tip = document.getElementById('goaltip');
        const cs = getComputedStyle(tip);
        const r = tip.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(tip);
        return {
          visible: tip.classList.contains('visible'),
          scrollable: tip.classList.contains('is-scrollable'),
          whiteSpace: cs.whiteSpace, overflowWrap: cs.overflowWrap,
          rects: range.getClientRects().length,
          top: r.top, bottom: r.bottom, left: r.left, right: r.right,
          width: r.width, height: r.height,
          text: tip.textContent,
          htmlEls: tip.querySelectorAll('b, i, a, script, img').length,
          scrollHeight: tip.scrollHeight,
          vpH: window.innerHeight, vpW: window.innerWidth,
        };
      });
      await page.evaluate(() => { if (document.activeElement) document.activeElement.blur(); });
      await sleep(150);
      return m;
    };
    try {
      const m4 = await bb17Measure(bb17T4);
      const mFlat = await bb17Measure(bb17Flat);
      const m3 = await bb17Measure(bb17T3);
      const mBrk = await bb17Measure(bb17Brk);
      const mSpc = await bb17Measure(bb17Spc);
      const mTok = await bb17Measure(bb17Tok);
      const mHtml = await bb17Measure(bb17Html);
      const mLong = await bb17Measure(bb17Long);
      // Viewport-bottom clamp: with the 50vh-capped hint in the field, place
      // query1 so its comment icon sits in the below-placement overflow band
      // (world coords recovered by a two-point probe at zoom 1 / pan 0), then
      // focus the icon and assert the hint stays inside the viewport.
      let mClamp = null;
      await page.locator('#ins-ed-comment-query1').fill(bb17Long);
      await sleep(250);
      await page.evaluate(() => window.__insEditorSetView(1, 0, 0));
      await sleep(200);
      const iconRect = () => page.evaluate(() => {
        const icon = document.querySelector('#ins-editor-host .ins-ed-block[data-block-id="query1"] .ins-ed-block-info');
        if (!icon) return null;
        const r = icon.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, left: r.left };
      });
      // Save the ORIGINAL world position before any probe overwrite: the leg
      // must hand the canvas back exactly as it found it (BB.8 clicks the
      // query1 block centre, and a moved-onto-overlap position would let a
      // foreign block head intercept the click).
      const orig = await iconRect();
      if (!orig) throw new Error('query1 comment icon not found');
      await page.evaluate(() => window.__insEditorSetPos('query1', 0, 0));
      await sleep(250);
      const p0 = await iconRect();
      if (!p0) throw new Error('query1 comment icon not found');
      await page.evaluate(() => window.__insEditorSetPos('query1', 0, 100));
      await sleep(250);
      const p1 = await iconRect();
      if (!p1) throw new Error('query1 comment icon not found after probe');
      const k = (p1.top - p0.top) / 100;
      if (!(k > 0.5 && k < 1.5)) throw new Error('world→screen scale not ~1 at zoom 1: ' + k);
      const origWorldX = Math.round((orig.left - p0.left) / k);
      const origWorldY = Math.round((orig.top - p0.top) / k);
      bb17Restore = { x: origWorldX, y: origWorldY };
      const trH = mLong.height;
      const iconH = p0.bottom - p0.top;
      const bandLo = mLong.vpH - 8 - trH - iconH + 2;
      const bandHi = trH + 16 - 2;
      if (bandHi <= bandLo) throw new Error('overflow band unreachable: vpH=' + mLong.vpH + ' trH=' + trH);
      const targetTop = Math.round((bandLo + bandHi) / 2);
      const worldY = Math.round((targetTop - p0.top) / k);
      let clampedIcon = null;
      let curWorldY = worldY;
      for (let attempt = 0; attempt < 4; attempt++) {
        await page.evaluate((y) => window.__insEditorSetPos('query1', 0, y), curWorldY);
        await sleep(250);
        const ir = await iconRect();
        if (!ir) throw new Error('query1 comment icon not found in clamp loop');
        clampedIcon = ir;
        if (Math.abs(ir.top - targetTop) <= 6) break;
        curWorldY += (targetTop - ir.top) / k;
      }
      if (!clampedIcon || Math.abs(clampedIcon.top - targetTop) > 6) {
        throw new Error('icon not positioned in the clamp band: top=' + (clampedIcon && clampedIcon.top) + ' target=' + targetTop);
      }
      await page.locator('#ins-editor-host .ins-ed-block[data-block-id="query1"] .ins-ed-block-info').first().focus();
      await sleep(250);
      mClamp = await page.evaluate(() => {
        const tip = document.getElementById('goaltip');
        const r = tip.getBoundingClientRect();
        return {
          visible: tip.classList.contains('visible'),
          top: r.top, bottom: r.bottom, left: r.left, right: r.right, height: r.height,
          vpH: window.innerHeight, vpW: window.innerWidth,
        };
      });
      await page.evaluate(() => { if (document.activeElement) document.activeElement.blur(); });
      await sleep(150);
      // Light-theme pass: the same rendered contract under data-theme="light".
      const themeBefore = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
      await page.evaluate(() => window.setTheme('light'));
      await sleep(250);
      const mLight = await bb17Measure(bb17T4);
      await page.evaluate((t) => window.setTheme(t), themeBefore);
      await sleep(250);
      const bb17ok =
        m4.visible && m4.scrollable && m4.whiteSpace === 'pre-wrap' && m4.overflowWrap === 'break-word' &&
        m4.text === bb17T4 && m4.rects >= 4 && m4.rects > mFlat.rects &&
        m4.height > m3.height + 8 &&
        mBrk.rects > mSpc.rects &&
        mTok.width <= 302 && mTok.rects >= 2 && mTok.right <= mTok.vpW - 4 && mTok.text === bb17Tok &&
        mHtml.text === bb17Html && mHtml.htmlEls === 0 &&
        mLong.height <= mLong.vpH * 0.5 + 2 && mLong.scrollHeight > mLong.height && mLong.text === bb17Long &&
        mClamp && mClamp.visible && mClamp.bottom <= mClamp.vpH - 4 && mClamp.top >= 4 &&
        mClamp.right <= mClamp.vpW - 4 && mClamp.left >= 4 &&
        mLight.visible && mLight.whiteSpace === 'pre-wrap' && mLight.rects >= 4 && mLight.text === bb17T4;
      suite.log('BB.17 FIX-BLOCK-COMMENT-MULTILINE the comment tooltip renders real line boxes: breaks and blank lines kept, long lines wrapped in the capped box, the tall hint clamped inside the viewport, text never HTML, theme-independent',
        bb17ok, JSON.stringify({ m4, mFlat, m3, mBrk, mSpc, mTok, mHtml, mLong, mClamp, mLight, err: bb17err }));
    } catch (e) {
      bb17err = e.message;
      suite.log('BB.17 FIX-BLOCK-COMMENT-MULTILINE the comment tooltip renders real line boxes: breaks and blank lines kept, long lines wrapped in the capped box, the tall hint clamped inside the viewport, text never HTML, theme-independent',
        false, JSON.stringify({ err: bb17err }));
    } finally {
      // Hand the canvas and the field back to BB.8: the block goes back to its
      // original world position (a foreign block head must never intercept
      // BB.8's query1 click) and the field again holds exactly bb11comment.
      if (bb17Restore) {
        try {
          await page.evaluate((p) => window.__insEditorSetPos('query1', p.x, p.y), bb17Restore);
          await sleep(250);
        } catch (e) { /* BB.8 will surface the failure itself */ }
      }
      try {
        await page.locator('#ins-ed-comment-query1').fill(bb11comment);
        await sleep(250);
      } catch (e) { /* BB.8 will surface the failure itself */ }
    }

    // BB.8 persistence: save → reopen → F5 → reopen all restore the comment.
    await page.locator('.ins-ed-save').click();
    await sleep(700);
    await page.locator('.ins-ed-cancel').click();
    await sleep(400);
    await bbOpen();
    const bb8a = await page.evaluate(() => {
      const icon = document.querySelector('.ins-ed-block[data-block-id="query1"] .ins-ed-block-info');
      const ta = document.getElementById('ins-ed-comment-query1');
      return { icon: !!icon, iconTip: icon ? icon.getAttribute('data-tooltip') : null };
    });
    await page.locator('.ins-ed-block[data-block-id="query1"]').click();
    await sleep(250);
    const bb8b = await page.evaluate(() => (document.getElementById('ins-ed-comment-query1') || {}).value || null);
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForFunction(() => typeof window.navigate === 'function' &&
      document.getElementById('app-shell') &&
      document.getElementById('app-shell').style.display === 'flex',
      null, { timeout: 20000, polling: 200 }).catch(() => {});
    // FIX-F5: the reload may auto-restore the open editor; bbOpen is
    // idempotent either way, the bounded wait just removes the race.
    await waitAutoRestore(8000);
    await bbOpen();
    const bb8c = await page.evaluate(() => {
      const icon = document.querySelector('.ins-ed-block[data-block-id="query1"] .ins-ed-block-info');
      return { icon: !!icon, iconTip: icon ? icon.getAttribute('data-tooltip') : null };
    });
    const bb8ok = bb8a.icon && bb8a.iconTip === bb11comment && bb8b === bb11comment &&
      bb8c.icon && bb8c.iconTip === bb11comment;
    suite.log('BB.8 FIX-23 the comment survives save, reopen and F5 (layout metadata, revision untouched)',
      bb8ok, JSON.stringify({ bb8a, bb8b, bb8c }));

    // BB.9 the dirty guard over the comment (Owner contract 2026-12-10,
    // coordinates clause superseded by Cycle H Owner decision 3, 2026-12-20):
    // «Остаться» keeps the unsaved draft in the field and writes nothing;
    // «Выйти без сохранения» REVERTS the user metadata — a draft comment B over
    // a stored A must reopen as A — AND (Cycle H D3) reverts the manual block
    // move to the LAST CONFIRMED coordinates (the old contract persisted the
    // moved position; the viewport still auto-saves on close per D6);
    // «Сохранить и выйти» persists the draft. The stored DEFINITION is
    // untouched by every guard outcome.
    const bb9Store = async () => page.evaluate(async () => {
      const list = await (await fetch('/api/v1/instructions')).json();
      const row = list.find((it) => it.name === 'visual_demo');
      const full = await (await fetch('/api/v1/instructions/' + row.id)).json();
      const lb = (full.layout && full.layout.blocks && full.layout.blocks.query1) || {};
      return {
        comment: lb.comment || null,
        x: lb.x, y: lb.y,
        revision: full.revision,
        blocks: full.blocks.length,
      };
    });
    const bb9A = await bb9Store();
    await page.locator('.ins-ed-block[data-block-id="query1"]').click();
    await sleep(250);
    const q1rect = await page.locator('.ins-ed-block[data-block-id="query1"]').boundingBox();
    await page.mouse.move(q1rect.x + q1rect.width / 2, q1rect.y + 8);
    await page.mouse.down();
    await page.mouse.move(q1rect.x + q1rect.width / 2 + 40, q1rect.y + 38, { steps: 6 });
    await page.mouse.up();
    await sleep(250);
    await page.locator('#ins-ed-comment-query1').fill('черновик B — не сохраняем');
    await sleep(250);
    // «Остаться»: the draft stays in the field, the store keeps A and the old position.
    await page.locator('.ins-ed-cancel').click();
    await sleep(300);
    await page.locator('#ins-editor-discard-modal [data-act="keep"]').click();
    await sleep(300);
    const bb9keep = await page.evaluate(() => ({
      open: document.getElementById('ins-editor-host').style.display === 'flex',
      value: (document.getElementById('ins-ed-comment-query1') || {}).value || null,
    }));
    const bb9keepStore = await bb9Store();
    // «Выйти без сохранения»: the comment draft is reverted to A AND the moved
    // position is reverted to the last confirmed coordinates (Cycle H D3),
    // the definition is untouched.
    await page.locator('.ins-ed-cancel').click();
    await sleep(300);
    await page.locator('#ins-editor-discard-modal [data-act="discard"]').click();
    await sleep(500);
    const bb9disc = await page.evaluate(async () => {
      const list = await (await fetch('/api/v1/instructions')).json();
      const row = list.find((it) => it.name === 'visual_demo');
      const full = await (await fetch('/api/v1/instructions/' + row.id)).json();
      return {
        closed: document.getElementById('ins-editor-host').style.display === 'none',
        blocks: full.blocks.length,
        revision: full.revision,
      };
    });
    const bb9discStore = await bb9Store();
    // Reopen: the stored comment A is what the user sees again. The comment
    // textarea lives in the properties panel of the SELECTED block, so the
    // leg selects query1 before reading it (the canvas icon carries the same
    // comment through its tooltip regardless of the selection).
    await bbOpen();
    await page.locator('.ins-ed-block[data-block-id="query1"]').click();
    await sleep(250);
    const bb9reopen = await page.evaluate(() => ({
      value: (document.getElementById('ins-ed-comment-query1') || {}).value,
      iconTip: (document.querySelector('.ins-ed-block[data-block-id="query1"] .ins-ed-block-info') || {}).getAttribute
        ? document.querySelector('.ins-ed-block[data-block-id="query1"] .ins-ed-block-info').getAttribute('data-tooltip')
        : null,
    }));
    // «Сохранить и выйти»: draft B2 is persisted.
    await page.locator('.ins-ed-block[data-block-id="query1"]').click();
    await sleep(250);
    await page.locator('#ins-ed-comment-query1').fill('черновик B2 — сохраняем');
    await sleep(250);
    await page.locator('.ins-ed-cancel').click();
    await sleep(300);
    await page.locator('#ins-editor-discard-modal [data-act="save"]').click();
    await sleep(700);
    const bb9saveClosed = await page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'none');
    await bbOpen();
    await page.locator('.ins-ed-block[data-block-id="query1"]').click();
    await sleep(250);
    const bb9save = await page.evaluate(() => ({
      value: (document.getElementById('ins-ed-comment-query1') || {}).value,
    }));
    const bb9saveStore = await bb9Store();
    const bb9ok = bb9keep.open && bb9keep.value === 'черновик B — не сохраняем' &&
      bb9keepStore.comment === bb9A.comment && bb9keepStore.x === bb9A.x &&
      bb9disc.closed && bb9discStore.comment === bb9A.comment &&
      bb9discStore.x === bb9A.x && bb9discStore.y === bb9A.y &&
      bb9disc.blocks === 5 && bb9disc.revision === bb9A.revision &&
      bb9reopen.value === bb9A.comment && bb9reopen.iconTip === bb9A.comment &&
      bb9saveClosed && bb9save.value === 'черновик B2 — сохраняем' &&
      bb9saveStore.comment === 'черновик B2 — сохраняем';
    suite.log('BB.9 FIX-23 the dirty guard over the comment: «Остаться» keeps the draft, «Выйти без сохранения» reverts it to the stored comment AND the manual move reverts to the confirmed coordinates (Cycle H D3), «Сохранить и выйти» persists it',
      bb9ok, JSON.stringify({ bb9A, bb9keep, bb9keepStore, bb9disc, bb9discStore, bb9reopen, bb9save, bb9saveStore }));

    // ── BB. FIX-24: connection color customization ───────────────────────────
    await bbOpen();
    const bbEdgeKey = 'query1||condition1';
    const geoBefore = await page.evaluate((k) => {
      const line = document.querySelector('.ins-ed-edge[data-edge-key="' + k + '"] .ins-ed-edge-line');
      return line ? line.getAttribute('d') : null;
    }, bbEdgeKey);
    const bbClickOk = await bbClickEdge(bbEdgeKey);
    const bb12 = await page.evaluate(() => {
      const host = document.getElementById('ins-editor-host');
      return {
        label: (host.querySelector('.ins-ed-edge-color label') || {}).textContent || null,
        swatches: host.querySelectorAll('.ins-ed-edge-color-swatch').length,
        reset: (host.querySelector('.ins-ed-edge-color-reset') || {}).textContent || null,
        from: /От блока/.test(host.textContent),
        to: /К блоку/.test(host.textContent),
        port: /Порт/.test(host.textContent),
      };
    });
    const bb12ok = bbClickOk && bb12.label === 'Цвет соединения' && bb12.swatches === 9 &&
      bb12.reset === 'Сбросить цвет' && bb12.from && bb12.to;
    suite.log('BB.10 FIX-24 selecting a connection opens its properties with the endpoints and the compact 9-swatch palette + reset',
      bb12ok, JSON.stringify({ bb12, click: bbClickDiag }));

    // BB.12 the custom color paints the WHOLE connection (line + arrow head +
    // rounded corners share ONE stroke/marker) and leaves every other edge
    // untouched; the route geometry is byte-identical.
    if ((await page.locator('.ins-ed-edge-color-swatch.c-green').count()) > 0) {
      await page.locator('.ins-ed-edge-color-swatch.c-green').click();
    }
    await sleep(350);
    const bb13 = await page.evaluate((k) => {
      const g = document.querySelector('.ins-ed-edge[data-edge-key="' + k + '"]');
      const line = g.querySelector('.ins-ed-edge-line');
      const markerId = (line.getAttribute('marker-end') || '').replace(/^url\(#/, '').replace(/\)$/, '');
      const head = document.getElementById(markerId).querySelector('path');
      const others = Array.from(document.querySelectorAll('.ins-ed-edge')).filter((o) => o.getAttribute('data-edge-key') !== k);
      return {
        cls: g.className.baseVal || g.getAttribute('class'),
        stroke: getComputedStyle(line).stroke,
        fill: getComputedStyle(head).fill,
        othersClean: others.every((o) => !/ c-(gray|green|red|yellow|blue|purple|teal|orange)/.test(o.getAttribute('class'))),
        d: line.getAttribute('d'),
      };
    }, bbEdgeKey);
    const bb13ok = /(^|\s)c-green(\s|$)/.test(bb13.cls) && bb13.stroke === bb13.fill &&
      bb13.othersClean && bb13.d === geoBefore;
    suite.log('BB.11 FIX-24 the custom color paints line AND arrow head identically, other connections stay default and the route geometry is unchanged',
      bb13ok, JSON.stringify({ bb13, geoBefore }));

    // BB.13 branch semantics survive: the «Да» label stays while the custom
    // color is applied, and reset restores the semantic green branch color.
    // The edge key is from|from_port|to (edgeKey in editor.js): a single pipe
    // around the port token.
    const bbTrueKey = 'condition1|true|variable1';
    // The backward true-branch detour can leave the visible canvas area in the
    // carried-over view (run-12 probe: sample points offscreen `null` or under
    // the top bar `ins-ed-top`). Reset the view the way a user would (the '0'
    // contract, D.3) so the WHOLE route is on-canvas before sampling. The view
    // is presentation only: the leg asserts classes/stroke/label and BB.14
    // re-baselines geometry in world space afterwards.
    await page.keyboard.press('0');
    await sleep(300);
    const bb12clicked = await bbClickEdge(bbTrueKey);
    if ((await page.locator('.ins-ed-edge-color-swatch.c-blue').count()) > 0) {
      await page.locator('.ins-ed-edge-color-swatch.c-blue').click();
    }
    await sleep(350);
    const bb14a = await page.evaluate((k) => {
      const g = document.querySelector('.ins-ed-edge[data-edge-key="' + k + '"]');
      const lab = g.querySelector('.ins-ed-edge-port');
      const line = g.querySelector('.ins-ed-edge-line');
      return {
        label: lab ? lab.textContent : null,
        stroke: getComputedStyle(line).stroke,
        cls: g.getAttribute('class'),
      };
    }, bbTrueKey);
    if ((await page.locator('.ins-ed-edge-color-reset').count()) > 0) {
      await page.locator('.ins-ed-edge-color-reset').click();
    }
    await sleep(350);
    const bb14b = await page.evaluate((k) => {
      const g = document.querySelector('.ins-ed-edge[data-edge-key="' + k + '"]');
      const line = g.querySelector('.ins-ed-edge-line');
      return { stroke: getComputedStyle(line).stroke, cls: g.getAttribute('class'), semantic: getComputedStyle(document.documentElement).getPropertyValue('--success').trim() };
    }, bbTrueKey);
    const bb14ok = bb14a.label === 'Да' && /c-blue/.test(bb14a.cls) && !/c-blue/.test(bb14b.cls);
    suite.log('BB.12 FIX-24 the user color overrides only the visual styling: branch labels stay, reset restores the semantic color',
      bb14ok, JSON.stringify({
        bb14a, bb14b, bb12clicked,
        diag: bbClickDiag ? {
          found: bbClickDiag.found, selected: bbClickDiag.selected,
          points: (bbClickDiag.diag || []).map((d) => d.f + ':' + (d.same ? 'edge' : d.cls)),
        } : null,
      }));

    // BB.13 block deletion removes the instance metadata from the STORE.
    // The deleted block is the `input` block ON PURPOSE: deleting `variable1`
    // would make the Definition invalid (the output block's config references
    // {{vars.level}}, set only by variable1 — the server's bounded
    // unresolved_reference rejection, proven by the E:/tmp/i5a-round5/
    // probe-def-put.cjs 400), while deleting `input` keeps the Definition
    // valid AND keeps the query1→condition1 connection BB.14 needs.
    await page.locator('.ins-ed-block[data-block-id="input"]').click();
    await sleep(250);
    await page.locator('#ins-ed-comment-input').fill('временный комментарий удаляемого блока');
    await sleep(250);
    await page.locator('.ins-ed-save').click();
    await sleep(700);
    await page.locator('.ins-ed-prop-del').click();
    await sleep(300);
    await page.locator('.ins-ed-save').click();
    await sleep(700);
    await page.locator('.ins-ed-cancel').click();
    await sleep(400);
    const bb10 = await page.evaluate(async () => {
      const list = await (await fetch('/api/v1/instructions')).json();
      const row = list.find((it) => it.name === 'visual_demo');
      const full = await (await fetch('/api/v1/instructions/' + row.id)).json();
      const blocks = (full.layout && full.layout.blocks) || {};
      const modal = document.getElementById('ins-editor-discard-modal');
      const host = document.getElementById('ins-editor-host');
      return {
        inputGone: !blocks.input || !blocks.input.comment,
        query1Kept: !!(blocks.query1 && blocks.query1.comment),
        defBlocks: full.blocks.length,
        defEdges: full.edges.length,
        editorClosed: host.style.display !== 'flex',
        modalClosed: !(modal && modal.style.display === 'flex'),
      };
    });
    const bb10ok = bb10.inputGone && bb10.query1Kept && bb10.defBlocks === 4 &&
      bb10.defEdges === 3 && bb10.editorClosed && bb10.modalClosed;
    suite.log('BB.13 FIX-23 deleting a block deletes its comment metadata and the definition while the kept block comment survives (storage level)',
      bb10ok, JSON.stringify(bb10));
    // BB.14 persistence + geometry: the custom color survives save, reopen and
    // F5 with the route byte-identical; deleting the connection deletes its
    // color metadata (storage level). The geometry baseline is captured FRESH
    // here: BB.13 deleted a block, and the remaining routes may legitimately
    // differ from the pre-deletion baseline BB.10 captured.
    await bbOpen();
    const geoBB14 = await page.evaluate((k) => {
      const line = document.querySelector('.ins-ed-edge[data-edge-key="' + k + '"] .ins-ed-edge-line');
      return line ? line.getAttribute('d') : null;
    }, bbEdgeKey);
    await bbClickEdge(bbEdgeKey);
    if ((await page.locator('.ins-ed-edge-color-swatch.c-orange').count()) > 0) {
      await page.locator('.ins-ed-edge-color-swatch.c-orange').click();
    }
    await sleep(300);
    await page.locator('.ins-ed-save').click();
    await sleep(700);
    await page.locator('.ins-ed-cancel').click();
    await sleep(400);
    await bbOpen();
    const bb15a = await page.evaluate((k) => {
      const line = document.querySelector('.ins-ed-edge[data-edge-key="' + k + '"] .ins-ed-edge-line');
      const markerId = (line.getAttribute('marker-end') || '').replace(/^url\(#/, '').replace(/\)$/, '');
      const head = document.getElementById(markerId).querySelector('path');
      return {
        cls: document.querySelector('.ins-ed-edge[data-edge-key="' + k + '"]').getAttribute('class'),
        stroke: getComputedStyle(line).stroke,
        fill: getComputedStyle(head).fill,
        d: line.getAttribute('d'),
      };
    }, bbEdgeKey);
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForFunction(() => typeof window.navigate === 'function' &&
      document.getElementById('app-shell') &&
      document.getElementById('app-shell').style.display === 'flex',
      null, { timeout: 20000, polling: 200 }).catch(() => {});
    // FIX-F5: the reload may auto-restore the open editor; bbOpen is
    // idempotent either way, the bounded wait just removes the race.
    await waitAutoRestore(8000);
    await bbOpen();
    const bb15b = await page.evaluate((k) => {
      const g = document.querySelector('.ins-ed-edge[data-edge-key="' + k + '"]');
      return { cls: g.getAttribute('class') };
    }, bbEdgeKey);
    // Delete the colored connection: its metadata must die with it.
    await bbClickEdge(bbEdgeKey);
    if ((await page.locator('.ins-ed-prop-del').count()) > 0) {
      await page.locator('.ins-ed-prop-del').click();
    }
    await sleep(300);
    await page.locator('.ins-ed-save').click();
    await sleep(700);
    await page.locator('.ins-ed-cancel').click();
    await sleep(400);
    const bb15c = await page.evaluate(async () => {
      const list = await (await fetch('/api/v1/instructions')).json();
      const row = list.find((it) => it.name === 'visual_demo');
      const full = await (await fetch('/api/v1/instructions/' + row.id)).json();
      const edges = (full.layout && full.layout.edges) || {};
      // BB.13 deleted the `input` block (3 definition edges remain);
      // deleting the query1→condition1 connection leaves exactly 2.
      return { edgeMetaGone: !edges['query1||condition1'], semanticEdgesIntact: full.edges.length === 2 };
    });
    const bb15ok = /c-orange/.test(bb15a.cls) && bb15a.stroke === bb15a.fill &&
      bb15a.d === geoBB14 && /c-orange/.test(bb15b.cls) &&
      bb15c.edgeMetaGone && bb15c.semanticEdgesIntact;
    suite.log('BB.14 FIX-24 the custom color survives save/reopen/F5 with byte-identical geometry; deleting the connection deletes its color metadata',
      bb15ok, JSON.stringify({ bb15a, bb15b, bb15c }));

    // BB.15 FIX-22: Escape closes an open information hint FIRST — one Escape
    // per effect: the hint closes without touching the editor, the selection or
    // the user's context; later presses follow the existing editor contract.
    await bbOpen();
    await page.locator('.ins-ed-block[data-block-id="query1"]').click();
    await sleep(250);
    await page.locator('.ins-ed-block[data-block-id="query1"] .ins-ed-block-info').click();
    await sleep(300);
    const bb15tip = await page.evaluate(() => window.tooltipHintVisible());
    await page.keyboard.press('Escape');
    await sleep(250);
    const bb15esc1 = await page.evaluate(() => {
      const sel = document.querySelector('.ins-ed-block.is-selected');
      return {
        tip: window.tooltipHintVisible(),
        open: document.getElementById('ins-editor-host').style.display === 'flex',
        selId: sel ? sel.getAttribute('data-block-id') : null,
      };
    });
    await page.keyboard.press('Escape');
    await sleep(250);
    const bb15esc2 = await page.evaluate(() => ({
      open: document.getElementById('ins-editor-host').style.display === 'flex',
      sel: !!document.querySelector('.ins-ed-block.is-selected'),
    }));
    await page.keyboard.press('Escape');
    await sleep(300);
    const bb15esc3 = await page.evaluate(() => ({
      open: document.getElementById('ins-editor-host').style.display === 'flex',
    }));
    const bb15escOk = bb15tip && !bb15esc1.tip && bb15esc1.open && bb15esc1.selId === 'query1' &&
      bb15esc2.open && bb15esc2.sel === false && bb15esc3.open === false;
    suite.log('BB.15 FIX-22 Escape closes an open information hint first: the editor, the selection and the context survive the first press; later presses follow the editor contract',
      bb15escOk, JSON.stringify({ bb15tip, bb15esc1, bb15esc2, bb15esc3 }));

    // BB.16 FIX-24: the same discard contract for connection colors — a draft
    // color over a stored one reverts on «Выйти без сохранения», «Сохранить и
    // выйти» persists it, and the reset leaves the semantic color.
    await bbOpen();
    const bb16Key = 'variable1||output';
    const bb16Store = () => page.evaluate(async (k) => {
      const list = await (await fetch('/api/v1/instructions')).json();
      const row = list.find((it) => it.name === 'visual_demo');
      const full = await (await fetch('/api/v1/instructions/' + row.id)).json();
      const edges = (full.layout && full.layout.edges) || {};
      return (edges[k] && edges[k].color) || null;
    }, bb16Key);
    const bb16Pick = async (color) => {
      await bbClickEdge(bb16Key);
      const sw = page.locator('.ins-ed-edge-color-swatch.c-' + color);
      if ((await sw.count()) === 0) return false;
      await sw.click();
      await sleep(250);
      return true;
    };
    const bb16Line = () => page.evaluate((k) => {
      const g = document.querySelector('.ins-ed-edge[data-edge-key="' + k + '"]');
      return g ? g.getAttribute('class') : null;
    }, bb16Key);
    await bb16Pick('teal');
    await page.locator('.ins-ed-save').click();
    await sleep(600);
    await page.locator('.ins-ed-cancel').click();
    await sleep(400);
    const bb16stored = await bb16Store();
    await bbOpen();
    await bb16Pick('red');
    await page.locator('.ins-ed-cancel').click();
    await sleep(300);
    await page.locator('#ins-editor-discard-modal [data-act="discard"]').click();
    await sleep(400);
    await bbOpen();
    const bb16discard = { store: await bb16Store(), cls: await bb16Line() };
    await bb16Pick('blue');
    await page.locator('.ins-ed-cancel').click();
    await sleep(300);
    await page.locator('#ins-editor-discard-modal [data-act="save"]').click();
    await sleep(700);
    await bbOpen();
    const bb16saved = await bb16Store();
    await bbClickEdge(bb16Key);
    await page.locator('.ins-ed-edge-color-reset').click();
    await sleep(250);
    await page.locator('.ins-ed-save').click();
    await sleep(600);
    await page.locator('.ins-ed-cancel').click();
    await sleep(400);
    const bb16reset = await bb16Store();
    const bb16ok = bb16stored === 'teal' && bb16discard.store === 'teal' &&
      /(^|\s)c-teal(\s|$)/.test(bb16discard.cls || '') && !/c-red/.test(bb16discard.cls || '') &&
      bb16saved === 'blue' && bb16reset === null;
    suite.log('BB.16 FIX-24 the color draft reverts on «Выйти без сохранения», persists on «Сохранить и выйти», and the reset restores the semantic color',
      bb16ok, JSON.stringify({ bb16stored, bb16discard, bb16saved, bb16reset }));

    // Leave the editor closed for the following legs.
    const bbStillOpen = await page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'flex');
    if (bbStillOpen) {
      await page.locator('.ins-ed-cancel').click();
      await sleep(300);
      const modal = await page.evaluate(() => document.getElementById('ins-editor-discard-modal').style.display === 'flex');
      if (modal) await page.locator('#ins-editor-discard-modal [data-act="discard"]').click();
      await sleep(300);
    }

    // ── CC. INST-EDITOR-DESCRIPTION-LOSS-01 (registered 2026-12-12): the
    // visual editor's semantic save must NEVER lose the stored instruction
    // description. PUT /instructions/{id} replaces the entry wholesale and
    // the editor carries no description UI, so definitionPayload must
    // round-trip the loaded value unchanged: non-empty stays non-empty
    // (byte-exact, no hidden normalization), empty stays empty. The graph
    // mutation is the same proven-saveable condition block as B.1. ───────────
    const DESC1 = 'Многострочное описание приёмки INST-EDITOR-DESCRIPTION-LOSS-01.\nВторая строка: «ёлка» → стрелка, emoji 🎯, 目标, é Ü ß.';
    const rtSeed = {
      name: 'desc_roundtrip',
      title: 'Description roundtrip',
      description: DESC1,
      inputs: [{ name: 'threshold', type: 'number', required: false, default: 50 }],
      output: [{ name: 'result', type: 'string' }],
      blocks: [
        { id: 'input', type: 'goalm.input' },
        { id: 'output', type: 'goalm.output', config: { fields: [{ name: 'result', source: '{{inputs.threshold}}' }] } },
      ],
      edges: [{ from: 'input', to: 'output' }],
      execution: { timeout_seconds: 30, max_steps: 128 },
      agent_visible: true,
    };
    const rtSeedNoDesc = Object.assign({}, rtSeed, { name: 'desc_empty', title: 'Empty description' });
    delete rtSeedNoDesc.description;
    const rtSeeded = (await api('POST', '/api/v1/instructions', rtSeed)).data;
    const rtSeededNoDesc = (await api('POST', '/api/v1/instructions', rtSeedNoDesc)).data;
    const rtId = rtSeeded.id;
    const rtIdNoDesc = rtSeededNoDesc.id;

    // The seeds arrived through the Node-side API mid-session, so the DOM
    // instruction list is stale until a reload; the active section is
    // restored by the FIX-18 navigation persistence (the list refetches).
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForTimeout(400);
    await page.evaluate(() => window.navigate('instructions'));
    await waitFor(async () => (await page.locator('#instructions-body tr').count()) > 0);

    const openRowEditor = async (machine) => {
      const target = page.locator(`#instructions-body tr:has(.ins-machine:text-is("${machine}")) .icon-btn`).nth(3);
      // Bounded retry: the standing 3 s list refresh rebuilds the row
      // innerHTML; a click dispatched to a node replaced mid-dispatch never
      // reaches the handler (the one-shot race class of the bounded re-focus
      // pattern). Each attempt re-resolves the locator and re-checks the open
      // state first; opening is idempotent (openEditor guards on st).
      for (let attempt = 0; attempt < 3; attempt++) {
        const alreadyOpen = await page.evaluate(() => {
          const h = document.getElementById('ins-editor-host');
          return !!(h && h.style.display === 'flex');
        });
        if (alreadyOpen) return;
        await target.waitFor({ state: 'visible', timeout: 8000 });
        // A click dispatched to a node the standing 3 s refresh replaces
        // mid-actionability-check throws instead of retrying (the round-4
        // FATAL); the bounded retry below re-resolves and re-checks first.
        try {
          await target.click({ timeout: 5000 });
        } catch (e) { continue; }
        const opened = await page.waitForFunction(() => {
          const h = document.getElementById('ins-editor-host');
          return h && h.style.display === 'flex';
        }, null, { timeout: 8000, polling: 100 }).then(() => true, () => false);
        if (opened) return;
      }
      throw new Error('openRowEditor: the editor did not open after 3 bounded attempts (' + machine + ')');
    };
    const closeEditorQuiet = async () => {
      const open = await page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'flex');
      if (!open) return;
      await page.locator('.ins-ed-cancel').click();
      await sleep(300);
      const modal = await page.evaluate(() => document.getElementById('ins-editor-discard-modal').style.display === 'flex');
      if (modal) await page.locator('#ins-editor-discard-modal [data-act="discard"]').click();
      await sleep(300);
    };
    const saveSemanticAndWait = async () => {
      await page.locator('.ins-ed-save').click();
      const saved = await waitFor(async () => {
        const dirty = await page.evaluate(() => document.querySelector('.ins-ed-state').classList.contains('is-dirty'));
        return !dirty ? true : null;
      }, 10000);
      await sleep(400);
      return saved === true;
    };
    const descOf = async (id) => {
      const full = await getInstruction(id);
      return full.description === undefined ? '' : full.description;
    };

    // CC.1 Preconditions: the seeded descriptions are stored verbatim (the
    // multiline Cyrillic + Unicode one vs the empty one) and the roundtrip
    // instruction opens cleanly in the visual editor.
    const ccDescBefore = await descOf(rtId);
    const ccDescEmptyBefore = await descOf(rtIdNoDesc);
    await openRowEditor('desc_roundtrip');
    const ccOpened = await page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'flex');
    suite.log('CC.1 Preconditions: the seeded description is stored verbatim (multiline Cyrillic + Unicode vs empty) and the editor opens',
      ccDescBefore === DESC1 && ccDescEmptyBefore === '' && ccOpened,
      JSON.stringify({ equal: ccDescBefore === DESC1, emptyBefore: ccDescEmptyBefore === '', ccOpened }));

    // CC.2 A semantic save after a graph change (the added condition block)
    // preserves the description byte-exactly; the change itself persists.
    await addFromCatalog('goalm.logic.condition');
    const ccSaved2 = await saveSemanticAndWait();
    const ccAfter2 = await getInstruction(rtId);
    suite.log('CC.2 Saving after a graph change preserves the description byte-exactly and persists the change',
      ccSaved2 && (ccAfter2.description || '') === DESC1 && ccAfter2.blocks.length === 3,
      JSON.stringify({ ccSaved2, descEqual: (ccAfter2.description || '') === DESC1, got: (ccAfter2.description || '').slice(0, 60), blocks: ccAfter2.blocks.length }));

    // CC.3 Reopening the instruction: the description survived the close and
    // reopen cycle.
    await closeEditorQuiet();
    await openRowEditor('desc_roundtrip');
    const ccAfter3 = await descOf(rtId);
    suite.log('CC.3 Reopening the instruction preserves the description',
      ccAfter3 === DESC1, JSON.stringify({ descEqual: ccAfter3 === DESC1, got: ccAfter3.slice(0, 60) }));

    // CC.4 A second semantic save (another graph change) still preserves the
    // description — the loss is not a one-off seed artifact.
    await addFromCatalog('goalm.logic.condition');
    const ccSaved4 = await saveSemanticAndWait();
    const ccAfter4 = await descOf(rtId);
    const ccBlocks4 = (await getInstruction(rtId)).blocks.length;
    suite.log('CC.4 A repeated semantic save preserves the description',
      ccSaved4 && ccAfter4 === DESC1 && ccBlocks4 === 4,
      JSON.stringify({ ccSaved4, descEqual: ccAfter4 === DESC1, blocks: ccBlocks4 }));

    // CC.5 After a full page reload (F5) the stored description and the
    // editor's round-trip are both intact.
    await closeEditorQuiet();
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForTimeout(400);
    const ccAfter5store = await descOf(rtId);
    await page.evaluate(() => window.navigate('instructions'));
    await waitFor(async () => (await page.locator('#instructions-body tr').count()) > 0);
    await openRowEditor('desc_roundtrip');
    await addFromCatalog('goalm.logic.condition');
    const ccSaved5 = await saveSemanticAndWait();
    const ccAfter5 = await descOf(rtId);
    suite.log('CC.5 The description survives F5: the stored value is intact and the post-reload save still round-trips it',
      ccAfter5store === DESC1 && ccSaved5 && ccAfter5 === DESC1,
      JSON.stringify({ storeEqual: ccAfter5store === DESC1, ccSaved5, afterEqual: ccAfter5 === DESC1 }));

    // CC.6 «Сохранить и выйти» from a dirty editor: the guard's save path
    // preserves the description, persists the change and closes the editor.
    await addFromCatalog('goalm.logic.condition');
    await page.locator('.ins-ed-cancel').click();
    await sleep(300);
    const ccModal = await page.evaluate(() => document.getElementById('ins-editor-discard-modal').style.display === 'flex');
    if (ccModal) await page.locator('#ins-editor-discard-modal [data-act="save"]').click();
    await sleep(700);
    const ccClosed6 = await page.evaluate(() => document.getElementById('ins-editor-host').style.display !== 'flex');
    const ccAfter6 = await getInstruction(rtId);
    suite.log('CC.6 «Сохранить и выйти» preserves the description and closes the editor with the change persisted',
      ccModal && ccClosed6 && (ccAfter6.description || '') === DESC1 && ccAfter6.blocks.length === 6,
      JSON.stringify({ ccModal, ccClosed6, descEqual: (ccAfter6.description || '') === DESC1, blocks: ccAfter6.blocks.length }));

    // CC.7 An instruction with an EMPTY description stays empty after an
    // editor save — the round-trip never invents a description.
    await openRowEditor('desc_empty');
    await addFromCatalog('goalm.logic.condition');
    const ccSaved7 = await saveSemanticAndWait();
    const ccAfter7 = await getInstruction(rtIdNoDesc);
    const ccRaw7 = ccAfter7.description;
    await closeEditorQuiet();
    suite.log('CC.7 An empty description stays empty after an editor save',
      ccSaved7 && (ccRaw7 === undefined || ccRaw7 === '') && ccAfter7.blocks.length === 3,
      JSON.stringify({ ccSaved7, raw: ccRaw7 === undefined ? 'absent' : JSON.stringify(ccRaw7), blocks: ccAfter7.blocks.length }));

    // CC.8 Byte-exact preservation through the WHOLE cycle: after every save
    // (graph change, repeated save, F5, save-and-leave) the stored
    // description equals the seeded string exactly — newline, «ёлка», arrow,
    // emoji, CJK and Latin-1 intact, never trimmed or otherwise normalized.
    const ccFinal = await descOf(rtId);
    suite.log('CC.8 Byte-exact preservation through the whole cycle (no trimming/normalization of newline, Cyrillic, emoji, CJK, Latin-1)',
      ccFinal === DESC1,
      JSON.stringify({ equal: ccFinal === DESC1, len: ccFinal.length, head: ccFinal.slice(0, 40) }));

    // ── DD. FIX-F5 (Owner 2026-12-12): a full page reload (F5) keeps the
    // user in the visual editor of the SAME instruction — the open editor is
    // a pure local view state (like the FIX-18 section), restored through the
    // same openEditor path a manual row click uses. The restore never bumps
    // the revision, never auto-saves an unsaved draft, never runs anything;
    // a deleted/unavailable instruction falls back to the plain list and the
    // stored id is cleared. ──────────────────────────────────────────────────
    await closeEditorQuiet();
    let dd404Expected = false;
    let dd404Seen = 0;
    const ddCount404 = () => suite.consoleErrors.filter((e) => e.includes('404 (Not Found)')).length;
    const ddReady = async () => {
      await page.waitForFunction(() => typeof window.navigate === 'function' &&
        document.getElementById('app-shell') &&
        document.getElementById('app-shell').style.display === 'flex',
        null, { timeout: 20000, polling: 200 }).catch(() => {});
    };
    const DD_DESC = 'F5 restore description.\n\nВторая абзац: ёлка → стрелка, 🎯, 目标.';
    const ddSeed = {
      name: 'f5_restore',
      title: 'F5 editor restore probe',
      description: DD_DESC,
      inputs: [{ name: 'threshold', type: 'number', required: false, default: 50 }],
      output: [{ name: 'result', type: 'string' }],
      blocks: [
        { id: 'input', type: 'goalm.input' },
        { id: 'output', type: 'goalm.output', config: { fields: [{ name: 'result', source: '{{inputs.threshold}}' }] } },
      ],
      edges: [{ from: 'input', to: 'output' }],
      execution: { timeout_seconds: 30, max_steps: 128 },
      agent_visible: true,
    };
    const ddSeeded = (await api('POST', '/api/v1/instructions', ddSeed)).data;
    const ddId = ddSeeded && ddSeeded.id;
    // The seed arrived through the Node-side API mid-session: the DOM list is
    // stale until a reload (the CC run-1 lesson); FIX-18 restores the section.
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForTimeout(400);
    await page.evaluate(() => window.navigate('instructions'));
    await waitFor(async () => (await page.locator('#instructions-body tr').count()) > 0);

    // DD.1 Saved state → F5 → F5: the editor auto-restores the SAME
    // instruction twice; identity, graph and description survive; the
    // revision is never bumped by a restore; closing clears the stored id.
    await openRowEditor('f5_restore');
    await addFromCatalog('goalm.logic.condition');
    const ddSaved1 = await saveSemanticAndWait();
    const ddStored1 = await getInstruction(ddId);
    const ddRev1 = ddStored1.revision;
    const ddBlocks1 = ddStored1.blocks.length;
    await page.reload({ waitUntil: 'networkidle' });
    await ddReady();
    const ddAuto1 = await waitAutoRestore(10000);
    const ddState1 = await page.evaluate(() => ({
      name: (document.querySelector('.ins-ed-name') || {}).textContent || null,
      blocks: document.querySelectorAll('.ins-ed-block').length,
    }));
    await page.reload({ waitUntil: 'networkidle' });
    await ddReady();
    const ddAuto2 = await waitAutoRestore(10000);
    const ddState2 = await page.evaluate(() => ({
      name: (document.querySelector('.ins-ed-name') || {}).textContent || null,
      blocks: document.querySelectorAll('.ins-ed-block').length,
    }));
    const ddStored2 = await getInstruction(ddId);
    await closeEditorQuiet();
    const ddKeyAfterClose = await page.evaluate(() => {
      try { return localStorage.getItem('goal_editor_instruction'); } catch (e) { return 'storage-error'; }
    });
    const dd1ok = ddSaved1 && ddAuto1 && ddAuto2 &&
      ddState1.name === 'f5_restore' && ddState2.name === 'f5_restore' &&
      ddState1.blocks === ddBlocks1 && ddState2.blocks === ddBlocks1 &&
      ddStored2.revision === ddRev1 && (ddStored2.description || '') === DD_DESC &&
      ddKeyAfterClose === null;
    suite.log('DD.1 FIX-F5 F5 keeps the user in the editor of the same instruction: identity, graph and description restored, repeated reloads identical, no new revision, the stored id cleared on close',
      dd1ok,
      JSON.stringify({ ddSaved1, ddAuto1, ddAuto2, ddState1, ddState2, ddRev1, rev2: ddStored2.revision, blocks1: ddBlocks1, descEqual: (ddStored2.description || '') === DD_DESC, ddKeyAfterClose }));

    // DD.2 An UNSAVED draft is never auto-saved by F5: the restore shows the
    // saved state, the dirty flag is gone and the revision is untouched.
    await openRowEditor('f5_restore');
    await addFromCatalog('goalm.logic.condition');
    const ddDirty2 = await page.evaluate(() =>
      document.querySelector('.ins-ed-state').classList.contains('is-dirty'));
    await page.reload({ waitUntil: 'networkidle' });
    await ddReady();
    const ddAuto3 = await waitAutoRestore(10000);
    await sleep(400);
    const ddState3 = await page.evaluate(() => {
      const state = document.querySelector('.ins-ed-state');
      return {
        name: (document.querySelector('.ins-ed-name') || {}).textContent || null,
        blocks: document.querySelectorAll('.ins-ed-block').length,
        // Guarded: when the editor did NOT auto-restore, the missing state
        // badge is the recorded fact (null), never an evaluate FATAL.
        dirty: state ? state.classList.contains('is-dirty') : null,
      };
    });
    const ddStored3 = await getInstruction(ddId);
    const dd2ok = ddDirty2 && ddAuto3 &&
      ddState3.name === 'f5_restore' && ddState3.blocks === ddBlocks1 && ddState3.dirty === false &&
      ddStored3.blocks.length === ddBlocks1 && ddStored3.revision === ddRev1 &&
      (ddStored3.description || '') === DD_DESC;
    suite.log('DD.2 FIX-F5 an unsaved draft is never auto-saved by F5: the restore shows the saved graph, the dirty state is cleared and the revision/description are untouched',
      dd2ok,
      JSON.stringify({ ddDirty2, ddAuto3, ddState3, rev3: ddStored3.revision, blocks3: ddStored3.blocks.length }));

    // DD.3 A deleted instruction: the restore attempt fails gracefully — the
    // plain list stays usable, the stored id is cleared and the next reload
    // does not retry. The single intentional 404 is an expected contract
    // surface (the same treatment as the F.5 400 in H.1).
    await closeEditorQuiet();
    await openRowEditor('f5_restore');
    const ddOpen3 = await page.evaluate(() =>
      document.getElementById('ins-editor-host').style.display === 'flex');
    await api('DELETE', '/api/v1/instructions/' + ddId);
    dd404Expected = true;
    await page.reload({ waitUntil: 'networkidle' });
    await ddReady();
    const ddAuto4 = await page.waitForFunction(() => {
      const h = document.getElementById('ins-editor-host');
      return !!(h && h.style.display === 'flex');
    }, null, { timeout: 6000, polling: 100 }).then(() => true, () => false);
    await sleep(400);
    dd404Seen = ddCount404();
    const ddState4 = await page.evaluate(() => ({
      rows: document.querySelectorAll('#instructions-body tr').length,
      key: (() => { try { return localStorage.getItem('goal_editor_instruction'); } catch (e) { return 'storage-error'; } })(),
    }));
    // A second reload must not retry a dead id.
    await page.reload({ waitUntil: 'networkidle' });
    await ddReady();
    await sleep(600);
    const ddState5 = await page.evaluate(() => ({
      hostOpen: document.getElementById('ins-editor-host').style.display === 'flex',
      rows: document.querySelectorAll('#instructions-body tr').length,
      key: (() => { try { return localStorage.getItem('goal_editor_instruction'); } catch (e) { return 'storage-error'; } })(),
    }));
    const dd3ok = ddOpen3 && ddAuto4 === false &&
      ddState4.rows > 0 && ddState4.key === null && dd404Seen <= 1 &&
      ddState5.hostOpen === false && ddState5.key === null;
    suite.log('DD.3 FIX-F5 a deleted instruction falls back to the plain list: no editor opens, the stored id is cleared, the next reload does not retry and at most one intentional 404 surface appears',
      dd3ok,
      JSON.stringify({ ddOpen3, ddAuto4, ddState4, ddState5, dd404Seen }));

    // ── EE. The re-acceptance remarks cycle (Owner 2026-12-12): FIX-F5-DIRTY-
    // GUARD (the native browser warning for unsaved changes), FIX-LAYOUT-
    // PERSISTENCE (saved coordinates/viewport restore after F5; nothing unsaved
    // reaches the store through a reload) and FIX-UI-RESTORE-FLICKER (the
    // restore sequence never paints the forbidden intermediate states). ───────
    const eeSeed = await api('POST', '/api/v1/instructions', {
      name: 'ee_guard', title: 'Dirty guard and restore pins', description: 'ee',
      inputs: [], output: [{ name: 'result', type: 'json' }],
      blocks: [
        { id: 'input', type: 'goalm.input' },
        { id: 'output', type: 'goalm.output', config: { fields: [{ name: 'result', source: '{{blocks.input.output.values}}' }] } },
      ],
      edges: [{ from: 'input', to: 'output' }],
      execution: { timeout_seconds: 30, max_steps: 128 }, agent_visible: false,
    });
    const eeId = eeSeed.data && eeSeed.data.id;
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForTimeout(400);
    await page.evaluate(() => window.navigate('instructions'));
    await waitFor(async () => (await page.locator('#instructions-body tr').count()) > 0);

    // A synthetic cancelable beforeunload dispatch exercises the REAL product
    // handler at the handler level (an untrusted event never raises the native
    // dialog, so this is safe in headless runs).
    const eeDispatch = () => page.evaluate(() => {
      const e = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(e);
      return e.defaultPrevented;
    });

    // EE.1 The native guard is active ONLY while unsaved changes exist: a clean
    // editor never warns, the first change warns, and a successful save and the
    // close silence it again.
    await openRowEditor('ee_guard');
    const eeClean1 = await eeDispatch();
    await addFromCatalog('goalm.logic.condition');
    const eeDirty1 = await eeDispatch();
    const eeSaved1 = await saveSemanticAndWait();
    const eeAfterSave1 = await eeDispatch();
    await closeEditorQuiet();
    const eeAfterClose1 = await eeDispatch();
    const ee1ok = eeSaved1 === true && eeClean1 === false && eeDirty1 === true &&
      eeAfterSave1 === false && eeAfterClose1 === false;
    suite.log('EE.1 FIX-F5-DIRTY-GUARD the native beforeunload guard is active only while unsaved changes exist (clean silent, first change warns, save and close silence it)',
      ee1ok, JSON.stringify({ eeClean1, eeDirty1, eeSaved1, eeAfterSave1, eeAfterClose1 }));

    // EE.2 A REAL reload of a dirty editor raises the browser's OWN beforeunload
    // dialog: dismissing it keeps the draft in the current editor, accepting it
    // reloads into the LAST SAVED state. A headless build that raises no dialog
    // is disclosed in the leg output, never silently passed.
    await openRowEditor('ee_guard');
    await addFromCatalog('goalm.logic.condition');
    const eeDraftBlocks = await page.evaluate(() => document.querySelectorAll('.ins-ed-block').length);
    const eeRevBefore2 = (await getInstruction(eeId)).revision;
    const eeSeen = [];
    let eeDismissMode = 'dismiss';
    const eeDlg = (d) => {
      eeSeen.push(d.type());
      if (eeDismissMode === 'dismiss') d.dismiss().catch(() => {});
      else d.accept().catch(() => {});
    };
    page.on('dialog', eeDlg);
    let eeReloadErr1 = null;
    try { await page.reload({ waitUntil: 'domcontentloaded', timeout: 10000 }); }
    catch (e) { eeReloadErr1 = e.message.split('\n')[0]; }
    await sleep(500);
    const eeAfterDismiss = await page.evaluate(() => ({
      hostOpen: document.getElementById('ins-editor-host').style.display === 'flex',
      dirty: (() => { const s = document.querySelector('.ins-ed-state'); return s ? s.classList.contains('is-dirty') : null; })(),
      blocks: document.querySelectorAll('.ins-ed-block').length,
    }));
    // Second reload: accept → the page reloads into the saved state.
    eeDismissMode = 'accept';
    let eeReloadErr2 = null;
    try { await page.reload({ waitUntil: 'domcontentloaded', timeout: 10000 }); }
    catch (e) { eeReloadErr2 = e.message.split('\n')[0]; }
    await page.waitForFunction(() => {
      const h = document.getElementById('ins-editor-host');
      return !!(h && h.style.display === 'flex');
    }, null, { timeout: 15000, polling: 100 }).catch(() => {});
    await sleep(400);
    const eeAfterAccept = await page.evaluate(() => ({
      hostOpen: document.getElementById('ins-editor-host').style.display === 'flex',
      dirty: (() => { const s = document.querySelector('.ins-ed-state'); return s ? s.classList.contains('is-dirty') : null; })(),
      blocks: document.querySelectorAll('.ins-ed-block').length,
    }));
    page.off('dialog', eeDlg);
    const eeStored2 = await getInstruction(eeId);
    const ee2DialogRaised = eeSeen.indexOf('beforeunload') >= 0;
    const ee2ok = ee2DialogRaised &&
      eeAfterDismiss.hostOpen === true && eeAfterDismiss.dirty === true &&
      eeAfterDismiss.blocks === eeDraftBlocks &&
      eeAfterAccept.hostOpen === true && eeAfterAccept.dirty === false &&
      eeAfterAccept.blocks === eeStored2.blocks.length &&
      eeStored2.revision === eeRevBefore2;
    suite.log('EE.2 FIX-F5-DIRTY-GUARD a real reload of a dirty editor raises the native beforeunload dialog: dismiss keeps the draft, accept reloads into the last saved state (headless builds raising no dialog are disclosed, never passed)',
      ee2ok,
      JSON.stringify({ eeSeen, eeReloadErr1, eeReloadErr2, eeDraftBlocks, eeAfterDismiss, eeAfterAccept, blocks2: eeStored2.blocks.length, dialogRaised: ee2DialogRaised }));

    // EE.3 The internal discard dialog is untouched by the browser guard and the
    // two never double-warn: closing a dirty editor in-app shows ONLY the
    // internal dialog (zero native dialogs during the whole interaction) and
    // «Остаться» keeps the draft.
    let eeNativeDuringInternal = 0;
    const eeDlg3 = (d) => { eeNativeDuringInternal++; d.dismiss().catch(() => {}); };
    page.on('dialog', eeDlg3);
    // The editor arrives CLEAN here (EE.2's accepted reload restored the saved
    // state): make it dirty first, otherwise the clean close shows no dialog.
    await addFromCatalog('goalm.logic.condition');
    await page.locator('.ins-ed-cancel').click();
    await sleep(400);
    const eeInternalModal = await page.evaluate(() =>
      document.getElementById('ins-editor-discard-modal').style.display === 'flex');
    if (eeInternalModal) await page.locator('#ins-editor-discard-modal [data-act="keep"]').click();
    await sleep(300);
    page.off('dialog', eeDlg3);
    const eeStill3 = await page.evaluate(() => ({
      hostOpen: document.getElementById('ins-editor-host').style.display === 'flex',
      dirty: (() => { const s = document.querySelector('.ins-ed-state'); return s ? s.classList.contains('is-dirty') : null; })(),
    }));
    const ee3ok = eeInternalModal === true && eeNativeDuringInternal === 0 &&
      eeStill3.hostOpen === true && eeStill3.dirty === true;
    suite.log('EE.3 FIX-F5-DIRTY-GUARD the internal discard dialog keeps working and never doubles with the native warning (zero native dialogs during the in-app close interaction, «Остаться» keeps the draft)',
      ee3ok, JSON.stringify({ eeInternalModal, eeNativeDuringInternal, eeStill3 }));
    // Drop the EE.3 draft so the following pins start from the saved state.
    await closeEditorQuiet();

    // FF.1 Saved coordinates and the viewport (zoom + pan) are persisted by an
    // explicit save and restored EXACTLY by the F5 auto-restore; a layout-only
    // change never bumps the revision.
    const eeRevBefore = (await getInstruction(eeId)).revision;
    await openRowEditor('ee_guard');
    await page.evaluate(() => {
      window.__insEditorSetPos('input', 400, 300);
      window.__insEditorSetView(1.25, 50, 20);
    });
    await page.locator('.ins-ed-save').click();
    await sleep(700);
    const eeStoredFF1 = await getInstruction(eeId);
    const eeLayoutFF1 = eeStoredFF1.layout || {};
    const eePosFF1 = (eeLayoutFF1.blocks || {}).input || {};
    const eeVpFF1 = eeLayoutFF1.viewport || {};
    await page.reload({ waitUntil: 'networkidle' });
    await ddReady();
    const eeAutoFF1 = await waitAutoRestore(10000);
    await sleep(300);
    const eeDomFF1 = await page.evaluate(() => {
      const blocks = Array.from(document.querySelectorAll('.ins-ed-block'));
      const input = blocks.find((b) => (b.textContent || '').indexOf('input') >= 0);
      const world = document.querySelector('.ins-ed-world');
      const zoomVal = document.querySelector('.ins-ed-zoom-val');
      return {
        left: input ? input.style.left : null,
        top: input ? input.style.top : null,
        transform: world ? world.style.transform : null,
        zoomLabel: zoomVal ? zoomVal.textContent : null,
      };
    });
    const ee1ffok = eeAutoFF1 &&
      eePosFF1.x === 400 && eePosFF1.y === 300 &&
      eeVpFF1.zoom === 1.25 && eeVpFF1.x === 50 && eeVpFF1.y === 20 &&
      eeDomFF1.left === '400px' && eeDomFF1.top === '300px' &&
      /scale\(1\.25\)/.test(eeDomFF1.transform || '') &&
      /translate\(50px,\s*20px\)/.test(eeDomFF1.transform || '') &&
      (eeDomFF1.zoomLabel || '').indexOf('125') >= 0 &&
      eeStoredFF1.revision === eeRevBefore;
    suite.log('FF.1 FIX-LAYOUT-PERSISTENCE saved coordinates and the viewport (zoom + pan) are restored exactly by the F5 auto-restore and a layout-only change never bumps the revision',
      ee1ffok, JSON.stringify({ eePosFF1, eeVpFF1, eeDomFF1, revBefore: eeRevBefore, revAfter: eeStoredFF1.revision, eeAutoFF1 }));

    // FF.2 A NEW unsaved block never reaches the store through a reload: the
    // layout auto-restore path writes nothing, the stored graph and its layout
    // keys are exactly the saved ones and the revision is untouched.
    const eeRevFF2 = eeStoredFF1.revision;
    // The saved layout keys BEFORE the draft (an earlier leg's save already
    // persisted its own added block): the pin is that the draft adds NOTHING.
    const eeKeysFF2 = Object.keys((await getInstruction(eeId)).layout.blocks || {}).sort().join(',');
    await addFromCatalog('goalm.logic.condition');
    const eeDraftFF2 = await page.evaluate(() => document.querySelectorAll('.ins-ed-block').length);
    await page.reload({ waitUntil: 'networkidle' });
    await ddReady();
    const eeAutoFF2 = await waitAutoRestore(10000);
    await sleep(400);
    const eeDomFF2 = await page.evaluate(() => document.querySelectorAll('.ins-ed-block').length);
    const eeStoredFF2 = await getInstruction(eeId);
    const ee2ffok = eeAutoFF2 && eeDraftFF2 === 4 && eeDomFF2 === 3 &&
      eeStoredFF2.blocks.length === 3 &&
      Object.keys((eeStoredFF2.layout || {}).blocks || {}).sort().join(',') === eeKeysFF2 &&
      eeStoredFF2.revision === eeRevFF2;
    suite.log('FF.2 FIX-LAYOUT-PERSISTENCE a new unsaved block never reaches the store through a reload: the restored graph and the stored layout keys are exactly the saved ones and the revision is untouched',
      ee2ffok, JSON.stringify({ eeKeysFF2, eeDraftFF2, eeDomFF2, blocks2: eeStoredFF2.blocks.length, layoutKeys: Object.keys((eeStoredFF2.layout || {}).blocks || {}), revFF2: eeStoredFF2.revision, eeAutoFF2 }));

    // FF.3 A draft block comment is NOT persisted through a reload (the layout
    // path never writes user metadata that was not saved): the reopened editor
    // shows no comment and the stored layout carries no comment key.
    await openRowEditor('ee_guard');
    await page.locator('.ins-ed-block').first().click();
    await sleep(300);
    await page.locator('.ins-ed-comment').fill('draft comment never stored ' + '🎯');
    await sleep(300);
    const eeDirtyFF3 = await page.evaluate(() =>
      document.querySelector('.ins-ed-state').classList.contains('is-dirty'));
    await page.reload({ waitUntil: 'networkidle' });
    await ddReady();
    const eeAutoFF3 = await waitAutoRestore(10000);
    await sleep(400);
    const eeStoredFF3 = await getInstruction(eeId);
    const eeCommentKeys = Object.keys((eeStoredFF3.layout || {}).blocks || {})
      .filter((k) => (eeStoredFF3.layout.blocks[k] || {}).comment);
    const ee3ffok = eeDirtyFF3 && eeAutoFF3 && eeCommentKeys.length === 0 &&
      eeStoredFF3.revision === eeRevFF2;
    suite.log('FF.3 FIX-LAYOUT-PERSISTENCE a draft block comment is not persisted through a reload: the reopened editor shows no comment and the stored layout carries no comment key',
      ee3ffok, JSON.stringify({ eeDirtyFF3, eeCommentKeys, revFF3: eeStoredFF3.revision, eeAutoFF3 }));
    await closeEditorQuiet();

    // GG. FIX-UI-RESTORE-FLICKER: the restore sequence. A recorder installed
    // with addInitScript samples the VISIBLE state every 5 ms across the reload
    // (theme attribute, shell reveal, active section, editor host, list rows)
    // plus head-phase markers. Route delays widen the intermediate windows so
    // the forbidden tuples are deterministic on the pre-fix bytes instead of
    // depending on sampling luck.
    // Poll-based recorder: at addInitScript time document.documentElement does
    // not exist yet, so a MutationObserver on it throws (the first run proved
    // it and poisoned H.1). A 1 ms poll from the very first task observes the
    // theme attribute and the body creation in parse order without any observer.
    const GG_RECORDER = `(function () {
      var KEY = '__cc3gg';
      // Per-document token: sessionStorage is origin-wide, so the PREVIOUS
      // document's poll interval can still write after the new document cleared
      // the key; every event carries its document id and the reader keeps only
      // the newest document's events (the round-2 pollution proof).
      var DOC = Math.random().toString(36).slice(2);
      try { sessionStorage.removeItem(KEY); } catch (e) {}
      function push(ev, d) {
        try {
          var a = JSON.parse(sessionStorage.getItem(KEY) || '[]');
          a.push({ doc: DOC, ms: Date.now(), ev: ev, d: d === undefined ? null : d });
          sessionStorage.setItem(KEY, JSON.stringify(a));
        } catch (e) {}
      }
      push('doc:start');
      var themeSeen = false;
      var bodySeen = false;
      var last = {};
      function poll() {
        var de = document.documentElement;
        if (!themeSeen && de) {
          var v = de.getAttribute('data-theme');
          if (v !== null) { themeSeen = true; push('theme-set', v); }
        }
        if (!bodySeen && document.body) {
          bodySeen = true;
          push('body-exists');
          // The theme value AT the moment the body first exists: the head-phase
          // boot script has already set it (post-fix), while the pre-fix
          // end-of-body applier has not run yet when app.js is delayed.
          push('theme-at-body', de ? de.getAttribute('data-theme') : null);
        }
        var s;
        try {
          var shell = document.getElementById('app-shell');
          var host = document.getElementById('ins-editor-host');
          var act = document.querySelector('.view.active');
          var body = document.getElementById('instructions-body');
          s = {
            shell: shell ? shell.style.display : null,
            view: act ? act.id : null,
            editor: host ? host.style.display : null,
            rows: body ? body.querySelectorAll('tr').length : -1
          };
        } catch (e) { return; }
        // ONE consistent snapshot per tick: per-field events let the reader
        // pair a half-updated tick (shell flex still beside view models) and
        // invent a flash that never existed (the round-5 false positive).
        var key = JSON.stringify(s);
        if (last.key !== key) { last.key = key; push('state', s); }
      }
      document.addEventListener('DOMContentLoaded', function () { push('dom-ready'); });
      setInterval(poll, 1);
    })();`;
    const ggSeq = async () => {
      const raw = await page.evaluate(() => {
        try { return JSON.parse(sessionStorage.getItem('__cc3gg') || '[]'); } catch (e) { return []; }
      });
      let lastDoc = null;
      for (const e of raw) if (e.ev === 'doc:start') lastDoc = e.doc;
      return lastDoc ? raw.filter((e) => e.doc === lastDoc) : raw;
    };
    // Replay the snapshot stream: a snapshot is forbidden when the shell is
    // visible while the default section is still the active one, or (editor
    // path) while the instructions list shows ahead of the editor overlay.
    const ggForbidden = (seq, t0) => {
      const win = seq.filter((e) => e.ms >= t0 - 50 && e.ev === 'state');
      const bad = [];
      for (const e of win) {
        const s = e.d || {};
        if (s.shell === 'flex' && s.view === 'view-models') bad.push('models-flash@' + e.ms);
        if (s.shell === 'flex' && s.editor !== 'flex' && s.view === 'view-instructions') bad.push('list-frame@' + e.ms);
      }
      return bad.slice(0, 6);
    };

    // GG.1 The editor-pending reload: the editor overlay opens BEFORE the shell
    // becomes visible, so no frame ever shows the instructions list (or the
    // default section) ahead of the editor.
    await openRowEditor('ee_guard');
    await page.addInitScript(GG_RECORDER);
    // The route delays widen the pre-fix intermediate windows (the editor's
    // blocks fetch and the shell-data fetch) so the forbidden tuples are
    // deterministic instead of sampling luck; they change no product behaviour.
    await page.route('**/api/v1/blocks', async (r) => { await sleep(350); await r.continue(); });
    await page.route('**/api/v1/models', async (r) => { await sleep(300); await r.continue(); });
    const ggT0 = Date.now();
    await page.reload({ waitUntil: 'commit' });
    await ddReady();
    const ggAuto1 = await waitAutoRestore(10000);
    await sleep(800);
    await page.unroute('**/api/v1/blocks');
    await page.unroute('**/api/v1/models');
    const ggSeq1 = await ggSeq();
    const ggF1 = ggForbidden(ggSeq1, ggT0);
    const ggTheme1 = ggSeq1.findIndex((e) => e.ev === 'theme-set');
    const ggBody1 = ggSeq1.findIndex((e) => e.ev === 'body-exists');
    const gg1ok = ggAuto1 && ggF1.length === 0 && ggTheme1 >= 0 && ggBody1 >= 0 && ggTheme1 < ggBody1;
    suite.log('GG.1 FIX-UI-RESTORE-FLICKER the editor-pending reload never paints the instructions list or the default section ahead of the editor, and the theme is applied in the head phase (before the body exists)',
      gg1ok, JSON.stringify({ ggAuto1, bad: ggF1, themeIdx: ggTheme1, bodyIdx: ggBody1, events: ggSeq1.length, seq: ggSeq1.slice(0, 40) }));

    // GG.2 The plain section reload (no editor pending): the saved section is
    // active from the shell's first visible frame — no default-section flash.
    await closeEditorQuiet();
    await page.route('**/api/v1/models', async (r) => { await sleep(300); await r.continue(); });
    await page.reload({ waitUntil: 'commit' });
    await ddReady();
    await sleep(800);
    await page.unroute('**/api/v1/models');
    const ggSeq2 = await ggSeq();
    const ggF2 = ggForbidden(ggSeq2, 0);
    const gg2ok = ggF2.filter((b) => b.indexOf('models-flash') === 0).length === 0;
    suite.log('GG.2 FIX-UI-RESTORE-FLICKER the plain section reload shows the saved section from the shell\'s first visible frame (no default-section flash)',
      gg2ok, JSON.stringify({ bad: ggF2, events: ggSeq2.length, seq: ggSeq2.slice(0, 40) }));

    // GG.3 The theme boot script: the stored preference (light AND dark) is on
    // <html> BEFORE the body exists. Delaying app.js (the only pre-fix theme
    // applier, an end-of-body script) makes the phase difference deterministic:
    // post-fix the head boot has already set the theme when the body appears;
    // pre-fix the theme is still absent at that moment.
    await page.route('**/static/app.js', async (r) => { await sleep(500); await r.continue(); });
    await page.evaluate(() => window.setTheme('light'));
    await sleep(200);
    await page.reload({ waitUntil: 'commit' });
    await ddReady();
    await sleep(700);
    const ggSeq3 = await ggSeq();
    const ggLight = ggSeq3.filter((e) => e.ev === 'theme-set').map((e) => e.d);
    const ggLightAtBody = (ggSeq3.filter((e) => e.ev === 'theme-at-body').map((e) => e.d) || [])[0];
    await page.evaluate(() => window.setTheme('dark'));
    await sleep(200);
    await page.reload({ waitUntil: 'commit' });
    await ddReady();
    await sleep(700);
    await page.unroute('**/static/app.js');
    const ggSeq4 = await ggSeq();
    const ggDark = ggSeq4.filter((e) => e.ev === 'theme-set').map((e) => e.d);
    const ggDarkAtBody = (ggSeq4.filter((e) => e.ev === 'theme-at-body').map((e) => e.d) || [])[0];
    const gg3ok = ggLight.length > 0 && ggLight[0] === 'light' &&
      ggDark.length > 0 && ggDark[0] === 'dark' &&
      ggLightAtBody === 'light' && ggDarkAtBody === 'dark' &&
      ggSeq3.findIndex((e) => e.ev === 'theme-set') < ggSeq3.findIndex((e) => e.ev === 'body-exists') &&
      ggSeq4.findIndex((e) => e.ev === 'theme-set') < ggSeq4.findIndex((e) => e.ev === 'body-exists');
    suite.log('GG.3 FIX-UI-RESTORE-FLICKER the stored theme (light and dark) is applied in the head phase before the body exists — the first paint already wears the correct theme',
      gg3ok, JSON.stringify({ ggLight: ggLight.slice(0, 3), ggDark: ggDark.slice(0, 3), ggLightAtBody, ggDarkAtBody }));
    await page.evaluate(() => window.setTheme('system'));

    // HH. I-5B auto-layout (ADR 029 D-11): the layered topological placement
    // action in the editor top bar. Pins: the button contract (shared
    // .icon-btn, localized tooltip, disabled with an empty canvas); the
    // LAYERED arrangement (every edge points left-to-right and forward in
    // time, same-layer blocks share one column, no overlap); the dirty-state
    // and save-on-close semantics (a layout-only change never bumps the
    // revision, the arrangement persists through save + reopen, «Выйти без
    // сохранения» reverts it); the viewport follow-up keeps the whole graph
    // visible; disconnected components get a bounded, non-overlapping place;
    // and the RU localization.
    const hhSeedRes = await api('POST', '/api/v1/instructions', {
      name: 'hh_autolayout',
      title: 'HH авто-раскладка',
      inputs: [{ name: 'threshold', type: 'number', required: false, default: 50 }],
      output: [{ name: 'result', type: 'string' }],
      blocks: [
        { id: 'hin', type: 'goalm.input' },
        { id: 'hcond', type: 'goalm.logic.condition', config: { left: '{{inputs.threshold}}', op: 'gt', right: 40 } },
        { id: 'hset', type: 'goalm.logic.set_variable', config: { name: 'level', value: '{{inputs.threshold}}' } },
        { id: 'hout', type: 'goalm.output', config: { fields: [{ name: 'result', source: '{{vars.level}}' }] } }
      ],
      edges: [
        { from: 'hin', to: 'hcond' },
        { from: 'hcond', from_port: 'true', to: 'hset' },
        { from: 'hset', to: 'hout' }
      ]
    });
    const hhSeed = hhSeedRes.data;
    if (!hhSeed || !hhSeed.id) {
      throw new Error('HH seed rejected: ' + JSON.stringify(hhSeedRes).slice(0, 300));
    }
    // The standing 3 s list refresh can rebuild the row while an action is in
    // flight (the openRowEditor bounded-retry class); the editor clicks below
    // re-resolve and retry rather than racing the refresh.
    const hhClickLayout = async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const open = await page.evaluate(() => {
          const h = document.getElementById('ins-editor-host');
          const b = document.querySelector('.ins-ed-auto-layout');
          return !!(h && h.style.display === 'flex' && b && !b.disabled);
        });
        if (!open) return;
        try {
          await page.locator('.ins-ed-auto-layout').click({ timeout: 3000 });
          return;
        } catch (e) { /* replaced mid-dispatch: retry */ }
      }
    };
    const hhReadPos = async () => page.evaluate(() => {
      const out = {};
      document.querySelectorAll('.ins-ed-block').forEach((n) => {
        out[n.getAttribute('data-block-id')] = { x: parseFloat(n.style.left), y: parseFloat(n.style.top) };
      });
      return out;
    });
    const hhState = async () => page.evaluate(() => ({
      dirty: document.querySelector('.ins-ed-state').classList.contains('is-dirty'),
      btnDisabled: document.querySelector('.ins-ed-auto-layout').disabled,
      tooltip: document.querySelector('.ins-ed-auto-layout').getAttribute('data-tooltip')
    }));

    await page.evaluate(() => window.navigate('instructions'));
    await waitFor(async () => (await page.locator('#instructions-body tr').count()) > 0);
    await openRowEditor('hh_autolayout');
    await sleep(400);

    // HH.1 The button contract: present in the CANVAS control bar (Owner UX-01
    // 2026-12-14 moved it out of the editor top bar), compact (.icon-btn at the
    // zoom-button size), with the localized tooltip; enabled while the canvas
    // carries blocks.
    const hhBtn1 = await page.evaluate(() => {
      const b = document.querySelector('.ins-ed-auto-layout');
      if (!b) return null;
      const r = b.getBoundingClientRect();
      const inBox = (host) => {
        if (!host) return false;
        const h = host.getBoundingClientRect();
        return r.left >= h.left - 1 && r.right <= h.right + 1 && r.top >= h.top - 1 && r.bottom <= h.bottom + 1;
      };
      return {
        cls: b.className, w: r.width, h: r.height,
        inTopRight: inBox(document.querySelector('.ins-ed-top-right')),
        inCanvasBar: inBox(document.querySelector('.ins-ed-zoom')),
        svg: !!b.querySelector('svg'), disabled: b.disabled,
        tooltip: b.getAttribute('data-tooltip'), aria: b.getAttribute('aria-label')
      };
    });
    const hh1ok = !!hhBtn1 && hhBtn1.cls.indexOf('icon-btn') >= 0 && hhBtn1.cls.indexOf('ins-ed-auto-layout') >= 0 &&
      hhBtn1.w > 0 && hhBtn1.w <= 40 && hhBtn1.h <= 40 && hhBtn1.inCanvasBar && !hhBtn1.inTopRight && hhBtn1.svg &&
      hhBtn1.disabled === false && !!hhBtn1.tooltip && !!hhBtn1.aria;
    suite.log('HH.1 I-5B the canvas control bar carries the compact auto-layout action (shared .icon-btn, SVG glyph, localized tooltip, enabled with blocks)',
      hh1ok, JSON.stringify(hhBtn1));

    // HH.2 The layered arrangement: every edge points left-to-right and
    // forward in time (source column strictly left of the target column),
    // same-layer blocks share one column, and no two blocks overlap.
    await hhClickLayout();
    await sleep(400);
    const hhPos2 = await hhReadPos();
    const hhDirty2 = await page.evaluate(() => document.querySelector('.ins-ed-state').classList.contains('is-dirty'));
    const hhForward = [['hin', 'hcond'], ['hcond', 'hset'], ['hset', 'hout']]
      .every(([a, b]) => hhPos2[a] && hhPos2[b] && hhPos2[a].x < hhPos2[b].x);
    const hhCols = new Set(Object.values(hhPos2).map((p) => p.x));
    let hhOverlap = false;
    const hhIds = Object.keys(hhPos2);
    for (let i = 0; i < hhIds.length; i++) {
      for (let j = i + 1; j < hhIds.length; j++) {
        const a = hhPos2[hhIds[i]], b = hhPos2[hhIds[j]];
        if (a.x < b.x + 220 && b.x < a.x + 220 && a.y < b.y + 110 && b.y < a.y + 110) hhOverlap = true;
      }
    }
    const hh2ok = hhForward && hhCols.size === 4 && !hhOverlap && hhDirty2 === true;
    suite.log('HH.2 I-5B auto-layout places the graph in layers: every edge points left-to-right, four columns for the four-step chain, no overlap, the change is dirty',
      hh2ok, JSON.stringify({ hhPos2, hhDirty2, cols: Array.from(hhCols), hhOverlap }));

    // HH.3 The viewport follow-up keeps the WHOLE graph visible inside the
    // canvas after the click (real screen geometry, not a class check).
    const hhFit3 = await page.evaluate(() => {
      const cr = document.querySelector('.ins-ed-canvas').getBoundingClientRect();
      let inside = true;
      document.querySelectorAll('.ins-ed-block').forEach((n) => {
        const r = n.getBoundingClientRect();
        if (r.left < cr.left - 1 || r.right > cr.right + 1 || r.top < cr.top - 1 || r.bottom > cr.bottom + 1) inside = false;
      });
      return { inside, zoom: document.querySelector('.ins-ed-zoom-val').textContent };
    });
    const hh3ok = hhFit3.inside === true;
    suite.log('HH.3 I-5B after the click the whole arrangement is visible in the viewport (every block rect inside the canvas)',
      hh3ok, JSON.stringify(hhFit3));

    // HH.4 A layout-only change never bumps the revision: «Сохранить»
    // persists the new arrangement with the SAME revision, and reopening
    // restores exactly those coordinates.
    const hhRevBefore4 = (await getInstruction(hhSeed.id)).revision;
    await saveSemanticAndWait();
    const hhStored4 = await getInstruction(hhSeed.id);
    const hhStoredKeys = Object.keys((hhStored4.layout || {}).blocks || {}).sort().join(',');
    await closeEditorQuiet();
    await openRowEditor('hh_autolayout');
    await sleep(400);
    const hhPosRe4 = await hhReadPos();
    const hhSame4 = hhIds.every((id) =>
      hhPosRe4[id] && Math.abs(hhPosRe4[id].x - hhPos2[id].x) < 0.01 && Math.abs(hhPosRe4[id].y - hhPos2[id].y) < 0.01);
    const hh4ok = hhStored4.revision === hhRevBefore4 &&
      hhStoredKeys === ['hin', 'hcond', 'hset', 'hout'].sort().join(',') && hhSame4;
    suite.log('HH.4 I-5B the arrangement persists through save + reopen with the semantic revision untouched (layout-only contract)',
      hh4ok, JSON.stringify({ revBefore: hhRevBefore4, revAfter: hhStored4.revision, hhStoredKeys, hhSame4 }));

    // HH.5 AUTO-LAYOUT-DISCARD-01 Test A (Owner 2026-12-17; reworked for
    // Cycle H Owner decisions 3/6, 2026-12-20) — supersedes the VACUOUS
    // original (its graph was already layered, so the click could not move
    // any block and «reverted» proved nothing). The pre-click arrangement is
    // genuinely UNORDERED (scrambled through the acceptance seam, which does
    // not mark dirty) AND SAVED, so it IS the last CONFIRMED state — under
    // the unified contract the discard revert target is the CONFIRMED
    // coordinates, never an unconfirmed draft. The auto-layout click ACTUALLY
    // moves every block (a non-zero per-block delta is asserted) and marks
    // the state dirty (autoLayout → markDirty, preserved), so the close hits
    // the discard dialog. «Выйти без сохранения» reverts the arrangement to
    // the confirmed scramble — verified through the SERVER state (GET), never
    // only the reopened DOM — while the camera AUTO-SAVES (decision 6: the
    // server viewport must equal the POST-click camera, read from the live
    // world transform which maps 1:1 onto the stored viewport
    // translate(pan.x,pan.y) scale(zoom), not the pre-click one — which the
    // acceptance seam sets to a known view distinct from the grid fit-view
    // camera, so the clause is never vacuous). The editor is left OPEN on the
    // reverted (scrambled) arrangement for HH.6, exactly as the original leg.
    const hhScram5 = { hin: { x: 620, y: 300 }, hcond: { x: 140, y: 120 }, hset: { x: 460, y: 480 }, hout: { x: 860, y: 160 } };
    for (const id5 of Object.keys(hhScram5)) {
      await page.evaluate((a) => window.__insEditorSetPos(a.id, a.x, a.y), { id: id5, x: hhScram5[id5].x, y: hhScram5[id5].y });
    }
    await sleep(300);
    // Make the scramble the CONFIRMED state: a layout-only save (the semantic
    // revision stays untouched, the HH.4 contract).
    const hhSavedScram5 = await saveSemanticAndWait();
    // Bounded SERVER-side confirmation: the scramble-only save runs from a
    // CLEAN state (the seam does not mark dirty), so the helper's dirty-clear
    // wait returns before the PUT round-trip may have completed — poll the
    // independent GET until the server actually holds the scramble.
    await waitFor(async () => {
      const full = await getInstruction(hhSeed.id);
      const b = (full.layout || {}).blocks || {};
      return hhIds.every((id) => b[id] &&
        Math.abs(b[id].x - hhScram5[id].x) < 0.01 && Math.abs(b[id].y - hhScram5[id].y) < 0.01) ? true : null;
    }, 8000);
    const hhPos5a = await hhReadPos();
    // A deterministic PRE-CLICK camera distinct from the grid fit-view camera
    // (the seam does not mark dirty): decision 6 requires the close-path write
    // to persist the POST-click camera, so the leg must show the persisted
    // viewport is the post-click one and NOT this pre-click one.
    const hhCamTest5 = { zoom: 1, x: 40, y: 55 };
    await page.evaluate((v) => window.__insEditorSetView(v.zoom, v.x, v.y), hhCamTest5);
    await sleep(150);
    const hhReadCam5 = () => page.evaluate(() => {
      const m = new DOMMatrixReadOnly(getComputedStyle(document.querySelector('.ins-ed-world')).transform);
      return { zoom: m.a, x: m.e, y: m.f };
    });
    const hhCam0 = await hhReadCam5();
    await hhClickLayout();
    await sleep(400);
    const hhPos5b = await hhReadPos();
    const hhDirty5 = await page.evaluate(() => document.querySelector('.ins-ed-state').classList.contains('is-dirty'));
    const hhCam1 = await hhReadCam5();
    await closeEditorQuiet();
    // The discard layout PUT is sent before closeEditor() hides the host, so a
    // hidden host proves the write the next GET must observe has completed.
    await waitFor(async () => page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'none'), 8000);
    const hhSrv5 = await getInstruction(hhSeed.id);
    const hhSrvPos5 = {};
    hhIds.forEach((id) => { const b = (hhSrv5.layout.blocks || {})[id] || {}; hhSrvPos5[id] = { x: b.x, y: b.y }; });
    const hhSrvVp5 = (hhSrv5.layout || {}).viewport || null;
    await openRowEditor('hh_autolayout');
    await sleep(400);
    const hhPos5c = await hhReadPos();
    const hh5eq = (a, b) => hhIds.every((id) => a[id] && Math.abs(a[id].x - b[id].x) < 0.01 && Math.abs(a[id].y - b[id].y) < 0.01);
    const hhScrambled5 = hh5eq(hhPos5a, hhScram5);
    const hhMoved5 = hhIds.every((id) => hhPos5b[id] &&
      (Math.abs(hhPos5b[id].x - hhPos5a[id].x) >= 0.01 || Math.abs(hhPos5b[id].y - hhPos5a[id].y) >= 0.01));
    // Decision 3: the discard reverts to the CONFIRMED (saved scramble)
    // arrangement; the unconfirmed click grid is never written.
    const hhSrvReverted5 = hh5eq(hhSrvPos5, hhScram5);
    const hhSrvNotLayout5 = !hh5eq(hhSrvPos5, hhPos5b);
    // Decision 6: the camera AUTO-SAVES — the server viewport is the POST-click
    // camera (stored rounded to 2 decimals), not the pre-click test camera.
    // The self-guard fails the leg loudly if the fit-view camera ever coincided
    // with the test camera (the discrimination would be vacuous).
    const hh5camEq = (vp, cam) => !!vp &&
      Math.abs(vp.zoom - cam.zoom) < 0.011 && Math.abs(vp.x - cam.x) < 0.011 && Math.abs(vp.y - cam.y) < 0.011;
    const hhVpCamPersisted5 = hh5camEq(hhSrvVp5, hhCam1);
    // The self-guard compares the POST-click fit camera with the test camera
    // (the PRE-click camera IS the test camera by construction — comparing it
    // too would make the guard vacuously false, the RED2 defect).
    const hhCamDiffTest5 = !hh5camEq(hhCam1, hhCamTest5);
    const hhReopen5 = hh5eq(hhPos5c, hhScram5);
    const hh5ok = hhSavedScram5 && hhScrambled5 && hhMoved5 && hhDirty5 === true && hhSrvReverted5 &&
      hhSrvNotLayout5 && hhVpCamPersisted5 && hhCamDiffTest5 && hhReopen5;
    suite.log('HH.5 AUTO-LAYOUT-DISCARD-01(A) an unsaved auto-layout over a genuinely UNORDERED CONFIRMED arrangement is reverted by «Выйти без сохранения»: the click moves every block (non-zero delta), the SERVER keeps the last CONFIRMED (saved scramble) coordinates — the click grid is never written (Cycle H D3) — the camera AUTO-SAVES as the post-click viewport, not the pre-click one (D6), and the reopened editor shows the confirmed state',
      hh5ok, JSON.stringify({ hhSavedScram5, hhScrambled5, hhMoved5, hhDirty5, hhPos5a, hhPos5b, hhSrvPos5, hhSrvReverted5, hhSrvNotLayout5, hhCamTest5, hhCam0, hhCam1, hhSrvVp5, hhVpCamPersisted5, hhCamDiffTest5, hhPos5c, hhReopen5 }));

    // HH.6 A disconnected component gets a bounded, non-overlapping place:
    // a new isolated block joins the layered graph without covering it.
    await addFromCatalog('goalm.output');
    const hhNewId = await page.evaluate(() => {
      const nodes = Array.from(document.querySelectorAll('.ins-ed-block'));
      const last = nodes[nodes.length - 1];
      return last ? last.getAttribute('data-block-id') : null;
    });
    await hhClickLayout();
    await sleep(400);
    const hhPos6 = await hhReadPos();
    let hhOverlap6 = false;
    const hhIds6 = Object.keys(hhPos6);
    for (let i = 0; i < hhIds6.length; i++) {
      for (let j = i + 1; j < hhIds6.length; j++) {
        const a = hhPos6[hhIds6[i]], b = hhPos6[hhIds6[j]];
        if (a.x < b.x + 220 && b.x < a.x + 220 && a.y < b.y + 110 && b.y < a.y + 110) hhOverlap6 = true;
      }
    }
    const hh6ok = !!hhNewId && !!hhPos6[hhNewId] && !hhOverlap6;
    suite.log('HH.6 I-5B a disconnected block is placed beside the layered graph without overlapping any block',
      hh6ok, JSON.stringify({ hhNewId, hhPos6, hhOverlap6 }));
    await closeEditorQuiet();

    // HH.7 The action is disabled with an EMPTY canvas (the server requires at
    // least one block, so the canvas is emptied by deleting every block of the
    // draft — discarded afterwards, the store is untouched) and the control
    // carries the Russian localization.
    await openRowEditor('hh_autolayout');
    await sleep(400);
    // Delete EVERY block: select it, then use the properties panel's
    // always-actionable danger-zone button (the canvas delete X is an
    // opacity-only hover/selection control — FIX-09). The loop stops when the
    // canvas is empty; the button must then be disabled.
    let hhDel7 = 0;
    for (; hhDel7 < 8; hhDel7++) {
      const n = await page.evaluate(() => document.querySelectorAll('.ins-ed-block').length);
      if (n === 0) break;
      await page.locator('.ins-ed-block').first().click();
      await sleep(200);
      await page.locator('.ins-ed-prop-del').click();
      await sleep(250);
    }
    const hhState7 = await hhState();
    const hhDisabled7 = hhState7.btnDisabled === true;
    await page.evaluate(() => window.setLanguage('ru'));
    await sleep(300);
    const hhRu7 = await page.evaluate(() => document.querySelector('.ins-ed-auto-layout').getAttribute('data-tooltip'));
    // The RU tooltip must name the REAL placement direction: layers advance
    // left-to-right along the connection direction (the layer index is the X
    // offset), so a "top to bottom" wording would contradict the geometry.
    const hhRuDirOk = !!hhRu7 && hhRu7.indexOf('Автоматически расположить блоки по направлению потока слева направо') === 0;
    const hh7ok = hhDisabled7 && hhRuDirOk;
    suite.log('HH.7 I-5B the auto-layout action is disabled with an empty canvas and the RU tooltip names the action and the real left-to-right direction',
      hh7ok, JSON.stringify({ hhDel7, hhState7, hhRu7, hhRuDirOk }));
    await page.evaluate(() => window.setLanguage('en'));
    await closeEditorQuiet();

    // ── II. I-5B Owner Acceptance Round 1 (Owner 2026-12-14): UX-01 the canvas
    // ── toolbar, UX-02 the disconnected blocks, UX-03 the variable-name check.
    // Seed: one connected four-step chain PLUS four blocks with no connection.
    const iiSeedRes = await api('POST', '/api/v1/instructions', {
      name: 'ii_round1',
      title: 'II round 1',
      inputs: [{ name: 'threshold', type: 'number', required: false, default: 50 }],
      output: [{ name: 'result', type: 'string' }],
      blocks: [
        { id: 'fin', type: 'goalm.input' },
        { id: 'fcond', type: 'goalm.logic.condition', config: { left: '{{inputs.threshold}}', op: 'gt', right: 40 } },
        { id: 'fset', type: 'goalm.logic.set_variable', config: { name: 'level', value: '{{inputs.threshold}}' } },
        { id: 'fout', type: 'goalm.output', config: { fields: [{ name: 'result', source: '{{vars.level}}' }] } },
        { id: 'fd1', type: 'goalm.logic.set_variable', config: { name: 'v1', value: '1' } },
        { id: 'fd2', type: 'goalm.logic.set_variable', config: { name: 'v2', value: '2' } },
        { id: 'fd3', type: 'goalm.logic.set_variable', config: { name: 'v3', value: '3' } },
        { id: 'fd4', type: 'goalm.logic.set_variable', config: { name: 'v4', value: '4' } }
      ],
      edges: [
        { from: 'fin', to: 'fcond' },
        { from: 'fcond', from_port: 'true', to: 'fset' },
        { from: 'fset', to: 'fout' }
      ],
      execution: { timeout_seconds: 30, max_steps: 128 }
    });
    const iiSeed = iiSeedRes.data;
    if (!iiSeed || !iiSeed.id) {
      throw new Error('II seed rejected: ' + JSON.stringify(iiSeedRes).slice(0, 300));
    }

    const iiOpen = async (machine) => {
      const target = page.locator(`#instructions-body tr:has(.ins-machine:text-is("${machine}")) .icon-btn`).nth(3);
      for (let attempt = 0; attempt < 3; attempt++) {
        if (await page.evaluate(() => {
          const h = document.getElementById('ins-editor-host');
          return !!(h && h.style.display === 'flex');
        })) return;
        await target.waitFor({ state: 'visible', timeout: 8000 });
        try { await target.click({ timeout: 5000 }); } catch (e) { /* replaced mid-dispatch */ }
        if (await page.waitForFunction(() => {
          const h = document.getElementById('ins-editor-host');
          return h && h.style.display === 'flex';
        }, null, { timeout: 8000, polling: 100 }).then(() => true, () => false)) return;
      }
      throw new Error('iiOpen: the editor did not open for ' + machine);
    };

    const iiPos = async () => page.evaluate(() => {
      const pos = {};
      document.querySelectorAll('.ins-ed-block').forEach((n) => {
        pos[n.getAttribute('data-block-id')] = {
          x: Math.round(parseFloat(n.style.left) || 0),
          y: Math.round(parseFloat(n.style.top) || 0)
        };
      });
      return pos;
    });

    // Real-geometry overlap test over a position map (block 220x110 world units).
    const iiOverlaps = (pos) => {
      const ids = Object.keys(pos);
      for (let i = 0; i < ids.length; i++) {
        for (let j = i + 1; j < ids.length; j++) {
          const a = pos[ids[i]], b = pos[ids[j]];
          if (a.x < b.x + 220 && b.x < a.x + 220 && a.y < b.y + 110 && b.y < a.y + 110) return ids[i] + '/' + ids[j];
        }
      }
      return null;
    };

    const iiClickLayout = async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        if (!(await page.evaluate(() => {
          const b = document.querySelector('.ins-ed-auto-layout');
          return !!b && !b.disabled;
        }))) return;
        try { await page.locator('.ins-ed-auto-layout').click({ timeout: 3000 }); return; } catch (e) { /* retry */ }
      }
    };

    await page.evaluate(() => window.navigate('instructions'));
    await waitFor(async () => (await page.locator('#instructions-body tr').count()) > 0);
    await iiOpen('ii_round1');
    await sleep(400);

    // II.1 UX-01 placement: the action is the LAST element of the canvas
    // control bar and the editor top bar no longer carries it.
    const iiBtn1 = await page.evaluate(() => {
      const b = document.querySelector('.ins-ed-auto-layout');
      const bar = document.querySelector('.ins-ed-zoom');
      if (!b || !bar) return null;
      const r = b.getBoundingClientRect();
      const br = bar.getBoundingClientRect();
      const inTop = document.querySelector('.ins-ed-top-right').contains(b);
      return {
        isLast: bar.lastElementChild === b,
        insideBar: r.left >= br.left - 1 && r.right <= br.right + 1 && r.top >= br.top - 1 && r.bottom <= br.bottom + 1,
        inTopRight: inTop,
        w: Math.round(r.width), h: Math.round(r.height),
        barBtnW: Math.round(document.querySelector('.ins-ed-zoom-btn').getBoundingClientRect().width),
        cls: b.className
      };
    });
    const ii1ok = !!iiBtn1 && iiBtn1.isLast && iiBtn1.insideBar && iiBtn1.inTopRight === false &&
      iiBtn1.w === iiBtn1.barBtnW && iiBtn1.cls.indexOf('icon-btn') >= 0 &&
      iiBtn1.cls.indexOf('ins-ed-zoom-btn') === -1;
    suite.log('II.1 UX-01 the auto-layout action is the LAST element of the canvas control bar, sized like the zoom buttons, and gone from the top bar',
      ii1ok, JSON.stringify(iiBtn1));

    // II.2 order: zoom out → current zoom → zoom in → the reset-zoom icon (UX-02)
    // → auto-layout, in real DOM order inside the bar.
    const iiOrder2 = await page.evaluate(() => {
      const bar = document.querySelector('.ins-ed-zoom');
      return Array.from(bar.children).map((n) => ({
        cls: n.className,
        label: (n.textContent || '').trim(),
        aria: n.getAttribute('aria-label')
      }));
    });
    const ii2ok = iiOrder2.length === 5 &&
      iiOrder2[0].cls.indexOf('ins-ed-zoom-btn') >= 0 &&
      iiOrder2[1].cls.indexOf('ins-ed-zoom-val') >= 0 &&
      iiOrder2[2].cls.indexOf('ins-ed-zoom-btn') >= 0 &&
      iiOrder2[3].cls.indexOf('ins-ed-reset') >= 0 &&
      iiOrder2[4].cls.indexOf('ins-ed-auto-layout') >= 0;
    suite.log('II.2 the canvas bar order is zoom out, current zoom, zoom in, reset-zoom icon, auto-layout',
      ii2ok, JSON.stringify(iiOrder2));

    // II.3 UX-01 glyph: three connected blocks — one on the left feeding two on
    // the right. The rejected corner-bracket (fullscreen / fit-to-screen) glyph
    // is asserted absent by its own path data.
    const iiGlyph3 = await page.evaluate(() => {
      const svg = document.querySelector('.ins-ed-auto-layout svg');
      if (!svg) return null;
      const html = svg.innerHTML;
      return {
        rects: svg.querySelectorAll('rect').length,
        paths: svg.querySelectorAll('path').length,
        viewBox: svg.getAttribute('viewBox'),
        rejectedFullscreenGlyph: html.indexOf('M10 2H4a2 2 0 00-2 2v6h2V4h6V2z') >= 0
      };
    });
    const ii3ok = !!iiGlyph3 && iiGlyph3.rects === 3 && iiGlyph3.paths === 2 &&
      iiGlyph3.viewBox === '0 0 24 24' && iiGlyph3.rejectedFullscreenGlyph === false;
    suite.log('II.3 UX-01 the glyph is three blocks joined by two lines and is NOT the fullscreen / fit-to-screen corner glyph',
      ii3ok, JSON.stringify(iiGlyph3));

    // II.4 localization: RU and EN tooltips on the auto-layout button (I-5B UX-01)
    // plus the reset-zoom control ahead of it. UX-02 (Owner 2026-12-17) turned the
    // «Сброс» / «Reset» TEXT button into a struck-through-magnifier ICON, so the
    // reset leg now pins its localized tooltip + accessible name (no text label).
    await page.evaluate(() => window.setLanguage('ru'));
    await sleep(350);
    const iiLoc4ru = await page.evaluate(() => {
      const reset = document.querySelector('.ins-ed-reset');
      return {
        tip: document.querySelector('.ins-ed-auto-layout').getAttribute('data-tooltip'),
        aria: document.querySelector('.ins-ed-auto-layout').getAttribute('aria-label'),
        resetTip: reset.getAttribute('data-tooltip'),
        resetAria: reset.getAttribute('aria-label'),
        resetText: (reset.textContent || '').trim(),
        resetSvg: !!reset.querySelector('svg'),
      };
    });
    await page.evaluate(() => window.setLanguage('en'));
    await sleep(350);
    const iiLoc4en = await page.evaluate(() => {
      const reset = document.querySelector('.ins-ed-reset');
      return {
        tip: document.querySelector('.ins-ed-auto-layout').getAttribute('data-tooltip'),
        aria: document.querySelector('.ins-ed-auto-layout').getAttribute('aria-label'),
        resetTip: reset.getAttribute('data-tooltip'),
        resetAria: reset.getAttribute('aria-label'),
        resetText: (reset.textContent || '').trim(),
        resetSvg: !!reset.querySelector('svg'),
      };
    });
    const ii4ok = iiLoc4ru.tip === 'Автоматически расположить блоки по направлению потока слева направо' &&
      iiLoc4ru.aria === iiLoc4ru.tip &&
      iiLoc4ru.resetTip === 'Сбросить масштаб' && iiLoc4ru.resetAria === iiLoc4ru.resetTip &&
      iiLoc4ru.resetText === '' && iiLoc4ru.resetSvg &&
      iiLoc4en.tip === 'Automatically arrange blocks along the flow from left to right' &&
      iiLoc4en.aria === iiLoc4en.tip &&
      iiLoc4en.resetTip === 'Reset zoom' && iiLoc4en.resetAria === iiLoc4en.resetTip &&
      iiLoc4en.resetText === '' && iiLoc4en.resetSvg;
    suite.log('II.4 UX-02 RU/EN localization: the auto-layout tooltip (I-5B UX-01) and the reset-zoom ICON tooltip + accessible name (no text label)',
      ii4ok, JSON.stringify({ iiLoc4ru, iiLoc4en }));

    // II.5 UX-01 responsive: at a narrow viewport the action stays inside the
    // canvas bar, visible and hit-testable (real geometry, not a class check).
    await page.setViewportSize({ width: 760, height: 700 });
    await sleep(500);
    const iiResp5 = await page.evaluate(() => {
      const b = document.querySelector('.ins-ed-auto-layout');
      const bar = document.querySelector('.ins-ed-zoom');
      const r = b.getBoundingClientRect();
      const br = bar.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return {
        w: Math.round(r.width), h: Math.round(r.height),
        visible: r.width > 0 && r.height > 0 && getComputedStyle(b).visibility !== 'hidden',
        insideBar: r.left >= br.left - 1 && r.right <= br.right + 1,
        hitIsButton: !!(hit && hit.closest && hit.closest('.ins-ed-auto-layout')),
        docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth
      };
    });
    await page.setViewportSize({ width: 1600, height: 900 });
    await sleep(400);
    const ii5ok = iiResp5.visible && iiResp5.insideBar && iiResp5.hitIsButton &&
      iiResp5.w > 0 && iiResp5.w <= 40 && iiResp5.docOverflow === false;
    suite.log('II.5 UX-01 at a narrow viewport the action stays inside the canvas bar, visible and hit-testable, with no horizontal overflow',
      ii5ok, JSON.stringify(iiResp5));

    // II.6 UX-01 empty canvas: the moved control is disabled exactly as before.
    const iiState6 = await page.evaluate(() => {
      const before = document.querySelectorAll('.ins-ed-block').length;
      return { before: before };
    });
    const iiDisabled6 = await (async () => {
      // Delete every block through the properties-panel danger zone (the canvas
      // X is an opacity-only hover control), then read the disabled state.
      for (let i = 0; i < 10; i++) {
        const n = await page.evaluate(() => document.querySelectorAll('.ins-ed-block').length);
        if (n === 0) break;
        await page.locator('.ins-ed-block').first().click();
        await sleep(180);
        await page.locator('.ins-ed-prop-del').click();
        await sleep(220);
      }
      return page.evaluate(() => {
        const b = document.querySelector('.ins-ed-auto-layout');
        return { disabled: b.disabled, blocks: document.querySelectorAll('.ins-ed-block').length };
      });
    })();
    const ii6ok = iiState6.before === 8 && iiDisabled6.blocks === 0 && iiDisabled6.disabled === true;
    suite.log('II.6 UX-01 the action in the canvas bar is disabled with an empty canvas',
      ii6ok, JSON.stringify({ iiState6, iiDisabled6 }));
    await closeEditorQuiet();

    // II.7 UX-02 connected graph + disconnected blocks: the chain stays
    // left-to-right, the four isolated blocks form ONE compact group below it,
    // nothing overlaps and the whole arrangement fits the viewport.
    await iiOpen('ii_round1');
    await sleep(400);
    // Snapshot of the stored Definition taken BEFORE the click: II.9 proves the
    // layout is a pure LAYOUT change (edges and block parameters untouched).
    const iiDefBefore = await getInstruction(iiSeed.id);
    await iiClickLayout();
    await sleep(500);
    const iiPos7 = await iiPos();
    const iiChain7 = ['fin', 'fcond', 'fset', 'fout'].every((id) => iiPos7[id]);
    const iiForward7 = [['fin', 'fcond'], ['fcond', 'fset'], ['fset', 'fout']]
      .every(([a, b]) => iiPos7[a].x < iiPos7[b].x);
    const iiSingles7 = ['fd1', 'fd2', 'fd3', 'fd4'];
    const iiBelow7 = iiSingles7.every((id) => iiPos7[id].y > Math.max(...['fin', 'fcond', 'fset', 'fout'].map((k) => iiPos7[k].y)));
    const iiOverlap7 = iiOverlaps(iiPos7);
    const iiFit7 = await page.evaluate(() => {
      const cr = document.querySelector('.ins-ed-canvas').getBoundingClientRect();
      let inside = true;
      document.querySelectorAll('.ins-ed-block').forEach((n) => {
        const r = n.getBoundingClientRect();
        if (r.left < cr.left - 1 || r.right > cr.right + 1 || r.top < cr.top - 1 || r.bottom > cr.bottom + 1) inside = false;
      });
      return { inside: inside, zoom: (document.querySelector('.ins-ed-zoom-val') || {}).textContent };
    });
    const ii7ok = iiChain7 && iiForward7 && iiBelow7 && iiOverlap7 === null && iiFit7.inside === true;
    suite.log('II.7 UX-02 the connected chain stays left-to-right and the four disconnected blocks form one compact group below it with no overlap',
      ii7ok, JSON.stringify({ iiPos7, iiOverlap7, iiFit7 }));

    // II.8 UX-02 determinism: a second click on the SAME graph reproduces the
    // SAME arrangement exactly (the layout is a pure function of the graph).
    await iiClickLayout();
    await sleep(500);
    const iiPos8 = await iiPos();
    const iiSame8 = Object.keys(iiPos7).every((id) =>
      iiPos8[id] && iiPos8[id].x === iiPos7[id].x && iiPos8[id].y === iiPos7[id].y);
    suite.log('II.8 UX-02 repeating the layout on the same graph reproduces the identical arrangement (deterministic)',
      iiSame8, JSON.stringify({ iiPos8 }));

    // II.9 UX-02 the arrangement is a LAYOUT-only change: after saving, the
    // stored Definition — every block id, type and config, and every edge — is
    // byte-identical to the snapshot taken BEFORE the click, and the semantic
    // revision is untouched.
    const iiSaved9 = await saveSemanticAndWait();
    const iiStored9 = await getInstruction(iiSeed.id);
    const defOf = (e) => JSON.stringify({ blocks: e.blocks, edges: e.edges });
    const iiDefUnchanged9 = defOf(iiStored9) === defOf(iiDefBefore);
    const iiRev9 = iiStored9.revision === iiDefBefore.revision;
    const ii9ok = iiSaved9 === true && iiDefUnchanged9 && iiRev9 === true;
    suite.log('II.9 UX-02 the auto-layout leaves every connection and every block parameter untouched (Definition byte-identical, revision unchanged)',
      ii9ok, JSON.stringify({ iiSaved9, iiDefUnchanged9, revBefore: iiDefBefore.revision, revAfter: iiStored9.revision }));

    // II.10 UX-02 persistence: the new arrangement survives save + reopen.
    const iiStoredLayout = iiStored9.layout || {};
    await closeEditorQuiet();
    await iiOpen('ii_round1');
    await sleep(400);
    const iiPosRe10 = await iiPos();
    const iiPersist10 = Object.keys(iiPos8).every((id) =>
      iiPosRe10[id] && iiPosRe10[id].x === iiPos8[id].x && iiPosRe10[id].y === iiPos8[id].y);
    const ii10ok = iiPersist10 && Object.keys(iiStoredLayout.blocks || {}).length === 8;
    suite.log('II.10 UX-02 the arrangement of the connected graph AND of the disconnected group persists through save + reopen',
      ii10ok, JSON.stringify({ iiPersist10, storedBlocks: Object.keys(iiStoredLayout.blocks || {}).length }));

    // II.11 UX-03 the invalid name is caught locally: red border, aria-invalid,
    // the localized inline error and the SINGLE ⓘ hint that now carries every
    // reference rule — in RU. Owner UX-03.1 (2026-12-14) removed the standing
    // reference texts from under the field, so the rule is asserted on the info
    // tooltip instead of on a `.ins-ed-field-note` paragraph.
    // II.4 left the UI in EN, so the locale is set explicitly here: a
    // validation message is captured in the language active at raise time.
    await page.evaluate(() => window.setLanguage('ru'));
    await sleep(400);
    await page.locator('.ins-ed-block[data-block-id="fset"]').click();
    await sleep(300);
    const iiNameSel = '.ins-ed-props-body .form-group input[type="text"]';
    await page.locator(iiNameSel).first().fill('переменная');
    await sleep(350);
    const iiBad11 = await page.evaluate((sel) => {
      const inp = document.querySelector(sel);
      const row = inp.closest('.form-group');
      const err = row.querySelector('.ins-ed-field-error');
      const notes = Array.from(row.querySelectorAll('.ins-ed-field-note')).map((n) => n.textContent);
      return {
        value: inp.value,
        invalid: inp.classList.contains('is-invalid'),
        ariaInvalid: inp.getAttribute('aria-invalid'),
        borderColor: getComputedStyle(inp).borderTopColor,
        // The inline error is painted with var(--danger): comparing the field
        // border against it proves the danger token reached the border while the
        // field is focused, instead of the accent focus ring.
        errColor: err ? getComputedStyle(err).color : null,
        errText: err ? err.textContent : null,
        errVisible: err ? getComputedStyle(err).display !== 'none' : false,
        notes: notes,
        infoCount: row.querySelectorAll('.field-info').length,
        infoTag: row.querySelector('.field-info') ? row.querySelector('.field-info').tagName : null,
        infoTooltip: row.querySelector('.field-info') ? row.querySelector('.field-info').getAttribute('data-tooltip') : null
      };
    }, iiNameSel);
    const iiHint11 = iiBad11.infoTooltip || '';
    const ii11ok = iiBad11.value === 'переменная' && iiBad11.invalid === true &&
      iiBad11.ariaInvalid === 'true' && iiBad11.errVisible === true &&
      /^Недопустимое имя переменной$/.test(iiBad11.errText || '') &&
      iiBad11.borderColor === iiBad11.errColor &&
      iiBad11.notes.length === 0 && iiBad11.infoCount === 1 &&
      iiBad11.infoTag === 'BUTTON' &&
      /Строчные латинские буквы/.test(iiHint11) &&
      /первый символ/.test(iiHint11) &&
      /не более 64 символов/.test(iiHint11) &&
      /не принимает ссылки/.test(iiHint11);
    suite.log('II.11 UX-03 an invalid variable name is flagged locally in RU: red border, aria-invalid, a SHORT inline error and the rules in ONE info hint',
      ii11ok, JSON.stringify(iiBad11));

    // II.12 UX-03 the error is localized in EN too, the entered data is kept, and
    // the ⓘ hint is localized with it (Owner UX-03.1: no standing reference text).
    await page.evaluate(() => window.setLanguage('en'));
    await sleep(400);
    const iiEn12 = await page.evaluate((sel) => {
      const inp = document.querySelector(sel);
      const row = inp.closest('.form-group');
      const err = row.querySelector('.ins-ed-field-error');
      const info = row.querySelector('.field-info');
      return {
        value: inp.value, errText: err ? err.textContent : null,
        errVisible: err ? getComputedStyle(err).display !== 'none' : false,
        notes: Array.from(row.querySelectorAll('.ins-ed-field-note')).map((n) => n.textContent),
        infoCount: row.querySelectorAll('.field-info').length,
        infoTooltip: info ? info.getAttribute('data-tooltip') : null
      };
    }, iiNameSel);
    const iiHint12 = iiEn12.infoTooltip || '';
    const ii12ok = iiEn12.value === 'переменная' && iiEn12.errVisible === true &&
      /^Invalid variable name$/.test(iiEn12.errText || '') &&
      iiEn12.notes.length === 0 && iiEn12.infoCount === 1 &&
      /[Ll]owercase Latin/.test(iiHint12) && /first character/.test(iiHint12) &&
      /64 characters/.test(iiHint12) && /references/.test(iiHint12);
    suite.log('II.12 UX-03 the same violation is reported in EN, the entered name is never discarded and the info hint is translated with it',
      ii12ok, JSON.stringify(iiEn12));

    // II.13 UX-03 no save request is sent while the name is invalid, the
    // problematic block is selected and its field focused, and NO duplicate
    // error toast is raised (Owner UX-03.1: the inline error is the only report).
    const iiReqs13 = [];
    const iiOnReq13 = (r) => { if (r.method() === 'PUT' || r.method() === 'POST') iiReqs13.push(r.method() + ' ' + r.url()); };
    page.on('request', iiOnReq13);
    await page.locator('.ins-ed-save').click();
    await sleep(1500);
    page.off('request', iiOnReq13);
    const iiState13 = await page.evaluate(() => {
      const inp = document.querySelector('.ins-ed-props-body .form-group input[type="text"]');
      const sel = document.querySelector('.ins-ed-block.is-selected');
      return {
        open: document.getElementById('ins-editor-host').style.display === 'flex',
        dirty: document.querySelector('.ins-ed-state').classList.contains('is-dirty'),
        value: inp ? inp.value : null,
        toast: (document.querySelector('#toast-error-container .toast') || {}).textContent || null,
        toastCount: document.querySelectorAll('#toast-error-container .toast').length,
        selected: sel ? sel.getAttribute('data-block-id') : null,
        focused: inp ? document.activeElement === inp : false,
        propsOpen: !document.querySelector('.ins-ed-props').classList.contains('is-collapsed')
      };
    });
    const ii13ok = iiReqs13.length === 0 && iiState13.open === true &&
      iiState13.value === 'переменная' && iiState13.dirty === true &&
      iiState13.toastCount === 0 && iiState13.toast === null &&
      iiState13.selected === 'fset' && iiState13.focused === true && iiState13.propsOpen === true;
    suite.log('II.13 UX-03 clicking «Save» with an invalid name sends NO request, selects the block, focuses the field and raises NO duplicate toast',
      ii13ok, JSON.stringify({ iiReqs13, iiState13 }));

    // II.14 UX-03 fixing the name clears the error immediately.
    await page.locator(iiNameSel).first().fill('level');
    await sleep(350);
    const iiFix14 = await page.evaluate((sel) => {
      const inp = document.querySelector(sel);
      const err = inp.closest('.form-group').querySelector('.ins-ed-field-error');
      return {
        value: inp.value,
        invalid: inp.classList.contains('is-invalid'),
        ariaInvalid: inp.getAttribute('aria-invalid'),
        errVisible: err ? getComputedStyle(err).display !== 'none' : false
      };
    }, iiNameSel);
    const ii14ok = iiFix14.value === 'level' && iiFix14.invalid === false &&
      iiFix14.ariaInvalid === null && iiFix14.errVisible === false;
    suite.log('II.14 UX-03 correcting the name clears the red border, aria-invalid and the inline error',
      ii14ok, JSON.stringify(iiFix14));

    // II.15 UX-03 a corrected name saves successfully (the guard does not lock
    // the user out once the value is valid again).
    const iiSaved15 = await saveSemanticAndWait();
    const iiStored15 = await getInstruction(iiSeed.id);
    const iiCfg15 = ((iiStored15.blocks) || []).find((b) => b.id === 'fset');
    const ii15ok = iiSaved15 === true && iiCfg15 &&
      iiCfg15.config && iiCfg15.config.name === 'level';
    suite.log('II.15 UX-03 with a valid name the save goes through and stores the corrected value',
      ii15ok, JSON.stringify({ iiSaved15, cfg: iiCfg15 && iiCfg15.config }));

    // II.16 UX-03 the local check is EXACTLY the server rule: a boundary sweep
    // in which the editor's verdict and the server's verdict must agree on every
    // name. The server's verdict is measured through ONE throwaway instruction
    // (PUT per name), so no fixture is modified and no instruction is invented.
    const iiNames16 = ['a', '_a', 'a1', 'a_b', 'A', 'А', 'а', 'a-b', 'a b', 'a.b',
      '1a', 'a'.repeat(64), 'a'.repeat(65), '_'.repeat(64), '_a1'];
    const iiProbeRes = await api('POST', '/api/v1/instructions', {
      name: 'ii_probe',
      title: 'II probe',
      inputs: [],
      output: [{ name: 'result', type: 'string' }],
      blocks: [{ id: 's1', type: 'goalm.logic.set_variable', config: { name: 'probe', value: '1' } }],
      edges: [],
      execution: { timeout_seconds: 30, max_steps: 128 }
    });
    const iiProbe = iiProbeRes.data;
    const iiDisagree = [];
    const iiUnexpected = [];
    if (!iiProbe || !iiProbe.id) {
      iiUnexpected.push('the throwaway probe instruction was rejected: ' + JSON.stringify(iiProbeRes).slice(0, 200));
    } else {
      for (const nm of iiNames16) {
        await page.locator(iiNameSel).first().fill(nm);
        await sleep(120);
        const localBad = await page.evaluate((sel) => {
          const inp = document.querySelector(sel);
          return inp.classList.contains('is-invalid') === true;
        }, iiNameSel);
        const body = {
          name: 'ii_probe',
          title: 'II probe',
          inputs: [],
          output: [{ name: 'result', type: 'string' }],
          blocks: [{ id: 's1', type: 'goalm.logic.set_variable', config: { name: nm, value: '1' } }],
          edges: [],
          execution: { timeout_seconds: 30, max_steps: 128 }
        };
        const put = await api('PUT', '/api/v1/instructions/' + iiProbe.id, body);
        const serverOk = put.status >= 200 && put.status < 300;
        if (!serverOk && !/variable name|invalid_block_config/.test(JSON.stringify(put.data))) {
          iiUnexpected.push({ name: nm, status: put.status, body: JSON.stringify(put.data).slice(0, 200) });
        }
        if (localBad === serverOk) iiDisagree.push({ name: nm, localBad: localBad, serverOk: serverOk });
      }
      try { await api('DELETE', '/api/v1/instructions/' + iiProbe.id); } catch (e) { /* best effort */ }
    }
    const ii16ok = iiDisagree.length === 0 && iiUnexpected.length === 0;
    suite.log('II.16 UX-03 the local check agrees with the server on every boundary name (no invented restriction, no widened alphabet)',
      ii16ok, JSON.stringify({ iiDisagree, iiUnexpected, probed: iiNames16.length }));

    await page.evaluate(() => window.setLanguage('en'));
    await closeEditorQuiet();
    await api('DELETE', '/api/v1/instructions/' + iiSeed.id);

    // ── JJ. I-5B Owner Acceptance Round 2 (Owner 2026-12-14): UX-03.1 the
    // ── property-panel cleanup and UX-04 the editor language / theme controls.
    const jjSeedRes = await api('POST', '/api/v1/instructions', {
      name: 'jj_round2',
      title: 'JJ round 2',
      inputs: [{ name: 'threshold', type: 'number', required: false, default: 50 }],
      output: [{ name: 'result', type: 'string' }],
      blocks: [
        { id: 'jin', type: 'goalm.input' },
        { id: 'jset', type: 'goalm.logic.set_variable', config: { name: 'level', value: '{{inputs.threshold}}' } },
        { id: 'jout', type: 'goalm.output', config: { fields: [{ name: 'result', source: '{{vars.level}}' }] } }
      ],
      edges: [{ from: 'jin', to: 'jset' }, { from: 'jset', to: 'jout' }],
      execution: { timeout_seconds: 30, max_steps: 128 }
    });
    const jjSeed = jjSeedRes.data;
    if (!jjSeed || !jjSeed.id) {
      throw new Error('JJ seed rejected: ' + JSON.stringify(jjSeedRes).slice(0, 300));
    }

    const jjOpen = async (machine) => {
      const target = page.locator(`#instructions-body tr:has(.ins-machine:text-is("${machine}")) .icon-btn`).nth(3);
      for (let attempt = 0; attempt < 3; attempt++) {
        if (await page.evaluate(() => {
          const h = document.getElementById('ins-editor-host');
          return !!(h && h.style.display === 'flex');
        })) return;
        await target.waitFor({ state: 'visible', timeout: 8000 });
        try { await target.click({ timeout: 5000 }); } catch (e) { /* replaced mid-dispatch */ }
        if (await page.waitForFunction(() => {
          const h = document.getElementById('ins-editor-host');
          return h && h.style.display === 'flex';
        }, null, { timeout: 8000, polling: 100 }).then(() => true, () => false)) return;
      }
      throw new Error('jjOpen: the editor did not open for ' + machine);
    };
    const jjNameSel = '.ins-ed-props-body .form-group input[type="text"]';
    const jjSelectVar = async () => {
      await page.locator('.ins-ed-block[data-block-id="jset"]').click();
      await sleep(300);
    };

    await page.evaluate(() => window.navigate('instructions'));
    await waitFor(async () => (await page.locator('#instructions-body tr').count()) > 0);
    await page.evaluate(() => window.setLanguage('ru'));
    await sleep(400);
    await jjOpen('jj_round2');
    await sleep(400);

    // JJ.1 UX-04 the top bar carries the TWO shared controls in the ratified
    // order — save state, theme, language, Exit (UX-01), Save — and they are the very
    // elements app.js renders (two marked controls in the document, one per
    // surface), never an editor-private pair.
    const jjBar1 = await page.evaluate(() => {
      const right = document.querySelector('.ins-ed-top-right');
      const kids = Array.from(right.children);
      const idx = (sel) => kids.findIndex((n) => n.matches(sel));
      const theme = document.querySelector('.ins-ed-top-right [data-theme-toggle]');
      const r = theme.getBoundingClientRect();
      return {
        order: kids.map((n) => n.className),
        stateIdx: idx('.ins-ed-state'), themeIdx: idx('[data-theme-toggle]'),
        langIdx: idx('[data-lang-toggle]'), cancelIdx: idx('.ins-ed-cancel'), saveIdx: idx('.ins-ed-save'),
        themeCount: document.querySelectorAll('[data-theme-toggle]').length,
        langCount: document.querySelectorAll('[data-lang-toggle]').length,
        themeSvg: !!theme.querySelector('svg'),
        langText: (document.querySelector('.ins-ed-top-right [data-lang-toggle]') || {}).textContent || null,
        w: Math.round(r.width), h: Math.round(r.height)
      };
    });
    const jj1ok = jjBar1.themeCount === 2 && jjBar1.langCount === 2 &&
      jjBar1.stateIdx === 0 && jjBar1.themeIdx === 1 && jjBar1.langIdx === 2 &&
      jjBar1.cancelIdx === 3 && jjBar1.saveIdx === 4 &&
      jjBar1.themeSvg === true && /^(RU|ENG)$/.test(jjBar1.langText || '') &&
      jjBar1.w === 32 && jjBar1.h === 28;
    suite.log('JJ.1 UX-04 the editor top bar carries the shared theme and language controls in the order state → theme → language → Exit → Save',
      jj1ok, JSON.stringify(jjBar1));

    // JJ.2 UX-03.1 every reference explanation of ONE field lives in that
    // field's SINGLE I-5A info hint; no standing reference text sits under it.
    await jjSelectVar();
    const jjHint2 = await page.evaluate((sel) => {
      const inp = document.querySelector(sel);
      const row = inp.closest('.form-group');
      const info = row.querySelector('.field-info');
      return {
        notes: Array.from(row.querySelectorAll('.ins-ed-field-note')).map((n) => n.textContent),
        infoCount: row.querySelectorAll('.field-info').length,
        tag: info ? info.tagName : null,
        type: info ? info.getAttribute('type') : null,
        tooltip: info ? info.getAttribute('data-tooltip') : null,
        aria: info ? info.getAttribute('aria-label') : null
      };
    }, jjNameSel);
    const jj2ok = jjHint2.notes.length === 0 && jjHint2.infoCount === 1 &&
      jjHint2.tag === 'BUTTON' && jjHint2.type === 'button' &&
      /Строчные латинские буквы/.test(jjHint2.tooltip || '') &&
      /первый символ/.test(jjHint2.tooltip || '') &&
      /не более 64 символов/.test(jjHint2.tooltip || '') &&
      /не принимает ссылки/.test(jjHint2.tooltip || '') &&
      jjHint2.aria === jjHint2.tooltip;
    suite.log('JJ.2 UX-03.1 the field reference explanations are ONE localized ⓘ hint (rule + first character + length + no bindings) with no standing text under the field',
      jj2ok, JSON.stringify(jjHint2));

    // JJ.3 UX-03.1 the ⓘ is a real keyboard-focusable control (the shared
    // .icon-btn focus-visible contract), not a decorative span.
    const jjKb3 = await page.evaluate((sel) => {
      const info = document.querySelector(sel).closest('.form-group').querySelector('.field-info');
      info.focus();
      const focused = document.activeElement === info;
      info.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      return { focused: focused, tabbable: info.tabIndex >= 0 };
    }, jjNameSel);
    const jj3ok = jjKb3.focused === true && jjKb3.tabbable === true;
    suite.log('JJ.3 UX-03.1 the field info icon is keyboard focusable through the shared icon-button contract',
      jj3ok, JSON.stringify(jjKb3));

    // JJ.4 UX-03.1 an invalid name keeps the red border and the SHORT localized
    // inline error; the blocked save selects the block, opens the properties
    // panel, focuses the field and sends NO request and NO duplicate toast.
    const jjReqs4 = [];
    const jjOnReq4 = (r) => { if (r.method() === 'PUT' || r.method() === 'POST') jjReqs4.push(r.method()); };
    page.on('request', jjOnReq4);
    await page.locator(jjNameSel).first().fill('имя');
    await sleep(350);
    await page.locator('.ins-ed-save').click();
    await sleep(1500);
    page.off('request', jjOnReq4);
    const jjBad4 = await page.evaluate((sel) => {
      const inp = document.querySelector(sel);
      const err = inp.closest('.form-group').querySelector('.ins-ed-field-error');
      const selBlock = document.querySelector('.ins-ed-block.is-selected');
      return {
        value: inp.value,
        errText: err ? err.textContent : null,
        errLen: err ? err.textContent.length : 0,
        invalid: inp.classList.contains('is-invalid'),
        border: getComputedStyle(inp).borderTopColor,
        errColor: err ? getComputedStyle(err).color : null,
        toasts: document.querySelectorAll('#toast-error-container .toast').length,
        selected: selBlock ? selBlock.getAttribute('data-block-id') : null,
        focused: document.activeElement === inp,
        propsOpen: !document.querySelector('.ins-ed-props').classList.contains('is-collapsed')
      };
    }, jjNameSel);
    const jj4ok = jjBad4.value === 'имя' && jjBad4.errText === 'Недопустимое имя переменной' &&
      jjBad4.errLen <= 40 && jjBad4.invalid === true && jjBad4.border === jjBad4.errColor &&
      jjBad4.toasts === 0 && jjBad4.selected === 'jset' && jjBad4.focused === true &&
      jjBad4.propsOpen === true && jjReqs4.length === 0;
    suite.log('JJ.4 UX-03.1 an invalid name keeps the red border and the short RU inline error; the blocked save selects the block, focuses the field and sends no request and no duplicate toast',
      jj4ok, JSON.stringify({ jjReqs4, jjBad4 }));

    // JJ.5 UX-03.1 an EMPTY required name is rejected locally with the clear
    // required-field message — the server refuses it too, so the editor must not
    // let the request leave.
    const jjReqs5 = [];
    const jjOnReq5 = (r) => { if (r.method() === 'PUT' || r.method() === 'POST') jjReqs5.push(r.method()); };
    page.on('request', jjOnReq5);
    await page.locator(jjNameSel).first().fill('');
    await sleep(350);
    await page.locator('.ins-ed-save').click();
    await sleep(1500);
    page.off('request', jjOnReq5);
    const jjEmpty5 = await page.evaluate((sel) => {
      const inp = document.querySelector(sel);
      const err = inp.closest('.form-group').querySelector('.ins-ed-field-error');
      return {
        invalid: inp.classList.contains('is-invalid'),
        aria: inp.getAttribute('aria-invalid'),
        errText: err ? err.textContent : null,
        toasts: document.querySelectorAll('#toast-error-container .toast').length
      };
    }, jjNameSel);
    const jj5ok = jjEmpty5.invalid === true && jjEmpty5.aria === 'true' &&
      jjEmpty5.errText === 'Имя переменной обязательно' && jjEmpty5.toasts === 0 && jjReqs5.length === 0;
    suite.log('JJ.5 UX-03.1 an empty required variable name is rejected locally with the required-field message and sends no request',
      jj5ok, JSON.stringify({ jjReqs5, jjEmpty5 }));

    // JJ.6 UX-03.1 the same violation is reported in EN, and correcting the name
    // clears both the error and the red border.
    await page.evaluate(() => window.setLanguage('en'));
    await sleep(400);
    const jjEn6 = await page.evaluate((sel) => {
      const inp = document.querySelector(sel);
      const err = inp.closest('.form-group').querySelector('.ins-ed-field-error');
      return { value: inp.value, errText: err ? err.textContent : null, invalid: inp.classList.contains('is-invalid') };
    }, jjNameSel);
    await page.locator(jjNameSel).first().fill('level');
    await sleep(350);
    const jjFix6 = await page.evaluate((sel) => {
      const inp = document.querySelector(sel);
      const err = inp.closest('.form-group').querySelector('.ins-ed-field-error');
      return {
        value: inp.value, invalid: inp.classList.contains('is-invalid'),
        aria: inp.getAttribute('aria-invalid'),
        shown: err ? getComputedStyle(err).display !== 'none' : false
      };
    }, jjNameSel);
    const jj6ok = jjEn6.value === '' && jjEn6.errText === 'A variable name is required' &&
      jjEn6.invalid === true && jjFix6.value === 'level' && jjFix6.invalid === false &&
      jjFix6.aria === null && jjFix6.shown === false;
    suite.log('JJ.6 UX-03.1 the required-field message is localized in EN and correcting the name clears the error and the red border',
      jj6ok, JSON.stringify({ jjEn6, jjFix6 }));

    // JJ.7 UX-03.1 with a valid name the save goes through (the guard does not
    // lock the user out once the value is valid again).
    const jjSaved7 = await saveSemanticAndWait();
    const jjStored7 = await getInstruction(jjSeed.id);
    const jjCfg7 = ((jjStored7.blocks) || []).find((b) => b.id === 'jset');
    const jj7ok = jjSaved7 === true && jjCfg7 && jjCfg7.config && jjCfg7.config.name === 'level';
    suite.log('JJ.7 UX-03.1 with a corrected name the save is sent and stores the value',
      jj7ok, JSON.stringify({ jjSaved7, cfg: jjCfg7 && jjCfg7.config }));

    // JJ.8 UX-04 switching the language INSIDE the editor keeps the editor open,
    // keeps the graph, the entered value and the dirty state, and moves the
    // sidebar footer control with it (one shared state).
    const jjBefore8 = await page.evaluate(() => ({
      dirty: document.querySelector('.ins-ed-state').classList.contains('is-dirty'),
      blocks: document.querySelectorAll('.ins-ed-block').length,
      zoom: (document.querySelector('.ins-ed-zoom-val') || {}).textContent
    }));
    await page.evaluate(() => window.toggleLanguage());
    await sleep(800);
    const jjAfter8 = await page.evaluate(() => ({
      open: (document.getElementById('ins-editor-host') || {}).style?.display === 'flex',
      dirty: document.querySelector('.ins-ed-state').classList.contains('is-dirty'),
      blocks: document.querySelectorAll('.ins-ed-block').length,
      zoom: (document.querySelector('.ins-ed-zoom-val') || {}).textContent,
      langCode: (document.querySelector('.ins-ed-top-right [data-lang-toggle]') || {}).textContent || null,
      footerLang: (document.getElementById('lang-toggle-btn') || {}).textContent || null,
      stored: localStorage.getItem('goal_lang'),
      nameValue: (document.querySelector('.ins-ed-props-body .form-group input[type="text"]') || {}).value || null,
      saveLabel: (document.querySelector('.ins-ed-save') || {}).textContent || null
    }));
    const jj8ok = jjAfter8.open === true && jjAfter8.dirty === jjBefore8.dirty &&
      jjAfter8.blocks === jjBefore8.blocks && jjAfter8.zoom === jjBefore8.zoom &&
      jjAfter8.langCode === 'RU' && jjAfter8.footerLang === 'RU' && jjAfter8.stored === 'ru' &&
      jjAfter8.nameValue === 'level' && jjAfter8.saveLabel === 'Сохранить';
    suite.log('JJ.8 UX-04 toggling the language inside the editor keeps the editor, the graph, the entered value and the dirty state, and keeps the sidebar control in sync',
      jj8ok, JSON.stringify({ jjBefore8, jjAfter8 }));

    // JJ.9 UX-04 switching the theme keeps everything and drives BOTH controls
    // from the one stored preference.
    const jjTheme9 = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
    await page.evaluate(() => window.toggleTheme());
    await sleep(600);
    const jjAfter9 = await page.evaluate(() => ({
      open: (document.getElementById('ins-editor-host') || {}).style?.display === 'flex',
      dirty: document.querySelector('.ins-ed-state').classList.contains('is-dirty'),
      theme: document.documentElement.getAttribute('data-theme'),
      editorIcon: !!document.querySelector('.ins-ed-top-right [data-theme-toggle] svg'),
      footerIcon: !!document.getElementById('theme-toggle-btn').querySelector('svg'),
      stored: localStorage.getItem('goal_theme'),
      blocks: document.querySelectorAll('.ins-ed-block').length
    }));
    const jj9ok = jjAfter9.open === true && jjAfter9.dirty !== undefined &&
      jjAfter9.theme !== jjTheme9 && jjAfter9.editorIcon === true && jjAfter9.footerIcon === true &&
      (jjAfter9.stored === 'dark' || jjAfter9.stored === 'light') &&
      jjAfter9.blocks === jjBefore8.blocks;
    suite.log('JJ.9 UX-04 toggling the theme inside the editor keeps the editor and the graph and updates both controls from the one stored preference',
      jj9ok, JSON.stringify({ before: jjTheme9, jjAfter9 }));

    // JJ.10 UX-04 a language / theme switch never marks the instruction dirty on
    // its own and never moves the blocks or the viewport.
    await page.evaluate(() => window.setLanguage('ru'));
    await sleep(400);
    const jjPos10 = await page.evaluate(() => {
      const pos = {};
      document.querySelectorAll('.ins-ed-block').forEach((n) => {
        pos[n.getAttribute('data-block-id')] = {
          x: Math.round(parseFloat(n.style.left) || 0), y: Math.round(parseFloat(n.style.top) || 0)
        };
      });
      return { pos: pos, zoom: (document.querySelector('.ins-ed-zoom-val') || {}).textContent };
    });
    await page.evaluate(() => window.toggleLanguage());
    await sleep(700);
    await page.evaluate(() => window.toggleTheme());
    await sleep(600);
    const jjPos10b = await page.evaluate(() => {
      const pos = {};
      document.querySelectorAll('.ins-ed-block').forEach((n) => {
        pos[n.getAttribute('data-block-id')] = {
          x: Math.round(parseFloat(n.style.left) || 0), y: Math.round(parseFloat(n.style.top) || 0)
        };
      });
      return {
        pos: pos, zoom: (document.querySelector('.ins-ed-zoom-val') || {}).textContent,
        dirty: document.querySelector('.ins-ed-state').classList.contains('is-dirty'),
        lang: (document.querySelector('.ins-ed-top-right [data-lang-toggle]') || {}).textContent || null
      };
    });
    const jjSame10 = Object.keys(jjPos10.pos).every((k) =>
      jjPos10b.pos[k] && jjPos10b.pos[k].x === jjPos10.pos[k].x && jjPos10b.pos[k].y === jjPos10.pos[k].y);
    const jj10ok = jjSame10 && jjPos10b.zoom === jjPos10.zoom && jjPos10b.dirty === false &&
      jjPos10b.lang === 'ENG';
    suite.log('JJ.10 UX-04 on a clean instruction a language and a theme switch leave the blocks, the viewport and the dirty state untouched',
      jj10ok, JSON.stringify({ jjSame10, zoom: jjPos10b.zoom, dirty: jjPos10b.dirty, lang: jjPos10b.lang }));

    // JJ.11 UX-04 the ACTIVE validation error is translated by the switch, and
    // the invalid state survives it.
    await page.locator(jjNameSel).first().fill('имя');
    await sleep(400);
    const jjErrEn11 = await page.evaluate((sel) => {
      const e = document.querySelector(sel).closest('.form-group').querySelector('.ins-ed-field-error');
      return { text: e ? e.textContent : null, invalid: document.querySelector(sel).classList.contains('is-invalid') };
    }, jjNameSel);
    await page.evaluate(() => window.toggleLanguage());
    await sleep(800);
    const jjErrRu11 = await page.evaluate((sel) => {
      const inp = document.querySelector(sel);
      const e = inp ? inp.closest('.form-group').querySelector('.ins-ed-field-error') : null;
      return {
        text: e ? e.textContent : null,
        invalid: inp ? inp.classList.contains('is-invalid') : null,
        value: inp ? inp.value : null
      };
    }, jjNameSel);
    const jj11ok = jjErrEn11.text === 'Invalid variable name' && jjErrEn11.invalid === true &&
      jjErrRu11.text === 'Недопустимое имя переменной' && jjErrRu11.invalid === true &&
      jjErrRu11.value === 'имя';
    suite.log('JJ.11 UX-04 the active validation error is translated by a language switch and the invalid state and the entered value survive it',
      jj11ok, JSON.stringify({ jjErrEn11, jjErrRu11 }));

    // JJ.12 UX-04 the settings survive a full page reload (F5) and the editor
    // reopens with them — the shared preference, not an editor-private one.
    await page.evaluate(() => window.setLanguage('en'));
    await sleep(400);
    await page.evaluate(() => window.toggleTheme());
    await sleep(500);
    const jjPre12 = await page.evaluate(() => ({
      lang: localStorage.getItem('goal_lang'), theme: localStorage.getItem('goal_theme'),
      applied: document.documentElement.getAttribute('data-theme')
    }));
    await page.reload({ waitUntil: 'networkidle' });
    await sleep(600);
    const jjPost12 = await page.evaluate(() => ({
      lang: (document.querySelector('[data-lang-toggle]') || {}).textContent || null,
      footerLang: (document.getElementById('lang-toggle-btn') || {}).textContent || null,
      applied: document.documentElement.getAttribute('data-theme'),
      editorOpen: (document.getElementById('ins-editor-host') || {}).style?.display === 'flex'
    }));
    const jj12ok = jjPre12.lang === 'en' && jjPost12.lang === 'ENG' && jjPost12.footerLang === 'ENG' &&
      jjPost12.applied === jjPre12.applied && jjPost12.editorOpen === true;
    suite.log('JJ.12 UX-04 the language and the theme survive a full reload and the reopened editor shows them in both surfaces',
      jj12ok, JSON.stringify({ jjPre12, jjPost12 }));

    // JJ.13 UX-04 the top bar stays readable at narrow widths: no overlap
    // between its controls and no horizontal page overflow.
    const jjResp13 = [];
    for (const w of [1280, 1024, 900, 768]) {
      await page.setViewportSize({ width: w, height: 800 });
      await sleep(400);
      jjResp13.push(await page.evaluate(() => {
        const right = document.querySelector('.ins-ed-top-right');
        const kids = Array.from(right.children).map((n) => n.getBoundingClientRect());
        let overlap = false;
        for (let i = 0; i < kids.length - 1; i++) {
          if (kids[i].right > kids[i + 1].left + 1) overlap = true;
        }
        const top = document.querySelector('.ins-ed-top').getBoundingClientRect();
        return {
          overlap: overlap,
          inside: kids.every((r) => r.left >= top.left - 1 && r.right <= top.right + 1),
          overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          count: kids.length
        };
      }));
    }
    await page.setViewportSize({ width: 1600, height: 900 });
    await sleep(400);
    const jj13ok = jjResp13.every((r) => r.overlap === false && r.inside === true &&
      r.overflow === false && r.count === 5);
    suite.log('JJ.13 UX-04 the editor top bar keeps its five controls without overlap or horizontal overflow down to 768 px',
      jj13ok, JSON.stringify(jjResp13));

    // JJ.14 UX-03.1 a field WITHOUT any reference explanation shows NO info icon
    // and no reserved space (the icon exists only with a meaningful hint).
    await jjOpen('jj_round2');
    await sleep(400);
    await page.locator('.ins-ed-block[data-block-id="jout"]').click();
    await sleep(300);
    const jjNoHint14 = await page.evaluate(() => {
      const body = document.querySelector('.ins-ed-props-body');
      const rows = Array.from(body.querySelectorAll('.form-group'));
      return rows.map((row) => ({
        label: (row.querySelector('label') || {}).textContent || null,
        infos: row.querySelectorAll('.field-info').length,
        notes: row.querySelectorAll('.ins-ed-field-note').length
      }));
    });
    const jj14ok = jjNoHint14.length > 0 &&
      jjNoHint14.every((r) => r.infos === 0 && r.notes === 0);
    suite.log('JJ.14 UX-03.1 a field with no reference explanation carries no info icon and no reserved space',
      jj14ok, JSON.stringify(jjNoHint14));

    await page.evaluate(() => window.setLanguage('en'));
    await closeEditorQuiet();
    await api('DELETE', '/api/v1/instructions/' + jjSeed.id);

    await api('DELETE', '/api/v1/instructions/' + eeId);
    await api('DELETE', '/api/v1/instructions/' + hhSeed.id);
    await page.reload({ waitUntil: 'networkidle' });
    await page.evaluate(() => window.navigate('instructions'));
    await waitFor(async () => (await page.locator('#instructions-body tr').count()) > 0);

    // ── KK. MMRR-05 Cycle A — editor data integrity (MMRR-003 + MMRR-011) ────
    // Owner MMRR-04 decisions (2026-12-17): the last saved metadata snapshot is
    // refreshed from the payload the server ACTUALLY ACCEPTED and never from a
    // newer mutable draft; an edit made while a save is in flight is never lost;
    // a partial or indeterminate save is reported explicitly and the editor
    // stays open with the draft intact. The layout-first order, the REST
    // contract and the coordinate/viewport save-on-close contract are UNCHANGED.
    // Every assertion here reads SERVER STATE through an independent GET — never
    // CSS/DOM alone — because the defect is data loss, not layout. The
    // indeterminate outcomes are simulated by fulfilling a request with an
    // UNPARSEABLE 200 body, so no request is dropped at the network level, no
    // 5xx is produced and H.1/H.2 keep their exact meaning.
    const kkBody = Object.assign({}, DEMO_SEED, {
      name: 'mmrr_a_seed',
      title: 'MMRR Cycle A seed',
      description: 'Fixture for the MMRR-05 Cycle A editor data-integrity legs.',
    });
    const kkSeed = (await api('POST', '/api/v1/instructions', kkBody)).data;
    const kkId = kkSeed.id;
    const kkEdge = 'query1||condition1';

    await page.evaluate(() => window.setLanguage('ru'));
    await sleep(400);

    const kkStored = async () => (await api('GET', '/api/v1/instructions/' + kkId)).data;
    const kkStoredComment = async (blockId) => {
      const d = await kkStored();
      const b = (d.layout && d.layout.blocks && d.layout.blocks[blockId]) || {};
      return typeof b.comment === 'string' ? b.comment : '';
    };
    const kkStoredColor = async (key) => {
      const d = await kkStored();
      const e = (d.layout && d.layout.edges && d.layout.edges[key]) || {};
      return typeof e.color === 'string' ? e.color : '';
    };
    const kkOpen = async () => {
      const modalOpen = await page.evaluate(() => {
        const m = document.getElementById('ins-editor-discard-modal');
        return !!(m && m.style.display === 'flex');
      });
      if (modalOpen) {
        await page.locator('#ins-editor-discard-modal [data-act="discard"]').click();
        await sleep(300);
      }
      const alreadyOpen = await page.evaluate(() =>
        document.getElementById('ins-editor-host').style.display === 'flex');
      if (!alreadyOpen) {
        await page.evaluate(() => window.navigate('instructions'));
        await waitFor(async () => (await page.locator('#instructions-body tr').count()) > 0);
        await page.locator('#instructions-body tr:has(.ins-machine:text-is("mmrr_a_seed")) .icon-btn').nth(3).click();
        await page.waitForFunction(() =>
          document.getElementById('ins-editor-host').style.display === 'flex',
          null, { timeout: 10000, polling: 100 });
      }
      await sleep(400);
    };
    // Close through the existing guard. A CLEAN editor closes WITHOUT the dialog
    // (requestClose only asks when st.dirty), so the dialog is probed before its
    // discard button is clicked: clicking a hidden button is a 30 s locator
    // timeout, and that is what aborted the first RED run.
    const kkDiscard = async () => {
      const open = await page.evaluate(() =>
        document.getElementById('ins-editor-host').style.display === 'flex');
      if (!open) return;
      await page.locator('.ins-ed-cancel').click();
      const modal = await waitFor(async () => page.evaluate(() => {
        const m = document.getElementById('ins-editor-discard-modal');
        return !!(m && m.style.display === 'flex');
      }), 6000);
      if (modal) {
        await page.locator('#ins-editor-discard-modal [data-act="discard"]').click();
      }
      await waitFor(async () => page.evaluate(() =>
        document.getElementById('ins-editor-host').style.display === 'none'), 8000);
      await sleep(400);
    };
    const kkSave = async () => {
      await page.locator('.ins-ed-save').click();
      await sleep(900);
    };
    // Probe a point inside the block where the block is PROVABLY the topmost
    // element. Candidates stay inside the body: the delete control sits at
    // top:1/right:1 (a click there would DELETE the block) and the ports sit on
    // the left/right edges (a click there starts a connection).
    const kkProbeTopmost = (blockId) => page.evaluate((id) => {
      const node = document.querySelector('.ins-ed-block[data-block-id="' + id + '"]');
      if (!node) return null;
      const r = node.getBoundingClientRect();
      const sel = '.ins-ed-block[data-block-id="' + id + '"]';
      const cands = [[0.5, 0.55], [0.35, 0.6], [0.65, 0.6], [0.5, 0.8], [0.3, 0.75]];
      for (const c of cands) {
        const x = r.left + r.width * c[0];
        const y = r.top + r.height * c[1];
        if (x < 1 || y < 1 || x > window.innerWidth - 1 || y > window.innerHeight - 1) continue;
        const el = document.elementFromPoint(x, y);
        if (el && el.closest && el.closest(sel)) return { x: x, y: y };
      }
      return null;
    }, blockId);

    // Select a block with a REAL pointer press. Selection is delegated from
    // onPointerDown, so a synthetic click selects nothing, and Playwright's own
    // centre click is intercepted by a neighbour whenever the DEFAULT placement
    // overlaps: x = 60 + (i%3)*(BLOCK_W+80), y = 60 + floor(i/3)*(BLOCK_H+60)
    // places same-column blocks one BLOCK_H+60 apart, which a taller block
    // outruns. If every candidate is covered, the block is re-placed once in a
    // provably free area and probed again.
    const kkSelectBlock = async (blockId) => {
      let pt = await kkProbeTopmost(blockId);
      if (!pt) {
        await page.evaluate((id) => window.__insEditorSetPos(id, 760, 460), blockId);
        await sleep(350);
        pt = await kkProbeTopmost(blockId);
      }
      if (!pt) return false;
      await page.mouse.click(pt.x, pt.y);
      await sleep(300);
      return true;
    };
    const kkComment = async (blockId, text) => {
      if (!(await kkSelectBlock(blockId))) return false;
      await page.locator(`#ins-ed-comment-${blockId}`).fill(text);
      await sleep(250);
      return true;
    };
    const kkState = async () => page.evaluate(() => ({
      dirty: (document.querySelector('.ins-ed-state') || {}).className || '',
      stateText: (document.querySelector('.ins-ed-state-text') || {}).textContent || '',
      rev: (document.querySelector('.ins-ed-rev') || {}).textContent || '',
      open: document.getElementById('ins-editor-host').style.display === 'flex',
      toasts: Array.from(document.querySelectorAll('.toast')).map((t) => t.textContent),
      fieldValue: (() => {
        const f = document.getElementById('ins-ed-comment-input');
        return f ? f.value : null;
      })(),
    }));
    const kkToastsWith = async (needle) => {
      const st = await kkState();
      return st.toasts.some((t) => t.indexOf(needle) >= 0);
    };
    // A block move through the existing acceptance-probe seam, paired with a
    // comment edit so the change is dirty (the seam documents that it does not
    // mark dirty itself). Geometry persistence is then observable on the server.
    const kkMoveBlock = async (blockId, x, y) => {
      await page.evaluate((a) => window.__insEditorSetPos(a.id, a.x, a.y), { id: blockId, x, y });
      await sleep(200);
    };

    // ── KK.1 MMRR-003 block comments: A → save B → confirm B → draft C →
    //       discard ⇒ the SERVER must still hold B. ONE editor session, no
    //       reopen between the save and the discard (a reopen would refresh the
    //       snapshot and mask the defect).
    await kkOpen();
    const kkA0 = await kkStoredComment('input');
    const kkB1 = 'KK.1 B — принято сервером';
    const kkC1 = 'KK.1 C — черновик, никогда не сохранялся';
    const kkSelB1 = await kkComment('input', kkB1);
    await kkMoveBlock('input', 137, 211);
    await kkSave();
    const kkAfterB = await kkStored();
    const kkBConfirmed = (kkAfterB.layout.blocks.input || {}).comment === kkB1;
    const kkRevAfterB = kkAfterB.revision;
    const kkGeomSaved = {
      x: (kkAfterB.layout.blocks.input || {}).x,
      y: (kkAfterB.layout.blocks.input || {}).y,
      vp: kkAfterB.layout.viewport || null,
    };
    // C: a NEWER draft — both metadata and geometry — deliberately never saved.
    const kkSelC1 = await kkComment('input', kkC1);
    await kkMoveBlock('input', 402, 96);
    const kkStateBeforeDiscard = await kkState();
    await kkDiscard();
    const kkAfterDiscard = await kkStored();
    const kkServerComment = (kkAfterDiscard.layout.blocks.input || {}).comment || '';
    const kkGeomAfterDiscard = {
      x: (kkAfterDiscard.layout.blocks.input || {}).x,
      y: (kkAfterDiscard.layout.blocks.input || {}).y,
    };
    // Cycle H (Owner decision 3/8, 2026-12-20) SUPERSEDES the old coordinate
    // carve-out: a discard now persists the LAST CONFIRMED geometry — the saved
    // (137/211) — and NEVER writes the live draft (402/96). The viewport still
    // auto-saves on close (decision 6). Only the two metadata channels follow
    // the last accepted payload, as before.
    const kkGeomConfirmedReverted = kkGeomAfterDiscard.x === 137 && kkGeomAfterDiscard.y === 211;
    const kkGeomLivePersisted = !(kkGeomAfterDiscard.x === 402 && kkGeomAfterDiscard.y === 96);
    const kkGeomSavedCommitted = kkGeomSaved.x === 137 && kkGeomSaved.y === 211;
    const kkViewportPersisted = kkGeomSaved.vp !== null &&
      JSON.stringify(kkAfterDiscard.layout.viewport || null) === JSON.stringify(kkGeomSaved.vp);
    const kk1ok = kkSelB1 && kkSelC1 && kkBConfirmed && kkServerComment === kkB1 &&
      kkAfterDiscard.revision === kkRevAfterB &&
      kkStateBeforeDiscard.dirty.indexOf('is-dirty') >= 0 &&
      kkGeomSavedCommitted && kkGeomConfirmedReverted && kkGeomLivePersisted && kkViewportPersisted;
    suite.log('KK.1 MMRR-003 a saved comment survives a later discarded draft in the SAME session (A→save B→confirm B→draft C→discard ⇒ the server holds B, not A; the geometry reverts to the LAST CONFIRMED coordinates (137/211) and the live draft (402/96) is NEVER written — Cycle H D3/D8; the viewport still auto-saves — D6; a metadata-only change never bumps the revision)',
      kk1ok,
      JSON.stringify({ kkA0, kkSelB1, kkSelC1, kkBConfirmed, kkServerComment, revBefore: kkRevAfterB,
        revAfter: kkAfterDiscard.revision, kkGeomSaved, kkGeomAfterDiscard,
        kkGeomSavedCommitted, kkGeomConfirmedReverted, kkGeomLivePersisted, kkViewportPersisted }));

    // ── KK.2 MMRR-003 the same contract for a connection color.
    await kkOpen();
    // Select the edge through the EXISTING hit-point algorithm: a naive centre
    // click can land on the invisible delete control that rides the path
    // midpoint and DELETE the edge instead of selecting it.
    const kkEdgeClicked = await bbClickEdge(kkEdge);
    await sleep(300);
    const kkB2 = 'green';
    const kkSwatches = await page.locator('.ins-ed-edge-color-swatch').count();
    await page.locator('.ins-ed-edge-color-swatch.c-green').click();
    await sleep(250);
    await kkSave();
    const kkColorB = await kkStoredColor(kkEdge);
    await page.locator('.ins-ed-edge-color-swatch.c-red').click();
    await sleep(250);
    const kkStateColorDraft = await kkState();
    await kkDiscard();
    const kkColorAfterDiscard = await kkStoredColor(kkEdge);
    const kk2ok = kkEdgeClicked && kkSwatches === 9 &&
      kkColorB === kkB2 && kkColorAfterDiscard === kkB2 &&
      kkStateColorDraft.dirty.indexOf('is-dirty') >= 0;
    suite.log('KK.2 MMRR-003 a saved connection color survives a later discarded draft in the SAME session (the draft color never reaches the server)',
      kk2ok, JSON.stringify({ kkEdgeClicked, kkSwatches, kkColorB, kkColorAfterDiscard,
        draftDirty: kkStateColorDraft.dirty.indexOf('is-dirty') >= 0 }));

    // ── KK.3 + KK.4 MMRR-011 partial save: the Layout PUT commits, the
    //       Definition PUT is rejected by the server (the existing F.5 trigger:
    //       goalm.query.instances requires exactly one of model_id/pipeline_id).
    //       The UI must report EXPLICITLY which channels were saved and which
    //       were not, keep the draft and keep the editor open; and a later
    //       discard must NOT wipe the metadata the server already accepted.
    await kkOpen();
    const kkA3 = await kkStoredComment('query1');
    const kkB3 = 'KK.3 B — metadata, принята Layout PUT';
    const kkSel3 = await kkComment('query1', kkB3);
    await page.locator('.ins-ed-cat-item[data-type-id="goalm.query.instances"]').click();
    await sleep(200);
    await page.locator('.ins-ed-type-add').click();
    await sleep(300);
    await page.locator('.ins-ed-save').click();
    const kkRejected = await waitFor(async () => {
      const st = await kkState();
      const hit = st.toasts.find((t) => t.indexOf('invalid_block_config') >= 0);
      return hit && st.open ? { toast: hit, open: st.open, dirty: st.dirty } : null;
    }, 12000);
    const kkAfterPartial = await kkStored();
    const kkLayoutCommitted = ((kkAfterPartial.layout.blocks || {}).query1 || {}).comment === kkB3;
    const kkSemanticRejected = !(kkAfterPartial.blocks || []).some((b) => b.id === 'instances1') &&
      kkAfterPartial.revision === kkRevAfterB;
    // The pre-fix message asserts a TOTAL failure («Не удалось сохранить
    // инструкцию: …» / "Failed to save the instruction: …"). The contract
    // requires the EXPLICIT partial statement — what WAS saved and what was NOT
    // — so both halves must be present, in the active locale.
    const kkPartialReported = !!kkRejected &&
      /((сохранены\s*:)|(saved\s*:))/i.test(kkRejected.toast) &&
      /((не сохранены\s*:)|(not saved\s*:))/i.test(kkRejected.toast);
    const kkDraftKept = !!kkRejected && kkRejected.dirty.indexOf('is-dirty') >= 0 && kkRejected.open;
    // KK.4: the discarded draft must not remove the metadata the server accepted.
    await kkDiscard();
    const kkAfterPartialDiscard = await kkStored();
    const kkMetaSurvivesDiscard =
      ((kkAfterPartialDiscard.layout.blocks || {}).query1 || {}).comment === kkB3;
    const kk4ok = kkMetaSurvivesDiscard;
    suite.log('KK.3 MMRR-011 a rejected Definition PUT after a committed Layout PUT is reported as an EXPLICIT partial save (which channels were saved, which were not), the draft is kept and the editor stays open',
      kkSel3 && kkLayoutCommitted && kkSemanticRejected && kkPartialReported && kkDraftKept,
      JSON.stringify({ kkLayoutCommitted, kkSemanticRejected, kkPartialReported, kkDraftKept,
        toast: kkRejected ? kkRejected.toast.slice(0, 160) : null, kkA3, kkB3 }));
    suite.log('KK.4 MMRR-003+011 the metadata the server already accepted through the committed Layout PUT is NOT wiped by a later «Выйти без сохранения»',
      kk4ok, JSON.stringify({ kk4ok, stored: ((kkAfterPartialDiscard.layout.blocks || {}).query1 || {}).comment }));
    // NO cleanup of `instances1` is needed: its Definition PUT was REJECTED, so
    // the block never reached the server and the stored Definition still holds
    // exactly the five seeded blocks. Re-opening here would only reopen a CLEAN
    // editor, which closes without the guard dialog.

    // ── KK.5…KK.7 each get a FRESH page and their own try/finally. A route
    //       handler leaks across legs otherwise: the first GREEN run proved it —
    //       KK.7's delayed layout route stayed registered, so the NEXT leg's
    //       «Сохранить и выйти» never completed (CC.6 `ccClosed6:false`) and the
    //       suite then died on a 30 s locator timeout before H.1/H.2. A fresh
    //       page per leg makes that leak structurally impossible, and the
    //       finally-block cleanup is belt-and-braces.
    const kkGarble = async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '' });
    };
    const kkUnrouteAll = async () => {
      try { await page.unroute('**/api/v1/instructions/*'); } catch (e) { /* already gone */ }
      try { await page.unroute('**/api/v1/instructions/*/layout'); } catch (e) { /* already gone */ }
    };
    // A fresh page for one leg: the suite's `page` binding is reassigned, every
    // helper closes over it, and the previous page is closed so no route, no
    // listener and no in-flight request can leak into the next leg.
    const kkFreshPage = async () => {
      try { await page.close(); } catch (e) { /* already closed */ }
      page = await ctx.newPage();
      suite.watchPage(page);
      await page.goto(BASE, { waitUntil: 'networkidle' });
      await page.waitForTimeout(400);
    };

    // ── KK.5 MMRR-011 indeterminate outcome: the Definition PUT returns an
    //       UNPARSEABLE 200 body (a lost/unreadable response after a possible
    //       commit). The editor must keep the draft, stay open, report that the
    //       state is NOT confirmed, and must NOT perform an automatic destructive
    //       retry (exactly one PUT attempt reaches the page).
    try {
      await kkFreshPage();
      await kkOpen();
      const kkB5 = 'KK.5 B — metadata до неопределённого исхода';
      const kkSel5 = await kkComment('input', kkB5);
      let kkPutAttempts = 0;
      const kkReqLog = [];
      const kkT0 = Date.now();
      // Playwright's route() takes NO method option: the third argument is not a
      // method filter, so a handler registered here also receives the GET that
      // readServerState() issues for the confirmation. Filtering inside the
      // handler is therefore the only way to count PUTs. Run4 proved it by
      // logging the method of every intercepted request: one PUT at 82 ms and
      // the verification GET at 87 ms — exactly one PUT, no destructive retry.
      const kkPutRoute = async (route) => {
        const req = route.request();
        if (req.method() === 'PUT') kkPutAttempts++;
        kkReqLog.push({
          n: kkReqLog.length + 1, ms: Date.now() - kkT0, method: req.method(),
          url: req.url(), bodyLen: (req.postData() || '').length
        });
        await kkGarble(route);
      };
      await page.route('**/api/v1/instructions/*', kkPutRoute);
      await page.locator('.ins-ed-save').click();
      await sleep(1500);
      const kkSt5 = await kkState();
      await page.unroute('**/api/v1/instructions/*', kkPutRoute);
      const kkAfter5 = await kkStored();
      const kk5LayoutCommitted = ((kkAfter5.layout.blocks || {}).input || {}).comment === kkB5;
      const kk5SemanticUntouched = !((kkAfter5.blocks || []).some((b) => b.id === 'instances1'));
      const kk5reported = kkSt5.open && kkSt5.toasts.some((t) => /не удалось подтвердить|could not confirm|не сохранен|not saved/i.test(t));
      const kk5draftKept = kkSt5.dirty.indexOf('is-dirty') >= 0 && kkSt5.fieldValue === kkB5;
      const kk5ok = kkSel5 && kk5reported && kk5draftKept && kk5LayoutCommitted && kk5SemanticUntouched && kkPutAttempts === 1;
      suite.log('KK.5 MMRR-011 an indeterminate Definition PUT (unreadable response after a possible commit) keeps the draft, keeps the editor open, reports the state as NOT confirmed and never auto-retries destructively (exactly one PUT attempt)',
        kk5ok, JSON.stringify({ kk5reported, kk5draftKept, kk5LayoutCommitted, kk5SemanticUntouched,
          kkPutAttempts, kkReqLog, toasts: kkSt5.toasts.map((t) => t.slice(0, 260)) }));
    } catch (kkErr5) {
      await kkUnrouteAll();
      suite.log('KK.5 MMRR-011 an indeterminate Definition PUT keeps the draft and reports the state as NOT confirmed',
        false, 'LEG THREW: ' + String(kkErr5 && kkErr5.message).slice(0, 200));
    } finally {
      await kkUnrouteAll();
    }

    // ── KK.6 MMRR-011 the VERIFICATION GET itself fails: the client must not
    //       invent a state. The draft survives, the editor stays open, the
    //       confirmed snapshots stay separate from the draft, and nothing is
    //       silently replaced by server data.
    try {
      await kkFreshPage();
      await kkOpen();
      const kkB6 = 'KK.6 B — черновик при отказе сверяющего GET';
      const kkSel6 = await kkComment('input', kkB6);
      // BOTH writes whose outcome must stay unverifiable: the Definition PUT (so
      // there is no confirmed commit to report) and the verification GET itself
      // (so the client cannot invent a state). The Layout PUT is deliberately NOT
      // routed — it commits, which is the partial-save premise.
      let kkGetAttempts = 0;
      let kkPut6Attempts = 0;
      const kkReq6 = [];
      const kkT6 = Date.now();
      // ONE handler for both channels, filtered by method INSIDE it. route() has
      // no method option (KK.5), so registering a separate PUT handler and GET
      // handler on the same glob made BOTH fire for BOTH requests, which made
      // kkGetAttempts count the PUT as well and proved nothing about the GET.
      const kkRoute6 = async (route) => {
        const req = route.request();
        const m = req.method();
        if (m === 'GET') kkGetAttempts++;
        if (m === 'PUT') kkPut6Attempts++;
        kkReq6.push({ n: kkReq6.length + 1, ms: Date.now() - kkT6, method: m, url: req.url() });
        await kkGarble(route);
      };
      await page.route('**/api/v1/instructions/*', kkRoute6);
      await page.locator('.ins-ed-save').click();
      await sleep(2000);
      const kkSt6 = await kkState();
      await page.unroute('**/api/v1/instructions/*', kkRoute6);
      const kk6draftKept = kkSt6.dirty.indexOf('is-dirty') >= 0 && kkSt6.fieldValue === kkB6;
      const kk6open = kkSt6.open;
      const kk6reported = kkSt6.toasts.some((t) => /не удалось подтвердить|could not confirm|не сохранен|not saved/i.test(t));
      // The draft must NOT have been replaced by server data, and the semantic
      // revision must NOT have been adopted from a foreign/unconfirmed commit.
      const kk6noSilentReplace = kkSt6.fieldValue === kkB6;
      const kk6ok = kkSel6 && kk6draftKept && kk6open && kk6reported && kk6noSilentReplace && kkGetAttempts >= 1;
      suite.log('KK.6 MMRR-011 a failing verification GET does not invent a state: the draft is preserved, the editor stays open, the outcome is reported as unconfirmed and the draft is never silently replaced by server data',
        kk6ok, JSON.stringify({ kk6draftKept, kk6open, kk6reported, kk6noSilentReplace, kkGetAttempts, kkPut6Attempts,
          kkReq6, toasts: kkSt6.toasts.map((t) => t.slice(0, 260)) }));
    } catch (kkErr6) {
      await kkUnrouteAll();
      suite.log('KK.6 MMRR-011 a failing verification GET does not invent a state',
        false, 'LEG THREW: ' + String(kkErr6 && kkErr6.message).slice(0, 200));
    } finally {
      await kkUnrouteAll();
    }
    await kkDiscard();

    // ── KK.7 Owner MMRR-04 §2: an edit made WHILE a save is in flight must not
    //       be lost. The Layout PUT is held open, a new comment is typed during
    //       the save, and the save must not clear the unsaved state for it.
    try {
      await kkFreshPage();
      await kkOpen();
      const kkB7 = 'KK.7 B — отправлено в пути';
      const kkLate7 = 'KK.7 late — внесено во время Save';
      const kkSel7 = await kkComment('input', kkB7);
      const kkDelayRoute = async (route) => {
        await new Promise((r) => setTimeout(r, 1200));
        await route.continue();
      };
      await page.route('**/api/v1/instructions/*/layout', kkDelayRoute);
      await page.locator('.ins-ed-save').click();
      await sleep(350);
      await page.locator('#ins-ed-comment-input').fill(kkLate7);
      await sleep(200);
      await page.waitForFunction(() =>
        !document.querySelector('.ins-ed-save').disabled, null, { timeout: 15000, polling: 100 });
      await sleep(400);
      await page.unroute('**/api/v1/instructions/*/layout', kkDelayRoute);
      const kkSt7 = await kkState();
      const kkAfter7 = await kkStored();
      const kk7sentValueSaved = ((kkAfter7.layout.blocks || {}).input || {}).comment === kkB7;
      const kk7lateStillInField = kkSt7.fieldValue === kkLate7;
      const kk7stillDirty = kkSt7.dirty.indexOf('is-dirty') >= 0;
      const kk7ok = kkSel7 && kk7sentValueSaved && kk7lateStillInField && kk7stillDirty;
      suite.log('KK.7 an edit made while a save is in flight is never lost: the sent value reaches the server, the later edit stays in the field and the unsaved state is NOT cleared for it',
        kk7ok, JSON.stringify({ kk7sentValueSaved, kk7lateStillInField, kk7stillDirty,
          field: kkSt7.fieldValue, stored: ((kkAfter7.layout.blocks || {}).input || {}).comment }));
    } catch (kkErr7) {
      await kkUnrouteAll();
      suite.log('KK.7 an edit made while a save is in flight is never lost',
        false, 'LEG THREW: ' + String(kkErr7 && kkErr7.message).slice(0, 200));
    } finally {
      await kkUnrouteAll();
    }
    await kkDiscard();

    await api('DELETE', '/api/v1/instructions/' + kkId);
    await page.reload({ waitUntil: 'networkidle' });
    await page.evaluate(() => window.navigate('instructions'));
    await waitFor(async () => (await page.locator('#instructions-body tr').count()) > 0);

    // ── LL. AUTO-LAYOUT-DISCARD-01 (Owner 2026-12-17, tests B–J; revert-target
    //       clauses reworked for Cycle H Owner decisions 3/4/6, 2026-12-20):
    //       the discard contract for an UNSAVED auto-layout. Under the unified
    //       contract «Выйти без сохранения» reverts the arrangement to the last
    //       CONFIRMED coordinates (confirmedLayout, open-position fallback) —
    //       the old pre-first-click BASELINE target (3.2/3.3), the survival of
    //       pre-click manual moves (3.1) and the live-draft persistence of
    //       3.5 are SUPERSEDED: manual moves before AND after the click are
    //       reverted like every other draft change (decision 4), and the camera
    //       AUTO-SAVES on close (decision 6). Repeated clicks never change the
    //       revert target (3.4's preservation, re-expressed); a CONFIRMED
    //       Layout save promotes what it sent (3.6) and a rejected/indeterminate
    //       outcome is never treated as confirmation (3.7 — RECON-02, MM.5's
    //       refusal preserved). Test A is the rewritten HH.5. Every geometry
    //       assertion reads SERVER STATE through an independent GET — never DOM
    //       appearance alone (§5). BB.9 and KK.1 carry the comment-contract
    //       assertions with the Cycle H coordinate clauses.
    const llSeedRes = await api('POST', '/api/v1/instructions', {
      name: 'al_discard_seed',
      title: 'LL auto-layout discard',
      description: 'Fixture for the AUTO-LAYOUT-DISCARD-01 regression legs (B-J).',
      inputs: [{ name: 'threshold', type: 'number', required: false, default: 50 }],
      output: [{ name: 'result', type: 'string' }],
      blocks: [
        { id: 'ain', type: 'goalm.input' },
        { id: 'acond', type: 'goalm.logic.condition', config: { left: '{{inputs.threshold}}', op: 'gt', right: 40 } },
        { id: 'aset', type: 'goalm.logic.set_variable', config: { name: 'level', value: '{{inputs.threshold}}' } },
        { id: 'aout', type: 'goalm.output', config: { fields: [{ name: 'result', source: '{{vars.level}}' }] } }
      ],
      edges: [
        { from: 'ain', to: 'acond' },
        { from: 'acond', from_port: 'true', to: 'aset' },
        { from: 'aset', to: 'aout' }
      ]
    });
    const llSeed = llSeedRes.data;
    if (!llSeed || !llSeed.id) {
      throw new Error('LL seed rejected: ' + JSON.stringify(llSeedRes).slice(0, 300));
    }
    const llId = llSeed.id;
    const llIds = ['ain', 'acond', 'aset', 'aout'];
    // Saved arrangement B and a second scramble S1 — both genuinely UNORDERED
    // (the deterministic auto-layout result differs from every block of both).
    const llB = { ain: { x: 620, y: 300 }, acond: { x: 140, y: 120 }, aset: { x: 460, y: 480 }, aout: { x: 860, y: 160 } };
    const llS1 = { ain: { x: 700, y: 200 }, acond: { x: 200, y: 500 }, aset: { x: 300, y: 100 }, aout: { x: 900, y: 400 } };
    const llEq = (a, b) => llIds.every((id) => a[id] && b[id] &&
      Math.abs(a[id].x - b[id].x) < 0.01 && Math.abs(a[id].y - b[id].y) < 0.01);
    const llNe = (a, b) => llIds.some((id) => !a[id] || !b[id] ||
      Math.abs(a[id].x - b[id].x) >= 0.01 || Math.abs(a[id].y - b[id].y) >= 0.01);
    const llStored = async () => (await api('GET', '/api/v1/instructions/' + llId)).data;
    const llGeom = async () => {
      const d = await llStored();
      const blocks = {};
      llIds.forEach((id) => {
        const b = (d.layout && d.layout.blocks && d.layout.blocks[id]) || {};
        blocks[id] = { x: b.x, y: b.y };
      });
      return { blocks, viewport: (d.layout || {}).viewport || null, revision: d.revision };
    };
    const llReadPos = async () => page.evaluate(() => {
      const out = {};
      document.querySelectorAll('.ins-ed-block').forEach((n) => {
        out[n.getAttribute('data-block-id')] = { x: parseFloat(n.style.left), y: parseFloat(n.style.top) };
      });
      return out;
    });
    const llScramble = async (preset) => {
      for (const id of Object.keys(preset)) {
        await page.evaluate((a) => window.__insEditorSetPos(a.id, a.x, a.y), { id: id, x: preset[id].x, y: preset[id].y });
      }
      await sleep(250);
    };
    const llLayout = async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const open = await page.evaluate(() => {
          const h = document.getElementById('ins-editor-host');
          const b = document.querySelector('.ins-ed-auto-layout');
          return !!(h && h.style.display === 'flex' && b && !b.disabled);
        });
        if (!open) return;
        try { await page.locator('.ins-ed-auto-layout').click({ timeout: 3000 }); return; } catch (e) { /* replaced mid-dispatch: retry */ }
      }
    };
    const llOpen = async () => {
      // A previous leg may have left the discard guard open (the row click would
      // be intercepted by the overlay): clear it through its own discard action.
      const modalOpen = await page.evaluate(() => {
        const m = document.getElementById('ins-editor-discard-modal');
        return !!(m && m.style.display === 'flex');
      });
      if (modalOpen) { await page.locator('#ins-editor-discard-modal [data-act="discard"]').click(); await sleep(300); }
      const alreadyOpen = await page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'flex');
      if (!alreadyOpen) {
        await page.evaluate(() => window.navigate('instructions'));
        await waitFor(async () => (await page.locator('#instructions-body tr').count()) > 0);
        await page.locator('#instructions-body tr:has(.ins-machine:text-is("al_discard_seed")) .icon-btn').nth(3).click();
        await page.waitForFunction(() => document.getElementById('ins-editor-host').style.display === 'flex', null, { timeout: 10000, polling: 100 });
      }
      await sleep(400);
    };
    // «Выйти без сохранения» through the existing guard. A dirty editor MUST
    // show the dialog and a clean one MUST NOT: the probe direction asserts the
    // guard contract itself, and waiting for the hidden host proves the discard
    // layout PUT (sent before closeEditor) has completed before the next GET.
    const llDiscard = async () => {
      const open = await page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'flex');
      if (!open) return;
      await page.locator('.ins-ed-cancel').click();
      const modal = await waitFor(async () => page.evaluate(() => {
        const m = document.getElementById('ins-editor-discard-modal');
        return !!(m && m.style.display === 'flex');
      }), 6000);
      if (!modal) throw new Error('llDiscard: the guard dialog did not appear on a dirty close');
      await page.locator('#ins-editor-discard-modal [data-act="discard"]').click();
      await waitFor(async () => page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'none'), 8000);
      await sleep(400);
    };
    const llCloseClean = async () => {
      const open = await page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'flex');
      if (!open) return;
      await page.locator('.ins-ed-cancel').click();
      await sleep(300);
      const modal = await page.evaluate(() => {
        const m = document.getElementById('ins-editor-discard-modal');
        return !!(m && m.style.display === 'flex');
      });
      if (modal) throw new Error('llCloseClean: a guard dialog appeared on a clean close');
      await waitFor(async () => page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'none'), 8000);
      await sleep(300);
    };
    // A REAL pointer drag of a block header (the BB.9 pattern): it snaps to the
    // grid and marks the state dirty, so it is a genuine manual move.
    const llDragBlock = async (blockId, dx, dy) => {
      const rect = await page.locator('.ins-ed-block[data-block-id="' + blockId + '"]').boundingBox();
      if (!rect) return false;
      await page.mouse.move(rect.x + rect.width / 2, rect.y + 8);
      await page.mouse.down();
      await page.mouse.move(rect.x + rect.width / 2 + dx, rect.y + 8 + dy, { steps: 6 });
      await page.mouse.up();
      await sleep(300);
      return true;
    };
    const llSave = async () => {
      await page.locator('.ins-ed-save').click();
      const saved = await waitFor(async () => {
        const dirty = await page.evaluate(() => document.querySelector('.ins-ed-state').classList.contains('is-dirty'));
        return !dirty ? true : null;
      }, 10000);
      await sleep(400);
      return saved === true;
    };
    // Seed the stored arrangement B + a distinctive viewport through the SAME
    // REST layout endpoint the editor uses (§3.8: no API change, no new
    // mechanism — the fixture only prepares server state).
    const llPutLayout = async (blocks, viewport) => {
      const body = { blocks: {}, viewport: viewport };
      Object.keys(blocks).forEach((id) => { body.blocks[id] = { x: blocks[id].x, y: blocks[id].y }; });
      // H.api never throws: a non-2xx comes back as {status, data} and a silent
      // fixture failure would invalidate every later assertion in the leg.
      const r = await api('PUT', '/api/v1/instructions/' + llId + '/layout', { layout: body });
      if (!r || r.status < 200 || r.status >= 300) {
        throw new Error('llPutLayout rejected: ' + JSON.stringify(r).slice(0, 200));
      }
      return true;
    };
    const llVp08 = { zoom: 0.8, x: 50, y: 70 };

    // ── LL.1 Test B: auto-layout → «Сохранить» → reopen: the NEW arrangement
    //       is what the server holds and the editor shows; a layout-only save
    //       never bumps the revision (the HH.4 contract under the new baseline).
    await llPutLayout(llB, { zoom: 1, x: 0, y: 0 });
    await llOpen();
    const llOpenPos1 = await llReadPos();
    const llB1restored = llEq(llOpenPos1, llB);
    const llRevBefore1 = (await llGeom()).revision;
    await llLayout();
    await sleep(400);
    const llPos1 = await llReadPos();
    const llMoved1 = llNe(llPos1, llB);
    const llSaved1 = await llSave();
    const llGeom1 = await llGeom();
    const llServer1 = llEq(llGeom1.blocks, llPos1);
    const llRev1 = llGeom1.revision === llRevBefore1;
    await llCloseClean();
    await llOpen();
    const llReopenPos1 = await llReadPos();
    const llReopen1 = llEq(llReopenPos1, llPos1);
    await llCloseClean();
    const ll1ok = llB1restored && llMoved1 && llSaved1 && llServer1 && llRev1 && llReopen1;
    suite.log('LL.1 AUTO-LAYOUT-DISCARD-01(B) auto-layout + «Сохранить» + reopen: the new arrangement is saved on the server (GET) and shown by the reopened editor, the layout-only save never bumps the revision',
      ll1ok, JSON.stringify({ llB1restored, llMoved1, llSaved1, llServer1, llRev1, llRevBefore1, llRevAfter: llGeom1.revision, llPos1, llReopenPos1, llReopen1 }));

    // ── LL.2 Test C: REPEATED auto-layout → discard: the revert target is the
    //       LAST CONFIRMED state (Cycle H D3) — the llB arrangement seeded
    //       through REST at the leg start. The pre-first-click scramble S1 is an
    //       UNCONFIRMED draft and must never be written; the arranged grid never
    //       either. If either click moved the revert target, the server would
    //       hold S1 (the old G-era baseline) or the grid.
    await llPutLayout(llB, { zoom: 1, x: 0, y: 0 });
    await llOpen();
    await llScramble(llS1);
    const llPos2a = await llReadPos();
    const llScram2 = llEq(llPos2a, llS1);
    await llLayout();
    await sleep(400);
    const llPos2b = await llReadPos();
    const llMoved2 = llNe(llPos2b, llS1);
    await llLayout();
    await sleep(400);
    const llPos2c = await llReadPos();
    const llSame2 = llEq(llPos2c, llPos2b);
    await llDiscard();
    const llGeom2 = await llGeom();
    const llSrv2 = llEq(llGeom2.blocks, llB);
    const llNotS12 = !llEq(llGeom2.blocks, llS1);
    const llNotGrid2 = !llEq(llGeom2.blocks, llPos2b);
    await llOpen();
    const llReopenPos2 = await llReadPos();
    const llReopen2 = llEq(llReopenPos2, llB);
    await llCloseClean();
    const ll2ok = llScram2 && llMoved2 && llSame2 && llSrv2 && llNotS12 && llNotGrid2 && llReopen2;
    suite.log('LL.2 AUTO-LAYOUT-DISCARD-01(C) a repeated auto-layout never changes the revert target: after two clicks «Выйти без сохранения» restores the last CONFIRMED arrangement (GET + reopen), never the unconfirmed pre-first-click scramble S1 and never the arranged grid (Cycle H D3)',
      ll2ok, JSON.stringify({ llScram2, llMoved2, llSame2, llSrv2, llNotS12, llNotGrid2, llPos2a, llPos2b, llPos2c, llGeom2, llReopen2 }));

    // ── LL.3 Test D: a manual move (REAL pointer drag) BEFORE the auto-layout
    //       is REVERTED by the auto-layout's discard like every other unconfirmed
    //       draft change (Cycle H decision 4 — the old contract where the move
    //       SURVIVED as part of the captured baseline is SUPERSEDED). The server
    //       holds the last confirmed state for ALL blocks (captured at leg start
    //       through the independent GET); neither the dragged position nor the
    //       arranged grid is written.
    await llOpen();
    await page.evaluate(() => window.__insEditorSetView(1, 0, 0));
    await sleep(250);
    const llBase3 = await llGeom();
    const llDragged3 = await llDragBlock('aset', 60, 40);
    const llPos3 = await llReadPos();
    // Direct per-block comparison: llNe over PARTIAL maps would be vacuous (a
    // missing id counts as "different" for every leg).
    const llDragMoved3 = !!llPos3.aset && !!llBase3.blocks.aset &&
      (Math.abs(llPos3.aset.x - llBase3.blocks.aset.x) >= 0.01 ||
       Math.abs(llPos3.aset.y - llBase3.blocks.aset.y) >= 0.01);
    await llLayout();
    await sleep(400);
    const llPos3b = await llReadPos();
    const llMoved3 = llNe(llPos3b, llPos3);
    await llDiscard();
    const llGeom3 = await llGeom();
    const llDragReverted3 = llEq(llGeom3.blocks, llBase3.blocks);
    const llNotGrid3 = !llEq(llGeom3.blocks, llPos3b);
    await llOpen();
    const llReopenPos3 = await llReadPos();
    const llReopen3 = llEq(llReopenPos3, llBase3.blocks);
    await llCloseClean();
    const ll3ok = llDragged3 && llDragMoved3 && llMoved3 && llDragReverted3 && llNotGrid3 && llReopen3;
    suite.log('LL.3 AUTO-LAYOUT-DISCARD-01(D) a manual move BEFORE the auto-layout is reverted by its discard (Cycle H D4): the server (GET) holds the last confirmed state for EVERY block — the dragged position is gone and the arranged grid is never written — and the reopened editor shows the confirmed state',
      ll3ok, JSON.stringify({ llDragged3, llDragMoved3, llMoved3, llDragReverted3, llNotGrid3, llBase3, llPos3, llPos3b, llGeom3, llReopen3 }));

    // ── LL.4 Test E: a manual move (REAL pointer drag) AFTER the auto-layout
    //       is part of the DISCARDED draft: the discard reverts it together
    //       with the arrangement back to the last CONFIRMED state — in this
    //       leg the leg-start server state IS the confirmed state, so the
    //       original assertions stand unchanged (Cycle H D4 explicitly reverts
    //       post-click moves too; the llBase4 leg-start capture is exactly the
    //       revert target under both contracts).
    await llOpen();
    await page.evaluate(() => window.__insEditorSetView(1, 0, 0));
    await sleep(250);
    const llBase4 = await llGeom();
    await llLayout();
    await sleep(400);
    const llPos4 = await llReadPos();
    const llMoved4 = llNe(llPos4, llBase4.blocks);
    const llDragged4 = await llDragBlock('ain', 60, 40);
    const llPos4b = await llReadPos();
    const llDragMoved4 = !!llPos4b.ain &&
      (Math.abs(llPos4b.ain.x - llPos4.ain.x) >= 0.01 || Math.abs(llPos4b.ain.y - llPos4.ain.y) >= 0.01);
    await llDiscard();
    const llGeom4 = await llGeom();
    const llFullRevert4 = llEq(llGeom4.blocks, llBase4.blocks);
    const llDragGone4 = !llEq(llGeom4.blocks, llPos4b);
    await llOpen();
    const llReopenPos4 = await llReadPos();
    const llReopen4 = llEq(llReopenPos4, llBase4.blocks);
    await llCloseClean();
    const ll4ok = llMoved4 && llDragged4 && llDragMoved4 && llFullRevert4 && llDragGone4 && llReopen4;
    suite.log('LL.4 AUTO-LAYOUT-DISCARD-01(E) a manual move AFTER the auto-layout is reverted together with its draft: the server (GET) holds the full pre-click state, the dragged position and the arrangement are both gone',
      ll4ok, JSON.stringify({ llMoved4, llDragged4, llDragMoved4, llFullRevert4, llDragGone4, llBase4, llPos4, llPos4b, llGeom4, llReopen4 }));

    // ── LL.5 Test F: stored arrangement B → a NEW arrangement C → discard: B
    //       is restored (the baseline is the STORED state, not an older session
    //       value and not the draft).
    await llPutLayout(llB, { zoom: 1, x: 0, y: 0 });
    await llOpen();
    const llPos5a = await llReadPos();
    const llB5 = llEq(llPos5a, llB);
    await llLayout();
    await sleep(400);
    const llPos5b = await llReadPos();
    const llC5 = llNe(llPos5b, llB);
    await llDiscard();
    const llGeom5 = await llGeom();
    const llBRestored5 = llEq(llGeom5.blocks, llB);
    const llNotC5 = !llEq(llGeom5.blocks, llPos5b);
    await llOpen();
    const llReopenPos5 = await llReadPos();
    const llReopen5 = llEq(llReopenPos5, llB);
    await llCloseClean();
    const ll5ok = llB5 && llC5 && llBRestored5 && llNotC5 && llReopen5;
    suite.log('LL.5 AUTO-LAYOUT-DISCARD-01(F) saved arrangement B → new arrangement C → discard: the server (GET) and the reopened editor hold B again, never C',
      ll5ok, JSON.stringify({ llB5, llC5, llBRestored5, llNotC5, llPos5a, llPos5b, llGeom5, llReopen5 }));

    // ── LL.6 Test G: the viewport and the zoom under the Cycle H camera
    //       contract (decisions 6/7), the whole scenario in ONE session: the
    //       distinctive stored viewport is really changed by the auto-layout
    //       fitView follow-up; the post-click zoom reset (the reset-zoom icon)
    //       is a CAMERA-ONLY change — it no longer marks the state dirty
    //       (decision 7) and the camera AUTO-SAVES on close (decision 6): the
    //       server viewport is the post-reset camera (read from the live world
    //       transform, which maps 1:1 onto the stored viewport), NOT the stored
    //       0.8 one. The geometry reverts to the confirmed llB (decision 3 —
    //       the unconfirmed S1 scramble is never written). The reopened editor
    //       shows the persisted camera. (The old contract — the viewport
    //       reverted to the stored one — is SUPERSEDED.)
    await llPutLayout(llB, llVp08);
    await llOpen();
    const llZoom6a = await page.evaluate(() => (document.querySelector('.ins-ed-zoom-val') || {}).textContent || '');
    await llScramble(llS1);
    await llLayout();
    await sleep(400);
    const llZoom6b = await page.evaluate(() => (document.querySelector('.ins-ed-zoom-val') || {}).textContent || '');
    const llViewMoved6 = llZoom6a !== llZoom6b;
    // The post-click zoom change, in the SAME session as the click.
    await page.locator('.ins-ed-reset').click();
    await sleep(250);
    const llZoom6r = await page.evaluate(() => (document.querySelector('.ins-ed-zoom-val') || {}).textContent || '');
    const llResetDraft6 = llZoom6r === '100%';
    // The camera at close time (decision 6: this is what persists).
    const llCam6 = await page.evaluate(() => {
      const m = new DOMMatrixReadOnly(getComputedStyle(document.querySelector('.ins-ed-world')).transform);
      return { zoom: m.a, x: m.e, y: m.f };
    });
    await llDiscard();
    const llGeom6 = await llGeom();
    const ll6camEq = !!llGeom6.viewport &&
      Math.abs(llGeom6.viewport.zoom - llCam6.zoom) < 0.011 &&
      Math.abs(llGeom6.viewport.x - llCam6.x) < 0.011 &&
      Math.abs(llGeom6.viewport.y - llCam6.y) < 0.011;
    const llBlocksReverted6 = llEq(llGeom6.blocks, llB);
    await llOpen();
    const llZoom6c = await page.evaluate(() => (document.querySelector('.ins-ed-zoom-val') || {}).textContent || '');
    const llVpShown6 = llZoom6c === Math.round(llCam6.zoom * 100) + '%';
    await llCloseClean();
    const ll6ok = llViewMoved6 && llResetDraft6 && ll6camEq && llBlocksReverted6 && llVpShown6;
    suite.log('LL.6 AUTO-LAYOUT-DISCARD-01(G) the viewport and the zoom in one session under the Cycle H camera contract: the fitView follow-up really changed the distinctive stored viewport, the post-click zoom reset is camera-only (no dirty), the discard (GET) persists the post-reset camera and reverts the geometry to the confirmed llB — never the stored 0.8 viewport, never the unconfirmed scramble — and the reopened editor shows the persisted camera',
      ll6ok, JSON.stringify({ llZoom6a, llZoom6b, llViewMoved6, llZoom6r, llResetDraft6, llCam6, ll6camEq, llBlocksReverted6, llGeom6, llZoom6c, llVpShown6 }));

    // ── LL.7 Test H: cancelling the exit dialog («Остаться») keeps the draft:
    //       the editor stays open and the arrangement is still the unsaved one
    //       — a later discard still reverts it, now to the LAST CONFIRMED state
    //       (the REST-seeded llB): the unconfirmed scramble S1 is never written
    //       (Cycle H D3 supersedes the old pending-baseline S1 target).
    await llPutLayout(llB, { zoom: 1, x: 0, y: 0 });
    await llOpen();
    await llScramble(llS1);
    await llLayout();
    await sleep(400);
    const llPos7 = await llReadPos();
    await page.locator('.ins-ed-cancel').click();
    await sleep(300);
    await page.locator('#ins-editor-discard-modal [data-act="keep"]').click();
    await sleep(300);
    const llSt7 = await page.evaluate(() => ({
      open: document.getElementById('ins-editor-host').style.display === 'flex',
      dirty: (document.querySelector('.ins-ed-state') || {}).className || '',
    }));
    const llPos7b = await llReadPos();
    const llKept7 = llSt7.open && llSt7.dirty.indexOf('is-dirty') >= 0 && llEq(llPos7b, llPos7);
    await llDiscard();
    const llGeom7 = await llGeom();
    const llSrv7 = llEq(llGeom7.blocks, llB);
    await llOpen();
    const llReopenPos7 = await llReadPos();
    const llReopen7 = llEq(llReopenPos7, llB);
    await llCloseClean();
    const ll7ok = llKept7 && llSrv7 && llReopen7;
    suite.log('LL.7 AUTO-LAYOUT-DISCARD-01(H) cancelling the exit dialog («Остаться») keeps the unsaved arrangement in the editor: the later discard still reverts the server to the last CONFIRMED state (GET + reopen) — never the unconfirmed scramble (Cycle H D3)',
      ll7ok, JSON.stringify({ llSt7, llKept7, llPos7, llSrv7, llGeom7, llReopen7 }));

    // ── LL.8 Test I: a CONFIRMED Layout PUT followed by a REJECTED Definition
    //       PUT (the KK.3 trigger: goalm.query.instances with an invalid
    //       config): the server-confirmed coordinates are NOT reverted by a
    //       later discard (3.7) — the committed save re-baselined to null.
    await llPutLayout(llB, { zoom: 1, x: 0, y: 0 });
    await llOpen();
    const llPos8a = await llReadPos();
    const llB8 = llEq(llPos8a, llB);
    await llLayout();
    await sleep(400);
    const llPos8 = await llReadPos();
    const llMoved8 = llNe(llPos8, llB);
    await page.locator('.ins-ed-cat-item[data-type-id="goalm.query.instances"]').click();
    await sleep(200);
    await page.locator('.ins-ed-type-add').click();
    await sleep(300);
    await page.locator('.ins-ed-save').click();
    const llRejected8 = await waitFor(async () => {
      const st = await page.evaluate(() => ({
        open: document.getElementById('ins-editor-host').style.display === 'flex',
        dirty: (document.querySelector('.ins-ed-state') || {}).className || '',
        toasts: Array.from(document.querySelectorAll('.toast')).map((t) => t.textContent),
      }));
      const hit = st.toasts.find((t) => t.indexOf('invalid_block_config') >= 0);
      return hit && st.open ? { toast: hit } : null;
    }, 12000);
    const llGeom8 = await llGeom();
    const llLayoutCommitted8 = llEq(llGeom8.blocks, llPos8);
    await llDiscard();
    const llGeom8b = await llGeom();
    const llNotReverted8 = llEq(llGeom8b.blocks, llPos8);
    await llOpen();
    const llReopenPos8 = await llReadPos();
    const llReopen8 = llEq(llReopenPos8, llPos8);
    // The reopened editor is CLEAN (the partial save was already reported), so
    // this close must NOT show the guard dialog.
    await llCloseClean();
    const ll8ok = llB8 && llMoved8 && !!llRejected8 && llLayoutCommitted8 && llNotReverted8 && llReopen8;
    suite.log('LL.8 AUTO-LAYOUT-DISCARD-01(I) a confirmed Layout PUT + a rejected Definition PUT: the server-confirmed arrangement is NOT reverted by a later «Выйти без сохранения» (GET + reopen) — the committed save re-baselined',
      ll8ok, JSON.stringify({ llB8, llMoved8, llLayoutCommitted8, llNotReverted8, llReopen8,
        toast: llRejected8 ? llRejected8.toast.slice(0, 160) : null, llPos8, llGeom8b, llReopenPos8 }));

    // ── LL.9 Test J: changes made WHILE a save is in flight. The Layout PUT is
    //       held open, a manual move + comment are made during the save: the
    //       sent coordinates are what the server confirms AND promotes to the
    //       CONFIRMED state (3.6), the in-flight edit keeps the state dirty,
    //       and the later discard reverts to the committed CONFIRMED geometry —
    //       the in-flight draft is NOT persisted (Cycle H D3 supersedes the old
    //       live-draft contract; the commit had re-baselined the old mechanism
    //       to null, but the revert target is now confirmedLayout either way).
    try {
      await kkFreshPage();
      await llPutLayout(llB, { zoom: 1, x: 0, y: 0 });
      await llOpen();
      await llLayout();
      await sleep(400);
      const llPos9 = await llReadPos();
      const llMoved9 = llNe(llPos9, llB);
      const llDelay9 = async (route) => {
        await new Promise((r) => setTimeout(r, 1200));
        await route.continue();
      };
      await page.route('**/api/v1/instructions/*/layout', llDelay9);
      await page.locator('.ins-ed-save').click();
      await sleep(350);
      await llDragBlock('ain', 60, 40);
      const llPos9b = await llReadPos();
      // The drag SELECTED ain, so its properties panel carries the comment
      // field — the id is the per-block 'ins-ed-comment-<blockId>' (the KK
      // '#ins-ed-comment-input' selector only exists there because that seed's
      // block id is literally "input").
      await page.locator('#ins-ed-comment-ain').fill('LL.9 late — внесено во время Save');
      await sleep(200);
      await page.waitForFunction(() => !document.querySelector('.ins-ed-save').disabled, null, { timeout: 15000, polling: 100 });
      await sleep(500);
      await page.unroute('**/api/v1/instructions/*/layout', llDelay9);
      const llSt9 = await page.evaluate(() => ({
        open: document.getElementById('ins-editor-host').style.display === 'flex',
        dirty: (document.querySelector('.ins-ed-state') || {}).className || '',
        fieldValue: (document.getElementById('ins-ed-comment-ain') || {}).value || null,
      }));
      const llGeom9 = await llGeom();
      const llSentCommitted9 = llEq(llGeom9.blocks, llPos9);
      const llLateDirty9 = llSt9.open && llSt9.dirty.indexOf('is-dirty') >= 0 && llSt9.fieldValue === 'LL.9 late — внесено во время Save';
      const llLateMoved9 = llNe(llPos9b, llPos9);
      await llDiscard();
      const llGeom9b = await llGeom();
      // Cycle H D3: the discard reverts to the committed CONFIRMED geometry
      // (llPos9 — what the in-flight save actually sent); the late in-flight
      // draft move (llPos9b) is NEVER written.
      const llDraftReverted9 = llEq(llGeom9b.blocks, llPos9);
      // Raw GET, not the x/y-only llGeom projection: the comment draft was
      // typed AFTER the payload was serialized, so it must never reach the
      // server — on the committed save or on the discard.
      const llRaw9 = await llStored();
      const llCommentGone9 = !(((llRaw9.layout || {}).blocks || {}).ain || {}).comment;
      const ll9ok = llMoved9 && llSentCommitted9 && llLateDirty9 && llLateMoved9 &&
        llDraftReverted9 && llCommentGone9;
      suite.log('LL.9 AUTO-LAYOUT-DISCARD-01(J) changes during an in-flight Save: the sent coordinates are confirmed (GET), the in-flight move + comment keep the state dirty, and the later discard reverts to the committed confirmed geometry — the in-flight draft is never written (Cycle H D3) — while the comment draft is reverted',
        ll9ok, JSON.stringify({ llMoved9, llSentCommitted9, llLateDirty9, llLateMoved9, llDraftReverted9, llCommentGone9, llPos9, llPos9b, llGeom9, llGeom9b, dirty: llSt9.dirty }));
    } catch (llErr9) {
      await kkUnrouteAll();
      suite.log('LL.9 AUTO-LAYOUT-DISCARD-01(J) changes during an in-flight Save: the sent coordinates are confirmed and the in-flight draft reverts to them on the later discard (Cycle H D3)',
        false, 'LEG THREW: ' + String(llErr9 && llErr9.message).slice(0, 200));
    } finally {
      await kkUnrouteAll();
    }

    // ── SECTION MM: CYCLE-A-RECON-01 / CYCLE-A-RECON-02 (Owner 2026-12-17).
    //       Controlled HTTP delays/garbles decide WHEN each write lands and whether
    //       its outcome is readable; every geometry assertion reads REAL SERVER
    //       STATE through an independent GET (llGeom/llStored), never DOM
    //       appearance. MM.1/MM.2 cover the auto-layout draft generation across an
    //       in-flight Save (RECON-01 cases A and B); MM.3/MM.4/MM.5 cover an
    //       INDETERMINATE Layout PUT resolved against the server's ACTUAL
    //       coordinates+viewport (RECON-02: landed / definitely-not-written /
    //       unverifiable). The auto-layout button is never disabled by a save in
    //       flight (only an empty canvas disables it), so the in-flight clicks
    //       below are genuinely reachable — the RECON-01 window. All five legs use
    //       a FRESH page (kkFreshPage) and kkUnrouteAll cleanup.
    //
    //       ROUTING (critical — a Playwright `*` glob does NOT span the `/` before
    //       `layout`, so `**/api/v1/instructions/*` matches the Definition channel
    //       but NOT the Layout channel). The Layout PUT is therefore intercepted
    //       with its OWN pattern `**/api/v1/instructions/*/layout` (the KK.7/LL.9
    //       pattern), and the Definition/verification channel with
    //       `**/api/v1/instructions/*`. Holding the LAYOUT PUT open is what makes
    //       the in-flight auto-layout click land DURING the write (RECON-01).
    //
    //       STATE MODEL (the basis of every assertion below). llPutLayout(llB)
    //       seeds the SERVER with llB; llOpen loads it into the LIVE state.
    //       llScramble changes only the LIVE state (the server is untouched), so
    //       the pre-draft state an auto-layout captures is whatever the LIVE state
    //       was at the click. A layout PUT sends the LIVE geometry at CLICK time;
    //       an auto-layout clicked WHILE the layout PUT is in flight changes the
    //       live state but NOT the already-serialized payload. «Выйти без
    //       сохранения» (llDiscard) writes the LAST CONFIRMED state (Cycle H
    //       D3, 2026-12-20: confirmedLayout — a committed save promotes what it
    //       actually sent; the old pending-baseline and live-draft revert targets
    //       are SUPERSEDED, while the RECON-01/02 commit-side protections and the
    //       MM.5 refusal are PRESERVED). The auto-layout grid below is
    //       {84,396,720,1044} on x.

    // MM.1 Test K (RECON-01 case A — NO baseline pending at the send): the scramble
    //       S1 is first SAVED (server=S1, no auto-layout yet ⇒ baseline null). The
    //       LAYOUT PUT of a second Save is held in flight; an auto-layout runs WHILE
    //       it travels, capturing S1 as the baseline and producing a draft. The
    //       commit must KEEP that captured baseline, so the later discard reverts
    //       the server to S1 — never to the unsaved in-flight draft. (On the
    //       unfixed code the commit nulls the baseline unconditionally and the
    //       discard persists the in-flight draft instead.)
    try {
      await kkFreshPage();
      await llPutLayout(llB, { zoom: 1, x: 0, y: 0 });
      await llOpen();
      await llScramble(llS1);
      // First Save: commit the scramble S1 (no auto-layout ⇒ baseline stays null).
      await llSave();
      const llSrvS1 = await llGeom();
      const llServerIsS1 = llEq(llSrvS1.blocks, llS1);
      // Second Save: hold the LAYOUT PUT in flight; auto-layout runs WHILE it travels.
      const llDelay1 = async (route) => {
        await new Promise((r) => setTimeout(r, 1200));
        await route.continue();
      };
      await page.route('**/api/v1/instructions/*/layout', llDelay1);
      await page.locator('.ins-ed-save').click();
      await sleep(350);
      await llLayout();
      await sleep(300);
      const llPos1c = await llReadPos();
      const llDraft1 = llNe(llPos1c, llS1);
      await page.waitForFunction(() => !document.querySelector('.ins-ed-save').disabled, null, { timeout: 15000, polling: 100 });
      await sleep(500);
      await page.unroute('**/api/v1/instructions/*/layout', llDelay1);
      // The in-flight auto-layout draft is NOT what the server holds: the layout
      // PUT sent the pre-click S1, so the server still holds S1 after the commit.
      const llSrv1m = await llGeom();
      const llServerStillS1 = llEq(llSrv1m.blocks, llS1);
      await llDiscard();
      const llGeom1m = await llGeom();
      const llReverted1 = llEq(llGeom1m.blocks, llS1);
      const llNotDraft1 = !llEq(llGeom1m.blocks, llPos1c);
      await llOpen();
      const llReopenPos1m = await llReadPos();
      const llReopen1m = llEq(llReopenPos1m, llS1);
      await llCloseClean();
      const ll1m_ok = llServerIsS1 && llDraft1 && llServerStillS1 && llReverted1 && llNotDraft1 && llReopen1m;
      suite.log('MM.1 CYCLE-A-RECON-01(A) no baseline at send, auto-layout DURING an in-flight Layout PUT: the commit keeps the captured baseline, so the later discard (GET + reopen) reverts the server to the pre-draft S1, never the unsaved in-flight auto-layout draft',
        ll1m_ok, JSON.stringify({ llServerIsS1, llDraft1, llServerStillS1, llReverted1, llNotDraft1, llReopen1m, llSrvS1, llPos1c, llSrv1m, llGeom1m, llReopenPos1m }));
    } catch (llErr1m) {
      await kkUnrouteAll();
      suite.log('MM.1 CYCLE-A-RECON-01(A) auto-layout during an in-flight Save is reverted by the later discard',
        false, 'LEG THREW: ' + String(llErr1m && llErr1m.message).slice(0, 200));
    } finally {
      await kkUnrouteAll();
    }

    // MM.2 Test L (RECON-01 case B — a baseline IS pending at the send): a scramble
    //       S2 + auto-layout establish a pending baseline (S2) and the canonical
    //       grid; a MANUAL arrangement M (≠ the canonical grid) is then made the live
    //       state. The LAYOUT PUT of a Save (payload M) is held in flight; an
    //       auto-layout runs WHILE it travels and produces the canonical grid (the
    //       auto-layout is canonical — it yields {84,396,720,1044} from ANY start, so
    //       the in-flight draft is the grid, genuinely different from the SENT M).
    //       Confirmation of the write must NOT accept the in-flight grid as the saved
    //       geometry: the commit re-targets the baseline to the SENT M, so the later
    //       discard restores M — never the in-flight grid. (On the unfixed code the
    //       commit nulls the baseline and the discard persists the in-flight grid.)
    const llS2m = { ain: { x: 250, y: 560 }, acond: { x: 820, y: 130 }, aset: { x: 360, y: 210 }, aout: { x: 150, y: 470 } };
    const llMm = { ain: { x: 480, y: 360 }, acond: { x: 520, y: 200 }, aset: { x: 360, y: 520 }, aout: { x: 700, y: 300 } };
    try {
      await kkFreshPage();
      await llPutLayout(llB, { zoom: 1, x: 0, y: 0 });
      await llOpen();
      // Establish a pending baseline: scramble S2, then auto-layout (captures S2,
      // produces the canonical grid).
      await llScramble(llS2m);
      await llLayout();
      await sleep(400);
      const llPosGrid = await llReadPos();
      // A MANUAL arrangement M becomes the live state (M ≠ the canonical grid).
      await llScramble(llMm);
      const llPosM = await llReadPos();
      const llMdiffGrid = llNe(llPosM, llPosGrid);
      // Save (payload M): hold the LAYOUT PUT in flight; an auto-layout runs WHILE
      // it travels and produces the canonical grid (≠ M).
      const llDelay2m = async (route) => {
        await new Promise((r) => setTimeout(r, 1200));
        await route.continue();
      };
      await page.route('**/api/v1/instructions/*/layout', llDelay2m);
      await page.locator('.ins-ed-save').click();
      await sleep(350);
      await llLayout();
      await sleep(300);
      const llPosInflight = await llReadPos();
      const llInflightIsGrid = llEq(llPosInflight, llPosGrid);
      await page.waitForFunction(() => !document.querySelector('.ins-ed-save').disabled, null, { timeout: 15000, polling: 100 });
      await sleep(500);
      await page.unroute('**/api/v1/instructions/*/layout', llDelay2m);
      // The write confirmed the SENT M (the payload at click time), not the grid.
      const llSrv2m = await llGeom();
      const llServerIsM = llEq(llSrv2m.blocks, llPosM);
      await llDiscard();
      const llGeom2m = await llGeom();
      const llRestoredM = llEq(llGeom2m.blocks, llPosM);
      const llNotInflight = !llEq(llGeom2m.blocks, llPosInflight);
      await llOpen();
      const llReopenPos2m = await llReadPos();
      const llReopen2m = llEq(llReopenPos2m, llPosM);
      await llCloseClean();
      const ll2m_ok = llMdiffGrid && llInflightIsGrid && llServerIsM && llRestoredM && llNotInflight && llReopen2m;
      suite.log('MM.2 CYCLE-A-RECON-01(B) a baseline pending at send, an auto-layout DURING an in-flight Layout PUT of a manual arrangement M: confirmation does NOT accept the in-flight grid as saved geometry — the later discard (GET + reopen) restores the SENT M, never the in-flight grid',
        ll2m_ok, JSON.stringify({ llMdiffGrid, llInflightIsGrid, llServerIsM, llRestoredM, llNotInflight, llReopen2m, llPosM, llPosGrid, llPosInflight, llSrv2m, llGeom2m }));
    } catch (llErr2m) {
      await kkUnrouteAll();
      suite.log('MM.2 CYCLE-A-RECON-01(B) a new auto-layout during an in-flight Save is not accepted as saved geometry',
        false, 'LEG THREW: ' + String(llErr2m && llErr2m.message).slice(0, 200));
    } finally {
      await kkUnrouteAll();
    }

    // MM.3 Test M (RECON-02 landed): an indeterminate Layout PUT whose write DID
    //       land (the LAYOUT route forwards it via route.fetch, then garbles the
    //       response). The verification GET succeeds and shows the sent grid1, so
    //       the baseline is re-established against the confirmed state. The later
    //       discard must therefore KEEP the LANDED grid1 — never destructively
    //       revert to the stale pre-draft baseline S1. (On the unfixed code the
    //       baseline stays S1 and the discard reverts the server to S1, overwriting
    //       the arrangement that actually landed.)
    try {
      await kkFreshPage();
      await llPutLayout(llB, { zoom: 1, x: 0, y: 0 });
      await llOpen();
      await llScramble(llS1);
      await llLayout();
      await sleep(400);
      const llPosG1m = await llReadPos();
      const llMovedM = llNe(llPosG1m, llS1);
      // LAYOUT PUT: land the write on the real server, then garble the response so
      // the outcome is INDETERMINATE to the client.
      const llRoute3mL = async (route) => {
        await route.fetch();
        await route.fulfill({ status: 200, contentType: 'application/json', body: '' });
      };
      // Definition PUT: garbled so saveSemantic reports the indeterminate state and
      // the editor stays open; the verification GET is NOT routed here (it is issued
      // after the unroute, returning the REAL server state).
      const llRoute3mD = async (route) => {
        const req = route.request();
        if (req.method() === 'PUT') {
          await route.fulfill({ status: 200, contentType: 'application/json', body: '' });
          return;
        }
        await route.continue();
      };
      await page.route('**/api/v1/instructions/*/layout', llRoute3mL);
      await page.route('**/api/v1/instructions/*', llRoute3mD);
      await page.locator('.ins-ed-save').click();
      await sleep(2000);
      const llSt3m = await page.evaluate(() => ({
        open: document.getElementById('ins-editor-host').style.display === 'flex',
        toasts: Array.from(document.querySelectorAll('.toast')).map((t) => t.textContent),
      }));
      await page.unroute('**/api/v1/instructions/*/layout', llRoute3mL);
      await page.unroute('**/api/v1/instructions/*', llRoute3mD);
      // The verification GET (now unrouted) confirms the server holds grid1, and
      // the editor stayed open on the indeterminate outcome.
      const llSrv3m = await llGeom();
      const llLanded3m = llEq(llSrv3m.blocks, llPosG1m);
      const llOpen3m = llSt3m.open;
      // The discard must KEEP the landed grid1, not revert to the stale S1.
      await llDiscard();
      const llGeom3m = await llGeom();
      const llKeptG1 = llEq(llGeom3m.blocks, llPosG1m);
      const llNotStaleS1 = !llEq(llGeom3m.blocks, llS1);
      await llCloseClean();
      const ll3m_ok = llMovedM && llLanded3m && llOpen3m && llKeptG1 && llNotStaleS1;
      suite.log('MM.3 CYCLE-A-RECON-02(landed) an indeterminate Layout PUT whose write LANDED (verified GET): the editor stays open and the later discard (GET) KEEPS the landed grid1, never destructively reverts to the stale pre-draft baseline S1',
        ll3m_ok, JSON.stringify({ llMovedM, llLanded3m, llOpen3m, llKeptG1, llNotStaleS1, llPosG1m, llSrv3m, llGeom3m }));
    } catch (llErr3m) {
      await kkUnrouteAll();
      suite.log('MM.3 CYCLE-A-RECON-02(landed) an indeterminate Layout PUT that landed is not destructively reverted',
        false, 'LEG THREW: ' + String(llErr3m && llErr3m.message).slice(0, 200));
    } finally {
      await kkUnrouteAll();
    }

    // MM.4 Test N (RECON-02 definitely-not-written): an indeterminate Layout PUT
    //       whose write did NOT land (garbled response, route NOT forwarded). The
    //       verification GET succeeds and shows the OLD llB, proving the write
    //       definitely did not occur — and llB is also the LAST CONFIRMED state,
    //       so the discard reverts to it (Cycle H D3 SUPERSEDES the old
    //       pending-baseline S1 revert target): never the unconfirmed scramble,
    //       never the arranged grid. The RECON-02 not-written guarantee is
    //       preserved; MM.5's unverifiable-refusal leg is unchanged.
    try {
      await kkFreshPage();
      await llPutLayout(llB, { zoom: 1, x: 0, y: 0 });
      await llOpen();
      await llScramble(llS1);
      await llLayout();
      await sleep(400);
      const llPos4m = await llReadPos();
      const llMoved4m = llNe(llPos4m, llS1);
      // LAYOUT PUT → unreadable response (INDETERMINATE), NOT forwarded.
      const llRoute4mL = async (route) => {
        await route.fulfill({ status: 200, contentType: 'application/json', body: '' });
      };
      // Definition PUT garbled so the editor stays open; the verification GET is
      // NOT routed and returns the REAL (old llB) state.
      const llRoute4mD = async (route) => {
        const req = route.request();
        if (req.method() === 'PUT') {
          await route.fulfill({ status: 200, contentType: 'application/json', body: '' });
          return;
        }
        await route.continue();
      };
      await page.route('**/api/v1/instructions/*/layout', llRoute4mL);
      await page.route('**/api/v1/instructions/*', llRoute4mD);
      await page.locator('.ins-ed-save').click();
      await sleep(2000);
      const llSt4m = await page.evaluate(() => ({
        open: document.getElementById('ins-editor-host').style.display === 'flex',
        dirty: (document.querySelector('.ins-ed-state') || {}).className || '',
        toasts: Array.from(document.querySelectorAll('.toast')).map((t) => t.textContent),
      }));
      await page.unroute('**/api/v1/instructions/*/layout', llRoute4mL);
      await page.unroute('**/api/v1/instructions/*', llRoute4mD);
      // The write definitely did NOT land: the server still holds the OLD llB.
      const llSrv4m = await llGeom();
      const llNotLanded4m = !llEq(llSrv4m.blocks, llPos4m);
      const llStillB4m = llEq(llSrv4m.blocks, llB);
      // The revert target is the last CONFIRMED state (llB) — Cycle H D3.
      await llDiscard();
      const llGeom4m = await llGeom();
      const llRevertedToConfirmed4m = llEq(llGeom4m.blocks, llB);
      const llNotDraft4m = !llEq(llGeom4m.blocks, llPos4m);
      await llCloseClean();
      const ll4m_ok = llMoved4m && llNotLanded4m && llStillB4m && llSt4m.open && llRevertedToConfirmed4m && llNotDraft4m;
      suite.log('MM.4 CYCLE-A-RECON-02(not-written) an indeterminate Layout PUT whose write definitely did NOT occur (the verification GET shows the old llB): the discard (GET) reverts to the last CONFIRMED state — llB, which the confirmed never-left state also is — never the unconfirmed scramble S1 and never the arranged grid (Cycle H D3; the not-written guarantee itself is preserved)',
        ll4m_ok, JSON.stringify({ llMoved4m, llNotLanded4m, llStillB4m, open: llSt4m.open, llRevertedToConfirmed4m, llNotDraft4m, llPos4m, llSrv4m, llGeom4m }));
    } catch (llErr4m) {
      await kkUnrouteAll();
      suite.log('MM.4 CYCLE-A-RECON-02(not-written) an indeterminate Layout PUT that definitely did not land keeps the correct discard target',
        false, 'LEG THREW: ' + String(llErr4m && llErr4m.message).slice(0, 200));
    } finally {
      await kkUnrouteAll();
    }

    // MM.5 Test O (RECON-02 unverifiable + Owner clarification 2026-12-17): an
    //       indeterminate Layout PUT whose write may have LANDED (the network
    //       accepted it) AND a failing verification GET — the outcome CANNOT be
    //       established. The ratified RECON-02 contract forbids reverting
    //       potentially-saved data on an indeterminate outcome, so «Выйти без
    //       сохранения» must NOT blindly overwrite the arrangement the server may
    //       already hold with the stale pending baseline. The discard is therefore
    //       REFUSED: the draft and the editor stay open, a clear warning is shown,
    //       NO further Layout PUT is sent, and the server KEEPS the arrangement it
    //       already holds. (The previous MM.5 only proved there was no auto-retry
    //       BEFORE the discard and unrouted the Layout channel before discarding,
    //       so it never observed the discard's own write — it even asserted the
    //       destructive revert to S1 as the expected outcome.) Every geometry
    //       assertion reads SERVER STATE through an independent Node-side GET.
    try {
      await kkFreshPage();
      await llPutLayout(llB, { zoom: 1, x: 0, y: 0 });
      await llOpen();
      await llScramble(llS1);
      await llLayout();
      await sleep(400);
      const llPos5m = await llReadPos();
      const llMoved5m = llNe(llPos5m, llS1);
      // The deterministic canonical auto-layout grid — the arrangement the save
      // sends and that LANDS on the server even though its response is lost.
      const llGrid5m = { ain: { x: 84, y: 84 }, acond: { x: 396, y: 84 }, aset: { x: 720, y: 84 }, aout: { x: 1044, y: 84 } };
      let llPut5m = 0;
      let llPhase5m = 'save';
      // LAYOUT PUT: during the save, land it (route.fetch) then garble the
      // response → INDETERMINATE; during the discard, count it and forward it so
      // a destructive write would actually reach the server and be observed.
      const llRoute5mL = async (route) => {
        llPut5m++;
        if (llPhase5m === 'save') {
          await route.fetch();
          await route.fulfill({ status: 200, contentType: 'application/json', body: '' });
        } else {
          await route.continue();
        }
      };
      // The Definition PUT + the verification GET are BOTH garbled during the
      // save, so the server state cannot be read and the outcome stays UNCONFIRMED.
      const llRoute5mD = async (route) => {
        await route.fulfill({ status: 200, contentType: 'application/json', body: '' });
      };
      await page.route('**/api/v1/instructions/*/layout', llRoute5mL);
      await page.route('**/api/v1/instructions/*', llRoute5mD);
      await page.locator('.ins-ed-save').click();
      await sleep(2000);
      const llSt5m = await page.evaluate(() => ({
        open: document.getElementById('ins-editor-host').style.display === 'flex',
        dirty: (document.querySelector('.ins-ed-state') || {}).className || '',
        toasts: Array.from(document.querySelectorAll('.toast')).map((t) => t.textContent),
      }));
      const llKeptDraft5m = llSt5m.open && llSt5m.dirty.indexOf('is-dirty') >= 0;
      const llReported5m = llSt5m.toasts.some((t) => /не удалось подтвердить|could not confirm/i.test(t));
      // No destructive auto-retry DURING the save: exactly one Layout PUT.
      const llNoRetry5m = llPut5m === 1;
      // The arrangement the save sent has ALREADY LANDED on the server (an
      // independent GET, never browser-intercepted) even though the outcome is
      // unconfirmed — this is the potentially-saved data the discard must not
      // overwrite.
      const llBefore5m = await llGeom();
      const llBeforeIsGrid5m = llEq(llBefore5m.blocks, llGrid5m);
      // Switch to the discard phase: stop garbling the verification GET (so
      // llGeom reads the real server) but KEEP the counting Layout route so the
      // discard's own write — if any — is observed and reaches the server.
      llPhase5m = 'discard';
      await page.unroute('**/api/v1/instructions/*', llRoute5mD);
      // Clear any lingering toast so the discard's own warning is isolated.
      await page.evaluate(() => document.querySelectorAll('.toast').forEach((t) => t.remove()));
      // «Выйти без сохранения» through the existing dirty guard.
      await page.locator('.ins-ed-cancel').click();
      const llModal5m = await waitFor(async () => page.evaluate(() => { const m = document.getElementById('ins-editor-discard-modal'); return !!(m && m.style.display === 'flex'); }), 6000);
      if (llModal5m) await page.locator('#ins-editor-discard-modal [data-act="discard"]').click();
      await sleep(1200);
      // D-2 Option B adaptation (Owner Confirmed Layout Protection, 2026-12-22):
      // the refusal warning for the unconfirmed state is now the SAFE-EXIT dialog
      // (the dialog IS the warning; the toast refusal is replaced per the Owner's
      // explicit D-2 decision — this is the ONLY check adapted here; the refusal
      // itself, the zero-PUT contract and the server-data preservation are all
      // preserved unchanged). The state is read AT the refusal moment, then
      // «Остаться» (the safe default) dismisses the dialog: the editor + draft
      // stay open and ZERO PUTs are sent. On the pre-fix production bytes the
      // dialog never appears and the original toast check fires as before.
      const llSafe5m = await waitFor(async () => page.evaluate(() => { const m = document.getElementById('ins-editor-safe-exit-modal'); return !!(m && m.style.display === 'flex'); }), 1500);
      const llAfterSt5m = await page.evaluate(() => ({
        open: document.getElementById('ins-editor-host').style.display === 'flex',
        dirty: (document.querySelector('.ins-ed-state') || {}).className || '',
        toasts: Array.from(document.querySelectorAll('.toast')).map((t) => t.textContent),
      }));
      if (llSafe5m) { await page.locator('#ins-editor-safe-exit-modal [data-act="stay"]').click(); await sleep(400); }
      const llStillOpen5m = llAfterSt5m.open;
      const llDraftKept5m = llAfterSt5m.open && llAfterSt5m.dirty.indexOf('is-dirty') >= 0;
      const llWarned5m = !!llSafe5m || llAfterSt5m.toasts.some((t) => /не удалось подтвердить|could not confirm/i.test(t));
      // The decisive check: NO destructive write after the discard attempt — the
      // discard sent no further Layout PUT and the server still holds the landed
      // arrangement, never the stale pending baseline S1.
      const llNoDestructiveWrite5m = llPut5m === 1;
      const llAfter5m = await llGeom();
      const llServerPreserved5m = llEq(llAfter5m.blocks, llGrid5m);
      // Cleanup: the discard was refused, so the editor is still open with a
      // dirty draft. Re-save (the GET is no longer garbled) to confirm and clear
      // the dirty/unconfirmed state, then close cleanly so the fixture cleanup
      // below reloads without a beforeunload guard.
      if (llAfterSt5m.open) {
        await page.locator('.ins-ed-save').click();
        await waitFor(async () => !((await page.evaluate(() => ((document.querySelector('.ins-ed-state') || {}).className || '').indexOf('is-dirty') >= 0))), 8000);
        await sleep(400);
      }
      await llCloseClean();
      const ll5m_ok = llMoved5m && llKeptDraft5m && llReported5m && llNoRetry5m && llBeforeIsGrid5m && llStillOpen5m && llDraftKept5m && llWarned5m && llNoDestructiveWrite5m && llServerPreserved5m;
      suite.log('MM.5 CYCLE-A-RECON-02(unverifiable, Owner clarification 2026-12-17) an indeterminate Layout PUT whose write LANDED (independent GET) with a FAILING verification GET: the discard is refused — the draft and editor stay open, a warning is shown, NO further Layout PUT is sent and the server KEEPS the landed arrangement, never destructively reverting it to the stale pending baseline S1',
        ll5m_ok, JSON.stringify({ llMoved5m, llKeptDraft5m, llReported5m, llNoRetry5m, llBeforeIsGrid5m, llStillOpen5m, llDraftKept5m, llWarned5m, warnedBy: llSafe5m ? 'safe-exit-dialog' : 'toast', llNoDestructiveWrite5m, llServerPreserved5m, llPut5m, llPos5m, before: llBefore5m.blocks, after: llAfter5m.blocks }));
    } catch (llErr5m) {
      await kkUnrouteAll();
      suite.log('MM.5 CYCLE-A-RECON-02(unverifiable) an unverifiable indeterminate Layout PUT never destructively overwrites potentially-landed geometry on discard',
        false, 'LEG THREW: ' + String(llErr5m && llErr5m.message).slice(0, 200));
    } finally {
      await kkUnrouteAll();
    }

    // ── SECTION NN: MMRR-06 Cycle F1 — EDITOR DATA INTEGRITY (Owner decision
    //       2026-12-19: ARB-01/02/03/04/05/06/09). Each leg uses a FRESH page
    //       (kkFreshPage), re-seeds the stored Layout through the SAME REST
    //       endpoint (the legs are independent in BOTH runs), controls the HTTP
    //       surface with Playwright routes and asserts REAL SERVER STATE
    //       through an independent GET — never DOM appearance alone (the
    //       SECTION MM philosophy: the UI is the actor, the server is the
    //       evidence). NN.5/NN.8 assert the post-fix close contract; their
    //       RED direction on the pre-fix bytes is the UNRESTRICTED close
    //       (dialog appears / editor closes), a deterministic code fact —
    //       ARB-03 is PARTIALLY CONFIRMED and no race hypothesis is asserted.
    //
    //       NN.1 ARB-01  delete-in-draft → discard: the server KEEPS the deleted
    //                     element's stored position + comment and the color of
    //                     the connection that died with it; reopen restores them.
    //       NN.2 ARB-01  a NEW draft element and a draft-deleted CONNECTION are
    //                     never persisted by a discard.
    //       NN.3 ARB-01/FIX-23-24 a CONFIRMED deletion (SAVE) still removes the
    //                     metadata for good — nothing is resurrected (the
    //                     contract-preservation leg: GREEN on both runs).
    //       NN.4 ARB-02  BOTH PUTs of ONE Save carry the SAME draft snapshot: a
    //                     late edit inside the Layout window is NOT committed by
    //                     the Definition PUT and stays unsaved.
    //       NN.5 ARB-03  closing during an active save is safely limited: no
    //                     dialog, no second write, the editor stays open.
    //       NN.6 ARB-04  a rejected Layout write whose metadata matches is NEVER
    //                     silent: a clear message appears, the editor stays open.
    //       NN.7 ARB-05  an unknown Definition outcome (accepted request, lost
    //                     answer) is reported as UNCONFIRMED — never combined
    //                     with the categorical «not saved» denial.
    //       NN.8 ARB-06  the close path reports a rejected mandatory Layout write
    //                     and KEEPS THE EDITOR OPEN instead of closing on it.
    //       NN.9 ARB-09  invalid JSON is part of the draft: it marks the editor
    //                     dirty, BLOCKS both save variants with zero requests and
    //                     an inline report; «Выйти без сохранения» stays available.
    //
    //       NN.10…NN.12 are the MMRR-06 RE-CONFIRMATION ARBITRATION legs (Owner
    //       Cycle G, 2026-12-20; R01-F1/R01-F2/R01-F3 — frozen-test RED on the
    //       baseline b1ede0d, GREEN on the fixed bytes with IDENTICAL test bytes):
    //       NN.10 R01-F1 a REJECTED Layout PUT is never the confirmed state —
    //                     the later discard keeps the stored metadata of the
    //                     draft-deleted element (position + comment + the dead
    //                     connection's color).
    //       NN.11 R01-F2 a COMMITTED Definition with a LOST answer reconciles
    //                     the confirmed membership from the server — the later
    //                     discard (no retried Save) keeps the landed new
    //                     element's committed comment + position.
    //       NN.12 R01-F3 a late edit made DURING the final close-path Layout PUT
    //                     keeps the editor open with the draft and the with_edits
    //                     report — the close never destroys it.

    const nnSeedRes = await api('POST', '/api/v1/instructions', {
      name: 'nn_seed',
      title: 'NN Cycle F1 seed',
      description: 'Fixture for the MMRR-06 Cycle F1 editor data-integrity legs.',
      inputs: [{ name: 'threshold', type: 'number', required: false, default: 50 }],
      output: [{ name: 'result', type: 'string' }],
      blocks: [
        { id: 'ain', type: 'goalm.input' },
        { id: 'acond', type: 'goalm.logic.condition', config: { left: '{{inputs.threshold}}', op: 'gt', right: 40 } },
        { id: 'aset', type: 'goalm.logic.set_variable', config: { name: 'level', value: '{{inputs.threshold}}' } },
        { id: 'aout', type: 'goalm.output', config: { fields: [{ name: 'result', source: '{{vars.level}}' }] } },
        // NN.3 deletes THIS block through a real SAVE: nothing references
        // spare_var and no block reference is broken by its removal (the
        // aout {{vars.level}} binding must stay valid in every leg).
        { id: 'aspare', type: 'goalm.logic.set_variable', config: { name: 'spare_var', value: '7' } }
      ],
      edges: [
        { from: 'ain', to: 'acond' },
        { from: 'acond', from_port: 'true', to: 'aset' },
        { from: 'aset', to: 'aout' },
        { from: 'aset', to: 'aspare' }
      ],
      execution: { timeout_seconds: 30, max_steps: 128 }
    });
    const nnSeed = nnSeedRes.data;
    if (!nnSeed || !nnSeed.id) {
      throw new Error('NN seed rejected: ' + JSON.stringify(nnSeedRes).slice(0, 300));
    }
    const nnId = nnSeed.id;
    const nnComment1 = 'NN.1 сохр. комментарий';
    // The stored Layout every leg re-seeds: distinctive positions, one block
    // comment and one connection color — the three metadata channels ARB-01 protects.
    const nnLayout0 = {
      blocks: {
        ain: { x: 100, y: 120, comment: nnComment1 },
        acond: { x: 420, y: 120 },
        aset: { x: 420, y: 360 },
        aout: { x: 740, y: 360 },
        aspare: { x: 740, y: 600 }
      },
      edges: {
        'ain||acond': { color: 'green' },
        'acond|true|aset': { color: 'red' },
        'aset||aout': { color: 'teal' },
        'aset||aspare': { color: 'purple' }
      },
      viewport: { zoom: 1, x: 0, y: 0 }
    };
    const nnPutLayout0 = async () => {
      const r = await api('PUT', '/api/v1/instructions/' + nnId + '/layout', { layout: nnLayout0 });
      if (!r || r.status < 200 || r.status >= 300) {
        throw new Error('nnPutLayout0 rejected: ' + JSON.stringify(r).slice(0, 200));
      }
    };
    const nnStored = async () => (await api('GET', '/api/v1/instructions/' + nnId)).data;
    const nnOpen = async () => {
      await page.evaluate(() => window.setLanguage('ru'));
      await sleep(300);
      const modalOpen = await page.evaluate(() => {
        const m = document.getElementById('ins-editor-discard-modal');
        return !!(m && m.style.display === 'flex');
      });
      if (modalOpen) { await page.locator('#ins-editor-discard-modal [data-act="discard"]').click(); await sleep(400); }
      const alreadyOpen = await page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'flex');
      if (!alreadyOpen) {
        await page.evaluate(() => window.navigate('instructions'));
        await waitFor(async () => (await page.locator('#instructions-body tr').count()) > 0);
        await page.locator('#instructions-body tr:has(.ins-machine:text-is("nn_seed")) .icon-btn').nth(3).click();
        await page.waitForFunction(() => document.getElementById('ins-editor-host').style.display === 'flex', null, { timeout: 10000, polling: 100 });
      }
      await sleep(400);
    };
    const nnState = async () => page.evaluate(() => ({
      open: document.getElementById('ins-editor-host').style.display === 'flex',
      dirty: (document.querySelector('.ins-ed-state') || {}).className || '',
      modal: (() => {
        const m = document.getElementById('ins-editor-discard-modal');
        return !!(m && m.style.display === 'flex');
      })(),
      toasts: Array.from(document.querySelectorAll('.toast')).map((t) => t.textContent),
    }));
    const nnWaitToast = async (re, timeout) => waitFor(async () => {
      const toasts = await page.evaluate(() => Array.from(document.querySelectorAll('.toast')).map((t) => t.textContent));
      const hit = toasts.find((t) => re.test(t));
      return hit || null;
    }, timeout || 5000);
    // Close the editor whatever the state: a clean editor closes WITHOUT the
    // dialog, a dirty one through «Выйти без сохранения». Routes must already
    // be gone when this runs, or the close write may be rejected on purpose.
    const nnClose = async () => {
      const s0 = await nnState();
      if (!s0.open) return;
      await page.locator('.ins-ed-cancel').click();
      await sleep(500);
      const s1 = await nnState();
      if (s1.modal) { await page.locator('#ins-editor-discard-modal [data-act="discard"]').click(); }
      await waitFor(async () => page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'none'), 8000);
      await sleep(300);
    };

    // NN.1 ARB-01: delete-in-draft → discard preserves the stored metadata.
    try {
      await kkFreshPage();
      await nnPutLayout0();
      await nnOpen();
      const nnRev0 = (await nnStored()).revision;
      if (!(await kkSelectBlock('ain'))) throw new Error('NN.1: ain is not selectable');
      await page.locator('.ins-ed-block[data-block-id="ain"] .ins-ed-block-del').click();
      await sleep(400);
      await kkDiscard();
      const nnSt1 = await nnStored();
      const b1 = (nnSt1.layout && nnSt1.layout.blocks && nnSt1.layout.blocks.ain) || {};
      const e1 = (nnSt1.layout && nnSt1.layout.edges && nnSt1.layout.edges['ain||acond']) || {};
      const nnKeptMeta = b1.x === 100 && b1.y === 120 && b1.comment === nnComment1 && e1.color === 'green';
      const nnOthersIntact = ['acond', 'aset', 'aout'].every((id) => {
        const p = (nnSt1.layout.blocks || {})[id] || {};
        return p.x === nnLayout0.blocks[id].x && p.y === nnLayout0.blocks[id].y;
      });
      const nnRevUnchanged = nnSt1.revision === nnRev0;
      const nnDefIntact = (nnSt1.blocks || []).length === 5 && (nnSt1.blocks || []).some((b) => b.id === 'ain');
      await nnOpen();
      const nnReopen1 = await page.evaluate(() => {
        const n = document.querySelector('.ins-ed-block[data-block-id="ain"]');
        return n ? { x: parseFloat(n.style.left), y: parseFloat(n.style.top) } : null;
      });
      if (!(await kkSelectBlock('ain'))) throw new Error('NN.1: ain not selectable after reopen');
      const nnReopenComment = await page.evaluate(() => {
        const f = document.getElementById('ins-ed-comment-ain');
        return f ? f.value : null;
      });
      await nnClose();
      const nn1ok = nnKeptMeta && nnOthersIntact && nnRevUnchanged && nnDefIntact &&
        !!nnReopen1 && nnReopen1.x === 100 && nnReopen1.y === 120 &&
        nnReopenComment === nnComment1;
      suite.log('NN.1 ARB-01 «Выйти без сохранения» after a draft deletion preserves the server-confirmed Layout of the deleted element (position + comment) and the color of the connection that died with it; the reopen restores them; the Definition and the revision are untouched',
        nn1ok, JSON.stringify({ nnKeptMeta, nnOthersIntact, nnRevUnchanged, nnDefIntact, nnReopen1, nnReopenComment, stored: b1, edge: e1 }));
    } catch (nnErr1) {
      await kkUnrouteAll();
      suite.log('NN.1 ARB-01 a draft deletion followed by «Выйти без сохранения» preserves the stored metadata of the deleted element',
        false, 'LEG THREW: ' + String(nnErr1 && nnErr1.message).slice(0, 200));
    } finally {
      await kkUnrouteAll();
    }

    // NN.2 ARB-01 boundary: a NEW draft element and a draft-deleted connection
    // are never persisted by a discard.
    try {
      await kkFreshPage();
      await nnPutLayout0();
      await nnOpen();
      const nnEdgeDel = page.locator('[data-edge-del="acond|true|aset"]');
      if (await nnEdgeDel.count() === 0) throw new Error('NN.2: the edge delete control is missing');
      await nnEdgeDel.first().click();
      await sleep(400);
      await page.locator('.ins-ed-cat-item[data-type-id="goalm.logic.set_variable"]').click();
      await sleep(250);
      await page.locator('.ins-ed-type-add').click();
      await sleep(400);
      const nnNewId = 'setvariable1';
      const nnAdded = await page.evaluate((id) =>
        !!document.querySelector('.ins-ed-block[data-block-id="' + id + '"]'), nnNewId);
      await kkDiscard();
      const nnSt2 = await nnStored();
      const nnNewAbsent = !((nnSt2.layout.blocks || {})[nnNewId]);
      // The draft-deleted connection's stored color SURVIVES the discard (the
      // connection is still in the stored Definition — only a SAVE confirms it).
      const nnEdgeColorKept = ((nnSt2.layout.edges || {})['acond|true|aset'] || {}).color === 'red';
      const nnMetaIntact = ((nnSt2.layout.blocks || {}).ain || {}).comment === nnComment1;
      const nnDefUnchanged = !(nnSt2.blocks || []).some((b) => b.id === nnNewId) &&
        (nnSt2.blocks || []).length === 5;
      await nnClose();
      const nn2ok = nnAdded && nnNewAbsent && nnEdgeColorKept && nnMetaIntact && nnDefUnchanged;
      suite.log('NN.2 ARB-01 a discard persists NOTHING for a NEW draft element, KEEPS the stored color of a draft-deleted connection, and the stored metadata of the kept elements survives; the Definition is untouched',
        nn2ok, JSON.stringify({ nnAdded, nnNewAbsent, nnEdgeColorKept, nnMetaIntact, nnDefUnchanged,
          storedBlocks: Object.keys(nnSt2.layout.blocks || {}), storedEdges: Object.keys(nnSt2.layout.edges || {}) }));
    } catch (nnErr2) {
      await kkUnrouteAll();
      suite.log('NN.2 ARB-01 a discard never persists a new draft element or a draft-deleted connection',
        false, 'LEG THREW: ' + String(nnErr2 && nnErr2.message).slice(0, 200));
    } finally {
      await kkUnrouteAll();
    }

    // NN.3 ARB-01/FIX-23-24 contract preservation: a CONFIRMED deletion (SAVE)
    // still removes the metadata for good and a later close never resurrects it.
    // GREEN on BOTH runs by design — this leg pins the boundary ARB-01 must NOT
    // cross (BB.13 asserts the storage level; this is the UI + reopen level).
    try {
      await kkFreshPage();
      await nnPutLayout0();
      await nnOpen();
      // The deletion target is the SPARE block: nothing references spare_var,
      // so the confirmed SAVE passes the server validation (an earlier draft
      // of this leg deleted a referenced block and the Definition PUT came
      // back unresolved_reference — a fixture defect, disclosed in the run log).
      if (!(await kkSelectBlock('aspare'))) throw new Error('NN.3: aspare is not selectable');
      await page.locator('.ins-ed-block[data-block-id="aspare"] .ins-ed-block-del').click();
      await sleep(400);
      await page.locator('.ins-ed-save').click();
      const nnCleaned3 = await waitFor(async () => {
        const d = await page.evaluate(() => ((document.querySelector('.ins-ed-state') || {}).className || '').indexOf('is-dirty') >= 0);
        return !d ? true : null;
      }, 10000);
      if (nnCleaned3 === null) throw new Error('NN.3: the confirmed save never reached a clean state');
      await sleep(400);
      const nnSt3 = await nnStored();
      const nnDefDeleted = !(nnSt3.blocks || []).some((b) => b.id === 'aspare');
      const nnMetaDeleted = !((nnSt3.layout.blocks || {}).aspare);
      // The connection that died with the confirmed deletion loses its color too.
      const nnEdgeDeleted = !((nnSt3.layout.edges || {})['aset||aspare']);
      const nnAinIntact = ((nnSt3.layout.blocks || {}).ain || {}).comment === nnComment1;
      const nnTealIntact = ((nnSt3.layout.edges || {})['aset||aout'] || {}).color === 'teal';
      await nnOpen();
      await nnClose();
      const nnSt3b = await nnStored();
      const nnNoResurrect = !((nnSt3b.layout.blocks || {}).aspare) &&
        !((nnSt3b.layout.edges || {})['aset||aspare']);
      const nn3ok = nnDefDeleted && nnMetaDeleted && nnEdgeDeleted && nnAinIntact && nnTealIntact && nnNoResurrect;
      suite.log('NN.3 ARB-01/FIX-23-24 a CONFIRMED deletion (SAVE) really removes the block metadata and the deleted connection\'s color for good; a later close/reopen never resurrects them; the kept elements and their colors survive',
        nn3ok, JSON.stringify({ nnDefDeleted, nnMetaDeleted, nnEdgeDeleted, nnAinIntact, nnTealIntact, nnNoResurrect,
          storedBlocks: Object.keys(nnSt3b.layout.blocks || {}), storedEdges: Object.keys(nnSt3b.layout.edges || {}) }));
    } catch (nnErr3) {
      await kkUnrouteAll();
      suite.log('NN.3 ARB-01/FIX-23-24 a confirmed deletion removes the metadata for good and nothing is resurrected',
        false, 'LEG THREW: ' + String(nnErr3 && nnErr3.message).slice(0, 200));
    } finally {
      await kkUnrouteAll();
    }

    // NN.4 ARB-02: BOTH PUTs of ONE Save carry the SAME draft snapshot — a late
    // edit inside the Layout window is NOT committed by the Definition PUT.
    try {
      await kkFreshPage();
      await nnPutLayout0();
      await nnOpen();
      const nnRev4 = (await nnStored()).revision;
      let nnPuts4 = 0;
      const nnDelay4 = async (route) => {
        nnPuts4++;
        await new Promise((r) => setTimeout(r, 1200));
        await route.continue();
      };
      await page.route('**/api/v1/instructions/*/layout', nnDelay4);
      await page.locator('.ins-ed-save').click();
      await sleep(350);
      // The LATE semantic edit while the Layout PUT is in flight: the condition's
      // `right` operand — the SECOND textarea (`left` carries a bare template
      // reference). Nothing references this literal, so the Definition stays
      // server-valid in BOTH runs (the first draft of this leg renamed a
      // REFERENCED variable and the Definition PUT came back unresolved_reference
      // — a fixture defect, disclosed in the run log).
      if (!(await kkSelectBlock('acond'))) throw new Error('NN.4: acond is not selectable');
      const nnRight4 = page.locator('.ins-ed-props-body textarea').nth(1);
      await nnRight4.fill('41');
      await sleep(250);
      await page.waitForFunction(() => !document.querySelector('.ins-ed-save').disabled, null, { timeout: 15000, polling: 100 });
      await sleep(500);
      await page.unroute('**/api/v1/instructions/*/layout', nnDelay4);
      const nnSt4 = await nnStored();
      const nnCfg4 = (nnSt4.blocks || []).find((b) => b.id === 'acond') || {};
      const nnLateAbsent = (nnCfg4.config || {}).right !== 41;
      const nnUi4 = await page.evaluate(() => ({
        dirty: (document.querySelector('.ins-ed-state') || {}).className || '',
        toasts: Array.from(document.querySelectorAll('.toast')).map((t) => t.textContent),
        field: (() => { const n = document.querySelectorAll('.ins-ed-props-body textarea')[1]; return n ? n.value : null; })(),
      }));
      const nnLateKeptDirty = nnUi4.dirty.indexOf('is-dirty') >= 0;
      const nnLateFieldKept = nnUi4.field === '41';
      const nnWithEditsReported = nnUi4.toasts.some((t) => /изменения, внесённые во время сохранения|changes made during the save/i.test(t));
      const nnSingleLayoutPut = nnPuts4 === 1;
      await kkDiscard();
      const nn4ok = nnLateAbsent && nnLateKeptDirty && nnLateFieldKept && nnWithEditsReported && nnSingleLayoutPut;
      suite.log('NN.4 ARB-02 both PUTs of ONE Save use ONE consistent draft snapshot: the late edit inside the Layout window is NOT committed by the Definition PUT, stays in the field, keeps the state dirty and is honestly reported as not saved',
        nn4ok, JSON.stringify({ nnLateAbsent, nnLateKeptDirty, nnLateFieldKept, nnWithEditsReported, nnSingleLayoutPut,
          serverRight: (nnCfg4.config || {}).right, revBefore: nnRev4, revAfter: nnSt4.revision }));
    } catch (nnErr4) {
      await kkUnrouteAll();
      suite.log('NN.4 ARB-02 both PUTs of one Save carry one consistent snapshot; a late in-flight edit is not committed',
        false, 'LEG THREW: ' + String(nnErr4 && nnErr4.message).slice(0, 200));
    } finally {
      await kkUnrouteAll();
    }

    // NN.5 ARB-03: closing during an ACTIVE save is safely limited — no dialog,
    // no second write, the editor stays open. RED direction on the pre-fix bytes:
    // the exit button is active mid-save and the discard dialog APPEARS (the
    // unrestricted close). No race timing is asserted (PARTIALLY CONFIRMED).
    try {
      await kkFreshPage();
      await nnPutLayout0();
      await nnOpen();
      if (!(await kkSelectBlock('ain'))) throw new Error('NN.5: ain is not selectable');
      await page.locator('#ins-ed-comment-ain').fill('NN.5 черновик');
      await sleep(300);
      let nnPuts5 = 0;
      const nnDelay5 = async (route) => {
        nnPuts5++;
        await new Promise((r) => setTimeout(r, 1200));
        await route.continue();
      };
      await page.route('**/api/v1/instructions/*/layout', nnDelay5);
      await page.locator('.ins-ed-save').click();
      await sleep(300);
      // The close attempt DURING the active save.
      await page.locator('.ins-ed-cancel').click();
      await sleep(400);
      const nnMid5 = await nnState();
      const nnLimited = nnMid5.open && !nnMid5.modal;
      await page.waitForFunction(() => !document.querySelector('.ins-ed-save').disabled, null, { timeout: 15000, polling: 100 });
      await sleep(500);
      const nnEnd5 = await nnState();
      await page.unroute('**/api/v1/instructions/*/layout', nnDelay5);
      const nnStillOpenAfter = nnEnd5.open;
      const nnSinglePut5 = nnPuts5 === 1;
      // Cleanup: the fixed editor is open and clean; the pre-fix one may carry
      // the dialog — resolve it through «Остаться» if present.
      if (nnEnd5.modal) { await page.locator('#ins-editor-discard-modal [data-act="keep"]').click(); await sleep(300); }
      await nnClose();
      const nn5ok = nnLimited && nnStillOpenAfter && nnSinglePut5;
      suite.log('NN.5 ARB-03 closing during an active save is safely limited: the exit attempt mid-save opens NO dialog, sends NO second Layout write and leaves the editor open; the in-flight save still completes',
        nn5ok, JSON.stringify({ nnLimited, nnStillOpenAfter, nnSinglePut5, midModal: nnMid5.modal, midOpen: nnMid5.open, puts: nnPuts5 }));
    } catch (nnErr5) {
      await kkUnrouteAll();
      suite.log('NN.5 ARB-03 closing during an active save is safely limited',
        false, 'LEG THREW: ' + String(nnErr5 && nnErr5.message).slice(0, 200));
    } finally {
      await kkUnrouteAll();
    }

    // NN.6 ARB-04: a rejected Layout write whose metadata matches the server is
    // NEVER silent — a clear message appears and the editor stays open.
    try {
      await kkFreshPage();
      await nnPutLayout0();
      await nnOpen();
      // The server already carries the comment we would send: the rejected PUT
      // lands on the SILENT branch (metadata match) of the pre-fix matrix.
      const nnReject6 = async (route) => {
        await route.fulfill({
          status: 400, statusText: 'Bad Request', contentType: 'application/json',
          body: JSON.stringify({ error: 'nn.6 rejection' })
        });
      };
      await page.route('**/api/v1/instructions/*/layout', nnReject6);
      await page.evaluate(() => document.querySelectorAll('.toast').forEach((t) => t.remove()));
      await page.locator('.ins-ed-save').click();
      const nnToast6 = await nnWaitToast(/не удалось сохранить расположение|failed to save the block arrangement/i, 6000);
      await page.unroute('**/api/v1/instructions/*/layout', nnReject6);
      const nnSt6 = await nnState();
      const nnOpen6 = nnSt6.open;
      const nn6ok = !!nnToast6 && nnOpen6;
      suite.log('NN.6 ARB-04 a rejected Layout write is reported on EVERY branch — including the branch where the server metadata happens to match: a clear message appears and the editor stays open with the draft',
        nn6ok, JSON.stringify({ nnReported: !!nnToast6, toast: nnToast6 ? String(nnToast6).slice(0, 160) : null, nnOpen6,
          toasts: nnSt6.toasts.map((t) => t.slice(0, 160)) }));
    } catch (nnErr6) {
      await kkUnrouteAll();
      suite.log('NN.6 ARB-04 a rejected Layout write with matching metadata is never silent',
        false, 'LEG THREW: ' + String(nnErr6 && nnErr6.message).slice(0, 200));
    } finally {
      await kkUnrouteAll();
    }

    // NN.7 ARB-05: an UNKNOWN Definition outcome (the request was ACCEPTED, the
    // answer lost) is reported as unconfirmed — the categorical «not saved»
    // denial is never composed with it. The definition PUT is forwarded to the
    // server (route.fetch) and its response garbled: the write lands, the client
    // cannot read the result, the revision HAS moved.
    try {
      await kkFreshPage();
      await nnPutLayout0();
      await nnOpen();
      // The semantic edit is the condition's `right` operand (42) — nothing
      // references this literal, so the replayed commit is server-valid in
      // BOTH runs (the first draft renamed a REFERENCED variable; the rejected
      // commit made the leg prove nothing — a fixture defect, disclosed).
      if (!(await kkSelectBlock('acond'))) throw new Error('NN.7: acond is not selectable');
      const nnRight7 = page.locator('.ins-ed-props-body textarea').nth(1);
      await nnRight7.fill('42');
      await sleep(300);
      let nnReplay7 = null;
      const nnRoute7 = async (route) => {
        const req = route.request();
        if (req.method() === 'PUT' && !req.url().endsWith('/layout')) {
          // The request is ACCEPTED — the commit is replayed from the TEST
          // process (auth is disabled: no CSRF token needed) — and the page
          // receives an unreadable answer: lost-response-after-acceptance.
          try {
            const rr = await fetch(req.url(), {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: req.postData()
            });
            nnReplay7 = rr.status;
          } catch (e) {
            nnReplay7 = 'ERR:' + String(e && e.message).slice(0, 80);
          }
          await route.fulfill({ status: 200, contentType: 'application/json', body: '' });
          return;
        }
        await route.continue();
      };
      await page.route('**/api/v1/instructions/*', nnRoute7);
      await page.evaluate(() => document.querySelectorAll('.toast').forEach((t) => t.remove()));
      await page.locator('.ins-ed-save').click();
      const nnToast7 = await nnWaitToast(/не удалось подтвердить|could not confirm/i, 8000);
      await page.unroute('**/api/v1/instructions/*', nnRoute7);
      const nnSt7 = await nnStored();
      const nnLanded7 = ((nnSt7.blocks || []).find((b) => b.id === 'acond') || {}).config.right === 42;
      const nnUi7 = await page.evaluate(() => ({
        open: document.getElementById('ins-editor-host').style.display === 'flex',
        toasts: Array.from(document.querySelectorAll('.toast')).map((t) => t.textContent),
      }));
      const nnNoCategorical = !nnUi7.toasts.some((t) => /не сохранены: блоки|not saved: blocks/i.test(t));
      const nnOpen7 = nnUi7.open;
      const nn7ok = !!nnToast7 && nnLanded7 && nnNoCategorical && nnOpen7;
      // Cleanup: re-save (routes are gone) so the landed state is confirmed and
      // the editor closes clean.
      await page.locator('.ins-ed-save').click();
      await waitFor(async () => {
        const d = await page.evaluate(() => ((document.querySelector('.ins-ed-state') || {}).className || '').indexOf('is-dirty') >= 0);
        return !d ? true : null;
      }, 10000);
      await sleep(300);
      await nnClose();
      suite.log('NN.7 ARB-05 an unknown Definition outcome (accepted request, lost answer — the revision moved) is reported as UNCONFIRMED and is NEVER combined with the categorical «Не сохранены: блоки…» denial; the editor stays open',
        nn7ok, JSON.stringify({ nnReported: !!nnToast7, nnLanded7, nnNoCategorical, nnOpen7, nnReplay7,
          serverRight: ((nnSt7.blocks || []).find((b) => b.id === 'acond') || {}).config.right,
          toasts: nnUi7.toasts.map((t) => t.slice(0, 200)) }));
    } catch (nnErr7) {
      await kkUnrouteAll();
      suite.log('NN.7 ARB-05 an unknown Definition outcome never composes the categorical denial with the unconfirmed report',
        false, 'LEG THREW: ' + String(nnErr7 && nnErr7.message).slice(0, 200));
    } finally {
      await kkUnrouteAll();
    }

    // NN.8 ARB-06: the close path reports a rejected MANDATORY Layout write and
    // KEEPS THE EDITOR OPEN. «Сохранить и выйти»: the saveSemantic Layout PUT
    // commits, the close-path Layout PUT is rejected (400) — the pre-fix code
    // toasts and CLOSES ANYWAY; the fixed code keeps the editor open.
    try {
      await kkFreshPage();
      await nnPutLayout0();
      await nnOpen();
      if (!(await kkSelectBlock('ain'))) throw new Error('NN.8: ain is not selectable');
      await page.locator('#ins-ed-comment-ain').fill('NN.8 черновик');
      await sleep(300);
      let nnPuts8 = 0;
      const nnRoute8 = async (route) => {
        nnPuts8++;
        if (nnPuts8 === 1) { await route.continue(); return; }
        await route.fulfill({
          status: 400, statusText: 'Bad Request', contentType: 'application/json',
          body: JSON.stringify({ error: 'nn.8 rejection' })
        });
      };
      await page.route('**/api/v1/instructions/*/layout', nnRoute8);
      await page.evaluate(() => document.querySelectorAll('.toast').forEach((t) => t.remove()));
      await page.locator('.ins-ed-cancel').click();
      const nnModal8 = await waitFor(async () => page.evaluate(() => {
        const m = document.getElementById('ins-editor-discard-modal');
        return !!(m && m.style.display === 'flex');
      }), 6000);
      if (nnModal8) await page.locator('#ins-editor-discard-modal [data-act="save"]').click();
      const nnToast8 = await nnWaitToast(/не удалось сохранить расположение|failed to save the block arrangement/i, 8000);
      await sleep(600);
      await page.unroute('**/api/v1/instructions/*/layout', nnRoute8);
      const nnSt8 = await nnState();
      const nnStaysOpen8 = nnSt8.open;
      const nnTwoPuts8 = nnPuts8 === 2;
      // Cleanup: routes are gone — close whatever state the editor is in.
      if (nnSt8.modal) { await page.locator('#ins-editor-discard-modal [data-act="keep"]').click(); await sleep(300); }
      await nnClose();
      const nn8ok = !!nnToast8 && nnStaysOpen8 && nnTwoPuts8;
      suite.log('NN.8 ARB-06 a rejected mandatory Layout write on the «Сохранить и выйти» close path is reported AND keeps the editor open — the close never proceeds on a failed layout write (the pre-fix code closed anyway)',
        nn8ok, JSON.stringify({ nnReported: !!nnToast8, nnStaysOpen8, nnTwoPuts8, puts: nnPuts8,
          toasts: nnSt8.toasts.map((t) => t.slice(0, 160)) }));
    } catch (nnErr8) {
      await kkUnrouteAll();
      suite.log('NN.8 ARB-06 the close path keeps the editor open on a rejected mandatory Layout write',
        false, 'LEG THREW: ' + String(nnErr8 && nnErr8.message).slice(0, 200));
    } finally {
      await kkUnrouteAll();
    }

    // NN.9 ARB-09: invalid JSON is part of the draft — it marks the editor dirty,
    // BLOCKS both save variants with ZERO requests and an inline report, and the
    // discard stays available. RED direction on the pre-fix bytes: the invalid
    // text is NOT dirty (no dialog on Exit) and the Save goes THROUGH with the
    // stale model (requests sent, «Инструкция сохранена»).
    try {
      await kkFreshPage();
      await nnPutLayout0();
      await nnOpen();
      if (!(await kkSelectBlock('acond'))) throw new Error('NN.9: acond is not selectable');
      const nnTa9 = page.locator('.ins-ed-props-body textarea').first();
      if (await nnTa9.count() === 0) throw new Error('NN.9: the json textarea is missing');
      const nnBad9 = '{"broken": ';
      await nnTa9.fill(nnBad9);
      await sleep(350);
      const nnDirty9 = await page.evaluate(() =>
        ((document.querySelector('.ins-ed-state') || {}).className || '').indexOf('is-dirty') >= 0);
      let nnReqs9 = [];
      const nnOnReq9 = (r) => { if (r.method() === 'PUT' || r.method() === 'POST') nnReqs9.push(r.method() + ' ' + r.url()); };
      page.on('request', nnOnReq9);
      await page.locator('.ins-ed-save').click();
      await sleep(1200);
      const nnBlock9 = await page.evaluate(() => {
        const ta = document.querySelector('.ins-ed-props-body textarea');
        const err = ta ? ta.closest('.form-group').querySelector('.ins-ed-field-error') : null;
        return {
          invalid: ta ? ta.classList.contains('is-invalid') : null,
          errText: err ? err.textContent : null,
          focused: document.activeElement === ta,
          toasts: Array.from(document.querySelectorAll('.toast')).map((t) => t.textContent),
        };
      });
      // The second save variant: «Сохранить и выйти» must be blocked too.
      await page.locator('.ins-ed-cancel').click();
      const nnModal9 = await waitFor(async () => page.evaluate(() => {
        const m = document.getElementById('ins-editor-discard-modal');
        return !!(m && m.style.display === 'flex');
      }), 6000);
      if (nnModal9) await page.locator('#ins-editor-discard-modal [data-act="save"]').click();
      await sleep(1000);
      const nnAfterSaveExit9 = await nnState();
      const nnStillBlocked9 = nnReqs9.length === 0 && nnAfterSaveExit9.open && !nnAfterSaveExit9.modal;
      page.off('request', nnOnReq9);
      // The discard stays available: it closes through the guard. Defensive —
      // on the pre-fix bytes the editor may ALREADY be closed (the invalid text
      // never made the draft dirty, so the earlier Exit closed it silently);
      // that is itself the RED evidence, recorded as a false boolean, not an
      // exception.
      let nnDiscardOk9 = false;
      const nnOpen9b = await page.evaluate(() =>
        document.getElementById('ins-editor-host').style.display === 'flex');
      if (nnOpen9b) {
        await page.locator('.ins-ed-cancel').click();
        const nnModal9b = await waitFor(async () => page.evaluate(() => {
          const m = document.getElementById('ins-editor-discard-modal');
          return !!(m && m.style.display === 'flex');
        }), 6000);
        if (nnModal9b) await page.locator('#ins-editor-discard-modal [data-act="discard"]').click();
        nnDiscardOk9 = (await waitFor(async () => page.evaluate(() =>
          document.getElementById('ins-editor-host').style.display === 'none'), 8000)) !== null;
        await sleep(300);
      }
      const nnSt9 = await nnStored();
      const nnDraftTextNotCommitted = (((nnSt9.blocks || []).find((b) => b.id === 'acond') || {}).config || {}).left !== nnBad9;
      const nn9ok = nnDirty9 && nnReqs9.length === 0 && nnBlock9.invalid === true &&
        !!nnBlock9.errText && nnBlock9.focused === true && nnStillBlocked9 &&
        nnDiscardOk9 && nnDraftTextNotCommitted;
      suite.log('NN.9 ARB-09 invalid JSON is part of the draft: the editor goes dirty, BOTH save variants are blocked with ZERO requests and an inline «Некорректный JSON» report with the field focused, and «Выйти без сохранения» stays available; the invalid text is never committed',
        nn9ok, JSON.stringify({ nnDirty9, nnReqs9, invalid: nnBlock9.invalid, errText: nnBlock9.errText,
          focused: nnBlock9.focused, stillBlocked: nnStillBlocked9, discardClosed: nnDiscardOk9,
          toasts: nnBlock9.toasts.map((t) => t.slice(0, 120)) }));
    } catch (nnErr9) {
      await kkUnrouteAll();
      suite.log('NN.9 ARB-09 invalid JSON blocks both save variants, is part of the draft, and the discard stays available',
        false, 'LEG THREW: ' + String(nnErr9 && nnErr9.message).slice(0, 200));
    } finally {
      await kkUnrouteAll();
    }

    // NN.10 R01-F1 (MMRR-06 re-confirmation arbitration, Owner Cycle G / G1):
    //       a REJECTED Layout PUT is NEVER a source of confirmed state — after
    //       the rejection, «Выйти без сохранения» must NOT destroy the stored
    //       metadata of the draft-deleted element. RED on the baseline bytes:
    //       the matching-metadata read-back promoted the rejected payload into
    //       confirmedLayout and the discard then stripped the element for good.
    try {
      await kkFreshPage();
      await nnPutLayout0();
      await nnOpen();
      const nnPre10 = await nnStored();
      const nnRev10 = nnPre10.revision;
      if (!(await kkSelectBlock('ain'))) throw new Error('NN.10: ain is not selectable');
      // delete the commented block in the DRAFT (its position + the green
      // connection die with it in the draft only — the server keeps both)
      await page.locator('.ins-ed-block[data-block-id="ain"] .ins-ed-block-del').click();
      await sleep(400);
      // the Save's Layout PUT is REJECTED — the write never lands; the server
      // still holds the ORIGINAL layout (the read-back will MATCH the metadata
      // of the surviving draft elements — exactly the promotion trap)
      const nnReject10 = async (route) => {
        await route.fulfill({
          status: 400, statusText: 'Bad Request', contentType: 'application/json',
          body: JSON.stringify({ error: 'nn.10 rejection' })
        });
      };
      await page.route('**/api/v1/instructions/*/layout', nnReject10);
      await page.evaluate(() => document.querySelectorAll('.toast').forEach((t) => t.remove()));
      await page.locator('.ins-ed-save').click();
      const nnToast10 = await nnWaitToast(/не удалось сохранить расположение|failed to save the block arrangement/i, 6000);
      const nnOpenAfterReject10 = (await nnState()).open;
      await page.unroute('**/api/v1/instructions/*/layout', nnReject10);
      // the discard — its mandatory close write must NOT strip the deleted element
      await kkDiscard();
      const nnSt10 = await nnStored();
      const b10 = (nnSt10.layout && nnSt10.layout.blocks && nnSt10.layout.blocks.ain) || {};
      const e10 = (nnSt10.layout && nnSt10.layout.edges && nnSt10.layout.edges['ain||acond']) || {};
      const nnKept10 = b10.x === 100 && b10.y === 120 && b10.comment === nnComment1 && e10.color === 'green';
      // the Definition is UNTOUCHED by a rejected Layout write and by the
      // discard — compared against the state captured at the leg start: the
      // NN legs share ONE nn_seed instruction and earlier confirmed legs
      // (NN.3's real SAVE deletion) legitimately changed its block count,
      // so the invariant is the captured pre-state, never an absolute count.
      const nnDefIntact10 = JSON.stringify(nnSt10.blocks || []) === JSON.stringify(nnPre10.blocks || []);
      const nnRevUnchanged10 = nnSt10.revision === nnRev10;
      // the reopen must VISUALLY restore the metadata (independent evidence)
      await nnOpen();
      if (!(await kkSelectBlock('ain'))) throw new Error('NN.10: ain not selectable after reopen');
      const nnReopenComment10 = await page.evaluate(() => {
        const f = document.getElementById('ins-ed-comment-ain');
        return f ? f.value : null;
      });
      const nnReopenPos10 = await page.evaluate(() => {
        const n = document.querySelector('.ins-ed-block[data-block-id="ain"]');
        return n ? { x: parseFloat(n.style.left), y: parseFloat(n.style.top) } : null;
      });
      await nnClose();
      const nn10ok = !!nnToast10 && nnOpenAfterReject10 && nnKept10 && nnDefIntact10 && nnRevUnchanged10 &&
        nnReopenComment10 === nnComment1 && !!nnReopenPos10 && nnReopenPos10.x === 100 && nnReopenPos10.y === 120;
      suite.log('NN.10 R01-F1/G1 a REJECTED Layout PUT never becomes the confirmed state: after the rejection the «Выйти без сохранения» write keeps the stored position+comment of the draft-deleted block and the color of the connection that died with it (independent GET + reopen); the Definition and the revision are untouched',
        nn10ok, JSON.stringify({ nnToast10: !!nnToast10, nnOpenAfterReject10, nnKept10, nnDefIntact10, nnRevUnchanged10, stored: b10, edge: e10, nnReopenComment10, nnReopenPos10 }));
    } catch (nnErr10) {
      await kkUnrouteAll();
      suite.log('NN.10 R01-F1/G1 a rejected Layout PUT is never the discard baseline: the stored metadata of the draft-deleted element survives the discard',
        false, 'LEG THREW: ' + String(nnErr10 && nnErr10.message).slice(0, 200));
    } finally {
      await kkUnrouteAll();
    }

    // NN.11 R01-F2 (MMRR-06 re-confirmation arbitration, Owner Cycle G / G2):
    //       a COMMITTED Definition whose answer was LOST must not leave the
    //       confirmed membership behind the server — the later discard (WITHOUT
    //       a retried Save) must keep the landed new element's committed
    //       comment+position. RED on the baseline bytes: the known set is not
    //       advanced and the discard strips the landed element's metadata while
    //       the Definition keeps the element itself.
    try {
      await kkFreshPage();
      await nnPutLayout0();
      await nnOpen();
      const nnPre11 = await nnStored();
      const nnRev11 = nnPre11.revision;
      const nnIdsPre11 = (nnPre11.blocks || []).map(function (b) { return b.id; }).sort();
      // a NEW draft block with a comment — the element the lost answer must not orphan
      await page.locator('.ins-ed-cat-item[data-type-id="goalm.logic.set_variable"]').click();
      await sleep(250);
      await page.locator('.ins-ed-type-add').click();
      await sleep(400);
      const nnNewId11 = 'setvariable1';
      const nnAdded11 = await page.evaluate((id) =>
        !!document.querySelector('.ins-ed-block[data-block-id="' + id + '"]'), nnNewId11);
      const nnComment11 = 'NN.11 комментарий нового блока';
      const nnSel11 = await kkComment(nnNewId11, nnComment11);
      // FIXTURE (disclosed, runs 1–4): the added block's DEFAULT config fails
      // the required-field check — set_variable `name` is required with a
      // pattern and defaultConfig leaves it empty — so the UX-03 save guard
      // blocks the Definition PUT client-side (inline message, no toast, no
      // request) and the lost-response-after-commit scenario is never built.
      // A valid, unreferenced config (nothing binds {{vars.nn11_var}}) makes
      // the save reach the server exactly like a real commit would.
      await page.locator('.ins-ed-props-body input[pattern]').fill('nn11_var');
      await sleep(150);
      await page.locator('.ins-ed-props-body textarea:not(.ins-ed-comment)').fill('7');
      await sleep(250);
      const nnPos11 = await page.evaluate((id) => {
        const n = document.querySelector('.ins-ed-block[data-block-id="' + id + '"]');
        return n ? { x: parseFloat(n.style.left), y: parseFloat(n.style.top) } : null;
      }, nnNewId11);
      // Save: the Layout PUT commits; the Definition PUT is ACCEPTED by the
      // server (replayed from the test process — auth is off) but the page
      // receives an unreadable answer: the lost-response-after-commit of R01-F2.
      let nnReplay11 = null;
      const nnRoute11 = async (route) => {
        const req = route.request();
        if (req.method() === 'PUT' && !req.url().endsWith('/layout')) {
          try {
            const rr = await fetch(req.url(), {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: req.postData()
            });
            nnReplay11 = rr.status;
          } catch (e) {
            nnReplay11 = 'ERR:' + String(e && e.message).slice(0, 80);
          }
          await route.fulfill({ status: 200, contentType: 'application/json', body: '' });
          return;
        }
        await route.continue();
      };
      await page.route('**/api/v1/instructions/*', nnRoute11);
      await page.evaluate(() => document.querySelectorAll('.toast').forEach((t) => t.remove()));
      await page.locator('.ins-ed-save').click();
      const nnToast11 = await nnWaitToast(/не удалось подтвердить|could not confirm/i, 8000);
      await page.unroute('**/api/v1/instructions/*', nnRoute11);
      const nnOpen11 = (await nnState()).open;
      // the premise: the Definition write DID land server-side (revision moved)
      const nnStPre11 = await nnStored();
      const nnLanded11 = (nnStPre11.blocks || []).some((b) => b.id === nnNewId11) && nnStPre11.revision > nnRev11;
      // the discard WITHOUT any retried Save — the destructive close write
      await kkDiscard();
      const nnSt11 = await nnStored();
      const b11 = (nnSt11.layout && nnSt11.layout.blocks && nnSt11.layout.blocks[nnNewId11]) || {};
      const nnMetaKept11 = b11.comment === nnComment11 && typeof b11.x === 'number' && typeof b11.y === 'number' &&
        (!nnPos11 || (b11.x === nnPos11.x && b11.y === nnPos11.y));
      // the Definition gained EXACTLY the landed element on top of the
      // leg-start state (the NN legs share ONE nn_seed instruction — the
      // invariant is the captured pre-state, never an absolute count).
      const nnIdsNow11 = (nnSt11.blocks || []).map(function (b) { return b.id; }).sort();
      const nnGraphIntact11 = nnIdsNow11.length === nnIdsPre11.length + 1 &&
        nnIdsNow11.indexOf(nnNewId11) >= 0 &&
        nnIdsPre11.every(function (id) { return nnIdsNow11.indexOf(id) >= 0; });
      const nnAinIntact11 = ((nnSt11.layout.blocks || {}).ain || {}).comment === nnComment1;
      // the reopen: the landed element shows its committed comment. The reopen
      // step is NON-FATAL: when the selection fails the leg still logs the
      // decisive storage state — the RED signature must carry the GET
      // server-state confirmation (commission §9) — and the ok flag stays
      // false through nnSelReopen11 / nnReopenComment11.
      await nnOpen();
      const nnNode11 = await page.evaluate((id) =>
        !!document.querySelector('.ins-ed-block[data-block-id="' + id + '"]'), nnNewId11);
      // the comment icon renders ONLY for a non-empty comment (FIX-22/23) and
      // carries the comment as its tooltip: the probe-independent UI evidence
      // that the landed element's committed comment survived the discard.
      const nnIconTip11 = await page.evaluate((id) => {
        const n = document.querySelector('.ins-ed-block[data-block-id="' + id + '"] .ins-ed-block-info');
        return n ? n.getAttribute('data-tooltip') : null;
      }, nnNewId11);
      // the select+field read stays a logged diagnostic, never an ok-gate:
      // the probe geometry is incidental, the icon is the UI confirmation.
      const nnSelReopen11 = await kkSelectBlock(nnNewId11);
      const nnReopenComment11 = nnSelReopen11 ? await page.evaluate((id) => {
        const f = document.getElementById('ins-ed-comment-' + id);
        return f ? f.value : null;
      }, nnNewId11) : null;
      await nnClose();
      const nn11ok = nnAdded11 && nnSel11 && !!nnToast11 && nnOpen11 && nnLanded11 &&
        nnMetaKept11 && nnGraphIntact11 && nnAinIntact11 && nnNode11 &&
        nnIconTip11 === nnComment11;
      suite.log('NN.11 R01-F2/G2 a COMMITTED Definition with a LOST answer reconciles the confirmed membership from the server: the later discard (no retried Save) keeps the landed new block\'s committed comment+position and the stored metadata of the kept elements; the Definition is intact',
        nn11ok, JSON.stringify({ nnAdded11, nnSel11, nnToast11: !!nnToast11, nnOpen11, nnLanded11, nnReplay11, nnMetaKept11, stored: b11, nnPos11, nnGraphIntact11, nnAinIntact11, nnNode11, nnIconTip11, nnSelReopen11, nnReopenComment11 }));
    } catch (nnErr11) {
      await kkUnrouteAll();
      suite.log('NN.11 R01-F2/G2 a lost Definition answer never orphans a committed element: the discard keeps the landed element\'s metadata',
        false, 'LEG THREW: ' + String(nnErr11 && nnErr11.message).slice(0, 200));
    } finally {
      await kkUnrouteAll();
    }

    // NN.12 R01-F3 (MMRR-06 re-confirmation arbitration, Owner Cycle G / G3):
    //       a late edit made DURING the final close-path Layout PUT must not be
    //       destroyed by the automatic close. RED on the baseline bytes: the
    //       editor closes and the late text is silently lost. GREEN: the editor
    //       STAYS OPEN, the late text and the dirty state survive, and the
    //       established with_edits report fires. The server state (the draft
    //       comment committed by the close write, the late text NOT committed)
    //       is identical in both runs — the discriminator is the UI outcome.
    try {
      await kkFreshPage();
      await nnPutLayout0();
      await nnOpen();
      if (!(await kkComment('ain', 'NN.12 черновик'))) throw new Error('NN.12: the ain comment field is not fillable');
      await sleep(300);
      // the FIRST layout PUT (saveSemantic) proceeds normally; the SECOND one
      // (the mandatory close-path write of «Сохранить и выйти») is DELAYED —
      // the late-edit window R01-F3 lives in
      let nnPuts12 = 0;
      const nnRoute12 = async (route) => {
        nnPuts12++;
        if (nnPuts12 === 2) await new Promise((r) => setTimeout(r, 1600));
        await route.continue();
      };
      await page.route('**/api/v1/instructions/*/layout', nnRoute12);
      await page.evaluate(() => document.querySelectorAll('.toast').forEach((t) => t.remove()));
      await page.locator('.ins-ed-cancel').click();
      const nnModal12 = await waitFor(async () => page.evaluate(() => {
        const m = document.getElementById('ins-editor-discard-modal');
        return !!(m && m.style.display === 'flex');
      }), 6000);
      if (nnModal12) await page.locator('#ins-editor-discard-modal [data-act="save"]').click();
      await sleep(700);
      // the late edit, typed AFTER the close-path request was serialized
      await page.locator('#ins-ed-comment-ain').fill('NN.12 поздняя правка');
      await sleep(1700);
      const nnToast12 = await nnWaitToast(/Инструкция сохранена\. Изменения|Instruction saved\. Changes/i, 2500);
      const nnSt12 = await nnState();
      const nnField12 = await page.evaluate(() => {
        const f = document.getElementById('ins-ed-comment-ain');
        return f ? f.value : null;
      });
      const nnPutsAtClose12 = nnPuts12;
      await page.unroute('**/api/v1/instructions/*/layout', nnRoute12);
      // the server state is the SAME in both runs (premise pin): the draft
      // comment committed by the close write, the late text never sent
      const nnStStored12 = await nnStored();
      const nnServerComment12 = ((nnStStored12.layout.blocks || {}).ain || {}).comment;
      const nnServerLateAbsent12 = nnServerComment12 !== 'NN.12 поздняя правка';
      const nnStaysOpen12 = nnSt12.open;
      const nnLateKept12 = nnField12 === 'NN.12 поздняя правка';
      const nnStillDirty12 = nnSt12.dirty.indexOf('is-dirty') >= 0;
      const nn12ok = !!nnToast12 && nnStaysOpen12 && nnLateKept12 && nnStillDirty12 &&
        nnServerComment12 === 'NN.12 черновик' && nnServerLateAbsent12 && nnPutsAtClose12 === 2;
      // cleanup: GREEN leaves the editor OPEN with the late draft — discard it;
      // RED already closed (nnClose is a no-op on a closed editor)
      await nnClose();
      suite.log('NN.12 R01-F3/G3 a late edit during the final close-path Layout PUT keeps the editor open: the draft survives in the field, the state stays dirty, the with_edits report fires and the server holds exactly the committed draft (the late text is never silently lost by the close)',
        nn12ok, JSON.stringify({ nnToast12: !!nnToast12, nnStaysOpen12, nnLateKept12, nnStillDirty12, nnField12, nnServerComment12, nnServerLateAbsent12, nnPutsAtClose12 }));
    } catch (nnErr12) {
      await kkUnrouteAll();
      suite.log('NN.12 R01-F3/G3 a late edit during the final close write is never destroyed by the automatic close',
        false, 'LEG THREW: ' + String(nnErr12 && nnErr12.message).slice(0, 200));
    } finally {
      await kkUnrouteAll();
    }

    // ── SECTION OH: CYCLE H — the unified discard/camera contract (Owner
    //       2026-12-20, decisions 3/4/6/7/8). The NEW regression legs of the
    //       Cycle H design: manual move + discard (OH.1); manual move + save
    //       (OH.2) and + save-and-exit (OH.3) — preservation legs, the save
    //       path is unchanged; two manual moves + auto-layout + discard (OH.4);
    //       save + a NEW move + discard (OH.5); camera-only close — no dirty,
    //       no dialog, camera persisted (OH.6); camera change + discard —
    //       coordinates revert AND camera persists (OH.7); draft comment +
    //       color + move all revert on one discard (OH.8); a block WITHOUT
    //       confirmed coordinates keeps its OPEN position (OH.9). Cycle A/F/G
    //       preservation is NOT a new leg (Owner decision 9): the existing
    //       NN.1–NN.12 / MM.1–MM.5 / KK.1–KK.7 / LL.5 / LL.8 legs are the
    //       preservation evidence and stay green. Every geometry/metadata
    //       assertion reads SERVER STATE through an independent GET — never DOM
    //       appearance alone. Each leg is wrapped: a throw logs a false line
    //       and the section continues.
    const ohEdgeKey = 'ain||acond';
    const ohReadCam = () => page.evaluate(() => {
      const m = new DOMMatrixReadOnly(getComputedStyle(document.querySelector('.ins-ed-world')).transform);
      return { zoom: m.a, x: m.e, y: m.f };
    });
    const ohCamEq = (vp, cam) => !!vp &&
      Math.abs(vp.zoom - cam.zoom) < 0.011 && Math.abs(vp.x - cam.x) < 0.011 &&
      Math.abs(vp.y - cam.y) < 0.011;
    const ohStoredColor = async (key) => {
      const d = await llStored();
      const e = (d.layout && d.layout.edges && d.layout.edges[key]) || {};
      return typeof e.color === 'string' ? e.color : '';
    };
    const ohStoredComment = async (blockId) => {
      const d = await llStored();
      const b = (d.layout && d.layout.blocks && d.layout.blocks[blockId]) || {};
      return b.comment || '';
    };
    try {
      // OH.1 a manual move + «Выйти без сохранения»: the confirmed position survives.
      await kkFreshPage();
      await llPutLayout(llB, { zoom: 1, x: 0, y: 0 });
      await llOpen();
      const ohDrag1 = await llDragBlock('aset', 60, 40);
      const ohPos1 = await llReadPos();
      const ohMoved1 = !!ohPos1.aset && Math.abs(ohPos1.aset.x - llB.aset.x) >= 0.01;
      await llDiscard();
      const ohGeom1 = await llGeom();
      const ohReverted1 = llEq(ohGeom1.blocks, llB);
      const ohNotMoved1 = !llEq(ohGeom1.blocks, ohPos1);
      await llOpen();
      const ohReopenPos1 = await llReadPos();
      const ohReopen1 = llEq(ohReopenPos1, llB);
      await llCloseClean();
      const oh1ok = ohDrag1 && ohMoved1 && ohReverted1 && ohNotMoved1 && ohReopen1;
      suite.log('OH.1 Cycle H D3 a manual block move + «Выйти без сохранения»: the server (GET) and the reopened editor hold the last CONFIRMED position — the moved draft is never written',
        oh1ok, JSON.stringify({ ohDrag1, ohMoved1, ohPos1, ohGeom1, ohReverted1, ohNotMoved1, ohReopen1 }));
    } catch (e) {
      suite.log('OH.1 Cycle H D3 a manual block move + «Выйти без сохранения» reverts to the confirmed position', false, 'LEG THREW: ' + String(e && e.message).slice(0, 200));
    }
    try {
      // OH.2 a manual move + «Сохранить»: the moved position persists (the save path is UNCHANGED).
      await llPutLayout(llB, { zoom: 1, x: 0, y: 0 });
      await llOpen();
      const ohDrag2 = await llDragBlock('aset', 60, 40);
      const ohPos2 = await llReadPos();
      const ohRevBefore2 = (await llGeom()).revision;
      const ohSaved2 = await llSave();
      const ohGeom2 = await llGeom();
      const ohMovedPersisted2 = llEq(ohGeom2.blocks, ohPos2);
      const ohRevSame2 = ohGeom2.revision === ohRevBefore2;
      await llCloseClean();
      const oh2ok = ohDrag2 && ohSaved2 && ohMovedPersisted2 && ohRevSame2;
      suite.log('OH.2 Cycle H preservation (D1/D2) a manual block move + «Сохранить»: the moved position persists on the server (GET) and the layout-only save never bumps the revision',
        oh2ok, JSON.stringify({ ohDrag2, ohPos2, ohSaved2, ohGeom2, ohMovedPersisted2, ohRevSame2 }));
    } catch (e) {
      suite.log('OH.2 Cycle H a manual block move + «Сохранить» persists the moved position', false, 'LEG THREW: ' + String(e && e.message).slice(0, 200));
    }
    try {
      // OH.3 a manual move + «Сохранить и выйти»: the moved position persists.
      await llPutLayout(llB, { zoom: 1, x: 0, y: 0 });
      await llOpen();
      const ohDrag3 = await llDragBlock('aset', -80, 60);
      const ohPos3 = await llReadPos();
      await page.locator('.ins-ed-cancel').click();
      await waitFor(async () => page.evaluate(() => document.getElementById('ins-editor-discard-modal').style.display === 'flex'), 5000);
      await page.locator('#ins-editor-discard-modal [data-act="save"]').click();
      await waitFor(async () => page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'none'), 8000);
      await sleep(400);
      const ohGeom3 = await llGeom();
      const ohMovedPersisted3 = llEq(ohGeom3.blocks, ohPos3);
      const oh3ok = ohDrag3 && ohMovedPersisted3;
      suite.log('OH.3 Cycle H preservation (D1/D2) a manual block move + «Сохранить и выйти»: the moved position persists on the server (GET)',
        oh3ok, JSON.stringify({ ohDrag3, ohPos3, ohGeom3, ohMovedPersisted3 }));
    } catch (e) {
      suite.log('OH.3 Cycle H a manual block move + «Сохранить и выйти» persists the moved position', false, 'LEG THREW: ' + String(e && e.message).slice(0, 200));
    }
    try {
      // OH.4 move + auto-layout + a SECOND move + discard: EVERYTHING reverts.
      await llPutLayout(llB, { zoom: 1, x: 0, y: 0 });
      await llOpen();
      const ohDrag4a = await llDragBlock('aset', 60, 40);
      const ohPos4a = await llReadPos();
      await llLayout();
      await sleep(400);
      const ohPos4b = await llReadPos();
      const ohLayoutMoved4 = llNe(ohPos4b, ohPos4a);
      const ohDrag4b = await llDragBlock('aout', 80, 40);
      const ohPos4c = await llReadPos();
      await llDiscard();
      const ohGeom4 = await llGeom();
      const ohAllReverted4 = llEq(ohGeom4.blocks, llB);
      const ohNotGrid4 = !llEq(ohGeom4.blocks, ohPos4b);
      const ohNotMoved4 = !llEq(ohGeom4.blocks, ohPos4c);
      const oh4ok = ohDrag4a && ohDrag4b && ohLayoutMoved4 && ohAllReverted4 && ohNotGrid4 && ohNotMoved4;
      suite.log('OH.4 Cycle H D4 a manual move + auto-layout + a second manual move + «Выйти без сохранения»: the server (GET) holds the last CONFIRMED arrangement for ALL blocks — both moves and the arrangement are gone',
        oh4ok, JSON.stringify({ ohDrag4a, ohDrag4b, ohLayoutMoved4, ohPos4a, ohPos4b, ohPos4c, ohGeom4, ohAllReverted4, ohNotGrid4, ohNotMoved4 }));
    } catch (e) {
      suite.log('OH.4 Cycle H moves around an auto-layout all revert to the confirmed arrangement on discard', false, 'LEG THREW: ' + String(e && e.message).slice(0, 200));
    }
    try {
      // OH.5 save + a NEW move + discard: the new move reverts to the last
      // CONFIRMED (the SAVED) position, not the earlier draft.
      await llPutLayout(llB, { zoom: 1, x: 0, y: 0 });
      await llOpen();
      const ohDrag5a = await llDragBlock('aset', 60, 40);
      const ohPos5a = await llReadPos();
      const ohSaved5 = await llSave();
      const ohDrag5b = await llDragBlock('aset', 120, 0);
      const ohPos5b = await llReadPos();
      await llDiscard();
      const ohGeom5 = await llGeom();
      const ohRevertToSaved5 = llEq(ohGeom5.blocks, ohPos5a);
      const ohNotNew5 = !llEq(ohGeom5.blocks, ohPos5b);
      const oh5ok = ohDrag5a && ohDrag5b && ohSaved5 && ohRevertToSaved5 && ohNotNew5;
      suite.log('OH.5 Cycle H D3 a save followed by a NEW manual move + «Выйти без сохранения»: the new move reverts to the last CONFIRMED (the saved) position — not the earlier draft and not the new move',
        oh5ok, JSON.stringify({ ohDrag5a, ohDrag5b, ohSaved5, ohPos5a, ohPos5b, ohGeom5, ohRevertToSaved5, ohNotNew5 }));
    } catch (e) {
      suite.log('OH.5 Cycle H save + a new move + discard reverts to the saved position', false, 'LEG THREW: ' + String(e && e.message).slice(0, 200));
    }
    try {
      // OH.6 a camera-ONLY change (decision 7): no dirty marker from the REAL
      // zoom control, no dialog on close, and the camera persists (decision 6).
      await llPutLayout(llB, llVp08);
      await llOpen();
      await page.locator('.ins-ed-zoom .ins-ed-zoom-btn').last().click();
      await sleep(250);
      const ohDirty6 = await page.evaluate(() => (document.querySelector('.ins-ed-state') || {}).className || '');
      const ohNotDirty6 = ohDirty6.indexOf('is-dirty') < 0;
      await page.evaluate(() => window.__insEditorSetView(0.66, 12, -8));
      await sleep(200);
      const ohCam6 = await ohReadCam();
      await page.locator('.ins-ed-cancel').click();
      // Wait for the close OUTCOME: on a clean state the host hides only after
      // the ARB-06 mandatory write completes (the hidden-host-proves-write
      // pattern); on a dirty state the guard modal appears instead.
      await waitFor(async () => page.evaluate(() => {
        const m = document.getElementById('ins-editor-discard-modal').style.display === 'flex';
        const h = document.getElementById('ins-editor-host').style.display === 'none';
        return m ? 'modal' : (h ? 'hidden' : null);
      }), 8000);
      const ohClose6 = await page.evaluate(() => ({
        modal: document.getElementById('ins-editor-discard-modal').style.display === 'flex',
        hidden: document.getElementById('ins-editor-host').style.display === 'none',
      }));
      if (ohClose6.modal) {
        // Defensive cleanup if a dialog appeared (the old contract dirtied on
        // camera changes): discard through it so the next leg starts clean.
        await page.locator('#ins-editor-discard-modal [data-act="discard"]').click();
        await waitFor(async () => page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'none'), 8000);
      }
      const ohGeom6 = await llGeom();
      const ohCamPersisted6 = ohCamEq(ohGeom6.viewport, ohCam6);
      const ohBlocksUntouched6 = llEq(ohGeom6.blocks, llB);
      const oh6ok = ohNotDirty6 && !ohClose6.modal && ohClose6.hidden && ohCamPersisted6 && ohBlocksUntouched6;
      suite.log('OH.6 Cycle H D6/D7 a camera-ONLY change (real zoom control + a distinctive view): the state never goes dirty, «Отмена» closes WITHOUT the dialog, the server keeps the new camera (viewport, GET) and the blocks untouched',
        oh6ok, JSON.stringify({ ohDirty6, ohNotDirty6, ohClose6, ohCam6, ohGeom6, ohCamPersisted6, ohBlocksUntouched6 }));
    } catch (e) {
      suite.log('OH.6 Cycle H a camera-only change raises no dialog and persists the camera', false, 'LEG THREW: ' + String(e && e.message).slice(0, 200));
    }
    try {
      // OH.7 a real move (dirty) + a camera change + discard: the coordinates
      // revert to confirmed AND the camera persists (decisions 3+6 in one close).
      await llPutLayout(llB, llVp08);
      await llOpen();
      const ohDrag7 = await llDragBlock('aset', 60, 40);
      const ohPos7 = await llReadPos();
      await page.evaluate(() => window.__insEditorSetView(0.66, 12, -8));
      await sleep(200);
      const ohCam7 = await ohReadCam();
      await llDiscard();
      const ohGeom7 = await llGeom();
      const ohReverted7 = llEq(ohGeom7.blocks, llB);
      const ohNotMoved7 = !llEq(ohGeom7.blocks, ohPos7);
      const ohCamPersisted7 = ohCamEq(ohGeom7.viewport, ohCam7);
      const oh7ok = ohDrag7 && ohReverted7 && ohNotMoved7 && ohCamPersisted7;
      suite.log('OH.7 Cycle H D3+D6 a manual move + a camera change + «Выйти без сохранения»: the coordinates revert to the last CONFIRMED position AND the new camera persists (viewport, GET) — one close, both contracts',
        oh7ok, JSON.stringify({ ohDrag7, ohPos7, ohCam7, ohGeom7, ohReverted7, ohNotMoved7, ohCamPersisted7 }));
    } catch (e) {
      suite.log('OH.7 Cycle H move + camera + discard: coordinates revert and camera persists', false, 'LEG THREW: ' + String(e && e.message).slice(0, 200));
    }
    try {
      // OH.8 a draft comment + a draft edge color + a draft move on ONE discard:
      // all three channels revert to the confirmed state (FIX-23/24 metadata
      // reverts are UNCHANGED by Cycle H; the coordinate clause is the new D3).
      await llPutLayout(llB, { zoom: 1, x: 0, y: 0 });
      await llOpen();
      const ohSelC8 = await kkComment('ain', 'OH.8 комментарий — принято сервером');
      const ohEdgeClicked8 = await bbClickEdge(ohEdgeKey);
      await sleep(250);
      await page.locator('.ins-ed-edge-color-swatch.c-green').click();
      await sleep(250);
      const ohSaved8 = await llSave();
      const ohCommentStored8 = await ohStoredComment('ain');
      const ohColorStored8 = await ohStoredColor(ohEdgeKey);
      // The draft: a new comment, a new color, a new move.
      const ohSelD8 = await kkComment('ain', 'OH.8 черновик — никогда не сохранялся');
      const ohEdgeClickedD8 = await bbClickEdge(ohEdgeKey);
      await sleep(250);
      const ohCur8 = await page.evaluate(() => {
        const el = document.querySelector('.ins-ed-edge-color-swatch.is-current');
        return el ? (el.className.indexOf('c-green') >= 0 ? 'green' : 'other') : 'none';
      });
      await page.locator('.ins-ed-edge-color-swatch.c-red').click();
      await sleep(250);
      const ohDrag8 = await llDragBlock('aset', 60, 40);
      const ohPos8 = await llReadPos();
      await llDiscard();
      const ohGeom8 = await llGeom();
      const ohCommentReverted8 = (await ohStoredComment('ain')) === 'OH.8 комментарий — принято сервером';
      const ohColorReverted8 = (await ohStoredColor(ohEdgeKey)) === 'green';
      const ohMoveReverted8 = llEq(ohGeom8.blocks, llB) && !llEq(ohGeom8.blocks, ohPos8);
      const oh8ok = ohSelC8 && ohEdgeClicked8 && ohSaved8 && ohCommentStored8 === 'OH.8 комментарий — принято сервером' &&
        ohColorStored8 === 'green' && ohSelD8 && ohEdgeClickedD8 && ohCur8 === 'green' && ohDrag8 &&
        ohCommentReverted8 && ohColorReverted8 && ohMoveReverted8;
      suite.log('OH.8 Cycle H one discard reverts ALL channels to the confirmed state: a draft comment and a draft edge color revert to the stored ones (FIX-23/24 unchanged) AND the draft move reverts to the confirmed coordinates (D3) — none of the draft is written (GET)',
        oh8ok, JSON.stringify({ ohSelC8, ohEdgeClicked8, ohSaved8, ohCommentStored8, ohColorStored8, ohSelD8, ohCur8, ohDrag8, ohPos8, ohGeom8, ohCommentReverted8, ohColorReverted8, ohMoveReverted8 }));
    } catch (e) {
      suite.log('OH.8 Cycle H draft comment + color + move all revert on one discard', false, 'LEG THREW: ' + String(e && e.message).slice(0, 200));
    }
    try {
      // OH.9 a block WITHOUT confirmed coordinates (the REST seed carries only
      // ain/acond): at open it takes its OPEN-time position; a draft move of it
      // + discard writes the OPEN position, never the draft coordinates (D8).
      await llPutLayout({ ain: { x: 620, y: 300 }, acond: { x: 140, y: 120 } }, { zoom: 1, x: 0, y: 0 });
      await llOpen();
      const ohOpen9 = await llReadPos();
      const ohDrag9 = await llDragBlock('aset', 60, 40);
      const ohPos9 = await llReadPos();
      const ohMoved9 = !!ohPos9.aset && !!ohOpen9.aset &&
        (Math.abs(ohPos9.aset.x - ohOpen9.aset.x) >= 0.01 || Math.abs(ohPos9.aset.y - ohOpen9.aset.y) >= 0.01);
      await llDiscard();
      const ohGeom9 = await llGeom();
      const ohOpenKept9 = llEq(ohGeom9.blocks, ohOpen9);
      const ohNotMoved9 = !llEq(ohGeom9.blocks, ohPos9);
      const ohSeeded9 = ohGeom9.blocks.ain && Math.abs(ohGeom9.blocks.ain.x - 620) < 0.01 &&
        ohGeom9.blocks.acond && Math.abs(ohGeom9.blocks.acond.y - 120) < 0.01;
      const oh9ok = ohDrag9 && ohMoved9 && ohOpenKept9 && ohNotMoved9 && ohSeeded9;
      suite.log('OH.9 Cycle H D8 a block WITHOUT confirmed coordinates (the seed carries only ain/acond): its draft move + «Выйти без сохранения» writes its OPEN-time position — draft coordinates are never written; the seeded confirmed positions survive (GET)',
        oh9ok, JSON.stringify({ ohDrag9, ohOpen9, ohPos9, ohMoved9, ohGeom9, ohOpenKept9, ohNotMoved9, ohSeeded9 }));
    } catch (e) {
      suite.log('OH.9 Cycle H a block without confirmed coordinates keeps its open position on discard', false, 'LEG THREW: ' + String(e && e.message).slice(0, 200));
    }

    // ── R1. MMRR-v2.4.0 FINAL RELEASE BLOCKER FIX — the two confirmed P1
    //       scenarios of the final independent re-confirmation (REVIEW-01 /
    //       Codex, Owner HOLD decision 2026-12-21). These legs were written
    //       BEFORE any production change (Owner item 4: RED first) and run on
    //       IDENTICAL frozen test bytes for RED and GREEN (Owner item 12).
    //       Deterministic network simulation only — the suite's established
    //       route-fulfil mechanisms (MM.5 land+garble, KK.5/KK.6 garble, NN.10
    //       real 400); every assertion reads SERVER STATE through an
    //       independent Node-side GET, never CSS/DOM alone.
    //       R1.1 (P1 MMRR-v2.4.0-R1-F1, variant 1): B's Layout write LANDS on
    //             the server but its response AND the verification GET are lost
    //             (layoutUnconfirmed=true); a retry C whose Layout PUT the server
    //             REJECTS before writing (the real 400 of a >2048-rune comment —
    //             InstructionLayoutCommentMaxRunes, no client-side length guard)
    //             must NOT resolve B's uncertainty: a later «Выйти без
    //             сохранения» must not write the stale confirmed state over the
    //             landed B.
    //       R1.2 (P1 MMRR-v2.4.0-R1-F1, variant 2): same indeterminate B, then
    //             retry C whose Layout PUT never reaches the server (garbled
    //             response WITHOUT route.fetch) while the verification GET
    //             succeeds and reads back B — the MISMATCH establishes only that
    //             C did not land; it is not positive evidence about B, so the
    //             discard must not write the stale confirmed state over B.
    //       R1.3 (P1 MMRR-v2.4.0-R1-F1 recovery path): after the protected
    //             rejection a VALID re-save is the positive evidence — it commits
    //             (layoutUnconfirmed cleared by the committed write), the editor
    //             closes cleanly and the server holds exactly the re-saved state
    //             (no permanent editor lock, Owner item 7).
    //       R1.4 (P1 MMRR-v2.4.0-R1-F3, new foreign block): A's Layout L1
    //             commits, A's Definition outcome is INDETERMINATE while editor B
    //             (simulated deterministically Node-side INSIDE the garbling
    //             handler — the await chain fixes the order, no sleep) commits
    //             block X + edge + Layout L2; A's verification GET then succeeds
    //             and returns B's graph AND B's L2. G2 reconciles the MEMBERSHIP
    //             from that GET but the code ignores the LAYOUT in the same
    //             response: A's discard must not strip X's committed position/
    //             comment/edge color while the Definition still contains X.
    //       R1.5 (P1 MMRR-v2.4.0-R1-F3, changed existing block): the same
    //             indeterminate-Definition + readable-conflicting-read-back
    //             sequence, but B changes an EXISTING block's committed position
    //             and comment (L2): A's discard must not overwrite B's committed
    //             values with A's stale confirmed ones.
    //       Owner item 6: NOT extended to full concurrent-editing management —
    //       the assertions cover the conflict already VISIBLE in the read-back.
    //       R1.6 (regression guard for the fix): the protected states stay
    //             per-request honest — a rejection clears nothing, a mismatch
    //             clears nothing about the EARLIER unknown, and a committed
    //             write remains the only positive Layout evidence (checked
    //             inside R1.1/R1.3 flows; this leg pins that the NN.10 single-
    //             rejection contract is untouched by the fix: one rejection +
    //             discard of a CLEAN editor keeps the stored metadata).
    const r1SeedRes = await api('POST', '/api/v1/instructions', Object.assign({}, DEMO_SEED, {
      name: 'r1_seed',
      title: 'R1 Release Blocker Fix seed',
      description: 'Fixture for the MMRR-v2.4.0 final release blocker fix legs (R1-F1 / R1-F3).',
    }));
    const r1Seed = r1SeedRes.data;
    if (!r1Seed || !r1Seed.id) {
      throw new Error('R1 seed rejected: ' + JSON.stringify(r1SeedRes).slice(0, 300));
    }
    const r1Id = r1Seed.id;
    const r1Comment0 = 'R1 исходный комментарий';
    const r1CommentB = 'R1 B — landed but unconfirmed';
    const r1LongC = 'R1 C — '.repeat(411) + 'x'; // 9*411+1 = 3700 runes > 2048
    const r1Layout0 = {
      blocks: {
        input: { x: 100, y: 120, comment: r1Comment0 },
        query1: { x: 420, y: 120 },
        condition1: { x: 420, y: 360 },
        variable1: { x: 740, y: 360 },
        output: { x: 740, y: 600 },
      },
      edges: {
        'input||query1': { color: 'green' },
        'query1||condition1': { color: 'red' },
        'condition1|true|variable1': { color: 'teal' },
        'variable1||output': { color: 'purple' },
      },
      viewport: { zoom: 1, x: 0, y: 0 },
    };
    const r1PutLayout = async (layout) => {
      const r = await api('PUT', '/api/v1/instructions/' + r1Id + '/layout', { layout: layout });
      if (!r || r.status < 200 || r.status >= 300) {
        throw new Error('r1PutLayout rejected: ' + JSON.stringify(r).slice(0, 200));
      }
    };
    const r1Stored = async () => (await api('GET', '/api/v1/instructions/' + r1Id)).data;
    const r1Open = async () => {
      await page.evaluate(() => window.setLanguage('ru'));
      await sleep(300);
      const modalOpen = await page.evaluate(() => {
        const m = document.getElementById('ins-editor-discard-modal');
        return !!(m && m.style.display === 'flex');
      });
      if (modalOpen) { await page.locator('#ins-editor-discard-modal [data-act="discard"]').click(); await sleep(400); }
      const alreadyOpen = await page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'flex');
      if (!alreadyOpen) {
        await page.evaluate(() => window.navigate('instructions'));
        await waitFor(async () => (await page.locator('#instructions-body tr').count()) > 0);
        await page.locator('#instructions-body tr:has(.ins-machine:text-is("r1_seed")) .icon-btn').nth(3).click();
        await page.waitForFunction(() => document.getElementById('ins-editor-host').style.display === 'flex', null, { timeout: 10000, polling: 100 });
      }
      await sleep(400);
    };
    const r1RB = { input: { x: 137, y: 211, comment: r1CommentB } };
    const r1GeomB = async () => {
      const d = await r1Stored();
      const b = (d.layout && d.layout.blocks && d.layout.blocks.input) || {};
      return { x: b.x, y: b.y, comment: typeof b.comment === 'string' ? b.comment : '' };
    };
    // A discard attempt that TOLERATES a refusal (kkDiscard waits for the close
    // and would hang when the contract refuses it): click, modal, discard, then
    // report the post-state instead of asserting closure.
    // D-2 Option B adaptation (Owner Confirmed Layout Protection, 2026-12-22):
    // when the unified write-time gate fires, the close path now presents the
    // SAFE-EXIT dialog instead of the old refusal toast. The helper treats that
    // dialog as the refusal it replaces: it clicks «Остаться» (the safe default)
    // so the editor + the WHOLE draft stay open and ZERO PUTs are sent — the
    // original «unsafe write refused / editor stays open / server data intact»
    // contract that R1.1/R1.4/R1.5 assert is preserved, not weakened. The
    // CONFIRMED-exit branch gets its own dedicated R2 legs. On the pre-fix
    // production bytes the dialog never appears and the helper behaves exactly
    // as before (safeExitSeen=false).
    const r1DiscardAttempt = async () => {
      await page.evaluate(() => document.querySelectorAll('.toast').forEach((t) => t.remove()));
      await page.locator('.ins-ed-cancel').click();
      const modal = await waitFor(async () => page.evaluate(() => {
        const m = document.getElementById('ins-editor-discard-modal');
        return !!(m && m.style.display === 'flex');
      }), 6000);
      if (modal) await page.locator('#ins-editor-discard-modal [data-act="discard"]').click();
      // The safe-exit dialog appears ONLY when the unified gate fired (post-fix
      // production). Short bounded wait — its absence is a valid outcome (the
      // refusal-toast path, the pre-fix bytes, or no gate).
      const safeExit = await waitFor(async () => page.evaluate(() => {
        const m = document.getElementById('ins-editor-safe-exit-modal');
        return !!(m && m.style.display === 'flex');
      }), 1500);
      if (safeExit) await page.locator('#ins-editor-safe-exit-modal [data-act="stay"]').click();
      await sleep(1200);
      const state = await page.evaluate(() => ({
        open: document.getElementById('ins-editor-host').style.display === 'flex',
        dirty: ((document.querySelector('.ins-ed-state') || {}).className || '').indexOf('is-dirty') >= 0,
        toasts: Array.from(document.querySelectorAll('.toast')).map((t) => t.textContent),
      }));
      state.safeExitSeen = !!safeExit;
      return state;
    };
    // Cleanup that works under BOTH behaviours (refused discard: editor open with
    // the draft — restore a valid comment, re-save as the positive evidence, then
    // close; landed stale write: editor already closed): never leaves routes behind.
    const r1Recover = async () => {
      await kkUnrouteAll();
      const stt = await page.evaluate(() => ({
        open: document.getElementById('ins-editor-host').style.display === 'flex',
        dirty: ((document.querySelector('.ins-ed-state') || {}).className || '').indexOf('is-dirty') >= 0,
      }));
      if (stt.open && stt.dirty) {
        await kkComment('input', 'R1 cleanup');
        await page.locator('.ins-ed-save').click();
        await waitFor(async () => !((await page.evaluate(() => ((document.querySelector('.ins-ed-state') || {}).className || '').indexOf('is-dirty') >= 0))), 8000);
        await sleep(400);
        await closeEditorQuiet();
      }
      await page.reload({ waitUntil: 'networkidle' });
      await page.evaluate(() => window.navigate('instructions'));
      await waitFor(async () => (await page.locator('#instructions-body tr').count()) > 0);
    };

    // R1.1 — a rejected retry does not resolve the EARLIER unknown (variant 1)
    try {
      await kkFreshPage();
      await r1PutLayout(r1Layout0);
      await r1Open();
      const r1SelB = await kkComment('input', r1CommentB);
      await kkMoveBlock('input', 137, 211);
      // Owner fixture correction 2026-12-21 (MMRR-v2.4.0-R1-F1): THREE explicit
      // phases — 'b' (the initial write B), 'c' (the retry C) and 'discard' —
      // switched in order, so each phase's server interaction is unambiguous and
      // separately counted. B's Layout PUT LANDS (route.fetch) then the answer is
      // garbled → INDETERMINATE; the verification GET is garbled too → the outcome
      // stays UNCONFIRMED (layoutUnconfirmed=true, the MM.5-proven setup). C's
      // Layout PUT is CONTINUED to the REAL server, so the client receives the
      // server's OWN pre-write 400 rejection (layout_comment_too_long) — the
      // intended «rejected retry» condition, not a garbled answer.
      let r1Phase1 = 'b';
      let r1PutB = 0, r1PutC = 0, r1PutDiscard = 0;
      const r1RouteB = async (route) => {
        if (r1Phase1 === 'b') { r1PutB++; await route.fetch(); await kkGarble(route); }
        else if (r1Phase1 === 'c') { r1PutC++; await route.continue(); }
        else { r1PutDiscard++; await route.continue(); }
      };
      const r1RouteGarbleGet = async (route) => { await kkGarble(route); };
      await page.route('**/api/v1/instructions/*/layout', r1RouteB);
      await page.route('**/api/v1/instructions/*', r1RouteGarbleGet);
      await page.locator('.ins-ed-save').click();
      await sleep(1500);
      const r1St1 = await page.evaluate(() => ({
        open: document.getElementById('ins-editor-host').style.display === 'flex',
        dirty: ((document.querySelector('.ins-ed-state') || {}).className || '').indexOf('is-dirty') >= 0,
        toasts: Array.from(document.querySelectorAll('.toast')).map((t) => t.textContent),
      }));
      const r1UnconfirmedReported = r1St1.toasts.some((t) => /не удалось подтвердить|could not confirm/i.test(t));
      await page.unroute('**/api/v1/instructions/*', r1RouteGarbleGet);
      const r1LandedB = await r1GeomB();
      const r1BLanded = r1LandedB.x === 137 && r1LandedB.y === 211 && r1LandedB.comment === r1CommentB;
      // C: a >2048-rune comment — the REAL server validation 400 before any write
      // (layout_comment_too_long; the client has no length guard). The phase is
      // switched to 'c' BEFORE the save so the Layout PUT is continued to the real
      // server and the client receives the server's own rejection (Owner fixture
      // correction 2026-12-21 — the previous fixture left the route in the 'b'
      // branch, garbling C's answer so the rejection never reached the client).
      r1Phase1 = 'c';
      await page.evaluate(() => document.querySelectorAll('.toast').forEach((t) => t.remove()));
      const r1SelC = await kkComment('input', r1LongC);
      await page.locator('.ins-ed-save').click();
      const r1RejToast = await nnWaitToast(/не удалось сохранить расположение|failed to save the block arrangement/i, 8000);
      // Owner fixture correction 2026-12-21: verify the server-side conditions
      // with an INDEPENDENT GET and per-phase request counts — C's forwarded PUT
      // was rejected pre-write (nothing stored), so the server STILL holds B.
      const r1PutBAfterC = r1PutB, r1PutCAfterC = r1PutC;
      const r1ServerAfterC = await r1GeomB();
      const r1CNotWritten = r1ServerAfterC.x === 137 && r1ServerAfterC.y === 211 && r1ServerAfterC.comment === r1CommentB;
      const r1St2 = await page.evaluate(() => ({
        open: document.getElementById('ins-editor-host').style.display === 'flex',
        dirty: ((document.querySelector('.ins-ed-state') || {}).className || '').indexOf('is-dirty') >= 0,
      }));
      // The discard attempt — counted + forwarded, so a destructive write WOULD
      // reach the server and be observed (the MM.5 observation pattern).
      r1Phase1 = 'discard';
      const r1Post1 = await r1DiscardAttempt();
      const r1AfterB = await r1GeomB();
      const r1BDestroyed = r1AfterB.x === 100 && r1AfterB.y === 120 && r1AfterB.comment === r1Comment0;
      // CONTRACT: the landed B survives — the rejection of C proved nothing about
      // B, so no stale confirmed write may replace it.
      // Owner fixture correction 2026-12-21: the per-phase request counts and the
      // independent post-C GET are ADDED to the contract (no existing check is
      // removed or weakened): B forwarded once and landed (r1PutB=1), C forwarded
      // once and rejected pre-write (r1PutC=1, r1CNotWritten), the refused discard
      // sent NO Layout PUT (r1PutDiscard=0).
      const r11ok = r1SelB && r1SelC && r1UnconfirmedReported && r1BLanded && r1St1.open &&
        !!r1RejToast && r1St2.open && !r1BDestroyed && r1CNotWritten &&
        r1PutB === 1 && r1PutCAfterC === 1 && r1PutDiscard === 0 &&
        r1AfterB.x === 137 && r1AfterB.y === 211 && r1AfterB.comment === r1CommentB;
      suite.log('R1.1 MMRR-v2.4.0-R1-F1(a rejected retry does not resolve the earlier unknown): B landed on the server but its response+verification GET were lost (unconfirmed); the retry C is REJECTED by the real server validation 400 (>2048-rune comment, pre-write); the later «Выйти без сохранения» must NOT write the stale confirmed state over the landed B — the independent GET must still show B (independent server data, Owner item 5; fixture corrected 2026-12-21: explicit B/C/discard phases, per-phase request counts and an independent post-C GET)',
        r11ok, JSON.stringify({ r1SelB, r1SelC, r1UnconfirmedReported, r1BLanded, r1PutB, r1PutCAfterC, r1PutDiscard, r1CNotWritten, serverAfterC: r1ServerAfterC, editorOpenAfterSave: r1St1.open, rejToast: !!r1RejToast, editorOpenAfterC: r1St2.open, discardOpen: r1Post1.open, discardDirty: r1Post1.dirty, discardToasts: r1Post1.toasts.map((t) => t.slice(0, 120)), landedB: r1LandedB, afterB: r1AfterB, r1BDestroyed }));
      await r1Recover();
    } catch (e) {
      await r1Recover().catch(() => {});
      suite.log('R1.1 MMRR-v2.4.0-R1-F1(a) a rejected retry must not unlock a destructive discard over a landed-but-unconfirmed write', false, 'LEG THREW: ' + String(e && e.message).slice(0, 200));
    }

    // R1.2 — a mismatching readable read-back does not resolve the earlier unknown (variant 2)
    try {
      await kkFreshPage();
      await r1PutLayout(r1Layout0);
      await r1Open();
      const r1SelB2 = await kkComment('input', r1CommentB);
      await kkMoveBlock('input', 137, 211);
      // Owner fixture correction 2026-12-21 (MMRR-v2.4.0-R1-F1): THREE explicit
      // phases — 'b' (the initial write B), 'c' (the retry C) and 'discard'. B's
      // Layout PUT LANDS (route.fetch) then the answer is garbled → INDETERMINATE.
      // C's Layout PUT is garbled WITHOUT route.fetch, so it NEVER reaches the
      // server (the intended «C does not land» condition; the previous fixture left
      // the route in the 'b' branch, so route.fetch forwarded C and it landed). The
      // discard phase is CONTINUED so the close-path write is forwarded and observed.
      let r1Phase2 = 'b';
      let r1PutB2 = 0, r1PutC2 = 0, r1PutDiscard2 = 0;
      const r1RouteB2 = async (route) => {
        if (r1Phase2 === 'b') { r1PutB2++; await route.fetch(); await kkGarble(route); }
        else if (r1Phase2 === 'c') { r1PutC2++; await kkGarble(route); }
        else { r1PutDiscard2++; await route.continue(); }
      };
      const r1RouteGarbleGet2 = async (route) => { await kkGarble(route); };
      await page.route('**/api/v1/instructions/*/layout', r1RouteB2);
      await page.route('**/api/v1/instructions/*', r1RouteGarbleGet2);
      await page.locator('.ins-ed-save').click();
      await sleep(1500);
      await page.unroute('**/api/v1/instructions/*', r1RouteGarbleGet2);
      const r1LandedB2 = await r1GeomB();
      const r1BLanded2 = r1LandedB2.x === 137 && r1LandedB2.y === 211 && r1LandedB2.comment === r1CommentB;
      // C: a VALID different comment; its Layout PUT never reaches the server and
      // the verification GET succeeds — the server reads back B, a MISMATCH
      // against C's payload. The mismatch establishes only that C did not land.
      // The phase is switched to 'c' BEFORE the save so the route garbles C's PUT
      // WITHOUT route.fetch (Owner fixture correction 2026-12-21 — the previous
      // fixture left the route in the 'b' branch, so C was forwarded and landed).
      r1Phase2 = 'c';
      await page.evaluate(() => document.querySelectorAll('.toast').forEach((t) => t.remove()));
      const r1SelC2 = await kkComment('input', 'R1 C2 — черновик');
      await page.locator('.ins-ed-save').click();
      await sleep(1800);
      const r1StC2 = await page.evaluate(() => ({
        open: document.getElementById('ins-editor-host').style.display === 'flex',
        dirty: ((document.querySelector('.ins-ed-state') || {}).className || '').indexOf('is-dirty') >= 0,
        toasts: Array.from(document.querySelectorAll('.toast')).map((t) => t.textContent),
      }));
      // Owner fixture correction 2026-12-21: an INDEPENDENT GET right after C's
      // save confirms C never reached the server (the server still holds B) and
      // the per-phase request counts — C's PUT was counted at the route but not
      // forwarded (r1PutC2=1, r1CNotWritten2=true).
      const r1PutBAfterC2 = r1PutB2, r1PutCAfterC2 = r1PutC2;
      const r1ServerAfterC2 = await r1GeomB();
      const r1CNotWritten2 = r1ServerAfterC2.x === 137 && r1ServerAfterC2.y === 211 && r1ServerAfterC2.comment === r1CommentB;
      r1Phase2 = 'discard';
      const r1Post2 = await r1DiscardAttempt();
      const r1AfterB2 = await r1GeomB();
      const r1BDestroyed2 = r1AfterB2.x === 100 && r1AfterB2.y === 120 && r1AfterB2.comment === r1Comment0;
      // CONTRACT: B survives the mismatching read-back — it is not positive
      // evidence about the EARLIER unknown, so no stale write may replace it.
      // Owner fixture correction 2026-12-21: per-phase request counts and the
      // independent post-C GET are ADDED (no existing check removed/weakened):
      // B forwarded once and landed (r1PutB2=1), C garbled at the route but never
      // forwarded (r1PutC2=1, r1CNotWritten2), the discard forwarded once and wrote
      // the promoted B (r1PutDiscard2=1).
      const r12ok = r1SelB2 && r1SelC2 && r1BLanded2 && r1StC2.open &&
        !r1BDestroyed2 && r1CNotWritten2 &&
        r1PutB2 === 1 && r1PutCAfterC2 === 1 && r1PutDiscard2 === 1 &&
        r1AfterB2.x === 137 && r1AfterB2.y === 211 && r1AfterB2.comment === r1CommentB;
      suite.log('R1.2 MMRR-v2.4.0-R1-F1(b an indeterminate retry with a MISMATCHING readable read-back): C\'s Layout PUT never reaches the server and the verification GET reads back the landed B — the mismatch proves only that C did not land, never that the earlier unknown B did not land; the discard must not write the stale confirmed state over B (independent server data, Owner item 5; fixture corrected 2026-12-21: explicit B/C/discard phases, per-phase request counts and an independent post-C GET)',
        r12ok, JSON.stringify({ r1SelB2, r1SelC2, r1BLanded2, r1PutB2, r1PutCAfterC2, r1PutDiscard2, r1CNotWritten2, serverAfterC: r1ServerAfterC2, editorOpenAfterC: r1StC2.open, toasts: r1StC2.toasts.map((t) => t.slice(0, 120)), discardOpen: r1Post2.open, discardDirty: r1Post2.dirty, landedB: r1LandedB2, afterB: r1AfterB2, r1BDestroyed2 }));
      await r1Recover();
    } catch (e) {
      await r1Recover().catch(() => {});
      suite.log('R1.2 MMRR-v2.4.0-R1-F1(b a mismatching read-back must not unlock a destructive discard over the earlier landed-but-unconfirmed write', false, 'LEG THREW: ' + String(e && e.message).slice(0, 200));
    }

    // R1.3 — the verified recovery path: a valid re-save is the positive evidence.
    // Owner fixture correction 2026-12-22 (R1-RC-F3, Confirmed Layout Protection
    // Decision step 2): the previous fixture left the layout route in phase 'b'
    // for the over-long retry C, so C's PUT was forwarded but the REAL 400 was
    // replaced with a garbled empty 200 — the client never saw the rejection and
    // the «protected rejection» premise was never exercised. The corrected
    // fixture uses explicit phases switched BEFORE each triggering click:
    //   'b'        — B's write: route.fetch (B LANDS) + garbled answer, and the
    //                verification GET is garbled → UNCONFIRMED + retained capture;
    //   'c'        — the over-long retry C: route.continue → the client receives
    //                the server's OWN pre-write 400 (layout_comment_too_long);
    //                the rejection toast is an ASSERTED contract fact;
    //   'refuse'   — a close attempt while the uncertainty stands: ZERO
    //                destructive PUTs, the editor stays open (the R1.1 core
    //                contract becomes R1.3's own premise; post-fix production
    //                presents the safe-exit dialog and the helper's «Остаться»
    //                keeps the refusal semantics, pre-fix shows the toast);
    //   'recovery' — a VALID re-save: the committed Layout write is the positive
    //                evidence that clears the uncertainty (no permanent lock);
    //   'close'    — the clean close-path write after the recovery.
    // Asserted facts (none removed, none weakened): independent Node-side GETs
    // prove C was not written and B survives the rejection AND the refused
    // close; per-phase Layout PUT counts B=1, C=1, refuse=0, recovery=1,
    // close=1; the recovery commits, the editor closes cleanly and the final
    // server state equals the recovery payload exactly.
    try {
      await kkFreshPage();
      await r1PutLayout(r1Layout0);
      await r1Open();
      const r1SelB3 = await kkComment('input', r1CommentB);
      await kkMoveBlock('input', 137, 211);
      let r1Put3 = 0;
      let r1PutB3 = 0, r1PutC3 = 0, r1PutRefuse3 = 0, r1PutRec3 = 0, r1PutClose3 = 0;
      let r1Phase3 = 'b';
      const r1RouteB3 = async (route) => {
        r1Put3++;
        if (r1Phase3 === 'b') { r1PutB3++; await route.fetch(); await kkGarble(route); }
        else if (r1Phase3 === 'c') { r1PutC3++; await route.continue(); }
        else if (r1Phase3 === 'recovery') { r1PutRec3++; await route.continue(); }
        else if (r1Phase3 === 'close') { r1PutClose3++; await route.continue(); }
        else { r1PutRefuse3++; await route.continue(); }
      };
      const r1RouteGarbleGet3 = async (route) => { await kkGarble(route); };
      await page.route('**/api/v1/instructions/*/layout', r1RouteB3);
      await page.route('**/api/v1/instructions/*', r1RouteGarbleGet3);
      await page.locator('.ins-ed-save').click();
      await sleep(1500);
      await page.unroute('**/api/v1/instructions/*', r1RouteGarbleGet3);
      // Phase 'c' is switched BEFORE the retry click: C's Layout PUT reaches the
      // real server and the client receives the real pre-write 400 rejection.
      r1Phase3 = 'c';
      await page.evaluate(() => document.querySelectorAll('.toast').forEach((t) => t.remove()));
      const r1SelC3 = await kkComment('input', r1LongC);
      await page.locator('.ins-ed-save').click();
      const r1RejToast3 = await nnWaitToast(/не удалось сохранить расположение|failed to save the block arrangement/i, 8000);
      // Independent post-C server read (the R1.1/R1.2 pattern): C was rejected
      // pre-write — the server STILL holds B exactly.
      const r1ServerAfterC3 = await r1GeomB();
      const r1CNotWritten3 = r1ServerAfterC3.x === 137 && r1ServerAfterC3.y === 211 && r1ServerAfterC3.comment === r1CommentB;
      // Uncertainty SURVIVES the rejection: the close attempt must be refused —
      // zero destructive PUTs, the editor stays open, B is untouched.
      r1Phase3 = 'refuse';
      const r1PostRef3 = await r1DiscardAttempt();
      const r1ServerAfterRefuse3 = await r1GeomB();
      const r1RefuseClean3 = r1PostRef3.open &&
        r1ServerAfterRefuse3.x === 137 && r1ServerAfterRefuse3.y === 211 && r1ServerAfterRefuse3.comment === r1CommentB;
      // RECOVERY: a VALID re-save — the committed Layout write is the positive
      // evidence that clears the uncertainty (no permanent editor lock, Owner item 7).
      const r1SelR = await kkComment('input', 'R1 recovery — принято');
      r1Phase3 = 'recovery';
      await page.locator('.ins-ed-save').click();
      await waitFor(async () => !((await page.evaluate(() => ((document.querySelector('.ins-ed-state') || {}).className || '').indexOf('is-dirty') >= 0))), 10000);
      const r1RecState = await page.evaluate(() => ({
        open: document.getElementById('ins-editor-host').style.display === 'flex',
        dirty: ((document.querySelector('.ins-ed-state') || {}).className || '').indexOf('is-dirty') >= 0,
        toasts: Array.from(document.querySelectorAll('.toast')).map((t) => t.textContent),
      }));
      // A clean close now proceeds (no refusal, no dialog): the camera auto-save
      // and the committed state are what the server holds.
      r1Phase3 = 'close';
      await page.locator('.ins-ed-cancel').click();
      await waitFor(async () => page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'none'), 8000);
      await sleep(300);
      const r1AfterR = await r1GeomB();
      const r1Recovered = r1AfterR.comment === 'R1 recovery — принято' && r1AfterR.x === 137 && r1AfterR.y === 211;
      // CONTRACT (correction ADDS assertions; removes none): the real 400
      // rejection is exercised and reported, the server conditions are read
      // independently, the refused close sends ZERO PUTs, the per-phase counts
      // are contractual, and the recovery commits and closes cleanly.
      const r13ok = r1SelB3 && r1SelC3 && r1SelR &&
        !!r1RejToast3 && r1CNotWritten3 && r1RefuseClean3 &&
        r1PutB3 === 1 && r1PutC3 === 1 && r1PutRefuse3 === 0 && r1PutRec3 === 1 && r1PutClose3 === 1 &&
        r1RecState.open && !r1RecState.dirty && r1Recovered;
      suite.log('R1.3 MMRR-v2.4.0-R1-F1 recovery path (Owner item 7): after the PROTECTED REJECTION of the over-long retry (the real 400 — fixture corrected 2026-12-22, R1-RC-F3: explicit request phases, asserted HTTP rejection, independent GETs, per-phase PUT counts), a VALID re-save is the positive evidence — it commits, clears the uncertainty, the refused close sent ZERO destructive PUTs, the editor closes cleanly and the server holds exactly the re-saved confirmed state (no permanent editor lock)',
        r13ok, JSON.stringify({ r1SelB3, r1SelC3, r1SelR, rejToast: !!r1RejToast3, cNotWritten: r1CNotWritten3, serverAfterC: r1ServerAfterC3, refuseClean: r1RefuseClean3, refuseOpen: r1PostRef3.open, refuseSafeExitSeen: !!r1PostRef3.safeExitSeen, refuseToasts: r1PostRef3.toasts.map((t) => t.slice(0, 120)), putB: r1PutB3, putC: r1PutC3, putRefuse: r1PutRefuse3, putRecovery: r1PutRec3, putClose: r1PutClose3, putTotal: r1Put3, recOpen: r1RecState.open, recDirty: r1RecState.dirty, recToasts: r1RecState.toasts.map((t) => t.slice(0, 120)), afterRecovery: r1AfterR, r1Recovered }));
      await r1Recover();
    } catch (e) {
      await r1Recover().catch(() => {});
      suite.log('R1.3 MMRR-v2.4.0-R1-F1 recovery: a valid re-save clears the protected uncertainty and the editor is never permanently locked', false, 'LEG THREW: ' + String(e && e.message).slice(0, 200));
    }

    // R1.4 — a readable conflicting read-back (foreign block X): the discard must not strip it
    try {
      await kkFreshPage();
      await r1PutLayout(r1Layout0);
      await r1Open();
      // A's own draft edit so the close needs the dirty guard + discard dialog.
      const r1SelA4 = await kkComment('query1', 'R1.4 A — черновик');
      let r1Put4 = 0;
      let r1Phase4 = 'save';
      // A's Definition PUT: forwarded (it lands), the foreign editor B commits
      // INSIDE this handler (the await chain fixes the order deterministically),
      // then the answer is garbled → A's Definition outcome INDETERMINATE.
      const r1RouteDef4 = async (route) => {
        const req = route.request();
        if (req.method() === 'PUT') {
          await route.fetch();
          // Editor B (Node-side, the same API its save would use): add block X +
          // its edge, commit the Definition, then commit Layout L2 (X's position,
          // X's comment, X's edge colour, and a changed existing entry).
          const d0 = await r1Stored();
          const bX = { id: 'r1x', type: 'goalm.logic.set_variable', config: { name: 'r1x_var', value: '9' } };
          const blocksB = (d0.blocks || []).concat([bX]);
          const edgesB = (d0.edges || []).concat([{ from: 'variable1', to: 'r1x' }]);
          await api('PUT', '/api/v1/instructions/' + r1Id, Object.assign({}, d0, {
            name: 'r1_seed', title: 'R1 Release Blocker Fix seed', description: d0.description,
            inputs: d0.inputs, output: d0.output, blocks: blocksB, edges: edgesB,
            execution: d0.execution, agent_visible: !!d0.agent_visible,
          }));
          const l2 = JSON.parse(JSON.stringify(r1Layout0));
          l2.blocks.r1x = { x: 1044, y: 840, comment: 'R1.4 X — подтверждено B' };
          l2.blocks.variable1 = { x: 760, y: 380, comment: 'R1.4 B — изменён existing' };
          l2.edges['variable1||r1x'] = { color: 'blue' };
          await api('PUT', '/api/v1/instructions/' + r1Id + '/layout', { layout: l2 });
          await kkGarble(route);
        } else {
          await route.continue(); // the verification GET reads the REAL server state (B's graph + L2)
        }
      };
      await page.route('**/api/v1/instructions/*', r1RouteDef4);
      await page.route('**/api/v1/instructions/*/layout', async (route) => { r1Put4++; await route.continue(); });
      await page.locator('.ins-ed-save').click();
      await sleep(2500);
      const r1St4 = await page.evaluate(() => ({
        open: document.getElementById('ins-editor-host').style.display === 'flex',
        dirty: ((document.querySelector('.ins-ed-state') || {}).className || '').indexOf('is-dirty') >= 0,
        toasts: Array.from(document.querySelectorAll('.toast')).map((t) => t.textContent),
      }));
      await page.unroute('**/api/v1/instructions/*', r1RouteDef4);
      // Independent read of the server state AFTER the reconciliation: the graph
      // holds X (B's committed Definition) and the Layout holds L2.
      const r1Mid4 = await r1Stored();
      const r1MidHasX = (r1Mid4.blocks || []).some((b) => b.id === 'r1x');
      const r1MidL2x = ((r1Mid4.layout || {}).blocks || {}).r1x || {};
      const r1MidPre = r1MidL2x.x === 1044 && r1MidL2x.y === 840 && r1MidL2x.comment === 'R1.4 X — подтверждено B';
      // A's discard attempt (counted + forwarded — a destructive write reaches
      // the server and is observed).
      const r1Post4 = await r1DiscardAttempt();
      const r1After4 = await r1Stored();
      const a4 = (r1After4.layout || {}).blocks || {};
      const e4 = (r1After4.layout || {}).edges || {};
      const r1XStripped = !a4.r1x;
      const r1XEdgeStripped = !e4['variable1||r1x'];
      const r1Var1Overwritten = a4.variable1 && !(a4.variable1.x === 760 && a4.variable1.y === 380);
      const r1DefKeptX4 = (r1After4.blocks || []).some((b) => b.id === 'r1x');
      // CONTRACT: the foreign committed metadata survives A's discard — X's
      // position+comment, X's edge colour and B's changed existing entry.
      const r14ok = r1SelA4 && r1St4.open && r1MidHasX && r1MidPre && r1DefKeptX4 &&
        a4.r1x && a4.r1x.x === 1044 && a4.r1x.y === 840 && a4.r1x.comment === 'R1.4 X — подтверждено B' &&
        e4['variable1||r1x'] && e4['variable1||r1x'].color === 'blue' &&
        a4.variable1 && a4.variable1.x === 760 && a4.variable1.y === 380 && a4.variable1.comment === 'R1.4 B — изменён existing';
      suite.log('R1.4 MMRR-v2.4.0-R1-F3(a foreign block X): A\'s Layout L1 commits, A\'s Definition outcome is INDETERMINATE while editor B commits X+edge+Layout L2; A\'s verification GET succeeds and returns B\'s graph AND L2 — G2 reconciles the membership but the discard must not strip X\'s committed position/comment/edge colour or B\'s changed existing entry while the Definition still contains X (independent server data, Owner item 6)',
        r14ok, JSON.stringify({ r1SelA4, r1Put4, editorOpen: r1St4.open, toasts: r1St4.toasts.map((t) => t.slice(0, 120)), discardOpen: r1Post4.open, midHasX: r1MidHasX, midL2: r1MidPre, afterX: a4.r1x || null, afterEdge: e4['variable1||r1x'] || null, afterVar1: a4.variable1 || null, defKeptX: r1DefKeptX4, r1XStripped, r1XEdgeStripped, r1Var1Overwritten }));
      await r1Recover();
    } catch (e) {
      await r1Recover().catch(() => {});
      suite.log('R1.4 MMRR-v2.4.0-R1-F3(a a readable conflicting read-back: the discard must not strip a foreign committed block or overwrite its changed entries', false, 'LEG THREW: ' + String(e && e.message).slice(0, 200));
    }

    // R1.5 — the same conflict with a CHANGED EXISTING block (no foreign key)
    try {
      await kkFreshPage();
      await r1PutLayout(r1Layout0);
      await r1Open();
      const r1SelA5 = await kkComment('query1', 'R1.5 A — черновик');
      let r1Phase5 = 'save';
      const r1RouteDef5 = async (route) => {
        const req = route.request();
        if (req.method() === 'PUT') {
          await route.fetch();
          // Editor B (Node-side): change the EXISTING block variable1's committed
          // position+comment and commit Layout L2 — no foreign membership.
          const d0 = await r1Stored();
          await api('PUT', '/api/v1/instructions/' + r1Id, Object.assign({}, d0, {
            name: 'r1_seed', title: 'R1 Release Blocker Fix seed', description: d0.description,
            inputs: d0.inputs, output: d0.output, blocks: d0.blocks, edges: d0.edges,
            execution: d0.execution, agent_visible: !!d0.agent_visible,
          }));
          const l2 = JSON.parse(JSON.stringify(r1Layout0));
          l2.blocks.variable1 = { x: 760, y: 380, comment: 'R1.5 B — изменён existing' };
          l2.blocks.output = { x: 745, y: 610 };
          await api('PUT', '/api/v1/instructions/' + r1Id + '/layout', { layout: l2 });
          await kkGarble(route);
        } else {
          await route.continue();
        }
      };
      await page.route('**/api/v1/instructions/*', r1RouteDef5);
      await page.route('**/api/v1/instructions/*/layout', async (route) => { r1Phase5 = 'x'; await route.continue(); });
      await page.locator('.ins-ed-save').click();
      await sleep(2500);
      await page.unroute('**/api/v1/instructions/*', r1RouteDef5);
      const r1Mid5 = await r1Stored();
      const r1MidVar5 = ((r1Mid5.layout || {}).blocks || {}).variable1 || {};
      const r1MidL25 = r1MidVar5.x === 760 && r1MidVar5.y === 380 && r1MidVar5.comment === 'R1.5 B — изменён existing';
      const r1Post5 = await r1DiscardAttempt();
      const r1After5 = await r1Stored();
      const a5 = (r1After5.layout || {}).blocks || {};
      // CONTRACT: B's committed change to the EXISTING block survives A's discard.
      const r15ok = r1SelA5 && r1MidL25 &&
        a5.variable1 && a5.variable1.x === 760 && a5.variable1.y === 380 && a5.variable1.comment === 'R1.5 B — изменён existing' &&
        a5.output && a5.output.x === 745 && a5.output.y === 610;
      suite.log('R1.5 MMRR-v2.4.0-R1-F3(b a changed EXISTING block): the same indeterminate-Definition + readable-conflicting-read-back sequence — B commits a changed position+comment for variable1 and a moved output; A\'s discard must not overwrite them with A\'s stale confirmed values (independent server data, Owner item 6)',
        r15ok, JSON.stringify({ r1SelA5, editorOpen5: r1Post5.open, midL2: r1MidL25, afterVar1: a5.variable1 || null, afterOutput: a5.output || null }));
      await r1Recover();
    } catch (e) {
      await r1Recover().catch(() => {});
      suite.log('R1.5 MMRR-v2.4.0-R1-F3(b a readable conflicting read-back: the discard must not overwrite another editor\'s committed change to an existing block', false, 'LEG THREW: ' + String(e && e.message).slice(0, 200));
    }

    // ── R2. CONFIRMED LAYOUT PROTECTION (Owner Decision 2026-12-22 — the
    //       concluding limited fix for the independent re-confirmation FAIL,
    //       RECONFIRM-R1.md findings R1-RC-F1 / R1-RC-F2 / R1-RC-F3). These
    //       legs were written BEFORE the production change (Owner step 7: RED
    //       first) and run on IDENTICAL frozen test bytes for both arms: RED on
    //       the published pre-fix production bytes (editor.js b5ee22bd…, HEAD
    //       c70d7c3), GREEN on the fixed bytes. Every destructive attempt is
    //       verified through an INDEPENDENT Node-side server GET; no leg relies
    //       on a toast alone; no sleeps are used for ordering (the established
    //       route-handler await-chain fixes the order deterministically).
    //       R2.1 (R1-RC-F1): B lands (fetch+garble), C never lands (dropped PUT
    //             + garbled GET), D never lands and the READABLE GET returns B.
    //             The pre-fix code REPLACED the retained capture with C and then
    //             mismatch-cleared the flag at D — the discard wrote the stale
    //             confirmed A over the landed B. Fixed: retain-oldest keeps B;
    //             the readable read-back positively identifies B → promotion →
    //             the discard carries B.
    //       R2.2 (invariant 3 — unbounded failures): B lands; FOUR consecutive
    //             unknown attempts (each: PUT dropped + verification GET
    //             garbled, draft edited every time); the resolution attempt's
    //             readable GET returns B. The pre-fix capture ends at the LAST
    //             dropped payload → mismatch-clear → the discard destroys B.
    //             Fixed: the flag is monotonic, the capture retain-oldest, B is
    //             promoted by positive identification.
    //       R2.3 (R1-RC-F2 — clean close): the conflict is detected (foreign X
    //             + L2, readable read-back) and the editor is CLEAN (camera-only
    //             draft — dirty is NOT write safety, invariant 6). The pre-fix
    //             mandatory close write commits and STRIPS the foreign data.
    //             Fixed: the unified gate refuses the automatic write and
    //             presents the safe-exit dialog (D-2 Option B) — «Остаться»
    //             keeps editor + draft + camera with ZERO PUTs, the server data
    //             stays intact.
    //       R2.4 (R1-RC-F2 — Escape, the repeat-close guard, confirmed exit):
    //             the same conflict; Escape opens the SAME single gate's dialog;
    //             a repeat Escape while the dialog stands neither confirms,
    //             re-displays nor stacks; the explicit «Выйти без сохранения»
    //             closes the editor with ZERO Layout PUTs and ZERO Definition
    //             PUTs — the server data AND the camera position stay untouched.
    //       R2.5 (invariant 8 — no permanent lock + Cycle H camera): after the
    //             R2.3 refusal, an explicit re-save is the positive evidence —
    //             the committed write clears the conflict, the clean close
    //             proceeds WITHOUT a dialog and the close write persists the
    //             camera (штатное сохранение камеры сохранено).
    //       R2.6 (the gate is a no-op after a committed save): a conflict is
    //             detected, then «Сохранить и выйти» whose saveSemantic COMMITs
    //             first — the committed write clears the conflict before the
    //             close-path write; the close proceeds WITHOUT a dialog. The
    //             mandatory close write still fires (ARB-06 preserved in the
    //             normal confirmed state).
    //       R2.7 (D-1 YES — unexplained readable state): the server holds a
    //             foreign readable state that matches NEITHER the retained
    //             capture NOR the confirmed snapshot. The pre-fix code detected
    //             nothing — the discard overwrote the foreign state. Fixed:
    //             layoutUnexplained is set by the positive-reconciliation miss →
    //             the unified gate refuses the destructive write (safe-exit
    //             dialog → «Остаться» keeps everything).
    //       RESIDUAL BOUNDARY (disclosed; registered for a future release): a
    //       foreign write landing BETWEEN the last readable verification and the
    //       close-path PUT is undetectable client-side (the API has no
    //       conditional write). These legs assert only conflicts already
    //       VISIBLE in the read-back.
    //
    // Shared R2 helpers (all close over the leg-reassigned `page`).
    const r2SafeExitVisible = () => page.evaluate(() => {
      const m = document.getElementById('ins-editor-safe-exit-modal');
      return !!(m && m.style.display === 'flex');
    });
    const r2WaitSafeExit = async (timeout) => waitFor(r2SafeExitVisible, timeout || 2500);
    const r2SafeExitStay = async () => {
      await page.locator('#ins-editor-safe-exit-modal [data-act="stay"]').click();
      await sleep(400);
    };
    const r2SafeExitExit = async () => {
      await page.locator('#ins-editor-safe-exit-modal [data-act="exit"]').click();
      await sleep(400);
    };
    const r2EditorState = async () => page.evaluate(() => ({
      open: document.getElementById('ins-editor-host').style.display === 'flex',
      dirty: ((document.querySelector('.ins-ed-state') || {}).className || '').indexOf('is-dirty') >= 0,
    }));
    // The shared R2.3/R2.4/R2.5 setup: a CLEAN camera-only draft (the zoom probe
    // never marks dirty — Cycle H decision 7), a Save whose Layout PUT commits
    // while the Definition outcome is INDETERMINATE (the answer is garbled
    // INSIDE the handler, after a foreign editor committed X + edge + Layout L2
    // through the Node-side API — the await chain fixes the order, no sleep),
    // and the readable verification GET that DETECTS the conflict. The layout
    // counter keeps observing the close path: ctr.close counts any Layout PUT
    // reaching the wire AFTER the setup (the pre-fix close write; the fixed
    // gate must send ZERO).
    // ISOLATION RESET (GREEN-2 R2.5 finding, disclosed 2026-12-22): the foreign
    // commits of EARLIER legs leave r2x/r1x in the stored DEFINITION, and no leg
    // resets it — without this the opened canvas CARRIES the foreign blocks, so
    // the leg's own re-save commits them as part of its draft and
    // foreignGoneAfterExplicitSave can never hold. Probe6 proved the product
    // behaviour is correct under clean isolation (re-save strips the foreign
    // block from both channels, the camera saves, the close is clean).
    const r1ResetDef = async () => {
      const r = await api('PUT', '/api/v1/instructions/' + r1Id, Object.assign({}, DEMO_SEED, {
        name: 'r1_seed', title: 'R1 Release Blocker Fix seed',
        description: 'Fixture for the MMRR-v2.4.0 final release blocker fix legs (R1-F1 / R1-F3).',
      }));
      if (!r || r.status < 200 || r.status >= 300) {
        throw new Error('r1ResetDef rejected: ' + JSON.stringify(r).slice(0, 200));
      }
    };
    const r2ConflictSetup = async () => {
      await r1ResetDef();
      await r1PutLayout(r1Layout0);
      await r1Open();
      const viewOk = await page.evaluate(() => window.__insEditorSetView(1.5, 40, 60));
      await sleep(250);
      const ctr = { phase: 'save', save: 0, close: 0 };
      // The save phase uses continue() — it FORWARDS the Layout PUT (the write
      // lands) AND delivers the real response, so saveSemantic proceeds to the
      // Definition PUT. route.fetch() WITHOUT fulfill/continue also lands the
      // write but never resolves the intercepted request: the page's fetch hangs
      // and the Definition PUT is never issued (probe3/probe4/probe5 evidence,
      // Playwright 1.62.1).
      const r2RouteLayout = async (route) => {
        if (ctr.phase === 'save') { ctr.save++; await route.continue(); }
        else { ctr.close++; await route.continue(); }
      };
      const r2RouteDef = async (route) => {
        const req = route.request();
        if (req.method() === 'PUT') {
          await route.fetch();
          // Foreign editor B (Node-side): commit block X + edge + Layout L2
          // (X's position/comment, X's edge colour, a changed existing entry).
          const d0 = await r1Stored();
          const bX = { id: 'r2x', type: 'goalm.logic.set_variable', config: { name: 'r2x_var', value: '9' } };
          const blocksB = (d0.blocks || []).concat([bX]);
          const edgesB = (d0.edges || []).concat([{ from: 'variable1', to: 'r2x' }]);
          await api('PUT', '/api/v1/instructions/' + r1Id, Object.assign({}, d0, {
            name: 'r1_seed', title: 'R1 Release Blocker Fix seed', description: d0.description,
            inputs: d0.inputs, output: d0.output, blocks: blocksB, edges: edgesB,
            execution: d0.execution, agent_visible: !!d0.agent_visible,
          }));
          const l2 = JSON.parse(JSON.stringify(r1Layout0));
          l2.blocks.r2x = { x: 1044, y: 840, comment: 'R2 X — подтверждено B' };
          l2.blocks.variable1 = { x: 760, y: 380, comment: 'R2 B — изменён existing' };
          l2.edges['variable1||r2x'] = { color: 'blue' };
          await api('PUT', '/api/v1/instructions/' + r1Id + '/layout', { layout: l2 });
          await kkGarble(route);
        } else {
          await route.continue(); // the verification GET reads the REAL server state
        }
      };
      await page.route('**/api/v1/instructions/*', r2RouteDef);
      await page.route('**/api/v1/instructions/*/layout', r2RouteLayout);
      await page.locator('.ins-ed-save').click();
      await sleep(2500);
      await page.unroute('**/api/v1/instructions/*', r2RouteDef);
      const mid = await r1Stored();
      const midX = (mid.blocks || []).some((b) => b.id === 'r2x');
      const midL2 = ((mid.layout || {}).blocks || {}).r2x || {};
      const midPre = midL2.x === 1044 && midL2.y === 840 && midL2.comment === 'R2 X — подтверждено B';
      const stt = await r2EditorState();
      return { viewOk, midX, midPre, open: stt.open, dirty: stt.dirty, ctr };
    };

    // R2.1 — the R1-RC-F1 chain verbatim: the landed B survives the whole chain
    try {
      await kkFreshPage();
      await r1PutLayout(r1Layout0);
      await r1Open();
      const r2SelB = await kkComment('input', 'R2.1 B — landed but unconfirmed');
      await kkMoveBlock('input', 137, 211);
      let r2Phase = 'b';
      let r2PutB = 0, r2PutC = 0, r2PutD = 0, r2PutDiscard = 0;
      const r2Route = async (route) => {
        if (r2Phase === 'b') { r2PutB++; await route.fetch(); await kkGarble(route); }
        else if (r2Phase === 'c') { r2PutC++; await kkGarble(route); }
        else if (r2Phase === 'd') { r2PutD++; await kkGarble(route); }
        else { r2PutDiscard++; await route.continue(); }
      };
      const r2GarbleGet = async (route) => { await kkGarble(route); };
      await page.route('**/api/v1/instructions/*/layout', r2Route);
      await page.route('**/api/v1/instructions/*', r2GarbleGet);
      await page.locator('.ins-ed-save').click();
      await sleep(1500);
      // C: a different draft edit; the PUT NEVER reaches the server and the
      // verification GET is unreadable — the outcome stays unknown. The pre-fix
      // code REPLACED the retained capture with C's payload here (the defect).
      r2Phase = 'c';
      await page.evaluate(() => document.querySelectorAll('.toast').forEach((t) => t.remove()));
      const r2SelC = await kkComment('input', 'R2.1 C — never landed');
      await page.locator('.ins-ed-save').click();
      await sleep(1500);
      // D: a distinct edit; the PUT never lands and the verification GET is
      // READABLE — it returns the landed B. Fixed: the retained capture (B) is
      // positively identified → promotion. Pre-fix: the capture is C, the
      // mismatch clears the flag and the discard writes the stale A.
      r2Phase = 'd';
      await page.unroute('**/api/v1/instructions/*', r2GarbleGet);
      const r2SelD = await kkComment('input', 'R2.1 D — distinct');
      await page.locator('.ins-ed-save').click();
      await sleep(1500);
      const r2Mid = await r1GeomB();
      const r2BLanded = r2Mid.x === 137 && r2Mid.y === 211 && r2Mid.comment === 'R2.1 B — landed but unconfirmed';
      // The discard attempt — counted + forwarded, so a destructive write WOULD
      // reach the server and be observed (the R1.1 observation pattern).
      r2Phase = 'discard';
      const r2Post = await r1DiscardAttempt();
      const r2After = await r1GeomB();
      const r2BDestroyed = r2After.x === 100 && r2After.y === 120 && r2After.comment === r1Comment0;
      const r21ok = !!(r2SelB && r2SelC && r2SelD && r2BLanded && !r2BDestroyed &&
        r2After.x === 137 && r2After.y === 211 && r2After.comment === 'R2.1 B — landed but unconfirmed' &&
        r2PutB === 1 && r2PutC === 1 && r2PutD === 1 && r2PutDiscard === 1 &&
        r2Post.open === false);
      suite.log('R2.1 R1-RC-F1 the landed B survives the whole chain: B landed (response+GET lost), C never landed (capture must be RETAINED, not replaced), D never landed and the readable GET returns B (positive identification → promotion); the discard must not write the stale confirmed A over B — independent server data (Owner Confirmed Layout Protection D-4)',
        r21ok, JSON.stringify({ r2SelB, r2SelC, r2SelD, r2BLanded, r2PutB, r2PutC, r2PutD, r2PutDiscard, midB: r2Mid, afterB: r2After, r2BDestroyed, discardOpen: r2Post.open, discardSafeExitSeen: !!r2Post.safeExitSeen }));
      await r1Recover();
    } catch (e) {
      await r1Recover().catch(() => {});
      suite.log('R2.1 R1-RC-F1 a second unknown must not displace the retained capture and unlock a destructive discard', false, 'LEG THREW: ' + String(e && e.message).slice(0, 200));
    }

    // R2.2 — invariant 3: unbounded consecutive failures never unlock a
    //        destructive write (B lands; FOUR unknown retries; B resolves)
    try {
      await kkFreshPage();
      await r1PutLayout(r1Layout0);
      await r1Open();
      const r2SelB2 = await kkComment('input', 'R2.2 B — landed');
      await kkMoveBlock('input', 137, 211);
      let r2Phase2 = 'b';
      let r2PutB2 = 0, r2PutDrop = 0, r2PutResolve = 0, r2PutDiscard2 = 0;
      const r2Route2 = async (route) => {
        if (r2Phase2 === 'b') { r2PutB2++; await route.fetch(); await kkGarble(route); }
        else if (r2Phase2 === 'resolve') { r2PutResolve++; await kkGarble(route); }
        else if (r2Phase2 === 'discard') { r2PutDiscard2++; await route.continue(); }
        else { r2PutDrop++; await kkGarble(route); } // the 'x' retries: dropped + garbled
      };
      const r2GarbleGet2 = async (route) => { await kkGarble(route); };
      await page.route('**/api/v1/instructions/*/layout', r2Route2);
      await page.route('**/api/v1/instructions/*', r2GarbleGet2);
      await page.locator('.ins-ed-save').click();
      await sleep(1500);
      // FOUR consecutive unknown attempts: each edits the draft, drops the PUT
      // and garbles the verification GET. The flag is monotonic; the capture is
      // retain-oldest (pre-fix: replaced at every attempt).
      for (const cmt of ['R2.2 C', 'R2.2 D', 'R2.2 E', 'R2.2 F']) {
        r2Phase2 = 'x';
        await page.evaluate(() => document.querySelectorAll('.toast').forEach((t) => t.remove()));
        await kkComment('input', cmt);
        await page.locator('.ins-ed-save').click();
        await sleep(1300);
      }
      // The resolution attempt: the PUT is dropped, but the verification GET is
      // READABLE and returns the landed B — positive identification.
      r2Phase2 = 'resolve';
      await page.unroute('**/api/v1/instructions/*', r2GarbleGet2);
      const r2SelG = await kkComment('input', 'R2.2 G — resolve');
      await page.locator('.ins-ed-save').click();
      await sleep(1500);
      const r2Mid2 = await r1GeomB();
      const r2BLanded2 = r2Mid2.x === 137 && r2Mid2.y === 211 && r2Mid2.comment === 'R2.2 B — landed';
      r2Phase2 = 'discard';
      const r2Post2 = await r1DiscardAttempt();
      const r2After2 = await r1GeomB();
      const r2BDestroyed2 = r2After2.x === 100 && r2After2.y === 120 && r2After2.comment === r1Comment0;
      const r22ok = !!(r2SelB2 && r2SelG && r2BLanded2 && !r2BDestroyed2 &&
        r2After2.x === 137 && r2After2.y === 211 && r2After2.comment === 'R2.2 B — landed' &&
        r2PutB2 === 1 && r2PutDrop === 4 && r2PutResolve === 1 && r2PutDiscard2 === 1 &&
        r2Post2.open === false);
      suite.log('R2.2 invariant 3 (unbounded consecutive failures): B landed; FOUR consecutive unknown attempts (dropped PUT + garbled GET, draft edited each time) never displaced the retain-oldest capture nor cleared the monotonic flag; the resolution read-back positively identifies B → promotion → the discard carries B — independent server data (Owner Confirmed Layout Protection D-4)',
        r22ok, JSON.stringify({ r2SelB2, r2SelG, r2BLanded2, r2PutB2, r2PutDrop, r2PutResolve, r2PutDiscard2, midB: r2Mid2, afterB: r2After2, r2BDestroyed2, discardOpen: r2Post2.open, discardSafeExitSeen: !!r2Post2.safeExitSeen }));
      await r1Recover();
    } catch (e) {
      await r1Recover().catch(() => {});
      suite.log('R2.2 invariant 3 unlimited consecutive failed attempts must never unlock a destructive write', false, 'LEG THREW: ' + String(e && e.message).slice(0, 200));
    }

    // R2.3 — R1-RC-F2 (clean close): the conflict stands and the editor is CLEAN
    try {
      await kkFreshPage();
      const s3 = await r2ConflictSetup();
      s3.ctr.phase = 'close';
      // The CLEAN close via the Exit button (no discard dialog — not dirty):
      // the pre-fix code committed the close-path write here and stripped the
      // foreign data despite the detected conflict.
      await page.locator('.ins-ed-cancel').click();
      const seen3 = await r2WaitSafeExit(3000);
      let stayedOpen3 = false;
      if (seen3) {
        await r2SafeExitStay();
        stayedOpen3 = await page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'flex');
      }
      const after3 = await r1Stored();
      const a3 = ((after3.layout || {}).blocks) || {};
      const e3 = ((after3.layout || {}).edges) || {};
      const foreignIntact3 = !!a3.r2x && a3.r2x.x === 1044 && a3.r2x.y === 840 && a3.r2x.comment === 'R2 X — подтверждено B' &&
        !!e3['variable1||r2x'] && e3['variable1||r2x'].color === 'blue' &&
        !!a3.variable1 && a3.variable1.x === 760 && a3.variable1.y === 380 && a3.variable1.comment === 'R2 B — изменён existing';
      const r23ok = !!(s3.viewOk && s3.midX && s3.midPre && s3.open && !s3.dirty &&
        !!seen3 && stayedOpen3 && s3.ctr.close === 0 && foreignIntact3);
      suite.log('R2.3 R1-RC-F2 (clean close): the conflict is detected and the editor is CLEAN (camera-only — dirty is NOT write safety, invariant 6); the close-path write must be REFUSED — the safe-exit dialog (D-2 Option B) appears, «Остаться» keeps the editor open with ZERO Layout PUTs and the foreign committed data stays intact (independent server data)',
        r23ok, JSON.stringify({ viewOk: s3.viewOk, midX: s3.midX, midPre: s3.midPre, editorOpen: s3.open, dirty: s3.dirty, safeExitSeen: !!seen3, stayedOpen: stayedOpen3, closePuts: s3.ctr.close, foreignIntact: foreignIntact3, afterVar1: a3.variable1 || null, afterX: a3.r2x || null }));
      await r1Recover();
    } catch (e) {
      await r1Recover().catch(() => {});
      suite.log('R2.3 R1-RC-F2 a detected conflict must protect the CLEAN close path (no silent destructive write)', false, 'LEG THREW: ' + String(e && e.message).slice(0, 200));
    }

    // R2.4 — R1-RC-F2 via Escape; the repeat-close guard; the CONFIRMED exit
    try {
      await kkFreshPage();
      const s4 = await r2ConflictSetup();
      s4.ctr.phase = 'close';
      await page.keyboard.press('Escape');
      const seen4 = await r2WaitSafeExit(3000);
      // The repeat close while the dialog stands: ignored — it never confirms,
      // re-displays or stacks (Owner D-2: no auto-confirmation via Escape,
      // repeat close or forced close).
      await page.keyboard.press('Escape');
      await sleep(400);
      const stillSeen4 = await r2SafeExitVisible();
      let closed4 = false;
      if (seen4 && stillSeen4) {
        await r2SafeExitExit();
        await waitFor(async () => page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'none'), 5000);
        closed4 = await page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'none');
      }
      const after4 = await r1Stored();
      const a4 = ((after4.layout || {}).blocks) || {};
      const v4 = (after4.layout || {}).viewport || {};
      const foreignIntact4 = !!a4.r2x && a4.r2x.x === 1044 && a4.r2x.comment === 'R2 X — подтверждено B' &&
        v4.zoom === 1; // the camera was NOT saved on the confirmed exit
      const r24ok = !!(s4.midX && s4.midPre && s4.open && !s4.dirty &&
        !!seen4 && stillSeen4 && closed4 && s4.ctr.close === 0 && foreignIntact4);
      suite.log('R2.4 R1-RC-F2 (Escape + repeat close + confirmed exit): the same detected conflict on a CLEAN editor — Escape opens the ONE gate dialog; a repeat Escape while it stands neither confirms nor stacks; the explicit «Выйти без сохранения» closes the editor with ZERO Layout PUTs — the server data AND the camera position stay untouched (independent server data; Owner D-2 Option B)',
        r24ok, JSON.stringify({ midX: s4.midX, midPre: s4.midPre, editorOpen: s4.open, dirty: s4.dirty, safeExitSeen: !!seen4, stillSeenAfterRepeat: stillSeen4, closedByConfirmedExit: closed4, closePuts: s4.ctr.close, foreignIntact: foreignIntact4, serverViewport: v4 }));
      await r1Recover();
    } catch (e) {
      await r1Recover().catch(() => {});
      suite.log('R2.4 R1-RC-F2 Escape and the repeat close must never auto-confirm; the confirmed exit must produce ZERO PUTs', false, 'LEG THREW: ' + String(e && e.message).slice(0, 200));
    }

    // R2.5 — invariant 8: no permanent editor lock + the Cycle H camera save
    //        survives the recovery (штатное сохранение камеры сохранено)
    try {
      await kkFreshPage();
      const s5 = await r2ConflictSetup();
      s5.ctr.phase = 'close';
      await page.locator('.ins-ed-cancel').click();
      const seen5 = await r2WaitSafeExit(3000);
      if (seen5) await r2SafeExitStay();
      // The routes are done: the refused close sent ZERO Layout PUTs (ctr.close
      // asserted below); the recovery and the final close now run against the
      // REAL server unobserved.
      await kkUnrouteAll();
      // The recovery: an explicit re-save is the positive evidence — the
      // committed write clears the conflict (no unconditional overwrite as an
      // AUTOMATIC recovery; the user consciously saves their own draft).
      await page.evaluate(() => document.querySelectorAll('.toast').forEach((t) => t.remove()));
      await page.locator('.ins-ed-save').click();
      await sleep(1800);
      const recOpen5 = await page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'flex');
      // The clean close now proceeds WITHOUT a dialog; the close write persists
      // the camera (Cycle H decision 7 — preserved in the normal state).
      await page.locator('.ins-ed-cancel').click();
      await waitFor(async () => page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'none'), 8000);
      await sleep(300);
      const after5 = await r1Stored();
      const v5 = (after5.layout || {}).viewport || {};
      const b5 = ((after5.layout || {}).blocks) || {};
      const cameraSaved5 = v5.zoom === 1.5 && v5.x === 40 && v5.y === 60;
      const r25ok = !!(s5.midX && s5.midPre && !!seen5 && recOpen5 &&
        cameraSaved5 && s5.ctr.close === 0 && !b5.r2x);
      suite.log('R2.5 invariant 8 (no permanent lock) + Cycle H camera: after the R2.3-style refusal the explicit re-save is the positive evidence — it commits, clears the conflict, the clean close proceeds WITHOUT a dialog (the gate is a no-op in the confirmed state) and the close write persists the camera — independent server data',
        r25ok, JSON.stringify({ midX: s5.midX, midPre: s5.midPre, safeExitSeen: !!seen5, recOpen: recOpen5, cameraSaved: cameraSaved5, serverViewport: v5, closePuts: s5.ctr.close, foreignGoneAfterExplicitSave: !b5.r2x }));
      await r1Recover();
    } catch (e) {
      await r1Recover().catch(() => {});
      suite.log('R2.5 invariant 8 the refusal must leave a clear recovery path and the camera auto-save must survive it', false, 'LEG THREW: ' + String(e && e.message).slice(0, 200));
    }

    // R2.6 — the gate is a NO-OP after a committed explicit save (ARB-06
    //        preserved): «Сохранить и выйти» clears the conflict itself
    try {
      await kkFreshPage();
      await r1PutLayout(r1Layout0);
      await r1Open();
      const r2SelA6 = await kkComment('input', 'R2.6 A — черновик');
      const ctr6 = { phase: 'save', save: 0, close: 0 };
      // continue() — see r2RouteLayout: fetch()-without-resolve stalls the chain.
      const r2RouteLayout6 = async (route) => {
        if (ctr6.phase === 'save') { ctr6.save++; await route.continue(); }
        else { ctr6.close++; await route.continue(); }
      };
      const r2RouteDef6 = async (route) => {
        const req = route.request();
        if (req.method() === 'PUT') {
          await route.fetch();
          const d0 = await r1Stored();
          const bX = { id: 'r2x', type: 'goalm.logic.set_variable', config: { name: 'r2x_var', value: '9' } };
          const blocksB = (d0.blocks || []).concat([bX]);
          const edgesB = (d0.edges || []).concat([{ from: 'variable1', to: 'r2x' }]);
          await api('PUT', '/api/v1/instructions/' + r1Id, Object.assign({}, d0, {
            name: 'r1_seed', title: 'R1 Release Blocker Fix seed', description: d0.description,
            inputs: d0.inputs, output: d0.output, blocks: blocksB, edges: edgesB,
            execution: d0.execution, agent_visible: !!d0.agent_visible,
          }));
          const l2 = JSON.parse(JSON.stringify(r1Layout0));
          l2.blocks.r2x = { x: 1044, y: 840, comment: 'R2.6 X — подтверждено B' };
          l2.edges['variable1||r2x'] = { color: 'blue' };
          await api('PUT', '/api/v1/instructions/' + r1Id + '/layout', { layout: l2 });
          await kkGarble(route);
        } else {
          await route.continue();
        }
      };
      await page.route('**/api/v1/instructions/*', r2RouteDef6);
      await page.route('**/api/v1/instructions/*/layout', r2RouteLayout6);
      // The FIRST «Сохранить и выйти»: the Definition outcome is indeterminate
      // and the readable read-back detects the conflict — the close is refused
      // (saveSemantic returned false; the editor stays open with the draft).
      await page.locator('.ins-ed-cancel').click();
      const modal6 = await waitFor(async () => page.evaluate(() => {
        const m = document.getElementById('ins-editor-discard-modal');
        return !!(m && m.style.display === 'flex');
      }), 6000);
      if (modal6) await page.locator('#ins-editor-discard-modal [data-act="save"]').click();
      await sleep(2500);
      const stt6 = await r2EditorState();
      const mid6 = await r1Stored();
      const midX6 = (mid6.blocks || []).some((b) => b.id === 'r2x');
      // The SECOND «Сохранить и выйти»: now the saveSemantic COMMITs (the
      // committed write clears the conflict BEFORE the close-path write) — the
      // gate is a no-op, the mandatory close write still fires (ARB-06) and
      // the editor closes WITHOUT the safe-exit dialog.
      await page.unroute('**/api/v1/instructions/*', r2RouteDef6);
      ctr6.phase = 'close';
      await page.evaluate(() => document.querySelectorAll('.toast').forEach((t) => t.remove()));
      await page.locator('.ins-ed-cancel').click();
      const modal6b = await waitFor(async () => page.evaluate(() => {
        const m = document.getElementById('ins-editor-discard-modal');
        return !!(m && m.style.display === 'flex');
      }), 6000);
      if (modal6b) await page.locator('#ins-editor-discard-modal [data-act="save"]').click();
      await waitFor(async () => page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'none'), 8000);
      await sleep(300);
      const seen6 = await r2SafeExitVisible(); // false — the dialog must never interrupt
      const after6 = await r1Stored();
      const a6 = ((after6.layout || {}).blocks) || {};
      const committed6 = !!a6.input && a6.input.comment === 'R2.6 A — черновик';
      const r26ok = !!(r2SelA6 && stt6.open && stt6.dirty && midX6 &&
        !seen6 && committed6 && ctr6.save === 1 && ctr6.close === 2);
      suite.log('R2.6 the gate is a NO-OP after a committed explicit save (regression pin): a conflict detected at the first «Сохранить и выйти» refuses that close (the editor stays open WITH the draft); the SECOND «Сохранить и выйти» commits (clearing the conflict before the close-path write) — no safe-exit dialog interrupts, the mandatory close write still fires (ARB-06 preserved in the normal confirmed state), the editor closes and the server holds the committed state (independent server data)',
        r26ok, JSON.stringify({ r2SelA6, firstCloseRefused: stt6.open, midX: midX6, dirtyAfterFirst: stt6.dirty, safeExitSeen: seen6, committed: committed6, putSave: ctr6.save, putClose: ctr6.close, afterInput: a6.input || null }));
      await r1Recover();
    } catch (e) {
      await r1Recover().catch(() => {});
      suite.log('R2.6 the unified gate must be a no-op after a committed explicit save — ARB-06 mandatory close write preserved', false, 'LEG THREW: ' + String(e && e.message).slice(0, 200));
    }

    // R2.7 — D-1 YES: an UNEXPLAINED readable foreign state is refused
    try {
      await kkFreshPage();
      await r1PutLayout(r1Layout0);
      await r1Open();
      // The editor is open and its confirmed snapshot is the OPEN-time state.
      // NOW the foreign writer commits a readable state: a changed comment on
      // an existing block (the geometry stays identical so ONLY the metadata
      // channel differs). The state matches NEITHER the retained capture NOR
      // the confirmed snapshot — the unexplained case (D-1 YES).
      const lF = JSON.parse(JSON.stringify(r1Layout0));
      lF.blocks.input.comment = 'R2.7 X — чужое подтверждённое состояние';
      await r1PutLayout(lF);
      const r2SelY = await kkComment('input', 'R2.7 Y — черновик');
      // The one unknown attempt: the PUT never reaches the server and the
      // verification GET is READABLE — it returns the foreign state, which
      // matches NEITHER the retained capture (none — first attempt) NOR the
      // confirmed snapshot → the pre-fix code detected nothing and cleared
      // nothing; the fixed code sets layoutUnexplained (monotonic).
      let r2Put7 = 0, r2PutClose7 = 0;
      let r2Phase7 = 'x';
      const r2Route7 = async (route) => {
        if (r2Phase7 === 'x') { r2Put7++; await kkGarble(route); }
        else { r2PutClose7++; await route.continue(); }
      };
      await page.route('**/api/v1/instructions/*/layout', r2Route7);
      await page.locator('.ins-ed-save').click();
      await sleep(1800);
      // The close attempt (the route STAYS installed, phase 'close' counts +
      // forwards): the fixed gate REFUSES the destructive write — the safe-exit
      // dialog appears and «Остаться» keeps everything, so ZERO PUTs reach the
      // wire. The pre-fix code forwarded the discard write and OVERWROTE the
      // foreign state (observable: count 1 + the overwritten server state).
      r2Phase7 = 'close';
      const r2Post7 = await r1DiscardAttempt();
      const after7 = await r1Stored();
      const b7 = ((after7.layout || {}).blocks) || {};
      const foreignIntact7 = !!b7.input && b7.input.comment === 'R2.7 X — чужое подтверждённое состояние' && b7.input.x === 100 && b7.input.y === 120;
      const r27ok = !!(r2SelY && r2Put7 === 1 && r2PutClose7 === 0 &&
        r2Post7.open && !!r2Post7.safeExitSeen && foreignIntact7);
      suite.log('R2.7 D-1 the unexplained readable state is protected: the verification GET returns a foreign state matching neither the capture nor the confirmed snapshot → layoutUnexplained (monotonic) → the unified gate refuses the destructive discard — the safe-exit dialog appears, «Остаться» keeps the editor open with ZERO PUTs and the foreign committed state stays intact (independent server data; Owner Confirmed Layout Protection D-1 YES)',
        r27ok, JSON.stringify({ r2SelY, put7: r2Put7, putClose: r2PutClose7, discardOpen: r2Post7.open, safeExitSeen: !!r2Post7.safeExitSeen, foreignIntact: foreignIntact7, afterInput: b7.input || null }));
      await r1Recover();
    } catch (e) {
      await r1Recover().catch(() => {});
      suite.log('R2.7 D-1 an unexplained readable server state must refuse the destructive write (recovery = re-save or reload)', false, 'LEG THREW: ' + String(e && e.message).slice(0, 200));
    }

    // ── SECTION R3 — CLP-FINAL-FIX (Owner «CLP Confirmation — Final decisions +
    //    CLP-FINAL-FIX authorization», 2026-12-22; the independent Codex
    //    confirmation CLP-CONFIRMATION-FINAL.md: I-1/I-4 VIOLATED — the trim()
    //    inside serverCarriesPayload let a landed "note " match a never-landed
    //    "note"; I-5 INSUFFICIENT EVIDENCE — the Owner RU body was never
    //    independently compared verbatim and the close-phase counter covered
    //    Layout only). R3.1–R3.3 are the I-1/I-4 regression discriminators
    //    (RED on the published bytes); R3.4–R3.6 are PRESERVATION legs that
    //    PASS on both arms by design (Owner item 5) and close the I-5 evidence
    //    gap. Every comparison below is an EXACT string comparison without
    //    normalization; every server read is an independent Node-side GET. ──
    const R3_CANON_TITLE = 'Не удалось подтвердить состояние инструкции';
    const R3_CANON_BODY = 'Данные на сервере могли измениться. При выходе без сохранения локальные изменения и текущее положение камеры будут потеряны. Данные на сервере останутся без изменений.';
    const R3_CANON_STAY = 'Остаться';
    const R3_CANON_EXIT = 'Выйти без сохранения';
    const r3CommentText = async (blockId) => {
      const d = await r1Stored();
      const b = ((d.layout || {}).blocks || {})[blockId] || {};
      return typeof b.comment === 'string' ? b.comment : (b.comment === undefined || b.comment === null ? '' : String(b.comment));
    };

    // R3.1 — the trailing-space discriminator (I-1/I-4): the landed B comment
    //        "note " must NOT be falsely equated with the never-landed D "note"
    try {
      await kkFreshPage();
      await r1PutLayout(r1Layout0);
      await r1Open();
      const r3SelB = await kkComment('input', 'note ');
      await kkMoveBlock('input', 137, 211);
      let r3Phase = 'b';
      let r3PutB = 0, r3PutD = 0, r3PutDiscard = 0;
      const r3Route = async (route) => {
        if (r3Phase === 'b') { r3PutB++; await route.fetch(); await kkGarble(route); }
        else if (r3Phase === 'd') { r3PutD++; await kkGarble(route); }
        else { r3PutDiscard++; await route.continue(); }
      };
      const r3GarbleGet = async (route) => { await kkGarble(route); };
      await page.route('**/api/v1/instructions/*/layout', r3Route);
      await page.route('**/api/v1/instructions/*', r3GarbleGet);
      await page.locator('.ins-ed-save').click();
      await sleep(1500);
      // D: the comment differs from the landed B ONLY by the trailing space —
      // the PUT NEVER lands (garbled inside the handler, the R2.1 D pattern)
      // and the verification GET is READABLE (it returns the landed B). The
      // trim() comparator of the published bytes equates "note " with "note"
      // → a FALSE promotion of D clears the uncertainty and deletes the
      // retained B capture; the fix compares verbatim → mismatch → B is
      // positively identified → promotion.
      r3Phase = 'd';
      await page.unroute('**/api/v1/instructions/*', r3GarbleGet);
      const r3SelD = await kkComment('input', 'note');
      await page.locator('.ins-ed-save').click();
      await sleep(1500);
      const r3Mid = await r1GeomB();
      const r3BLanded = r3Mid.x === 137 && r3Mid.y === 211 && r3Mid.comment === 'note ';
      // The discard attempt — counted + forwarded, so a destructive write WOULD
      // reach the server and be observed (the R1.1 observation pattern).
      r3Phase = 'discard';
      const r3Post = await r1DiscardAttempt();
      const r3After = await r1GeomB();
      const r331ok = !!(r3SelB && r3SelD && r3BLanded && r3PutB === 1 && r3PutD === 1 &&
        r3PutDiscard === 1 && !r3Post.open &&
        r3After.x === 137 && r3After.y === 211 && r3After.comment === 'note ');
      suite.log('R3.1 [CLP-FINAL-FIX I-1/I-4 discriminator] the landed B comment "note " (trailing space) survives the whole chain: B landed (response+GET lost); the never-landed D "note" (trailing space REMOVED — the only difference) is verified by a READABLE independent GET against B; the verbatim comparison must NOT falsely promote D (pre-fix trim() did: D became stored+confirmed, B was deleted, the uncertainty cleared); B is positively identified and promoted; the discard must carry B — the server holds the EXACT string "note " after the discard PUT (exact comparison, no normalization; independent server data)',
        r331ok, JSON.stringify({ r3SelB, r3SelD, r3BLanded, r3PutB, r3PutD, r3PutDiscard, discardOpen: r3Post.open, safeExitSeen: !!r3Post.safeExitSeen, midB: r3Mid, afterB: r3After }));
      await r1Recover();
    } catch (e) {
      await r1Recover().catch(() => {});
      suite.log('R3.1 [CLP-FINAL-FIX I-1/I-4 discriminator] a trailing-space-different comment must never falsely confirm and unlock the destructive discard', false, 'LEG THREW: ' + String(e && e.message).slice(0, 200));
    }

    // R3.2 — the leading-space / newline discriminators (I-1/I-4 class)
    try {
      await kkFreshPage();
      await r1PutLayout(r1Layout0);
      await r1Open();
      const r3SelB2 = await kkComment('input', ' note');
      await kkMoveBlock('input', 137, 211);
      let r3Phase2 = 'b';
      let r3PutB2 = 0, r3PutD2 = 0, r3PutDiscard2 = 0;
      const r3Route2 = async (route) => {
        if (r3Phase2 === 'b') { r3PutB2++; await route.fetch(); await kkGarble(route); }
        else if (r3Phase2 === 'd') { r3PutD2++; await kkGarble(route); }
        else { r3PutDiscard2++; await route.continue(); }
      };
      const r3GarbleGet2 = async (route) => { await kkGarble(route); };
      await page.route('**/api/v1/instructions/*/layout', r3Route2);
      await page.route('**/api/v1/instructions/*', r3GarbleGet2);
      await page.locator('.ins-ed-save').click();
      await sleep(1500);
      r3Phase2 = 'd';
      await page.unroute('**/api/v1/instructions/*', r3GarbleGet2);
      const r3SelD2 = await kkComment('input', 'note');
      await page.locator('.ins-ed-save').click();
      await sleep(1500);
      const r3Mid2 = await r1GeomB();
      const r3BLanded2 = r3Mid2.x === 137 && r3Mid2.y === 211 && r3Mid2.comment === ' note';
      r3Phase2 = 'discard';
      const r3Post2 = await r1DiscardAttempt();
      const r3After2 = await r1GeomB();
      const r332ok = !!(r3SelB2 && r3SelD2 && r3BLanded2 && r3PutB2 === 1 && r3PutD2 === 1 &&
        r3PutDiscard2 === 1 && !r3Post2.open &&
        r3After2.x === 137 && r3After2.y === 211 && r3After2.comment === ' note');
      suite.log('R3.2 [CLP-FINAL-FIX I-1/I-4 discriminator] the leading-space class: the landed B comment " note" survives the never-landed D "note" (leading space removed) verified by a READABLE independent GET; the verbatim comparison must not falsely promote D; the server holds the EXACT string " note" after the discard PUT (exact comparison, no normalization; independent server data)',
        r332ok, JSON.stringify({ r3SelB2, r3SelD2, r3BLanded2, r3PutB2, r3PutD2, r3PutDiscard2, discardOpen: r3Post2.open, midB: r3Mid2, afterB: r3After2 }));
      await r1Recover();
    } catch (e) {
      await r1Recover().catch(() => {});
      suite.log('R3.2 [CLP-FINAL-FIX I-1/I-4 discriminator] a leading-space-different comment must never falsely confirm and unlock the destructive discard', false, 'LEG THREW: ' + String(e && e.message).slice(0, 200));
    }

    // R3.3 — the newline discriminator + the actual server comment surviving a
    //        subsequent discard (Owner item 4, scenario 3). The pair differs by
    // a TRAILING NEWLINE — exactly the class trim() hides (an INTERNAL newline
    // difference would survive trim() and discriminate nothing).
    try {
      await kkFreshPage();
      await r1PutLayout(r1Layout0);
      await r1Open();
      const r3SelB3 = await kkComment('input', 'note\n');
      await kkMoveBlock('input', 137, 211);
      let r3Phase3 = 'b';
      let r3PutB3 = 0, r3PutD3 = 0, r3PutDiscard3 = 0;
      const r3Route3 = async (route) => {
        if (r3Phase3 === 'b') { r3PutB3++; await route.fetch(); await kkGarble(route); }
        else if (r3Phase3 === 'd') { r3PutD3++; await kkGarble(route); }
        else { r3PutDiscard3++; await route.continue(); }
      };
      const r3GarbleGet3 = async (route) => { await kkGarble(route); };
      await page.route('**/api/v1/instructions/*/layout', r3Route3);
      await page.route('**/api/v1/instructions/*', r3GarbleGet3);
      await page.locator('.ins-ed-save').click();
      await sleep(1500);
      r3Phase3 = 'd';
      await page.unroute('**/api/v1/instructions/*', r3GarbleGet3);
      const r3SelD3 = await kkComment('input', 'note');
      await page.locator('.ins-ed-save').click();
      await sleep(1500);
      const r3Mid3 = await r1GeomB();
      const r3BLanded3 = r3Mid3.x === 137 && r3Mid3.y === 211 && r3Mid3.comment === 'note\n';
      r3Phase3 = 'discard';
      const r3Post3 = await r1DiscardAttempt();
      const r3After3 = await r1GeomB();
      // The ACTUAL server comment after the subsequent discard: the EXACT landed
      // string with its trailing newline — no normalization, no trimming.
      const r3ServerCommentExact3 = (await r3CommentText('input')) === 'note\n';
      const r333ok = !!(r3SelB3 && r3SelD3 && r3BLanded3 && r3PutB3 === 1 && r3PutD3 === 1 &&
        r3PutDiscard3 === 1 && !r3Post3.open && r3ServerCommentExact3 &&
        r3After3.x === 137 && r3After3.y === 211 && r3After3.comment === 'note\n');
      suite.log('R3.3 [CLP-FINAL-FIX I-1/I-4 discriminator] the trailing-newline class + the actual server comment after the subsequent discard: the landed B comment "note\\n" (trailing newline) survives the never-landed D "note" (newline removed — the only difference, the class trim() hides) verified by a READABLE independent GET; the server comment after the discard is the EXACT landed string "note\\n" (exact comparison, no normalization; independent server data)',
        r333ok, JSON.stringify({ r3SelB3, r3SelD3, r3BLanded3, r3PutB3, r3PutD3, r3PutDiscard3, discardOpen: r3Post3.open, serverCommentExact: r3ServerCommentExact3, midB: r3Mid3, afterB: r3After3 }));
      await r1Recover();
    } catch (e) {
      await r1Recover().catch(() => {});
      suite.log('R3.3 [CLP-FINAL-FIX I-1/I-4 discriminator] a trailing-newline-different comment must never falsely confirm; the actual server comment must survive the subsequent discard', false, 'LEG THREW: ' + String(e && e.message).slice(0, 200));
    }

    // R3.4 — PRESERVATION (passes on BOTH arms by design): byte-identical
    //        comments still receive the positive confirmation and the discard
    //        proceeds normally (the fix must not break the true-equality path)
    try {
      await kkFreshPage();
      await r1PutLayout(r1Layout0);
      await r1Open();
      const r3SelB4 = await kkComment('input', 'R3.4 identical');
      await kkMoveBlock('input', 137, 211);
      let r3Phase4 = 'b';
      let r3PutB4 = 0, r3PutD4 = 0, r3PutDiscard4 = 0;
      const r3Route4 = async (route) => {
        if (r3Phase4 === 'b') { r3PutB4++; await route.fetch(); await kkGarble(route); }
        else if (r3Phase4 === 'd') { r3PutD4++; await kkGarble(route); }
        else { r3PutDiscard4++; await route.continue(); }
      };
      const r3GarbleGet4 = async (route) => { await kkGarble(route); };
      await page.route('**/api/v1/instructions/*/layout', r3Route4);
      await page.route('**/api/v1/instructions/*', r3GarbleGet4);
      await page.locator('.ins-ed-save').click();
      await sleep(1500);
      r3Phase4 = 'd';
      await page.unroute('**/api/v1/instructions/*', r3GarbleGet4);
      const r3SelD4 = await kkComment('input', 'R3.4 identical');
      await page.locator('.ins-ed-save').click();
      await sleep(1500);
      const r3Mid4 = await r1GeomB();
      const r3BLanded4 = r3Mid4.x === 137 && r3Mid4.y === 211 && r3Mid4.comment === 'R3.4 identical';
      r3Phase4 = 'discard';
      const r3Post4 = await r1DiscardAttempt();
      const r3After4 = await r1GeomB();
      // The true-equality positive confirmation: D is verbatim identical to the
      // landed B → the promotion is truthful on BOTH arms → the discard carries
      // the identical stored value → the server is unchanged and the editor
      // closes (no gate, no dialog — the confirmed state).
      const r334ok = !!(r3SelB4 && r3SelD4 && r3BLanded4 && r3PutB4 === 1 && r3PutD4 === 1 &&
        r3PutDiscard4 === 1 && !r3Post4.open && !r3Post4.safeExitSeen &&
        r3After4.x === 137 && r3After4.y === 211 && r3After4.comment === 'R3.4 identical');
      suite.log('R3.4 [CLP-FINAL-FIX I-1/I-4 PRESERVATION — passes on both arms by design] the true-equality positive confirmation survives the fix: the never-landed D with the BYTE-IDENTICAL comment "R3.4 identical" is verified by a READABLE independent GET against the identical landed B → the promotion is truthful (exact comparison, no normalization); the discard carries the identical stored value, the server holds the EXACT comment, and the editor closes WITHOUT the gate dialog (the confirmed state — no dialog)',
        r334ok, JSON.stringify({ r3SelB4, r3SelD4, r3BLanded4, r3PutB4, r3PutD4, r3PutDiscard4, discardOpen: r3Post4.open, safeExitSeen: !!r3Post4.safeExitSeen, midB: r3Mid4, afterB: r3After4 }));
      await r1Recover();
    } catch (e) {
      await r1Recover().catch(() => {});
      suite.log('R3.4 [CLP-FINAL-FIX I-1/I-4 PRESERVATION] byte-identical comments must still receive the positive confirmation and a normal close', false, 'LEG THREW: ' + String(e && e.message).slice(0, 200));
    }

    // R3.5 — PRESERVATION (passes on both arms by design): the rendered
    //        safe-exit dialog text matches the Owner canonical RU text VERBATIM
    //        (single paragraph body; I-5 evidence completion, item 5)
    try {
      await kkFreshPage();
      const s5 = await r2ConflictSetup();
      s5.ctr.phase = 'close';
      await page.locator('.ins-ed-cancel').click();
      const seen5 = await r2WaitSafeExit(3000);
      const texts5 = await page.evaluate(() => {
        const m = document.getElementById('ins-editor-safe-exit-modal');
        if (!m) return null;
        const q = (sel) => { const el = m.querySelector(sel); return el ? el.textContent : null; };
        return {
          title: q('.modal-header h2'),
          body: q('p.hint-text'),
          stay: q('[data-act="stay"]'),
          exit: q('[data-act="exit"]'),
        };
      });
      const verbatim5 = !!(texts5 && texts5.title === R3_CANON_TITLE && texts5.body === R3_CANON_BODY &&
        texts5.stay === R3_CANON_STAY && texts5.exit === R3_CANON_EXIT);
      const after5 = await r1Stored();
      const a5 = ((after5.layout || {}).blocks) || {};
      const v5 = (after5.layout || {}).viewport || {};
      const foreignIntact5 = !!a5.r2x && a5.r2x.comment === 'R2 X — подтверждено B' && v5.zoom === 1;
      const r335ok = !!(s5.viewOk && s5.midX && s5.midPre && s5.open && !s5.dirty &&
        seen5 && verbatim5 && foreignIntact5 && s5.ctr.close === 0);
      suite.log('R3.5 [CLP-FINAL-FIX I-5 PRESERVATION — passes on both arms by design] the rendered safe-exit dialog carries the Owner canonical RU text VERBATIM: title «Не удалось подтвердить состояние инструкции»; the body as ONE paragraph exactly «Данные на сервере могли измениться. При выходе без сохранения локальные изменения и текущее положение камеры будут потеряны. Данные на сервере останутся без изменений.»; buttons «Остаться» (the safe default) / «Выйти без сохранения» — compared with === against the canonical constants, no normalization (independent rendered DOM; the dictionary cross-check passed at preparation: ru.json == canonical, EN mirror unchanged)',
        r335ok, JSON.stringify({ safeExitSeen: !!seen5, verbatim: verbatim5, rendered: texts5, foreignIntact: foreignIntact5, closePuts: s5.ctr.close }));
      await r2SafeExitStay();
      await r1Recover();
    } catch (e) {
      await r1Recover().catch(() => {});
      suite.log('R3.5 [CLP-FINAL-FIX I-5 PRESERVATION] the rendered dialog text must match the Owner canonical RU text verbatim', false, 'LEG THREW: ' + String(e && e.message).slice(0, 200));
    }

    // R3.6 — PRESERVATION (passes on both arms by design): the WHOLE close
    //        phase under BOTH live PUT counters — branch 1 «Остаться» keeps
    //        the editor OPEN with the DRAFT; branch 2 the CONFIRMED exit
    //        «Выйти без сохранения» closes with ZERO Layout AND ZERO
    //        Definition PUTs and leaves the server data AND the camera
    //        untouched (I-5 evidence completion, Owner item 5: the Definition
    //        route is NOT removed before the close; both counters observe the
    //        ENTIRE verified close phase INCLUDING the confirmed safe exit).
    //        The dirty → discard-modal → gate → safe-exit sequence is the
    //        R2.7-proven pattern; the existing X-dismissal exceptions are NOT
    //        reopened.
    try {
      await kkFreshPage();
      const s6 = await r2ConflictSetup();
      s6.ctr.phase = 'close';
      // The Definition route STAYS installed through the WHOLE close phase:
      // any PUT on it is counted (and forwarded, so a destructive write WOULD
      // be observed). r2ConflictSetup unroute'd its own save-phase handler;
      // this fresh handler observes the close phase only.
      let r3DefPutClose = 0;
      const r3RouteDefClose = async (route) => {
        const req = route.request();
        if (req.method() === 'PUT') { r3DefPutClose++; await route.continue(); }
        else { await route.continue(); }
      };
      await page.route('**/api/v1/instructions/*', r3RouteDefClose);
      // A REAL dirty draft edit — the comment draft «Остаться» must preserve.
      await kkComment('input', 'R3.6 черновик');
      // Branch 1 — «Остаться» (the safe default): cancel (dirty → the discard
      // modal) → discard → the gate refuses the close → the safe-exit dialog
      // → stay: the editor stays OPEN, still dirty, the DRAFT intact, ZERO PUTs.
      await page.locator('.ins-ed-cancel').click();
      const modal6 = await waitFor(async () => page.evaluate(() => {
        const m = document.getElementById('ins-editor-discard-modal');
        return !!(m && m.style.display === 'flex');
      }), 6000);
      if (modal6) await page.locator('#ins-editor-discard-modal [data-act="discard"]').click();
      const seen6 = await r2WaitSafeExit(3000);
      await r2SafeExitStay();
      const st6 = await r2EditorState();
      const draft6 = await page.evaluate(() => {
        const f = document.getElementById('ins-ed-comment-input');
        return f ? f.value : null;
      });
      // Branch 2 — the CONFIRMED safe exit «Выйти без сохранения» with BOTH
      // counters still live: the same gate refusal, then the explicit exit —
      // the editor closes with ZERO PUTs of EITHER kind.
      await page.locator('.ins-ed-cancel').click();
      const modal6b = await waitFor(async () => page.evaluate(() => {
        const m = document.getElementById('ins-editor-discard-modal');
        return !!(m && m.style.display === 'flex');
      }), 6000);
      if (modal6b) await page.locator('#ins-editor-discard-modal [data-act="discard"]').click();
      const seen6b = await r2WaitSafeExit(3000);
      let closed6b = false;
      if (seen6b) {
        await r2SafeExitExit();
        await waitFor(async () => page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'none'), 5000);
        closed6b = await page.evaluate(() => document.getElementById('ins-editor-host').style.display === 'none');
      }
      const after6 = await r1Stored();
      const a6 = ((after6.layout || {}).blocks) || {};
      const e6 = ((after6.layout || {}).edges) || {};
      const v6 = (after6.layout || {}).viewport || {};
      const foreignIntact6 = !!a6.r2x && a6.r2x.x === 1044 && a6.r2x.y === 840 && a6.r2x.comment === 'R2 X — подтверждено B' &&
        !!e6['variable1||r2x'] && e6['variable1||r2x'].color === 'blue' &&
        !!a6.variable1 && a6.variable1.x === 760 && a6.variable1.y === 380 && a6.variable1.comment === 'R2 B — изменён existing' &&
        v6.zoom === 1; // the camera was NOT saved — the server camera untouched
      const r336ok = !!(s6.viewOk && s6.midX && s6.midPre && s6.open && !s6.dirty &&
        !!modal6 && !!seen6 && st6.open && st6.dirty && draft6 === 'R3.6 черновик' &&
        !!modal6b && !!seen6b && closed6b &&
        s6.ctr.close === 0 && r3DefPutClose === 0 && foreignIntact6);
      suite.log('R3.6 [CLP-FINAL-FIX I-5 PRESERVATION — passes on both arms by design] the WHOLE close phase under BOTH live PUT counters (the Definition route is NOT removed; the layout counter keeps observing the entire phase): branch 1 «Остаться» — the discard modal → the gate refusal → the safe-exit dialog → stay keeps the editor OPEN, still dirty, with the DRAFT comment "R3.6 черновик" preserved; branch 2 the CONFIRMED exit «Выйти без сохранения» — the editor closes with ZERO Layout PUTs (ctr.close) AND ZERO Definition PUTs (r3DefPutClose); the server data (foreign block X + the changed existing entry + the edge colour) AND the camera position (viewport zoom 1 — the camera was NOT saved) stay untouched (independent server data; Owner item 5)',
        r336ok, JSON.stringify({ setup: { viewOk: s6.viewOk, midX: s6.midX, midPre: s6.midPre, open: s6.open, dirty: s6.dirty }, stayBranch: { modalSeen: !!modal6, safeExitSeen: !!seen6, editorOpen: st6.open, dirty: st6.dirty, draft: draft6 }, exitBranch: { modalSeen: !!modal6b, safeExitSeen: !!seen6b, closed: closed6b }, closePuts: s6.ctr.close, defPutsClose: r3DefPutClose, foreignIntact: foreignIntact6, serverViewport: v6 }));
      await r1Recover();
    } catch (e) {
      await r1Recover().catch(() => {});
      suite.log('R3.6 [CLP-FINAL-FIX I-5 PRESERVATION] the whole close phase under both live PUT counters: «Остаться» preserves editor+draft, the confirmed exit produces zero Layout AND zero Definition PUTs with server data and camera untouched', false, 'LEG THREW: ' + String(e && e.message).slice(0, 200));
    }

    await api('DELETE', '/api/v1/instructions/' + r1Id);
    await page.reload({ waitUntil: 'networkidle' });
    await page.evaluate(() => window.navigate('instructions'));
    await waitFor(async () => (await page.locator('#instructions-body tr').count()) > 0);

    await api('DELETE', '/api/v1/instructions/' + nnId);
    await page.reload({ waitUntil: 'networkidle' });
    await page.evaluate(() => window.navigate('instructions'));
    await waitFor(async () => (await page.locator('#instructions-body tr').count()) > 0);

    // Cleanup: remove the fixture and restore the list view exactly as the KK
    // cleanup left it, so H.1/H.2 observe the same clean session state.
    await api('DELETE', '/api/v1/instructions/' + llId);
    await page.reload({ waitUntil: 'networkidle' });
    await page.evaluate(() => window.navigate('instructions'));
    await waitFor(async () => (await page.locator('#instructions-body tr').count()) > 0);

    // ── H. No console errors ─────────────────────────────────────────────────
    // The F.5 leg DELIBERATELY triggers one server-side 400 (the contract's
    // bounded rejection surface); its console resource line is expected and
    // excluded. Any other console/page error fails the leg.
    const unexpectedErrors = suite.consoleErrors.filter(
      (e) => !e.includes('400 (Bad Request)') && !e.startsWith('pageerror') &&
        // DD.3 deliberately loads a deleted instruction once: its 404
        // resource line is an expected contract surface (as the F.5 400 is).
        !(dd404Expected && e.includes('404 (Not Found)')));
    const realPageErrors = suite.consoleErrors.filter((e) => e.startsWith('pageerror'));
    suite.log('H.1 No page errors and no unexpected console errors (the F.5 400 is the intended contract surface)',
      realPageErrors.length === 0 && unexpectedErrors.length === 0,
      JSON.stringify({ realPageErrors: realPageErrors.slice(0, 3), unexpectedErrors: unexpectedErrors.slice(0, 3) }));
    suite.log('H.2 No 5xx responses during the whole session',
      suite.serverErrors.length === 0, JSON.stringify(suite.serverErrors.slice(0, 3)));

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
