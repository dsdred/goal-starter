// ─── Instructions — Visual Editor (ADR 029 I-5A, technical prototype) ───────
//
// A separate script loaded after app.js. The prototype stays OUT of the shared
// application bundle on purpose: app.js is the single production surface and
// I-6 folds the editor into it once the prototype is accepted.
//
// Contract rules this file never breaks (ADR 029):
//   - the Block Registry fetched from GET /api/v1/blocks is the ONLY source of
//     block types; no type list is duplicated here (a registry-driven catalog);
//   - the graph is the existing Definition ({id,type,config} + {from,
//     from_port,to}); no new port, edge or branch kind is invented;
//   - Definition and Layout stay separated: block coordinates and the viewport
//     travel only through PUT /instructions/{id}/layout and never touch the
//     semantic revision (D-4 / D-15);
//   - the server stays the validator: nothing here bypasses, relaxes or
//     re-implements it — it only surfaces what it answers.
(function () {
    'use strict';

    const HOST_ID = 'ins-editor-host';
    const DRAG_THRESHOLD = 4;      // px before a pointer-down becomes a drag
    const MIN_ZOOM = 0.25;
    const MAX_ZOOM = 2;            // inside the persisted 0..16 layout bound
    const ZOOM_STEP = 1.2;
    const BLOCK_W = 220;
    const BLOCK_H = 78;
    const GRID = 12;
    const MAX_BLOCKS = 64;         // the ratified Definition bound
    const MAX_EDGES = 128;

    const NS_SVG = 'http://www.w3.org/2000/svg';
    // Canonical catalog order (Owner 2026-12-10, I-5A-UI-POLISH): Ввод,
    // Запросы, Команды, Логика, Вывод. A future registry category never
    // silently drops: it renders after these five.
    const CATEGORIES = ['input', 'query', 'command', 'logic', 'output'];
    const CATEGORY_ICONS = {
        input: 'ed_input', query: 'ed_query', command: 'ed_command',
        logic: 'ed_logic', output: 'ed_output'
    };

    let host = null;
    let api = null;
    let tr = null;
    let toast = null;
    let friendly = null;

    let st = null;                 // editor state; null = editor closed
    let keyBound = false;
    let pendingDiscard = null;
    // R1-RC-F2 fix (Owner D-2 Option B): the safe-exit decision promise — ONE at
    // a time. Only an explicit «Выйти без сохранения» click resolves 'exit'; every
    // other outcome (dismiss, missing dialog, unknown action) is the safe default
    // 'stay' (editor + whole draft stay in memory; no destructive write).
    let safeExitPrompt = null;

    // ─── small helpers ──────────────────────────────────────────────────────

    function el(tag, cls, text) {
        const n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text !== undefined && text !== null) n.textContent = text;
        return n;
    }

    function svgEl(tag, attrs) {
        const n = document.createElementNS(NS_SVG, tag);
        if (attrs) {
            Object.keys(attrs).forEach(function (k) {
                if (attrs[k] !== undefined && attrs[k] !== null) n.setAttribute(k, String(attrs[k]));
            });
        }
        return n;
    }

    function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

    function round(v) { return Math.round(v * 100) / 100; }

    function snap(v) { return Math.round(v / GRID) * GRID; }

    function deepCopy(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }

    function cssEsc(v) { return String(v).replace(/["\\]/g, '\\$&'); }

    // ─── block ids (server pattern: ^[a-z0-9][a-z0-9_-]{0,63}$) ─────────────

    function idPrefix(typeId) {
        const tail = String(typeId).split('.').pop().replace(/[^a-z0-9]/g, '');
        return (tail || 'block').toLowerCase().slice(0, 20);
    }

    function nextBlockId(typeId) {
        const taken = {};
        st.blocks.forEach(function (b) { taken[b.id] = true; });
        const base = idPrefix(typeId);
        for (let i = 1; i <= 999; i++) {
            if (!taken[base + i]) return base + i;
        }
        return base + String(Date.now()).slice(-6);
    }

    // ─── registry-driven catalog (never a hardcoded type list) ──────────────

    function registryFor(typeId) { return st ? st.registry[typeId] : null; }

    function declaredPorts(typeId) {
        const bt = registryFor(typeId);
        return bt && Array.isArray(bt.ports) ? bt.ports : [];
    }

    function outgoingPorts(block) {
        const ports = declaredPorts(block.type);
        return ports.length > 0 ? ports.length : 1;
    }

    function portLabel(typeId, idx) {
        const ports = declaredPorts(typeId);
        if (idx >= 0 && idx < ports.length) return tr('editor.port.' + ports[idx]);
        return tr('editor.port.default');
    }

    function categoryLabel(category) {
        const key = String(category || '').toLowerCase();
        if (CATEGORIES.indexOf(key) !== -1) return tr('editor.category.' + key);
        // An unknown category from a future registry still renders: the
        // catalog never drops a registered type it cannot name.
        return String(category);
    }

    function categoryIconSvg(category) {
        const key = CATEGORY_ICONS[String(category || '').toLowerCase()];
        return key && window.ICONS && window.ICONS[key] ? window.ICONS[key] : '';
    }

    function catalogGroups() {
        // Registry categories arrive uppercase (INPUT/QUERY/…); the canonical
        // order is keyed by the lowercase form, the original casing is kept
        // for display. A future unknown category renders after the five.
        const byCat = {};
        const unknown = [];
        st.registryOrder.forEach(function (typeId) {
            const bt = st.registry[typeId];
            const key = String(bt.category || '').toLowerCase();
            if (!byCat[key]) {
                byCat[key] = { category: bt.category, types: [] };
                if (CATEGORIES.indexOf(key) === -1) unknown.push(key);
            }
            byCat[key].types.push(bt);
        });
        const groups = CATEGORIES.map(function (cat) { return byCat[cat] || null; }).filter(Boolean);
        unknown.forEach(function (key) { groups.push(byCat[key]); });
        return groups;
    }

    // ─── state ──────────────────────────────────────────────────────────────

    function emptyState() {
        return {
            id: null, name: '', title: '', description: '', revision: null,
            blocks: [], edges: [], inputs: [], output: [],
            execution: { timeout_seconds: 30, max_steps: 128 },
            agentVisible: false,
            layoutBlocks: {},
            // Cycle H (Owner 2026-12-20, decision 8): the OPEN-time position of every
            // block, captured at load. «Выйти без сохранения» reverts a block that has
            // NO confirmed coordinate to its OPEN position and never writes a draft
            // coordinate on the discard path. The save path and the confirmed-coordinate
            // source (confirmedLayout, ARB-01) are unchanged.
            openPositions: {},
            // I-5A FIX-23/24 (Owner-ratified 2026-12-10): the non-semantic
            // editor visual metadata — per-instance user comments and
            // per-connection color tokens. They travel ONLY through the layout
            // path (PUT /instructions/{id}/layout), never through the
            // Definition and never to the execution engine.
            comments: {},
            edgeColors: {},
            // The LAST SERVER-CONFIRMED metadata snapshot (MMRR-05 Cycle A /
            // MMRR-003). Refreshed from the payload the server actually accepted
            // — captured at send time — and never from a newer mutable draft.
            storedComments: {},
            storedEdgeColors: {},
            // AUTO-LAYOUT-DISCARD-01 (Owner 2026-12-17): the pre-auto-layout
            // geometry+viewport snapshot, captured before the FIRST unsaved
            // auto-layout and restored by «Выйти без сохранения». null = no
            // pending auto-layout draft, so the manual-move save-on-close
            // contract is unchanged (3.1). A confirmed Layout save re-baselines
            // it per CYCLE-A-RECON-01 (3.6); a rejected/indeterminate outcome
            // leaves it pending (3.7). It is the geometry twin of
            // storedComments/storedEdgeColors.
            autoLayoutBaseline: null,
            // AUTO-LAYOUT-DISCARD-01 / CYCLE-A-RECON-01 (Owner 2026-12-17): the
            // auto-layout draft generation — bumped by EVERY auto-layout click,
            // never by a manual move, a comment or a viewport change. A save
            // records the generation at send time; at commit a CHANGED generation
            // means a new auto-layout draft was produced while the write was in
            // flight, which the baseline must account for (an unchanged generation
            // keeps the legacy re-baseline-to-null behaviour). This is the
            // auto-layout-draft signal the commit rule keys on — deliberately NOT
            // the general editSeq, which a comment-only edit also bumps.
            autoLayoutGen: 0,
            // CYCLE-A-RECON-02 (Owner clarification 2026-12-17): true ONLY while
            // the last Layout write's outcome is UNVERIFIABLE — the response was
            // unreadable AND the verification GET failed, so the server may or may
            // not already hold the geometry we sent. requestClose then refuses the
            // destructive «Выйти без сохранения» write (it would overwrite
            // potentially-landed geometry with the stale pending baseline), keeps
            // the draft and the editor open and warns instead. Cleared by any
            // committed Layout write; false on a fresh open.
            layoutUnconfirmed: false,
            // Cycle G / G2 (MMRR-06 re-confirmation, R01-F2, Owner 2026-12-20):
            // true ONLY while the last Definition write's outcome is INDETERMINATE
            // and the server's actual graph could NOT be read back — the confirmed
            // membership cannot be established, so a potentially destructive
            // discard write is REFUSED until a committed write restores a
            // trustworthy state (the layoutUnconfirmed refusal pattern, extended
            // to the Definition channel). Cleared by any committed Definition
            // write or a readable read-back; false on a fresh open.
            definitionUnconfirmed: false,
            // MMRR-v2.4.0-R1-F1 (Owner Release Blocker Fix, 2026-12-21): the accepted
            // payload + send facts of the LAST Layout write whose outcome stayed
            // UNCONFIRMED (unreadable response AND failed verification GET, or a
            // later outcome about a DIFFERENT request). Positive evidence only ever
            // resolves it: a committed write, a full-payload match against the
            // server read-back, or an explicit reconcile after a confirmed conflict.
            pendingUnconfirmedLayout: null,
            // MMRR-v2.4.0-R1-F3 (Owner Release Blocker Fix, 2026-12-21): true when
            // the readable read-back after an indeterminate Definition outcome
            // proved the server's stored Layout CONFLICTS with the accepted
            // payload (another writer committed a different arrangement). The
            // destructive discard write is refused while it stands; a committed
            // Layout write clears it. False on a fresh open.
            layoutConflict: false,
            // R1-RC-F1 (Owner Confirmed Layout Protection Decision, 2026-12-22):
            // true when the verification GET returned a readable state that
            // matches NEITHER the retained capture NOR the last confirmed
            // snapshot — an unexplained foreign state. The destructive write is
            // refused until a committed write or positive reconciliation clears
            // it (D-1 YES). False on a fresh open.
            layoutUnexplained: false,
            // ARB-01 (MMRR-06 Cycle F, Owner 2026-12-19): the server-confirmed
            // Layout snapshot — the keyset the server ACTUALLY holds,
            // independent of the draft graph. A discard («Выйти без сохранения»)
            // retains the confirmed entries of elements deleted in the draft and
            // never persists new draft elements; a committed Layout write
            // refreshes it from the accepted payload, so metadata removed by a
            // CONFIRMED deletion is never resurrected (FIX-23/24, BB.13).
            confirmedLayout: null,
            // The set of elements the server knows: the stored Definition at
            // open, refreshed by the committed Definition PUT body. The discard
            // persistence is scoped to this set.
            knownBlocks: {},
            knownEdges: {},
            // ARB-09 (MMRR-06 Cycle F): the RAW JSON-field draft text per
            // "blockId|fieldName" — an unparseable user input is part of the
            // draft, survives re-render and blocks both save variants until
            // fixed; the discard stays available.
            jsonDraft: {},
            // Bumped by EVERY change, including a change made while a save is in
            // flight, so the unsaved state can only be cleared when the draft is
            // still the draft that was sent (Owner MMRR-04 §2).
            editSeq: 0,
            sel: null,
            pan: { x: 0, y: 0 },
            zoom: 1,
            dirty: false,
            saving: false,
            catalogQuery: '',
            selType: null,
            dragCat: null,
            drag: null,
            connect: null,
            touch: null,
            registry: {},
            registryOrder: [],
            nodes: {},
            blockNodes: new Map(),
            loaded: false
        };
    }

    function blockById(id) {
        for (let i = 0; i < st.blocks.length; i++) {
            if (st.blocks[i].id === id) return st.blocks[i];
        }
        return null;
    }

    function posOf(id) {
        const p = st.layoutBlocks[id];
        return p ? { x: p.x, y: p.y } : { x: 0, y: 0 };
    }

    function setPos(id, x, y) {
        st.layoutBlocks[id] = { x: round(clamp(x, -1e7, 1e7)), y: round(clamp(y, -1e7, 1e7)) };
    }

    function markDirty() {
        // Counted on EVERY change, not only on the clean→dirty transition: the
        // editor stays editable while a save is in flight, and an edit made in
        // that window must keep the unsaved state (MMRR-05 Cycle A).
        st.editSeq++;
        if (!st.dirty) { st.dirty = true; updateTopBar(); bindBeforeUnloadGuard(); }
    }

    // FIX-F5-DIRTY-GUARD (Owner 2026-12-12): a browser reload or tab close with
    // unsaved editor changes gets the NATIVE beforeunload warning — the internal
    // discard dialog guards in-app closes only, and the two never double-warn
    // because they listen to different events. The browser owns the dialog (its
    // text, its prior-interaction requirement and its platform quirks are the
    // browser's own); GoAl never replaces it with a custom modal and never uses
    // it to run async work (beforeunload is not a reliable execution context,
    // so nothing is saved here). The listener exists only while the editor is
    // dirty: it is installed with the first change and removed on a successful
    // save and on close, and stays inert if anything ever leaves it bound.
    let beforeUnloadGuardBound = false;
    function onBeforeUnloadGuard(e) {
        if (!st || !st.dirty) return;
        e.preventDefault();
        e.returnValue = '';
    }
    function bindBeforeUnloadGuard() {
        if (beforeUnloadGuardBound) return;
        beforeUnloadGuardBound = true;
        window.addEventListener('beforeunload', onBeforeUnloadGuard);
    }
    function unbindBeforeUnloadGuard() {
        if (!beforeUnloadGuardBound) return;
        beforeUnloadGuardBound = false;
        window.removeEventListener('beforeunload', onBeforeUnloadGuard);
    }

    function toCanvas(clientX, clientY) {
        const r = st.nodes.canvas.getBoundingClientRect();
        return {
            x: round((clientX - r.left - st.pan.x) / st.zoom),
            y: round((clientY - r.top - st.pan.y) / st.zoom)
        };
    }

    function applyViewTransform() {
        // ONE transform string, applied to BOTH world layers: the blocks and
        // the edge SVG must move by exactly the same matrix (FIX-06).
        const t = 'translate(' + st.pan.x + 'px,' + st.pan.y + 'px) scale(' + st.zoom + ')';
        if (st.nodes.world) st.nodes.world.style.transform = t;
        if (st.nodes.edgeWorld) st.nodes.edgeWorld.style.transform = t;
        if (st.nodes.zoomVal) st.nodes.zoomVal.textContent = Math.round(st.zoom * 100) + '%';
    }

    function viewportForSave() {
        return { zoom: round(st.zoom), x: round(st.pan.x), y: round(st.pan.y) };
    }

    // ─── edges: the existing contract shape plus their canvas geometry ──────

    function edgeKey(e) { return e.from + '|' + (e.from_port || '') + '|' + e.to; }

    // Port anchors sit on the ACTUAL rendered port centre, measured from the
    // live port DOM node (FIX-06): a block's height is content-driven
    // (min-height 78, real height ~84), so any BLOCK_H-derived centre drifts
    // from the visible dot and the drift scales with the zoom. Converting the
    // measured screen rect back to world space keeps the endpoint on the port
    // at EVERY zoom level (the screen->world inversion is exact).
    function portCenterWorld(blockId, selector, index) {
        const node = st.blockNodes.get(blockId);
        const el2 = node ? node.querySelectorAll(selector)[index || 0] : null;
        if (!el2) return null;
        const r = el2.getBoundingClientRect();
        const cr = st.nodes.canvas.getBoundingClientRect();
        return {
            x: (r.left + r.width / 2 - cr.left - st.pan.x) / st.zoom,
            y: (r.top + r.height / 2 - cr.top - st.pan.y) / st.zoom
        };
    }

    function anchorFor(blockId, portIdx) {
        const m = portCenterWorld(blockId, '.ins-ed-port-out', portIdx);
        if (m) return m;
        // Fallback before the first render (the node map is empty): the
        // contract geometry — the port centre is 1 px outside the block box.
        const block = blockById(blockId);
        if (!block) return { x: 0, y: 0 };
        const p = posOf(blockId);
        const ports = outgoingPorts(block);
        const y = ports > 1
            ? p.y + BLOCK_H * (portIdx + 1) / (ports + 1)
            : p.y + BLOCK_H / 2;
        return { x: p.x + BLOCK_W + 1, y: y };
    }

    function targetAnchor(blockId) {
        const m = portCenterWorld(blockId, '.ins-ed-port-in', 0);
        if (m) return m;
        const p = posOf(blockId);
        return { x: p.x - 1, y: p.y + BLOCK_H / 2 };
    }

    // Edge routing contract (I-5A-UI-POLISH FIX-02, Owner 2026-12-10; FIX-08
    // routing round, Owner 2026-12-10; FIX-20 obstacle-avoidance round,
    // Owner 2026-12-10): the anchor sides never change (output right, input
    // left — the existing Definition contract), but the TRAJECTORY is chosen
    // from a BOUNDED candidate set over the REAL world-space block rects.
    // EVERY block is an obstacle — source, target AND intermediate ones:
    //   - direct: the approved smooth cubic bezier with horizontal tangents
    //     (forward targets only — it is a graph over x and cannot fold);
    //   - corridor: exit right into a clear vertical channel right of the
    //     source, run along a horizontal level clear of EVERY block, enter
    //     through a clear vertical channel LEFT of the target and approach
    //     the input port from the left. The corridor levels are the gaps
    //     above/below the EXTENT of all blocks plus the clear gaps BETWEEN
    //     stacked rows; the channels are the nearest clear vertical lines.
    // The only exemption is the port ATTACHMENT: the first segment may touch
    // the SOURCE rect (the anchor sits ~2 px inside its border box) and the
    // last segment the TARGET rect; every other segment of every candidate
    // is checked against EVERY rect, curves included (the bezier is sampled).
    // The chosen route is the shortest VALID one (priority breaks near-ties).
    // With no valid candidate the fewest interior crossings wins
    // deterministically (crossings, then length, then priority) — a bounded
    // fallback for physically impossible layouts; the route is never hidden,
    // never removed and never masked by z-index or opacity. Rounded corners,
    // arrows and branch colours are unchanged; this stays a compact candidate
    // picker — no universal routing engine.
    const ROUTE_GAP = 14;      // corridor clearance beyond a block edge
    const ROUTE_RADIUS = 12;   // corner rounding
    const ROUTE_STUB = 30;     // horizontal room for a vertical stub + its corner

    // The real world-space rect of a block, measured from the live DOM node
    // (the height is content-driven); the pre-render fallback is the contract
    // geometry. The screen→world inversion is the same exact one as
    // portCenterWorld (FIX-06).
    function blockRectWorld(id) {
        const p = posOf(id);
        const node = st.blockNodes.get(id);
        if (!node || !st.nodes.canvas) return { x: p.x, y: p.y, w: BLOCK_W, h: BLOCK_H };
        const r = node.getBoundingClientRect();
        const cr = st.nodes.canvas.getBoundingClientRect();
        return {
            x: (r.left - cr.left - st.pan.x) / st.zoom,
            y: (r.top - cr.top - st.pan.y) / st.zoom,
            w: r.width / st.zoom,
            h: r.height / st.zoom
        };
    }

    // Strict interior hit (slab method): touching an edge or a corner is NOT a
    // crossing — the corridor routes run parallel to the block edges at the
    // clearance, and a graze must never veto the readable direct route.
    function segHitsRect(x0, y0, x1, y1, r) {
        let t0 = 0;
        let t1 = 1;
        const d = [x1 - x0, y1 - y0];
        const o = [x0, y0];
        const lo = [r.x, r.y];
        const hi = [r.x + r.w, r.y + r.h];
        for (let i = 0; i < 2; i++) {
            if (d[i] === 0) {
                if (o[i] <= lo[i] || o[i] >= hi[i]) return false;
                continue;
            }
            let ta = (lo[i] - o[i]) / d[i];
            let tb = (hi[i] - o[i]) / d[i];
            if (ta > tb) { const t = ta; ta = tb; tb = t; }
            if (ta > t0) t0 = ta;
            if (tb < t1) t1 = tb;
            if (t0 >= t1) return false;
        }
        return t0 < t1;
    }

    // Crossing count over the polyline. The port ATTACHMENT is the ONLY
    // exemption: the anchors are the port centres, which sit ~2 px inside the
    // border box of their own block (the port dot protrudes 7 px outside it),
    // so the FIRST segment may touch the source rect and the LAST segment the
    // target rect. Every other segment is checked against EVERY rect —
    // including the source's and the target's own bodies (FIX-20): a route
    // that folds back through either endpoint's body is a crossing, which is
    // exactly the defect class the round-4 picker let through when all
    // candidates scored ≥ 1.
    function polyCrossings(pts, rects, rectA, rectB) {
        let n = 0;
        const last = pts.length - 2;
        for (let i = 0; i <= last; i++) {
            for (let k = 0; k < rects.length; k++) {
                const r = rects[k];
                if ((i === 0 && r === rectA) || (i === last && r === rectB)) continue;
                if (segHitsRect(pts[i].x, pts[i].y, pts[i + 1].x, pts[i + 1].y, r)) { n++; break; }
            }
        }
        return n;
    }

    // Is the vertical line x clear of every rect's interior over the y-span
    // [y0, y1], except `own` at its own port band (the anchor sits ~2 px
    // inside the border box, so the line necessarily grazes its own block)?
    function vLineClear(x, y0, y1, rects, own) {
        const lo = Math.min(y0, y1);
        const hi = Math.max(y0, y1);
        for (let k = 0; k < rects.length; k++) {
            const r = rects[k];
            if (x <= r.x || x >= r.x + r.w) continue;
            if (r === own) continue;
            if (hi > r.y && lo < r.y + r.h) return false;
        }
        return true;
    }

    // Is the horizontal line y clear of every rect's interior over the
    // x-span [x0, x1]? Corridor runs must clear ALL blocks (FIX-20).
    function hLineClear(y, x0, x1, rects) {
        const lo = Math.min(x0, x1);
        const hi = Math.max(x0, x1);
        for (let k = 0; k < rects.length; k++) {
            const r = rects[k];
            if (y <= r.y || y >= r.y + r.h) continue;
            if (hi > r.x && lo < r.x + r.w) return false;
        }
        return true;
    }

    // Candidate corridor levels: above the extent of ALL blocks, below the
    // extent of ALL blocks, and the clear horizontal gaps BETWEEN stacked
    // rows (FIX-20 — the round-4 form used only the two endpoint blocks, so
    // an "over/under" level could sit inside an intermediate block's body).
    function corridorLevels(rects) {
        let top = Infinity;
        let bottom = -Infinity;
        rects.forEach(function (r) {
            if (r.y < top) top = r.y;
            if (r.y + r.h > bottom) bottom = r.y + r.h;
        });
        const levels = [top - ROUTE_GAP, bottom + ROUTE_GAP];
        const tops = rects.map(function (r) { return r.y; }).sort(function (a, b) { return a - b; });
        const bottoms = rects.map(function (r) { return r.y + r.h; }).sort(function (a, b) { return a - b; });
        for (let i = 0; i < bottoms.length - 1; i++) {
            const y = (bottoms[i] + tops[i + 1]) / 2;
            if (tops[i + 1] - bottoms[i] >= ROUTE_GAP * 2) levels.push(y);
        }
        return levels;
    }

    // Nearest clear vertical channel right of the source's right edge (the
    // exit side of the port contract), bounded: the source edge plus a stub,
    // then every block edge to the right plus a stub, then beyond the extent.
    function exitChannel(a, rectA, rects) {
        const cands = [(rectA ? rectA.x + rectA.w : a.x) + ROUTE_STUB];
        rects.forEach(function (r) {
            const x = r.x + r.w + ROUTE_STUB;
            if (x > (rectA ? rectA.x + rectA.w : a.x)) cands.push(x);
        });
        let right = -Infinity;
        rects.forEach(function (r) { if (r.x + r.w > right) right = r.x + r.w; });
        cands.push(right + ROUTE_STUB);
        for (let i = 0; i < cands.length; i++) {
            const x = cands[i];
            if (x <= a.x) continue;
            if (vLineClear(x, a.y, a.y, rects, rectA)) return x;
        }
        return cands[cands.length - 1];
    }

    // Nearest clear vertical channel LEFT of the target's left edge (the
    // entry side: the input port is approached from the left).
    function entryChannel(b, rectB, rects) {
        const cands = [(rectB ? rectB.x : b.x + 1) - ROUTE_STUB];
        rects.forEach(function (r) {
            const x = r.x - ROUTE_STUB;
            if (x < (rectB ? rectB.x : b.x + 1)) cands.push(x);
        });
        let left = Infinity;
        rects.forEach(function (r) { if (r.x < left) left = r.x; });
        cands.push(left - ROUTE_STUB);
        for (let i = 0; i < cands.length; i++) {
            const x = cands[i];
            if (x >= b.x) continue;
            if (vLineClear(x, b.y, b.y, rects, rectB)) return x;
        }
        return cands[cands.length - 1];
    }

    // The six-point corridor route: exit right, vertical run in the exit
    // channel, horizontal corridor run, vertical run in the entry channel,
    // rightward stub ENTERING the left port from the left.
    function corridorRoute(a, b, xE, xA, yC) {
        return [a, { x: xE, y: a.y }, { x: xE, y: yC }, { x: xA, y: yC }, { x: xA, y: b.y }, b];
    }

    function polyLen(pts) {
        let n = 0;
        for (let i = 0; i < pts.length - 1; i++) {
            n += Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].y - pts[i].y);
        }
        return n;
    }

    // The direct bezier's control offset: the approved FIX-02 form, unchanged.
    function directOffset(a, b) {
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        return clamp(dx / 2, 40, 240) + Math.min(80, Math.abs(dy) / 4);
    }

    function directPath(a, b, off) {
        return 'M ' + round(a.x) + ' ' + round(a.y) +
            ' C ' + round(a.x + off) + ' ' + round(a.y) +
            ', ' + round(b.x - off) + ' ' + round(b.y) +
            ', ' + round(b.x) + ' ' + round(b.y);
    }

    // Same port-attachment exemption as polyCrossings: the first sampled
    // segment may not score against the source rect and the last may not score
    // against the target rect.
    function bezierCrossings(a, b, off, rects, rectA, rectB) {
        const N = 48;
        let n = 0;
        let px = a.x;
        let py = a.y;
        for (let s = 1; s <= N; s++) {
            const t = s / N;
            const mt = 1 - t;
            const x = mt * mt * mt * a.x + 3 * mt * mt * t * (a.x + off) + 3 * mt * t * t * (b.x - off) + t * t * t * b.x;
            const y = mt * mt * mt * a.y + 3 * mt * mt * t * a.y + 3 * mt * t * t * b.y + t * t * t * b.y;
            for (let k = 0; k < rects.length; k++) {
                const r = rects[k];
                if ((s === 1 && r === rectA) || (s === N && r === rectB)) continue;
                if (segHitsRect(px, py, x, y, r)) { n++; break; }
            }
            px = x;
            py = y;
        }
        return n;
    }

    function bezierLen(a, b, off) {
        const N = 24;
        let n = 0;
        let px = a.x;
        let py = a.y;
        for (let s = 1; s <= N; s++) {
            const t = s / N;
            const mt = 1 - t;
            const x = mt * mt * mt * a.x + 3 * mt * mt * t * (a.x + off) + 3 * mt * t * t * (b.x - off) + t * t * t * b.x;
            const y = mt * mt * mt * a.y + 3 * mt * mt * t * a.y + 3 * mt * t * t * b.y + t * t * t * b.y;
            n += Math.hypot(x - px, y - py);
            px = x;
            py = y;
        }
        return n;
    }

    // An axis-aligned polyline rendered with rounded corners (Q segments);
    // every corner radius is clamped by its two legs, so degenerate placements
    // collapse to straight lines instead of overshooting.
    function orthoPath(points) {
        const pts = [points[0]];
        for (let i = 1; i < points.length; i++) {
            const p = points[i];
            const q = pts[pts.length - 1];
            if (p.x !== q.x || p.y !== q.y) pts.push(p);
        }
        let d = 'M ' + round(pts[0].x) + ' ' + round(pts[0].y);
        for (let i = 1; i < pts.length - 1; i++) {
            const p0 = pts[i - 1];
            const p1 = pts[i];
            const p2 = pts[i + 1];
            const inLen = Math.hypot(p1.x - p0.x, p1.y - p0.y);
            const outLen = Math.hypot(p2.x - p1.x, p2.y - p1.y);
            const r = Math.min(ROUTE_RADIUS, inLen / 2, outLen / 2);
            if (r <= 0.5) {
                d += ' L ' + round(p1.x) + ' ' + round(p1.y);
                continue;
            }
            const u1x = (p1.x - p0.x) / inLen;
            const u1y = (p1.y - p0.y) / inLen;
            const u2x = (p2.x - p1.x) / outLen;
            const u2y = (p2.y - p1.y) / outLen;
            d += ' L ' + round(p1.x - u1x * r) + ' ' + round(p1.y - u1y * r);
            d += ' Q ' + round(p1.x) + ' ' + round(p1.y) +
                ', ' + round(p1.x + u2x * r) + ' ' + round(p1.y + u2y * r);
        }
        const last = pts[pts.length - 1];
        d += ' L ' + round(last.x) + ' ' + round(last.y);
        return d;
    }

    // The bounded candidate picker. `geo` carries the anchors, the two real
    // block rects and every other block rect (obstacles).
    function routeEdge(geo) {
        const a = geo.a;
        const b = geo.b;
        const rects = geo.rects;
        const rectA = geo.rectA;
        const rectB = geo.rectB;
        const forward = b.x > a.x;
        const cands = [];
        if (forward) {
            const off = directOffset(a, b);
            cands.push({
                pri: 0,
                len: bezierLen(a, b, off),
                cross: bezierCrossings(a, b, off, rects, rectA, rectB),
                d: directPath(a, b, off)
            });
        }
        // Corridor candidates: every clear corridor level paired with the
        // nearest clear exit channel (right of the source) and entry channel
        // (left of the target). FIX-20: the levels span the extent of ALL
        // blocks, not just the two endpoints, and the channels are validated
        // against every rect — the round-4 form could place a corridor or a
        // stub INSIDE an intermediate (or endpoint) block's body.
        const xE = exitChannel(a, rectA, rects);
        const xA = entryChannel(b, rectB, rects);
        let pri = 1;
        corridorLevels(rects).forEach(function (yC) {
            const pts = corridorRoute(a, b, xE, xA, yC);
            cands.push({
                pri: pri++,
                len: polyLen(pts),
                cross: polyCrossings(pts, rects, rectA, rectB),
                d: orthoPath(pts)
            });
        });
        // Side detours (the FIX-02 backward channel): beyond EVERY block's
        // right edge and beyond the whole vertical extent, with the corrected
        // left entry. Kept for layouts where the corridor levels are blocked.
        ['over', 'under'].forEach(function (corridor) {
            let ch = -Infinity;
            let yEdge = corridor === 'over' ? Infinity : -Infinity;
            rects.forEach(function (r) {
                if (r.x + r.w > ch) ch = r.x + r.w;
                if (corridor === 'over') { if (r.y < yEdge) yEdge = r.y; }
                else if (r.y + r.h > yEdge) yEdge = r.y + r.h;
            });
            ch = Math.max(ch, (rectA ? rectA.x + rectA.w : a.x) + ROUTE_STUB);
            const yC = corridor === 'over' ? yEdge - ROUTE_GAP : yEdge + ROUTE_GAP;
            const pts = corridorRoute(a, b, ch, xA, yC);
            cands.push({
                pri: pri++,
                len: polyLen(pts),
                cross: polyCrossings(pts, rects, rectA, rectB),
                d: orthoPath(pts)
            });
        });
        const valid = cands.filter(function (c) { return c.cross === 0; });
        let best;
        if (valid.length) {
            best = valid[0];
            valid.forEach(function (c) {
                if (c.len < best.len - 0.5 || (Math.abs(c.len - best.len) <= 0.5 && c.pri < best.pri)) best = c;
            });
        } else {
            // Bounded fallback for physically impossible layouts: the fewest
            // interior crossings, then the shortest, then the priority. The
            // connection stays visible and attached — never hidden or removed.
            best = cands[0];
            cands.forEach(function (c) {
                if (c.cross < best.cross ||
                    (c.cross === best.cross && (c.len < best.len - 0.5 ||
                    (Math.abs(c.len - best.len) <= 0.5 && c.pri < best.pri)))) best = c;
            });
        }
        return best.d;
    }

    function edgeGeometry(e) {
        const src = blockById(e.from);
        const dst = blockById(e.to);
        if (!src || !dst) return null;
        const ports = declaredPorts(src.type);
        let idx = 0;
        if (ports.length > 1 && e.from_port) {
            const at = ports.indexOf(e.from_port);
            if (at >= 0) idx = at;
        }
        const rectA = blockRectWorld(e.from);
        const rectB = blockRectWorld(e.to);
        const rects = [rectA, rectB];
        st.blocks.forEach(function (o) {
            if (o.id !== e.from && o.id !== e.to) rects.push(blockRectWorld(o.id));
        });
        return {
            a: anchorFor(e.from, idx),
            b: targetAnchor(e.to),
            rectA: rectA,
            rectB: rectB,
            rects: rects,
            ports: ports
        };
    }

    // ─── graph mutations ────────────────────────────────────────────────────

    function viewportCenterCanvas() {
        const r = st.nodes.canvas.getBoundingClientRect();
        return {
            x: round((r.width / 2 - st.pan.x) / st.zoom),
            y: round((r.height / 2 - st.pan.y) / st.zoom)
        };
    }

    function defaultConfig(typeId) {
        const bt = registryFor(typeId);
        if (!bt || !Array.isArray(bt.config_fields) || bt.config_fields.length === 0) return undefined;
        const cfg = {};
        const groups = Array.isArray(bt.config_exactly_one_of) ? bt.config_exactly_one_of : [];
        bt.config_fields.forEach(function (f) {
            const inGroup = groups.some(function (g) { return g.indexOf(f.name) !== -1; });
            if (inGroup) return;                     // mutually exclusive: left unset
            if (Array.isArray(f.allowed_values) && f.allowed_values.length > 0) {
                cfg[f.name] = f.allowed_values[0];
            } else if (f.type === 'json') {
                cfg[f.name] = f.name === 'fields' ? [] : '';
            } else if (f.type === 'number') {
                cfg[f.name] = 0;
            } else if (f.type === 'boolean') {
                cfg[f.name] = false;
            } else {
                cfg[f.name] = '';
            }
        });
        return cfg;
    }

    function addBlock(typeId, at) {
        if (!st || st.blocks.length >= MAX_BLOCKS) {
            toast(tr('editor.err.too_many_blocks'), 'error');
            return null;
        }
        // A committed add always leaves the type-preview mode: the panel then
        // edits the new instance (FIX-05: preview and instance are distinct).
        st.selType = null;
        const id = nextBlockId(typeId);
        const block = { id: id, type: typeId };
        const cfg = defaultConfig(typeId);
        if (cfg !== undefined) block.config = cfg;
        st.blocks.push(block);
        // Without stored coordinates a new block would land on the origin on
        // top of its neighbours, so it is placed at the drop point (or the
        // viewport centre when added from the catalog).
        const p = at || viewportCenterCanvas();
        setPos(id, snap(p.x - BLOCK_W / 2), snap(p.y - BLOCK_H / 2));
        st.sel = { kind: 'block', id: id };
        markDirty();
        renderAll();
        return block;
    }

    function removeBlock(id) {
        // The removed instance takes its non-semantic metadata with it (FIX-23
        // / FIX-24): the user comment and the color of every connection that
        // touched it are deleted together with the block.
        st.edges.filter(function (e) { return e.from === id || e.to === id; })
            .forEach(function (e) { delete st.edgeColors[edgeKey(e)]; });
        st.blocks = st.blocks.filter(function (b) { return b.id !== id; });
        st.edges = st.edges.filter(function (e) { return e.from !== id && e.to !== id; });
        delete st.layoutBlocks[id];
        delete st.comments[id];
        // ARB-09 (MMRR-06 Cycle F): the raw JSON-field drafts of the removed
        // block die with it.
        Object.keys(st.jsonDraft).forEach(function (k) {
            if (k.indexOf(id + '|') === 0) delete st.jsonDraft[k];
        });
        if (st.sel && st.sel.kind === 'block' && st.sel.id === id) st.sel = null;
        markDirty();
        renderAll();
    }

    function addEdge(from, fromPort, to) {
        if (!from || !to || from === to) return;
        const src = blockById(from);
        if (!src) return;
        const ports = declaredPorts(src.type);
        // Contract rule (ADR 029 clarification B-5): an edge leaving a
        // multi-port condition names its port; every other type leaves the
        // single default port with from_port absent.
        let port = '';
        if (ports.length > 1) {
            port = fromPort || '';
            if (!port) { toast(tr('editor.err.port_required'), 'error'); return; }
        }
        const key = edgeKey({ from: from, from_port: port, to: to });
        for (let i = 0; i < st.edges.length; i++) {
            if (edgeKey(st.edges[i]) === key) return;
        }
        if (st.edges.length >= MAX_EDGES) {
            toast(tr('editor.err.too_many_edges'), 'error');
            return;
        }
        const edge = { from: from, to: to };
        if (port) edge.from_port = port;
        st.edges.push(edge);
        st.sel = { kind: 'edge', key: key };
        markDirty();
        renderAll();
    }

    function removeEdge(key) {
        // The connection's visual metadata dies with it (FIX-24).
        delete st.edgeColors[key];
        st.edges = st.edges.filter(function (e) { return edgeKey(e) !== key; });
        if (st.sel && st.sel.kind === 'edge' && st.sel.key === key) st.sel = null;
        markDirty();
        renderAll();
    }

    // ─── I-5B: auto-layout (ADR 029 D-11) ──────────────────────────────────
    //
    // Layered topological placement: the layer of a block is its longest
    // dependency path from an entry (blocks without incoming edges), so every
    // connection points left-to-right and forward in time. The result is a
    // pure LAYOUT change: it rides the existing layout path (dirty state,
    // save-on-close / «Сохранить»), never the semantic revision. The
    // arrangement is deterministic — same graph, same result, independent of
    // the order the blocks were added in.

    const LAYOUT_MARGIN = 80;        // world-space margin around the graph
    const LAYOUT_COL_PITCH = 320;    // horizontal distance between layers
    const LAYOUT_ROW_PITCH = 110;    // vertical distance inside a layer
    const LAYOUT_COMPONENT_GAP = 80; // gap between disconnected components

    function refreshAutoLayoutBtn() {
        if (!st || !st.nodes.layoutBtn) return;
        st.nodes.layoutBtn.disabled = st.blocks.length === 0;
    }

    // The longest-path layer assignment over the ACYCLIC part of the graph,
    // plus the components of the disconnected remainder. Cycle members keep
    // their current coordinates: a stored Definition is acyclic by contract
    // (server-validated), so a cycle can only exist in a hand-broken draft —
    // the layout stays bounded and predictable instead of looping.
    function layeredLayers() {
        const indeg = {};
        const succ = {};
        st.blocks.forEach(function (b) { indeg[b.id] = 0; succ[b.id] = []; });
        st.edges.forEach(function (e) {
            // A stale reference is skipped, but a ZERO in-degree is valid (an
            // entry block) — testing `!indeg[e.to]` would drop every edge whose
            // target is a root and collapse the whole graph into layer 0.
            if (indeg[e.to] === undefined || succ[e.from] === undefined) return;
            succ[e.from].push(e.to);
            indeg[e.to]++;
        });
        // Kahn peeling: every block whose dependencies are all placed joins
        // the acyclic set; whatever is left belongs to a cycle. Entry blocks
        // (no incoming edge) start at layer 0 — without this seeding a root's
        // own layer stays undefined and `layerOf[root] + 1` is NaN, which
        // would corrupt every downstream layer assignment.
        const queue = st.blocks.filter(function (b) { return indeg[b.id] === 0; }).map(function (b) { return b.id; });
        const placed = {};
        const layerOf = {};
        queue.forEach(function (id) { layerOf[id] = 0; });
        while (queue.length > 0) {
            const id = queue.shift();
            placed[id] = true;
            succ[id].forEach(function (to) {
                if (layerOf[id] + 1 > (layerOf[to] || 0)) layerOf[to] = layerOf[id] + 1;
                if (--indeg[to] === 0) queue.push(to);
            });
        }
        const cyclic = st.blocks.filter(function (b) { return !placed[b.id]; }).map(function (b) { return b.id; });
        // Connected components of the placed (acyclic) subgraph, largest
        // first, ties broken by the smallest member id — a deterministic
        // stacking order for disconnected graphs.
        const adj = {};
        Object.keys(placed).forEach(function (id) { adj[id] = []; });
        st.edges.forEach(function (e) {
            if (placed[e.from] && placed[e.to]) { adj[e.from].push(e.to); adj[e.to].push(e.from); }
        });
        const seen = {};
        const comps = [];
        Object.keys(placed).forEach(function (id) {
            if (seen[id]) return;
            const comp = [];
            const stack = [id];
            seen[id] = true;
            while (stack.length > 0) {
                const cur = stack.pop();
                comp.push(cur);
                adj[cur].forEach(function (nb) { if (!seen[nb]) { seen[nb] = true; stack.push(nb); } });
            }
            comp.sort();
            comps.push(comp);
        });
        comps.sort(function (a, b) {
            if (b.length !== a.length) return b.length - a.length;
            return a[0] < b[0] ? -1 : (a[0] > b[0] ? 1 : 0);
        });
        return { layerOf: layerOf, placed: placed, cyclic: cyclic, comps: comps };
    }

    // Number of layer rows a component occupies (layers are 0-based).
    function compRows(comp, layerOf) {
        return comp.reduce(function (m, id) { return Math.max(m, layerOf[id] || 0); }, 0) + 1;
    }

    function autoLayout() {
        if (!st || st.blocks.length === 0) return;
        // AUTO-LAYOUT-DISCARD-01 (Owner 2026-12-17, contract 3.2/3.4): capture the
        // pre-auto-layout geometry ONCE, before the first unsaved auto-layout, so
        // «Выйти без сохранения» can revert it (3.3). Captured only while the
        // baseline is null, so a repeated auto-layout never overwrites the
        // original snapshot (3.4); manual moves made after this click are part of
        // the discarded draft (3.5). A confirmed Layout save re-baselines it (3.6).
        if (st.autoLayoutBaseline === null) {
            st.autoLayoutBaseline = { blocks: deepCopy(st.layoutBlocks), viewport: viewportForSave() };
        }
        const info = layeredLayers();
        // Deterministic within-layer order: the previous visual position
        // (top-to-bottom, left-to-right), then the id — the same graph in any
        // add order produces the same arrangement.
        const posMap = {};
        st.blocks.forEach(function (b) { posMap[b.id] = posOf(b.id); });
        const byPos = function (a, b) {
            const pa = posMap[a], pb = posMap[b];
            if (pa.y !== pb.y) return pa.y - pb.y;
            if (pa.x !== pb.x) return pa.x - pb.x;
            return a < b ? -1 : (a > b ? 1 : 0);
        };

        // Owner UX-02 (2026-12-14): a component used to get its OWN horizontal
        // step AND its own vertical step, so a graph with disconnected blocks
        // fanned out into a diagonal staircase and the fit-to-content zoom
        // collapsed. Connected components now share ONE left margin and stack
        // vertically (largest first — `info.comps` is already ordered that
        // way), each keeping its internal left-to-right layering; the blocks
        // with no connection at all form ONE compact group below the last
        // component instead of each claiming its own slot.
        const groups = info.comps.filter(function (c) { return c.length > 1; });
        const singles = [];
        info.comps.forEach(function (c) { if (c.length === 1) singles.push(c[0]); });
        singles.sort();

        let yCursor = LAYOUT_MARGIN;
        groups.forEach(function (comp) {
            const baseY = yCursor;
            const rows = compRows(comp, info.layerOf);
            for (let l = 0; l < rows; l++) {
                const ids = comp.filter(function (id) { return (info.layerOf[id] || 0) === l; }).sort(byPos);
                ids.forEach(function (id, i) {
                    setPos(id, snap(LAYOUT_MARGIN + l * LAYOUT_COL_PITCH), snap(baseY + i * LAYOUT_ROW_PITCH));
                });
            }
            yCursor += LAYOUT_COMPONENT_GAP + rows * LAYOUT_ROW_PITCH;
        });

        if (singles.length > 0) {
            // The isolated group is as wide as the widest connected component
            // (so it fills the same horizontal band), or square-ish when the
            // canvas carries nothing connected at all.
            const cols = Math.max(1, groups.length > 0
                ? groups.reduce(function (m, c) { return Math.max(m, compRows(c, info.layerOf)); }, 1)
                : Math.ceil(Math.sqrt(singles.length)));
            singles.forEach(function (id, k) {
                setPos(id,
                    snap(LAYOUT_MARGIN + (k % cols) * LAYOUT_COL_PITCH),
                    snap(yCursor + Math.floor(k / cols) * LAYOUT_ROW_PITCH));
            });
        }
        // Cycle members keep their coordinates (documented above).
        // CYCLE-A-RECON-01: every auto-layout click advances the draft
        // generation, so a save in flight can tell at commit time whether a new
        // auto-layout draft appeared while its request was traveling.
        st.autoLayoutGen++;
        markDirty();
        renderAll();
        fitView();
    }

    // Center the whole graph in the viewport at a clamped zoom — the view
    // follow-up of the auto-layout click, so the new arrangement is immediately
    // fully visible.
    function fitView() {
        if (!st || st.blocks.length === 0 || !st.nodes.canvas) return;
        const minX = Math.min.apply(null, st.blocks.map(function (b) { return posOf(b.id).x; }));
        const minY = Math.min.apply(null, st.blocks.map(function (b) { return posOf(b.id).y; }));
        const maxX = Math.max.apply(null, st.blocks.map(function (b) { return posOf(b.id).x + BLOCK_W; }));
        const maxY = Math.max.apply(null, st.blocks.map(function (b) { return posOf(b.id).y + BLOCK_H; }));
        const w = maxX - minX;
        const h = maxY - minY;
        if (w <= 0 || h <= 0) return;
        const rect = st.nodes.canvas.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        const pad = 48;
        const z = clamp(Math.min((rect.width - pad * 2) / w, (rect.height - pad * 2) / h), MIN_ZOOM, 1);
        st.zoom = z;
        st.pan = { x: (rect.width - w * z) / 2 - minX * z, y: (rect.height - h * z) / 2 - minY * z };
        applyViewTransform();
    }

    // ─── save payload: the Definition, never the non-semantic fields ────────

    function definitionPayload() {
        const blocks = st.blocks.map(function (b) {
            const out = { id: b.id, type: b.type };
            if (b.config !== undefined && b.config !== null) out.config = b.config;
            return out;
        });
        const edges = st.edges.map(function (e) {
            const out = { from: e.from, to: e.to };
            if (e.from_port) out.from_port = e.from_port;
            return out;
        });
        return {
            name: st.name,
            title: st.title,
            // Round-tripped, never edited here: the wholesale PUT must not
            // drop a stored description the editor has no UI for
            // (INST-EDITOR-DESCRIPTION-LOSS-01).
            description: st.description,
            blocks: blocks,
            edges: edges,
            inputs: st.inputs,
            output: st.output,
            execution: st.execution,
            agent_visible: st.agentVisible
        };
    }

    // ─── persistence: two separated paths ───────────────────────────────────

    // The layout payload carries the non-semantic editor metadata: coordinates,
    // the viewport, and (only when present) the per-instance user comments
    // (FIX-23) and the per-connection color tokens (FIX-24). Nothing here is
    // part of the Definition; the engine never reads it.
    // includeUserMeta=false strips the non-semantic user metadata (FIX-23
    // comments / FIX-24 colors) while keeping the coordinates and the viewport.
    // «Выйти без сохранения» reverts the user metadata to the stored state (a
    // draft comment B over a stored A must reopen as A). The old coordinate/
    // viewport save-on-close carve-out ("stays untouched") is SUPERSEDED by
    // Cycle H (Owner 2026-12-20, decisions 3/6): on the discard path the
    // COORDINATES now also revert to the last confirmed state (the discard
    // branch of layoutPayload reads confirmedLayout), while the VIEWPORT is
    // always the current camera (auto-saved on every close).
    // The metadata source a layout payload is built from (MMRR-05 Cycle A): the
    // live draft, or the last server-confirmed snapshot on the discard path
    // (FIX-23/24). Extracted so the SAVE path can capture exactly what it sent
    // and confirm it against the payload the server accepted.
    function layoutMetaSource(includeUserMeta) {
        return includeUserMeta === false
            ? { comments: st.storedComments, colors: st.storedEdgeColors }
            : { comments: st.comments, colors: st.edgeColors };
    }

    function metaCopy(src) {
        const out = {};
        Object.keys(src).forEach(function (k) { out[k] = src[k]; });
        return out;
    }

    function layoutPayload(includeUserMeta) {
        const src = layoutMetaSource(includeUserMeta);
        const discard = includeUserMeta === false;
        const blocks = {};
        const draftBlocks = {};
        st.blocks.forEach(function (b) {
            draftBlocks[b.id] = true;
            // ARB-01 (MMRR-06 Cycle F, Owner 2026-12-19): a NEW draft element
            // is never persisted by a discard — it is not part of the stored
            // Definition, so there is no saved state to revert it to.
            if (discard && !st.knownBlocks[b.id]) return;
            // Cycle H (Owner 2026-12-20, decisions 3/4/8): on the DISCARD path the
            // coordinate source is the LAST CONFIRMED position (confirmedLayout, ARB-01),
            // never the draft — a manual move (before OR after an auto-layout) is reverted,
            // and a block with no confirmed coordinate falls back to its OPEN position
            // (openPositions), so a discard never writes a draft coordinate. The save path
            // (includeUserMeta !== false) keeps the live draft position unchanged.
            let p;
            if (discard) {
                const cb = (st.confirmedLayout && st.confirmedLayout.blocks) || {};
                const conf = cb[b.id];
                const op = st.openPositions || {};
                p = (conf && typeof conf.x === 'number' && typeof conf.y === 'number')
                    ? { x: conf.x, y: conf.y }
                    : (op[b.id] || { x: 0, y: 0 });
            } else {
                p = st.layoutBlocks[b.id] || { x: 0, y: 0 };
            }
            const entry = { x: p.x, y: p.y };
            const c = src.comments[b.id];
            if (c && c.trim()) entry.comment = c;
            blocks[b.id] = entry;
        });
        const edges = {};
        const draftEdges = {};
        st.edges.forEach(function (e) {
            const k = edgeKey(e);
            draftEdges[k] = true;
            if (discard && !st.knownEdges[k]) return;
            const color = src.colors[k];
            if (color) edges[k] = { color: color };
        });
        // ARB-01 (MMRR-06 Cycle F, Owner 2026-12-19): the discard must not
        // destroy the server-confirmed Layout of elements deleted in the
        // draft. The confirmed entries (position, comment, color) of the
        // elements the server still knows are retained INDEPENDENTLY of the
        // draft graph, while new draft IDs stay excluded. The save path
        // (includeUserMeta !== false) is unchanged: a confirmed deletion still
        // removes its metadata for good (FIX-23/24, BB.13) and the confirmed
        // snapshot follows the accepted payload, so nothing is resurrected.
        if (discard && st.confirmedLayout) {
            const confBlocks = st.confirmedLayout.blocks || {};
            Object.keys(confBlocks).forEach(function (id) {
                if (draftBlocks[id] || !st.knownBlocks[id]) return;
                blocks[id] = deepCopy(confBlocks[id]);
            });
            const confEdges = st.confirmedLayout.edges || {};
            Object.keys(confEdges).forEach(function (k) {
                if (draftEdges[k] || !st.knownEdges[k]) return;
                edges[k] = deepCopy(confEdges[k]);
            });
        }
        const out = { blocks: blocks, viewport: viewportForSave() };
        if (Object.keys(edges).length > 0) out.edges = edges;
        return out;
    }

    // CYCLE-A-RECON-01 (Owner 2026-12-17) + Cycle H (Owner 2026-12-20, decision 9 —
    // preserve RECON): the geometry+viewport ACTUALLY SENT, captured from the built
    // payload rather than the live draft, so the commit and the indeterminate
    // confirmation resolve against the real bytes. Only coordinates and the viewport —
    // the user metadata channels have their own accepted snapshot. On the SAVE path this
    // is identical to the former draft capture (the payload geometry IS st.layoutBlocks,
    // the same send-time snapshot); on the DISCARD path the payload carries the CONFIRMED
    // geometry, so accepted.geom stays consistent with the bytes truly sent.
    function geomFromPayload(payload) {
        const blocks = {};
        const pb = (payload && payload.blocks) || {};
        Object.keys(pb).forEach(function (id) {
            const e = pb[id];
            if (e && typeof e.x === 'number' && typeof e.y === 'number') blocks[id] = { x: e.x, y: e.y };
        });
        return { blocks: blocks, viewport: (payload && payload.viewport) || viewportForSave() };
    }

    // CYCLE-A-RECON-01 (Owner 2026-12-17): resolve the auto-layout baseline when
    // a Layout write is COMMITTED. The auto-layout draft generation decides:
    //   - unchanged since the send (no new auto-layout while the request was in
    //     flight) → null. This is the legacy re-baseline (3.6): the confirmed
    //     geometry is the saved state, and an in-flight MANUAL move or viewport
    //     change is an ordinary draft that the save-on-close contract persists
    //     (3.1) — a comment-only edit never reaches here because the generation
    //     is bumped ONLY by an auto-layout click, never by editSeq.
    //   - changed AND no baseline was pending at the send (case A) → keep the
    //     baseline the in-flight auto-layout captured: it is exactly the
    //     pre-draft geometry the discard must revert to (3.3).
    //   - changed AND a baseline WAS pending at the send (case B) → re-target the
    //     baseline to the geometry that was SENT. That geometry is now the
    //     server-confirmed state, so a later discard reverts the new draft back
    //     to it instead of persisting an unsaved auto-layout (3.3/3.6/3.7) and
    //     never accepts the new draft as saved geometry.
    function reBaselineCommitted(sentGen, genAtSend, baselineExistedAtSend, sentGeom) {
        if (sentGen === genAtSend) return null;
        if (!baselineExistedAtSend) return st.autoLayoutBaseline;
        return sentGeom;
    }

    // The outcome of a layout write. A received non-2xx is 'rejected' and a
    // missing/unreadable response is 'unknown'; NEITHER is proof that nothing
    // was written (Owner MMRR-04 decision 2026-12-17), so the caller confirms
    // the server state instead of assuming it.
    async function saveLayout(includeUserMeta) {
        if (!st || !st.id) return { state: 'committed', err: null, accepted: null };
        // ARB-03 (MMRR-06 Cycle F, Owner 2026-12-19): a continuation that
        // outlived its editor session never writes into a new or closed one —
        // the session is captured here and checked after every await.
        const session = st;
        // Captured AT SEND TIME — the metadata the accepted payload carries. The
        // editor stays editable while a save is in flight, so refreshing the
        // confirmed snapshot from the live draft afterwards would record an
        // UNACCEPTED value as accepted (MMRR-003).
        const src = layoutMetaSource(includeUserMeta);
        // ARB-01 (MMRR-06 Cycle F): the payload is built ONCE at send time and
        // captured — the request body and the post-commit confirmed snapshot
        // are the SAME bytes, never a newer mutable draft.
        const payload = layoutPayload(includeUserMeta);
        const accepted = {
            comments: metaCopy(src.comments),
            colors: metaCopy(src.colors),
            carriedUserMeta: includeUserMeta !== false,
            // CYCLE-A-RECON-01/02: the geometry+viewport actually sent, so the
            // commit and the indeterminate confirmation can be resolved against
            // the real payload instead of a newer mutable draft. Cycle H: captured
            // from the BUILT payload (geomFromPayload), so the discard path records
            // the confirmed geometry it truly sent, not a divergent draft.
            geom: geomFromPayload(payload),
            // ARB-01: the exact Layout payload sent — the landed-confirmation
            // branch refreshes the server-confirmed snapshot from it.
            payload: deepCopy(payload)
        };
        // CYCLE-A-RECON-01: the auto-layout draft generation and the pending-
        // baseline presence at SEND time — the two facts the commit rule needs.
        // Returned to the caller so the INDETERMINATE branch can resolve the
        // baseline against the SAME send-time facts (it runs after saveLayout
        // returns, when the live generation may already have moved on).
        const genAtSend = st.autoLayoutGen;
        const baselineExistedAtSend = st.autoLayoutBaseline !== null;
        const sendFacts = { genAtSend: genAtSend, baselineExistedAtSend: baselineExistedAtSend };
        try {
            await api('/instructions/' + st.id + '/layout', {
                method: 'PUT',
                body: JSON.stringify({ layout: payload })
            });
            // ARB-03: the editor was closed or replaced while the request was
            // in flight — abandon the continuation without writing anywhere.
            if (session !== st) {
                return { state: 'abandoned', err: null, accepted: accepted, send: sendFacts };
            }
            if (accepted.carriedUserMeta) {
                st.storedComments = accepted.comments;
                st.storedEdgeColors = accepted.colors;
            }
            // ARB-01 (MMRR-06 Cycle F): the server now holds EXACTLY the
            // accepted payload — the confirmed snapshot follows the accepted
            // bytes, independent of the live draft.
            st.confirmedLayout = {
                blocks: deepCopy(payload.blocks),
                edges: deepCopy(payload.edges || {})
            };
            // AUTO-LAYOUT-DISCARD-01 (Owner 2026-12-17, contract 3.6/3.7) +
            // CYCLE-A-RECON-01: resolve the pending auto-layout baseline against
            // the state the server just confirmed. ONLY a committed write
            // re-baselines; a rejected or indeterminate outcome leaves the
            // pending baseline untouched (3.7), so an unconfirmed write is never
            // treated as confirmation and nothing destructive is implied here.
            st.autoLayoutBaseline = reBaselineCommitted(
                st.autoLayoutGen, genAtSend, baselineExistedAtSend, accepted.geom);
            return { state: 'committed', err: null, accepted: accepted, send: sendFacts };
        } catch (err) {
            // A failed layout save never discards the user's arrangement: the
            // editor stays open with the unsaved state intact and says so.
            if (session !== st) {
                return { state: 'abandoned', err: err || null, accepted: accepted, send: sendFacts };
            }
            return {
                state: (err && typeof err.status === 'number') ? 'rejected' : 'unknown',
                err: err || null,
                accepted: accepted,
                send: sendFacts
            };
        }
    }

    // A bounded read of what the server ACTUALLY holds, used only to establish
    // the confirmed state after a write whose outcome could not be read. It
    // never overwrites the draft, the coordinates, the viewport, the dirty flag
    // or the revision, and it never adopts a concurrent server value as our own
    // commit (Owner MMRR-04 §4). A failed confirmation returns null: the state
    // stays UNCONFIRMED and is never invented.
    async function readServerState() {
        if (!st || !st.id) return null;
        try {
            const cur = await api('/instructions/' + st.id);
            if (!cur) return null;
            return {
                layout: cur.layout || {},
                // Cycle G / G2 (R01-F2): the ACTUAL stored graph composition —
                // the authoritative membership the confirmed known sets are
                // reconciled against after an indeterminate Definition outcome.
                blocks: Array.isArray(cur.blocks) ? cur.blocks : null,
                edges: Array.isArray(cur.edges) ? cur.edges : null,
                revision: typeof cur.revision === 'number' ? cur.revision : null
            };
        } catch (err) {
            return null;
        }
    }

    // Cycle G / G1 (MMRR-06 re-confirmation, R01-F1, Owner 2026-12-20): does the
    // server hold EXACTLY the accepted Layout payload — the COMPLETE stored
    // keyset on both metadata channels, the geometry and the viewport? The
    // comparison is against the complete keyset: a server entry for an element
    // the draft no longer has makes the match FAIL — those are exactly the
    // entries a promotion must never destroy (the survivors-only metadata match
    // was the promotion trap). A revision move alone proves nothing (G2.2):
    // the graph ids/keys are compared as data. Answers true / false / null (the
    // confirmation itself failed).
    function serverCarriesPayload(server, accepted) {
        if (!server || !accepted || !accepted.payload) return null;
        const layout = server.layout;
        if (!layout || typeof layout !== 'object') return null;
        const sb = layout.blocks;
        if (!sb || typeof sb !== 'object') return null;
        const want = accepted.payload;
        const wb = want.blocks || {};
        const we = want.edges || {};
        // Every stored block entry must exist in the payload and match it.
        const sIds = Object.keys(sb);
        for (let i = 0; i < sIds.length; i++) {
            const have = sb[sIds[i]];
            const wantB = wb[sIds[i]];
            if (!wantB || !have || have.x !== wantB.x || have.y !== wantB.y) return false;
            // CLP-FINAL-FIX (Owner 2026-12-22): the server stores comments VERBATIM
            // (only blank comments are omitted), so this comparison must be verbatim
            // too — a trailing/leading space or newline is significant. Absent/
            // undefined/null ≡ '' keeps the existing empty-comment semantics.
            const hc = have.comment === undefined || have.comment === null ? '' : String(have.comment);
            const wc = wantB.comment === undefined || wantB.comment === null ? '' : String(wantB.comment);
            if (hc !== wc) return false;
        }
        // The payload must not omit a stored entry (the complete-keyset rule).
        const wIds = Object.keys(wb);
        for (let i = 0; i < wIds.length; i++) {
            if (!sb[wIds[i]]) return false;
        }
        // The edge channel: the complete keyset on both sides, one color each.
        const se = (layout.edges && typeof layout.edges === 'object') ? layout.edges : {};
        const sKeys = Object.keys(se);
        for (let i = 0; i < sKeys.length; i++) {
            const have = (se[sKeys[i]] || {}).color || '';
            const wantE = we[sKeys[i]];
            if (!wantE || (wantE.color || '') !== have) return false;
        }
        const wKeys = Object.keys(we);
        for (let i = 0; i < wKeys.length; i++) {
            if (!se[wKeys[i]]) return false;
        }
        const sv = layout.viewport;
        const wv = want.viewport;
        if (!sv || !wv || sv.zoom !== wv.zoom || sv.x !== wv.x || sv.y !== wv.y) return false;
        return true;
    }

    // R1-RC-F1 fix (Owner Confirmed Layout Protection, 2026-12-22): positive
    // reconciliation (ii) — does the readable read-back match the last CONFIRMED
    // snapshot on the SCHEMA channels only (blocks + edges + comments + colors,
    // complete keyset both directions; viewport EXCLUDED per invariant 7)? Used
    // to clear the monotonic uncertainty flag by positive identification (the
    // MM.4 not-written resolution) instead of by mismatch. Comments are compared
    // VERBATIM (no trim) per the Owner instruction: «Значимые пробелы и переводы
    // строк не должны создавать ложное подтверждение равенства». The storage
    // semantics are: a comment is written only when non-blank (`c.trim()`), so
    // absent/undefined/null are equivalent to '' but whitespace-only strings are
    // never stored. Returns true / false; null when unreadable.
    function serverMatchesConfirmedSchema(server) {
        if (!server || !server.layout || !st.confirmedLayout) return null;
        const layout = server.layout;
        const sb = layout.blocks;
        if (!sb || typeof sb !== 'object') return null;
        const cb = st.confirmedLayout.blocks || {};
        const sIds = Object.keys(sb);
        const cIds = Object.keys(cb);
        if (sIds.length !== cIds.length) return false;
        for (let i = 0; i < sIds.length; i++) {
            const id = sIds[i];
            const have = sb[id];
            const want = cb[id];
            if (!want || !have || have.x !== want.x || have.y !== want.y) return false;
            // Verbatim comment comparison: absent/undefined/null ≡ '' (storage
            // semantics), but any non-empty string is compared EXACTLY — leading/
            // trailing whitespace and newlines are significant (Owner D-4).
            const hc = have.comment == null ? '' : String(have.comment);
            const wc = want.comment == null ? '' : String(want.comment);
            if (hc !== wc) return false;
        }
        const se = (layout.edges && typeof layout.edges === 'object') ? layout.edges : {};
        const ce = st.confirmedLayout.edges || {};
        const sKeys = Object.keys(se);
        const cKeys = Object.keys(ce);
        if (sKeys.length !== cKeys.length) return false;
        for (let i = 0; i < sKeys.length; i++) {
            const k = sKeys[i];
            const have = (se[k] || {}).color || '';
            const want = (ce[k] || {}).color || '';
            if (have !== want) return false;
        }
        return true;
    }

    function errReason(err) {
        const msg = (err && err.message) || '';
        return msg ? ': ' + msg : '';
    }

    // Clears the unsaved state ONLY when the draft is still the draft that was
    // sent. The editor stays editable during a save, so an edit made while the
    // request was in flight keeps the unsaved state instead of being silently
    // marked as saved (Owner MMRR-04 §2).
    function finishSave(seqAtSave) {
        if (st.editSeq !== seqAtSave) {
            st.dirty = true;
            bindBeforeUnloadGuard();
            updateTopBar();
            return false;
        }
        st.dirty = false;
        unbindBeforeUnloadGuard();
        updateTopBar();
        return true;
    }

    async function saveSemantic() {
        if (!st || st.saving) return false;
        // ARB-03 (MMRR-06 Cycle F, Owner 2026-12-19): the session captured for
        // EVERY continuation of this save — a completion that outlives the
        // editor never changes a new or closed session's state.
        const session = st;
        // Owner UX-03 / UX-03.1 (2026-12-14): the local check runs BEFORE any
        // request — an invalid value never reaches the server, the editor stays
        // open with the entered data, and the offending block is selected, its
        // properties panel opened and the field focused. No error toast: the
        // inline message beside the field is the only report.
        const badFields = invalidPatternFields();
        if (badFields.length > 0) {
            revealInvalidField(badFields[0]);
            return false;
        }
        // ARB-09 (MMRR-06 Cycle F, Owner 2026-12-19): invalid JSON is part of
        // the draft — BOTH save variants are blocked until it is fixed, with
        // the same inline report and the field focused; the discard stays
        // available (it never runs this guard).
        const badJson = invalidJsonFields();
        if (badJson.length > 0) {
            revealInvalidField(badJson[0]);
            return false;
        }
        const seqAtSave = st.editSeq;
        const revBefore = st.revision;
        // ARB-02 (MMRR-06 Cycle F, Owner 2026-12-19): BOTH request bodies are
        // serialized at the save moment, BEFORE the first await — the two PUTs
        // of ONE Save always carry ONE consistent snapshot of the draft. An
        // edit made while a request is in flight is therefore neither committed
        // by this save nor lost: it stays an unsaved draft and is honestly
        // reported by the with_edits message. The SERIALIZED STRING is the
        // snapshot: definitionPayload() aliases the live config objects
        // (`out.config = b.config`), so building the object early is not
        // enough — the JSON text must be frozen here (GREEN-run-1 proved the
        // aliasing hole: the late edit still reached the server).
        const defPayload = definitionPayload();
        const defBody = JSON.stringify(defPayload);
        st.saving = true;
        updateTopBar();
        // MMRR-v2.4.0-R1-F3: the accepted Layout payload of THIS save, captured
        // for the Definition catch's conflict check (lay is block-scoped inside
        // the try). It is assigned only after the Layout write commits; the
        // catch that consumes it can only run after that assignment.
        let acceptedLayout = null;
        try {
            // Layout first, then the Definition: a rejected semantic write must
            // not leave stored coordinates describing a graph that is gone.
            // The order is UNCHANGED (Owner MMRR-04 decision 1).
            const lay = await saveLayout();
            // ARB-03: an abandoned continuation (the editor was closed or
            // replaced while the write was in flight) stops here — nothing is
            // read, written or reported.
            if (session !== st) return false;
            // MMRR-v2.4.0-R1-F3: the accepted payload of THIS Layout write, for
            // the Definition catch's conflict check (only ever consumed there,
            // which can run after a committed write — see below).
            acceptedLayout = lay.accepted;
            if (lay.state !== 'committed') {
                // Cycle G / G1 (MMRR-06 re-confirmation, R01-F1, Owner
                // 2026-12-20): a REJECTED Layout write is definitively NOT the
                // source of any confirmed state — the accepted payload is NEVER
                // promoted into confirmedLayout/storedComments/storedEdgeColors
                // (the promotion trap: a later discard would then scope its
                // retention to the rejected payload and strip the confirmed
                // entries of the draft-deleted elements and the colors of the
                // connections that died with them). The baselines stay untouched
                // (CYCLE-A-RECON-02: the pending baseline remains the correct
                // discard target) and the outcome IS established — the
                // unverifiable flag is cleared. ARB-04: the rejection is reported
                // with its reason on EVERY branch; the editor stays open with
                // the draft.
                if (lay.state === 'rejected') {
                    // MMRR-v2.4.0-R1-F1 (Owner Release Blocker Fix): the rejection
                    // is definitive evidence about THIS request only — it proves
                    // nothing about an EARLIER Layout write whose outcome is still
                    // unknown (the R1.1/R1.2 counterexamples). The rejection is
                    // reported on EVERY branch (ARB-04), but the unconfirmed flag
                    // of the EARLIER write SURVIVES it and is resolved only by
                    // positive evidence: a committed write, a full-payload match,
                    // or a readable read-back that provably carries the accepted
                    // bytes. Without the survival the later discard would write the
                    // stale confirmed snapshot over the still-unknown landed write.
                    if (!st.pendingUnconfirmedLayout) st.layoutUnconfirmed = false;
                    toast(tr('editor.err.layout_save') + errReason(lay.err), 'error');
                    return false;
                }
                // An UNKNOWN outcome is resolved against the server's ACTUAL
                // stored state with the COMPLETE-payload match (G1.2/G1.3):
                // only a provable full match of the accepted payload promotes
                // the confirmed snapshot — a match against the survivors only
                // is never sufficient, and a revision move alone proves nothing
                // (G2.2): the graph ids/keys are compared as data.
                const server = await readServerState();
                if (session !== st) return false;
                const landed = serverCarriesPayload(server, lay.accepted);
                if (landed === true) {
                    // The server provably holds the accepted bytes (or an
                    // identical one): the promotion is truthful (matrix A6) and
                    // the baseline resolves against the send-time facts
                    // (CYCLE-A-RECON-02 landed branch — the full match includes
                    // the geometry, the same landing decision RECON-02 keyed
                    // on). The outcome class stays INDETERMINATE to the client:
                    // the unconfirmed report is unchanged (ARB-05).
                    st.storedComments = lay.accepted.comments;
                    st.storedEdgeColors = lay.accepted.colors;
                    // ARB-01 (MMRR-06 Cycle F): the server provably carries the
                    // accepted payload — the confirmed snapshot follows it.
                    st.confirmedLayout = {
                        blocks: deepCopy(lay.accepted.payload.blocks),
                        edges: deepCopy(lay.accepted.payload.edges || {})
                    };
                    st.autoLayoutBaseline = reBaselineCommitted(
                        st.autoLayoutGen, lay.send.genAtSend,
                        lay.send.baselineExistedAtSend, lay.accepted.geom);
                    st.layoutUnconfirmed = false;
                    // MMRR-v2.4.0-R1-F1: the full-payload match is positive
                    // evidence — any pending uncertainty about an EARLIER write
                    // is resolved by this promotion and must not linger.
                    st.pendingUnconfirmedLayout = null;
                    toast(tr('editor.save.unconfirmed'), 'error');
                } else if (landed === false) {
                    // A DIFFERENT arrangement is on the server: the write
                    // definitely did not land (matrix A7) — no promotion, the
                    // pending baseline stays the correct discard target
                    // (RECON-02 not-written branch), the outcome is established
                    // and the arrangement provably was NOT saved: the
                    // categorical LAYOUT statement is true here (the ARB-05
                    // categorical-denial rule governs the DEFINITION channel,
                    // whose matrix is untouched).
                    // MMRR-v2.4.0-R1-F1: the mismatch establishes that THIS
                    // request did not land — and the readable read-back is the
                    // server's COMPLETE current state, so it ALSO resolves any
                    // PENDING capture from an EARLIER unconfirmed write: when
                    // the server provably carries the pending payload the
                    // earlier write landed and the promotion is positive
                    // evidence (the R1.2 counterexample — the read-back shows
                    // the earlier landed arrangement, a mismatch against the
                    // retry); when it does not, the pending write is provably
                    // not on the server and the uncertainty resolves as
                    // not-written (MM.4 — the discard target stays correct).
                    // Only an UNREADABLE read-back (landed === null) leaves the
                    // pending uncertainty standing.
                    const pending = st.pendingUnconfirmedLayout;
                    if (pending) {
                        if (serverCarriesPayload(server, pending.accepted) === true) {
                            st.storedComments = pending.accepted.comments;
                            st.storedEdgeColors = pending.accepted.colors;
                            st.confirmedLayout = {
                                blocks: deepCopy(pending.accepted.payload.blocks),
                                edges: deepCopy(pending.accepted.payload.edges || {})
                            };
                            st.autoLayoutBaseline = reBaselineCommitted(
                                st.autoLayoutGen, pending.send.genAtSend,
                                pending.send.baselineExistedAtSend, pending.accepted.geom);
                            st.layoutUnconfirmed = false;
                            st.pendingUnconfirmedLayout = null;
                            toast(tr('editor.save.unconfirmed'), 'error');
                        } else if (serverMatchesConfirmedSchema(server)) {
                            // R1-RC-F1 fix (Owner Confirmed Layout Protection, 2026-12-22):
                            // positive reconciliation (ii) — the readable read-back matches
                            // the last CONFIRMED snapshot on the schema channels (blocks +
                            // edges + comments + colors, complete keyset; viewport EXCLUDED
                            // per invariant 7). The capture is provably not on the server
                            // AND the server is exactly where the client believes it to be
                            // (MM.4 not-written resolution by positive identification).
                            st.layoutUnconfirmed = false;
                            st.pendingUnconfirmedLayout = null;
                            toast(tr('editor.save.unconfirmed'), 'error');
                        } else {
                            // R1-RC-F1 fix: mismatch against BOTH the retained capture AND
                            // the confirmed snapshot — an UNEXPLAINED readable foreign state
                            // (D-1 YES). The flag is MONOTONIC: it is NOT cleared here.
                            // layoutUnexplained records the detection so the unified gate
                            // refuses the destructive write; a committed write or a positive
                            // reconciliation (capture match or confirmed match) clears it.
                            st.layoutUnexplained = true;
                            toast(tr('editor.save.unconfirmed') + errReason(lay.err), 'error');
                        }
                    } else if (serverMatchesConfirmedSchema(server)) {
                        // R1-RC-F1 fix: no pending capture, but the readable read-back
                        // matches the confirmed snapshot — the server is exactly where the
                        // client believes it to be (MM.4 not-written resolution). The flag
                        // is cleared by positive identification, not by mismatch.
                        st.layoutUnconfirmed = false;
                        toast(tr('editor.save.unconfirmed'), 'error');
                    } else {
                        // R1-RC-F1 fix: no pending capture and the readable read-back does
                        // NOT match the confirmed snapshot — an unexplained foreign state
                        // (D-1 YES). The flag is MONOTONIC: NOT cleared here.
                        st.layoutUnexplained = true;
                        toast(tr('editor.save.unconfirmed') + errReason(lay.err), 'error');
                    }
                } else {
                    // The verification GET failed (matrix A8): the outcome
                    // stays UNCONFIRMED — keep the draft, keep the editor open,
                    // report it, never invent a confirmation, never roll back
                    // destructively, never retry, and flag the state so the
                    // later discard is REFUSED rather than blindly overwriting
                    // the server (MM.5 / Owner clarification 2026-12-17).
                    st.layoutUnconfirmed = true;
                    // R1-RC-F1 fix (Owner Confirmed Layout Protection, 2026-12-22):
                    // retain-oldest capture — assign ONLY when the slot is empty.
                    // A second unknown while a capture stands does NOT displace it;
                    // its own uncertainty is covered by the monotonic flag.
                    if (!st.pendingUnconfirmedLayout) {
                        st.pendingUnconfirmedLayout = { accepted: lay.accepted, send: lay.send };
                    }
                    toast(tr('editor.save.unconfirmed'), 'error');
                }
                return false;
            }
            // The Layout write is confirmed: clear any prior unverifiable flag.
            st.layoutUnconfirmed = false;
            // MMRR-v2.4.0-R1-F1 / R1-F3: a committed Layout write is POSITIVE
            // EVIDENCE — the server provably holds exactly the accepted payload.
            // Any pending uncertainty about an earlier write is resolved by it,
            // and any earlier detected Layout conflict is superseded by the
            // committed arrangement (the close-path write shares this branch).
            st.pendingUnconfirmedLayout = null;
            st.layoutConflict = false;
            st.layoutUnexplained = false;
            const res = await api('/instructions/' + st.id, {
                method: 'PUT',
                // ARB-02: the body was serialized BEFORE the first await — the
                // same draft snapshot the Layout PUT carried.
                body: defBody
            });
            if (session !== st) return false;
            if (res && typeof res.revision === 'number') st.revision = res.revision;
            // ARB-01 (MMRR-06 Cycle F): the committed Definition IS the
            // server's — the known-element sets follow the accepted body, so a
            // later discard scopes its retention to what the server really
            // holds. The snapshot ARRAY (ids/edges) is read here; its config
            // objects are aliased to the live draft, but the id/edge fields
            // are never mutated in place.
            st.knownBlocks = {};
            defPayload.blocks.forEach(function (b) { st.knownBlocks[b.id] = true; });
            st.knownEdges = {};
            defPayload.edges.forEach(function (e) { st.knownEdges[edgeKey(e)] = true; });
            // Cycle G / G2.7 (R01-F2 recovery): a committed Definition write
            // restores a trustworthy membership — the discard refusal clears.
            st.definitionUnconfirmed = false;
            const clean = finishSave(seqAtSave);
            toast(clean ? tr('editor.saved') : tr('editor.saved.with_edits'), 'success');
            return true;
        } catch (err) {
            // PARTIAL SAVE: the layout channels (user metadata, coordinates,
            // viewport) are already committed and the semantic Definition is
            // not. Reported explicitly — which channels were saved and which
            // were not — never as a bare failure, and a non-2xx is never treated
            // as proof that nothing reached the server.
            if (session !== st) return false;
            const server = await readServerState();
            if (session !== st) return false;
            // Cycle G / G2 (MMRR-06 re-confirmation, R01-F2, Owner 2026-12-20):
            // after an INDETERMINATE Definition outcome the confirmed membership
            // is reconciled against the server's ACTUAL stored graph — a revision
            // move alone proves nothing about the composition (G2.2). When the
            // graph is readable it is AUTHORITATIVE for the destructive write's
            // scoping: a landed new element enters the known set, so the later
            // discard (WITHOUT a retried Save) RETAINS its committed metadata;
            // genuinely unsaved draft elements stay excluded (NN.2); confirmed
            // deletions are never resurrected (NN.3); the client never invents a
            // composition it did not read (matrix B1/B2). When the composition
            // cannot be established, the flag refuses the potentially destructive
            // discard until a committed write restores a trustworthy state (B3).
            if (server && server.blocks && server.edges) {
                st.knownBlocks = {};
                server.blocks.forEach(function (b) {
                    if (b && b.id) st.knownBlocks[b.id] = true;
                });
                st.knownEdges = {};
                server.edges.forEach(function (e) {
                    if (e && e.from && e.to) st.knownEdges[edgeKey(e)] = true;
                });
                st.definitionUnconfirmed = false;
                // MMRR-v2.4.0-R1-F3 (Owner Release Blocker Fix): the readable
                // read-back is AUTHORITATIVE for the LAYOUT channel too. When the
                // server's stored layout does NOT provably carry the accepted
                // payload, another writer changed it while this Definition write
                // was indeterminate (foreign entries, changed coordinates or
                // comments, a changed edge colour) — the discard's wholesale PUT
                // would strip or overwrite those committed changes with the stale
                // confirmed snapshot. The conflict is DETECTED here and the
                // destructive write is REFUSED at the close guard until a
                // committed Layout write supersedes it (Owner item 7: a detected
                // conflict forbids the stale write; the editor stays open with
                // the draft and a clear message). This catch only runs after a
                // COMMITTED Layout write, so acceptedLayout is always the payload
                // the server provably held a moment ago.
                if (serverCarriesPayload(server, acceptedLayout) !== true) {
                    st.layoutConflict = true;
                }
            } else {
                st.definitionUnconfirmed = true;
            }
            const semanticAbsent = !!(server && server.revision !== null && server.revision === revBefore);
            // ARB-05 (MMRR-06 Cycle F, Owner 2026-12-19): the messages never
            // contradict each other. The categorical partial statement («Не
            // сохранены: блоки…») is used ONLY when the Definition is provably
            // ABSENT (the revision did not move). An unknown — or actually
            // landed — outcome is reported as unconfirmed, never as a
            // categorical denial composed with uncertainty.
            if (semanticAbsent) {
                toast(tr('editor.save.partial') + errReason(err), 'error');
            } else {
                toast(tr('editor.save.unconfirmed') + errReason(err), 'error');
            }
            return false;
        } finally {
            // ARB-03: the flag belongs to the session that set it — a
            // continuation that outlived the editor never touches another state.
            if (session === st) {
                st.saving = false;
                updateTopBar();
            }
        }
    }

    // The close guard resolves to one of three outcomes: 'keep' (stay),
    // 'save' (persist the Definition, then leave) or 'discard' (leave now).
    // A failed semantic save keeps the editor open with the changes intact.
    async function requestClose(force) {
        if (!st) return;
        // ARB-03 (MMRR-06 Cycle F, Owner 2026-12-19): closing during an ACTIVE
        // save is safely limited — the in-flight save finishes and reports; a
        // second close attempt never races it with a concurrent discard write.
        if (st.saving) { toast(tr('editor.err.save_in_progress'), 'error'); return; }
        // R1-RC-F2 fix (Owner D-2): while the safe-exit dialog awaits an explicit
        // confirmation, a repeat close (Escape, X, programmatic) neither confirms,
        // re-displays nor stacks another dialog — it is simply ignored.
        if (safeExitPrompt) return;
        const session = st;
        let action = 'keep';
        if (!force && st.dirty) {
            const decision = new Promise(function (resolve) { pendingDiscard = resolve; });
            askDiscard();
            action = await decision;
            pendingDiscard = null;
            if (action === 'keep' || !action) return;
            // ARB-03: the session may have changed while the dialog was open.
            if (session !== st) return;
            if (st.saving) { toast(tr('editor.err.save_in_progress'), 'error'); return; }
        }
        if (action === 'save') {
            const ok = await saveSemantic();
            if (session !== st) return;
            if (!ok) return;
            // ARB-02/03 (Owner F1 contract): a save that finished with LATE
            // EDITS keeps the editor OPEN — the late edits are neither lost
            // (the draft survives) nor unexpectedly committed. The with_edits
            // message saveSemantic already showed names them as not saved.
            if (st.dirty) return;
        }
        // FIX-23/24 (Owner 2026-12-10): «Выйти без сохранения» reverts the
        // user metadata to the stored state — the draft comment/color B over a
        // stored A must reopen as A. «Остаться» never reaches here.
        // MMRR-05 Cycle A: "the stored state" is the LAST SERVER-CONFIRMED
        // snapshot, which a successful save in this same session has already
        // refreshed from the payload the server accepted (MMRR-003).
        // AUTO-LAYOUT-DISCARD-01 (Owner 2026-12-17, contract 3.3/3.5) — the
        // pre-click baseline REVERT described here (including "manual moves made
        // before it survive" 3.1 and the live-draft persistence 3.5) is
        // SUPERSEDED by Cycle H (Owner 2026-12-20, decisions 3/4/6): the unified
        // contract reverts ALL draft changes — manual moves before AND after the
        // click included — to the last CONFIRMED state through the layout payload
        // itself (see the Cycle H comment below), and the camera always
        // auto-saves. A confirmed save still re-baselines to null (3.6), so a
        // server-confirmed Layout is never reverted (3.7).
        // R1-RC-F2 fix (Owner Confirmed Layout Protection, 2026-12-22): the unified
        // action-agnostic write-time gate. Replaces the three action-scoped refusal
        // gates (discard-only) with ONE check before the mandatory close-path write.
        // Covers EVERY automatic close-path write: clean close (no dialog), discard,
        // Escape, forced close, and the final Layout PUT after «Сохранить и выйти»
        // (a committed save clears every flag first, so the gate is a no-op there —
        // it fires only when a flag survived into the close).
        // D-3 YES: includes definitionUnconfirmed. D-1 YES: includes layoutUnexplained.
        // D-2 Option B: while any flag stands the automatic write is FORBIDDEN
        // REGARDLESS of dirty and of the close method; the user gets a safe exit
        // without a server write only after a SEPARATE explicit confirmation (the
        // safe-exit dialog). A forced close NEVER auto-confirms.
        // ARB-06 limited clarification (Owner 2026-12-22): the close-path Layout write
        // is MANDATORY on every action EXCEPT when the safety cannot be confirmed AND
        // the user explicitly chooses «Выйти без сохранения» in the safe-exit dialog.
        const layoutUnsafe = st.layoutUnconfirmed || st.layoutConflict ||
            st.definitionUnconfirmed || st.layoutUnexplained;
        if (layoutUnsafe) {
            if (!force) {
                // D-2 Option B: the exit is never automatic. «Остаться» (the safe
                // default): the editor stays open, the WHOLE draft stays in memory,
                // ZERO additional writes. «Выйти без сохранения»: the editor closes
                // with ZERO Layout PUTs, ZERO Definition PUTs — server data
                // untouched, the local draft discarded, the camera NOT saved
                // (priorities: server data > local draft > conscious exit > camera).
                const safeExit = await askSafeExit();
                if (session !== st) return;
                if (safeExit !== 'exit') return; // 'stay'/null → editor + draft stay
                closeEditor();
                return;
            }
            // Forced close: NEVER auto-confirm (Owner D-2) — refuse with the
            // existing unconfirmed message; the editor + draft stay open.
            toast(tr('editor.save.unconfirmed'), 'error');
            return;
        }
        // Cycle H (Owner 2026-12-20, decisions 3/4/6): «Выйти без сохранения» now
        // restores the LAST CONFIRMED coordinates of EVERY block through the layout
        // payload itself (confirmedLayout is the geometry source; layoutPayload reads
        // it on the discard path), so the former auto-layout baseline revert is
        // SUBSUMED — a manual move, before OR after an auto-layout, reverts to the
        // confirmed position, and the camera (zoom/pan) is AUTO-SAVED on close because
        // the close-path write always sends the current viewport. The RECON-01 commit
        // logic (autoLayoutGen / reBaselineCommitted) and the RECON-02 refusal above
        // are UNCHANGED; the baseline is simply no longer the discard revert target —
        // the server-confirmed snapshot is. The baseline machinery is intentionally
        // left in place (no over-refactor, decision 9); its RECON-01 guarantee now
        // holds through confirmedLayout, which after a committed save IS the sent geometry.
        // ARB-06 (MMRR-06 Cycle F, Owner 2026-12-19): the close-path Layout
        // write is MANDATORY on EVERY action — «Выйти без сохранения» included.
        // A rejected or unconfirmed outcome is reported with a message that
        // distinguishes the two, and the editor STAYS OPEN: the close never
        // proceeds on a failed mandatory write. st.saving bounds any concurrent
        // close attempt for the duration (ARB-03).
        // Cycle G / G3 (MMRR-06 re-confirmation, R01-F3, Owner 2026-12-20): the
        // edit generation captured BEFORE the final close-path write. An edit
        // made while the request is in flight is neither committed by it nor
        // lost: on a generation change the editor STAYS OPEN with the draft and
        // the dirty state, and the established with_edits report fires — the
        // automatic close never destroys the late input. The guard is
        // action-agnostic (the save-exit and the discard share this path) and
        // fires ONLY on a generation change DURING the write: a discard that
        // started dirty is unaffected (G3.7). A non-committed outcome already
        // refuses the close above, so the check applies to the committed one.
        const seqAtClose = st.editSeq;
        st.saving = true;
        updateTopBar();
        let lay;
        try {
            lay = await saveLayout(action !== 'discard');
        } finally {
            if (session === st) { st.saving = false; updateTopBar(); }
        }
        if (session !== st) return;
        if (lay.state !== 'committed') {
            if (lay.state === 'rejected') {
                toast(tr('editor.err.layout_save') + errReason(lay.err), 'error');
            } else {
                toast(tr('editor.save.unconfirmed'), 'error');
            }
            return;
        }
        if (st.editSeq !== seqAtClose) {
            toast(tr('editor.saved.with_edits'), 'success');
            return;
        }
        closeEditor();
    }

    function askDiscard() {
        const modal = document.getElementById('ins-editor-discard-modal');
        if (!modal) { if (pendingDiscard) pendingDiscard('discard'); return; }
        modal.style.display = 'flex';
        const buttons = modal.querySelectorAll('[data-act]');
        const resolve = function (action) {
            modal.style.display = 'none';
            buttons.forEach(function (b) { b.onclick = null; });
            if (pendingDiscard) pendingDiscard(action);
        };
        buttons.forEach(function (b) {
            b.onclick = function () { resolve(b.getAttribute('data-act')); };
        });
    }

    // R1-RC-F2 fix (Owner D-2 Option B, Confirmed Layout Protection 2026-12-22):
    // the safe-exit confirmation shown when the unified gate forbids the automatic
    // close-path write. ONE promise at a time (a repeat close is ignored by the
    // requestClose guard — it never re-displays, stacks or confirms). The safe
    // default is «Остаться»: a missing dialog, a dismissed dialog (the X carries
    // data-act="stay") or an unknown action all resolve 'stay' — the editor and
    // the WHOLE draft stay in memory and NOTHING is written (Owner: «При
    // невозможности показать диалог не выполнять разрушительную запись»). Only an
    // explicit «Выйти без сохранения» click resolves 'exit' — the caller then
    // closes the editor with ZERO Layout PUTs, ZERO Definition PUTs, the server
    // data untouched, the local draft discarded and the camera NOT saved.
    function askSafeExit() {
        if (safeExitPrompt) return safeExitPrompt;
        let resolveFn = null;
        const decision = new Promise(function (resolve) { resolveFn = resolve; });
        safeExitPrompt = decision;
        const modal = document.getElementById('ins-editor-safe-exit-modal');
        if (!modal) {
            safeExitPrompt = null;
            resolveFn('stay');
            return decision;
        }
        modal.style.display = 'flex';
        const buttons = modal.querySelectorAll('[data-act]');
        const closeX = document.getElementById('ins-editor-safe-exit-x');
        const finish = function (action) {
            modal.style.display = 'none';
            buttons.forEach(function (b) { b.onclick = null; });
            if (closeX) closeX.onclick = null;
            safeExitPrompt = null;
            resolveFn(action === 'exit' ? 'exit' : 'stay');
        };
        // The dismiss X resolves the SAFE DEFAULT — never an exit (Owner D-2:
        // no auto-confirmation via dismissal; the dialog-impossible fallback
        // above never performs a destructive write either).
        if (closeX) closeX.onclick = function () { finish('stay'); };
        buttons.forEach(function (b) {
            b.onclick = function () { finish(b.getAttribute('data-act')); };
        });
        return decision;
    }

    // ─── open / close ───────────────────────────────────────────────────────

    // FIX-F5 (Owner 2026-12-12): the id of the instruction whose editor is
    // open is a pure local view state — like the FIX-18 active-section
    // preference and the panel-collapse states — stored in the browser and
    // restored on the next open/reload through the same openEditor path.
    const EDITOR_INSTRUCTION_KEY = 'goal_editor_instruction';

    async function openEditor(id) {
        if (st) return;
        let def = null;
        let registry = null;
        try {
            def = await api('/instructions/' + id);
            registry = await api('/blocks');
        } catch (err) {
            toast(friendly(err), 'error');
            return;
        }
        const byId = {};
        const order = [];
        (registry || []).forEach(function (bt) {
            if (!bt || !bt.type_id) return;
            byId[bt.type_id] = bt;
            order.push(bt.type_id);
        });

        st = emptyState();
        st.id = def.id;
        st.name = def.name || '';
        st.title = def.title || '';
        // The editor has no description UI, but PUT replaces the entry
        // wholesale: the loaded value must round-trip unchanged
        // (INST-EDITOR-DESCRIPTION-LOSS-01).
        st.description = def.description || '';
        st.revision = typeof def.revision === 'number' ? def.revision : null;
        st.blocks = (def.blocks || []).map(function (b) {
            return { id: b.id, type: b.type, config: b.config === undefined ? undefined : deepCopy(b.config) };
        });
        st.edges = (def.edges || []).map(function (e) {
            return { from: e.from, from_port: e.from_port || '', to: e.to };
        });
        st.inputs = deepCopy(def.inputs) || [];
        st.output = deepCopy(def.output) || [];
        st.execution = deepCopy(def.execution) || { timeout_seconds: 30, max_steps: 128 };
        st.agentVisible = !!def.agent_visible;
        st.registry = byId;
        st.registryOrder = order;

        // Restore coordinates and the viewport; a block without stored
        // coordinates gets a deterministic grid slot (the layout is optional).
        const storedBlocks = (def.layout && def.layout.blocks) || {};
        st.blocks.forEach(function (b, i) {
            const p = storedBlocks[b.id];
            if (p && typeof p.x === 'number' && typeof p.y === 'number') {
                st.layoutBlocks[b.id] = { x: p.x, y: p.y };
            } else {
                st.layoutBlocks[b.id] = {
                    x: 60 + (i % 3) * (BLOCK_W + 80),
                    y: 60 + Math.floor(i / 3) * (BLOCK_H + 60)
                };
            }
        });
        // Cycle H (Owner 2026-12-20, decision 8): capture the OPEN-time position of every
        // block — the discard fallback for a block with no confirmed coordinate. Taken from
        // the loaded layout (or its deterministic grid slot) BEFORE any draft edit.
        st.openPositions = deepCopy(st.layoutBlocks);
        const vp = (def.layout && def.layout.viewport) || {};
        st.zoom = typeof vp.zoom === 'number' && vp.zoom > 0 ? clamp(vp.zoom, MIN_ZOOM, MAX_ZOOM) : 1;
        st.pan = { x: typeof vp.x === 'number' ? vp.x : 0, y: typeof vp.y === 'number' ? vp.y : 0 };
        // FIX-23/24: restore the non-semantic visual metadata. An instruction
        // stored before this feature carries neither key and opens exactly as
        // before (no comment icons, semantic edge colors).
        st.comments = {};
        Object.keys(storedBlocks).forEach(function (id) {
            const entry = storedBlocks[id];
            const c = entry && typeof entry.comment === 'string' ? entry.comment : '';
            if (c.trim()) st.comments[id] = c;
        });
        const storedEdges = (def.layout && def.layout.edges) || {};
        st.edgeColors = {};
        st.edges.forEach(function (e) {
            const k = edgeKey(e);
            const ev = storedEdges[k];
            if (ev && typeof ev.color === 'string' && EDGE_PALETTE.indexOf(ev.color) >= 0) st.edgeColors[k] = ev.color;
        });
        // FIX-23/24 discard contract: the pristine stored metadata, so the
        // close-on-discard layout write reverts drafts without touching the
        // stored comments/colors.
        st.storedComments = {};
        Object.keys(st.comments).forEach(function (id) { st.storedComments[id] = st.comments[id]; });
        st.storedEdgeColors = {};
        Object.keys(st.edgeColors).forEach(function (k) { st.storedEdgeColors[k] = st.edgeColors[k]; });
        // ARB-01 (MMRR-06 Cycle F): the server-confirmed Layout snapshot and
        // the set of elements the server knows, both taken from the LOADED
        // definition at open. A discard persists nothing outside this set and
        // retains this set's confirmed entries for elements deleted in the
        // draft; a committed Layout write refreshes the snapshot from the
        // accepted payload, and a committed Definition PUT refreshes the sets.
        st.confirmedLayout = {
            blocks: deepCopy((def.layout && def.layout.blocks) || {}),
            edges: deepCopy((def.layout && def.layout.edges) || {})
        };
        // MMRR-v2.4.0-R1-F1 / R1-F3: a fresh open carries NO pending unconfirmed
        // Layout write and NO detected Layout conflict.
        st.pendingUnconfirmedLayout = null;
        st.layoutConflict = false;
        st.layoutUnexplained = false;
        st.knownBlocks = {};
        st.blocks.forEach(function (b) { st.knownBlocks[b.id] = true; });
        st.knownEdges = {};
        st.edges.forEach(function (e) { st.knownEdges[edgeKey(e)] = true; });
        st.loaded = true;

        host.style.display = 'flex';
        document.body.classList.add('ins-editor-open');
        renderShell();
        bindKeys();
        renderAll();
        if (st.nodes.cancel) st.nodes.cancel.focus();
        // FIX-F5: persist the open instruction so a full page reload restores
        // THIS editor (the app init hook below); the restore is read-only and
        // never bumps the revision.
        try { localStorage.setItem(EDITOR_INSTRUCTION_KEY, st.id); } catch (e) { /* storage unavailable */ }
    }

    function closeEditor() {
        unbindKeys();
        // A drag ghost lives on <body>, outside the host: it must not survive.
        if (st && st.dragCat) endCatDrag(true);
        document.querySelectorAll('.ins-ed-ghost').forEach(function (g) {
            if (g.parentNode) g.parentNode.removeChild(g);
        });
        if (host) { host.style.display = 'none'; host.innerHTML = ''; }
        document.body.classList.remove('ins-editor-open');
        unbindBeforeUnloadGuard();
        st = null;
        // FIX-F5: the editor is no longer open — the restore state dies with it.
        try { localStorage.removeItem(EDITOR_INSTRUCTION_KEY); } catch (e) { /* storage unavailable */ }
        if (typeof window.refreshInstructionsAfterEditor === 'function') {
            window.refreshInstructionsAfterEditor();
        }
    }

    // ─── shell rendering ────────────────────────────────────────────────────

    // FIX-22 (Owner 2026-12-10): an info icon is rendered ONLY with a
    // meaningful, non-empty hint — an icon whose tooltip is absent or would
    // resolve to its own raw key is never shown, and no empty placeholder or
    // reserved space is left behind. The shared #goaltip manager reads
    // data-tooltip, so every trigger carries it explicitly (the round-5 defect
    // was icons carrying only the i18n marker attributes and no data-tooltip).
    function infoButton(tooltipKey, cls) {
        const text = tr(tooltipKey);
        if (!text || text === tooltipKey) return null;
        const info = el('button', 'icon-btn ctx-info ' + (cls || ''));
        info.type = 'button';
        info.setAttribute('data-i18n-tooltip', tooltipKey);
        info.setAttribute('data-i18n-aria', tooltipKey);
        info.setAttribute('data-tooltip', text);
        info.setAttribute('aria-label', text);
        info.innerHTML = window.ICONS.info;
        return info;
    }

    // The same contract for a RAW, unlocalized hint text (a block user comment,
    // FIX-23): shown only when the text has visible content; the pointer must
    // never start a block drag or a canvas gesture from the icon.
    function infoButtonRaw(text, cls) {
        const value = text === undefined || text === null ? '' : String(text);
        if (!value.trim()) return null;
        const info = el('button', 'icon-btn ctx-info ' + (cls || ''));
        info.type = 'button';
        info.setAttribute('data-tooltip', value);
        info.setAttribute('data-tip-scroll', '1');
        info.setAttribute('aria-label', value);
        info.addEventListener('pointerdown', function (e) { e.stopPropagation(); });
        info.innerHTML = window.ICONS.info;
        return info;
    }

    // FIX-24: the closed palette of user-selectable edge color tokens; the
    // empty string means "no custom color" (the semantic branch color applies).
    const EDGE_PALETTE = ['gray', 'green', 'red', 'yellow', 'blue', 'purple', 'teal', 'orange'];

    // Keeps a canvas block's comment icon in sync with the live comment without
    // rebuilding the block (the properties textarea keeps keyboard focus).
    function syncBlockCommentIcon(id) {
        const node = st.blockNodes.get(id);
        if (!node) return;
        const old = node.querySelector('.ins-ed-block-info');
        if (old && old.parentNode) old.parentNode.removeChild(old);
        const icon = infoButtonRaw(st.comments[id], 'ins-ed-block-info');
        if (!icon) return;
        const name = node.querySelector('.ins-ed-block-type');
        if (!name) return;
        if (name.nextSibling) name.parentNode.insertBefore(icon, name.nextSibling);
        else name.parentNode.appendChild(icon);
    }

    // FIX-13 (Owner 2026-12-10): the «Блоки» and «Свойства» panels collapse
    // INDEPENDENTLY. Each state is a local view preference (the third panel
    // state — the main menu — lives in app.js under goal_nav_collapsed) and
    // is restored when the editor reopens. Collapsed, a panel keeps only its
    // toggle; the chevron points in the direction of the action (the catalog
    // hides to the LEFT, the properties panel to the RIGHT).
    const PANEL_COLLAPSE_KEYS = {
        blocks: 'goal_editor_blocks_collapsed',
        props: 'goal_editor_props_collapsed'
    };

    function panelCollapsed(which) {
        try { return localStorage.getItem(PANEL_COLLAPSE_KEYS[which]) === '1'; } catch (e) { return false; }
    }

    function applyPanelToggle(which, btn, collapsed) {
        const key = collapsed ? 'editor.panel.expand' : 'editor.panel.collapse';
        btn.setAttribute('data-i18n-tooltip', key);
        btn.setAttribute('data-tooltip', tr(key));
        btn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
        btn.setAttribute('aria-label',
            tr(which === 'blocks' ? 'editor.catalog' : 'editor.properties') + ' — ' + tr(key));
        const left = window.ICONS.nav_collapse;
        const right = window.ICONS.nav_expand;
        btn.innerHTML = which === 'blocks'
            ? (collapsed ? right : left)
            : (collapsed ? left : right);
    }

    function panelToggleButton(which, aside) {
        const btn = el('button', 'icon-btn panel-collapse-btn');
        btn.type = 'button';
        btn.setAttribute('data-panel', which);
        const collapsed = panelCollapsed(which);
        aside.classList.toggle('is-collapsed', collapsed);
        applyPanelToggle(which, btn, collapsed);
        btn.onclick = function () {
            const next = !panelCollapsed(which);
            try { localStorage.setItem(PANEL_COLLAPSE_KEYS[which], next ? '1' : '0'); } catch (e) { /* storage unavailable */ }
            aside.classList.toggle('is-collapsed', next);
            applyPanelToggle(which, btn, next);
            // The toggle's own tooltip text just changed under the pointer:
            // refresh the visible #goaltip through the single tooltip system.
            if (window.refreshActiveTooltip) window.refreshActiveTooltip(btn);
            // The panels changed the canvas width: the edge anchors are
            // measured from the LIVE port rects, so everything viewport-
            // dependent re-renders against the new layout.
            renderAll();
        };
        return btn;
    }

    // The existing GoAl brand asset (assets/brand/goal-icon.svg, served from
    // static/brand): the canonical gold gear. FIX-03 uses the brand file as
    //-is — never a redrawn logo and never the generic settings glyph.
    function brandGear() {
        const img = el('img', 'ins-ed-brand');
        img.src = '/static/brand/goal-icon.svg';
        img.alt = 'GoAl';
        img.width = 22;
        img.height = 22;
        img.draggable = false;
        return img;
    }

    function renderShell() {
        host.innerHTML = '';
        const box = el('div', 'ins-ed');

        // Top bar (FIX-07, Owner 2026-12-10; FIX-10 layout, Owner 2026-12-10):
        // brand gear | title + secondary metadata || save state + «Отмена» +
        // «Сохранить». The Back button is GONE from the left; the close action
        // is the standard secondary «Отмена» / "Cancel" button immediately
        // left of the primary «Сохранить» (both standard .btn sizes, one
        // height). The title and the metadata row share one left edge inside
        // .ins-ed-heading.
        const top = el('div', 'ins-ed-top');
        const left = el('div', 'ins-ed-top-left');
        left.appendChild(brandGear());

        // Hierarchy: the instruction title is primary; the machine name and
        // the revision are a compact secondary row below it.
        const heading = el('div', 'ins-ed-heading');
        // Name → info icon: the shared section-heading contract (the view
        // headers of Services/Runtimes/… use the same order).
        const titleRow = el('div', 'ins-ed-title-row');
        const titleEl = el('span', 'ins-ed-title', st.title);
        titleRow.appendChild(titleEl);
        const titleInfo = infoButton('editor.help_note', 'ins-ed-info');
        if (titleInfo) titleRow.appendChild(titleInfo);
        heading.appendChild(titleRow);
        const meta = el('div', 'ins-ed-meta');
        const nameEl = el('span', 'ins-ed-name', st.name);
        meta.appendChild(nameEl);
        const revEl = el('span', 'ins-ed-rev');
        meta.appendChild(revEl);
        heading.appendChild(meta);
        left.appendChild(heading);
        top.appendChild(left);

        const right = el('div', 'ins-ed-top-right');
        const stateEl = el('span', 'ins-ed-state');
        const stateDot = el('span', 'ins-ed-state-dot');
        const stateText = el('span', 'ins-ed-state-text');
        stateEl.appendChild(stateDot);
        stateEl.appendChild(stateText);
        right.appendChild(stateEl);
        // I-5B UX-04 (Owner 2026-12-14): the editor carries the SAME theme and
        // language controls as the sidebar footer — one mechanism and one shared
        // state, never an editor-private preference. Both are marked with the
        // data attributes app.js renders from, so a single call updates every
        // control. Toggling re-renders in place: it never marks the instruction
        // dirty, never saves and never leaves the editor.
        const themeToggle = el('button', 'icon-btn ins-ed-toggle');
        themeToggle.type = 'button';
        themeToggle.setAttribute('data-theme-toggle', '');
        themeToggle.onclick = function () { window.toggleTheme(); };
        right.appendChild(themeToggle);
        const langToggle = el('button', 'icon-btn ins-ed-toggle ins-ed-toggle-lang');
        langToggle.type = 'button';
        langToggle.setAttribute('data-lang-toggle', '');
        langToggle.onclick = function () { window.toggleLanguage(); };
        right.appendChild(langToggle);
        // UX-01 (Owner 2026-12-17): the label is «Выйти» / "Exit"; the button
        // keeps the FIX-10 contract — the standard secondary button routed
        // through the existing requestClose path, so the dirty guard still
        // keeps all three outcomes (save-and-leave / stay / leave-without-
        // saving). Only the label changed; the internal class stays .ins-ed-cancel.
        const cancelBtn = el('button', 'btn btn-ghost ins-ed-cancel', tr('editor.exit'));
        cancelBtn.type = 'button';
        cancelBtn.onclick = function () { requestClose(false); };
        right.appendChild(cancelBtn);
        const saveBtn = el('button', 'btn btn-primary ins-ed-save', tr('editor.save'));
        saveBtn.type = 'button';
        saveBtn.onclick = function () { saveSemantic(); };
        right.appendChild(saveBtn);
        top.appendChild(right);
        box.appendChild(top);

        const body = el('div', 'ins-ed-body');

        // Left: the registry-driven block catalog with search.
        const catalog = el('aside', 'ins-ed-catalog');
        const catHead = el('div', 'ins-ed-panel-head');
        catHead.appendChild(el('span', 'ins-ed-panel-title', tr('editor.catalog')));
        const catInfo = infoButton('editor.catalog_note');
        if (catInfo) catHead.appendChild(catInfo);
        // FIX-13: the independent collapse toggle (restores its stored state).
        catHead.appendChild(panelToggleButton('blocks', catalog));
        catalog.appendChild(catHead);
        // The search rides the EXISTING GoAl filter-bar component (the one
        // the instruction list uses): one themed input contract in both
        // themes, no per-section search implementation.
        const searchBar = el('div', 'filter-bar ins-ed-search-bar');
        const search = el('input', 'ins-ed-search');
        search.type = 'text';
        search.placeholder = tr('editor.search');
        search.setAttribute('aria-label', tr('editor.search'));
        search.value = st.catalogQuery;
        search.oninput = function () { st.catalogQuery = search.value; renderCatalog(); };
        searchBar.appendChild(search);
        catalog.appendChild(searchBar);
        const catList = el('div', 'ins-ed-cat-list');
        catalog.appendChild(catList);
        body.appendChild(catalog);

        // Centre: the canvas. The SVG edge layer lives INSIDE the transformed
        // world (FIX-06): blocks and edges then share ONE coordinate system,
        // so zoom/pan moves both by the same transform and the endpoints can
        // never desync from the ports.
        const canvasWrap = el('div', 'ins-ed-canvas-wrap');
        const canvas = el('div', 'ins-ed-canvas');
        const svg = svgEl('svg', { class: 'ins-ed-edges' });
        const defs = svgEl('defs');
        // One arrow marker per edge look: neutral, condition-true (green) and
        // condition-false (red). The marker geometry is identical; only the
        // head fill follows the shared branch tokens.
        [['ins-ed-arrow', 'ins-ed-arrow-head'],
         ['ins-ed-arrow-true', 'ins-ed-arrow-head is-true'],
         ['ins-ed-arrow-false', 'ins-ed-arrow-head is-false'],
         ['ins-ed-arrow-sel', 'ins-ed-arrow-head is-selected']].concat(EDGE_PALETTE.map(function (c) {
            return ['ins-ed-arrow-' + c, 'ins-ed-arrow-head c-' + c];
         })).forEach(function (m) {
            const marker = svgEl('marker', {
                id: m[0], viewBox: '0 0 10 10', refX: 9, refY: 5,
                markerWidth: 6, markerHeight: 6, orient: 'auto-start-reverse'
            });
            marker.appendChild(svgEl('path', { d: 'M 0 0 L 10 5 L 0 10 z', class: m[1] }));
            defs.appendChild(marker);
        });
        svg.appendChild(defs);
        const edgeLayer = svgEl('g', { class: 'ins-ed-edge-layer' });
        const liveLayer = svgEl('g', { class: 'ins-ed-live-layer' });
        svg.appendChild(edgeLayer);
        svg.appendChild(liveLayer);
        // FIX-06 coordinate contract: the edge SVG lives in its OWN layer that
        // carries the SAME view transform as the blocks' world, so both share
        // one coordinate system and the endpoints can never desync from the
        // ports at any zoom/pan. The SVG cannot live INSIDE the world:
        // renderBlocks rebuilds world.innerHTML and would destroy it.
        const edgeWorld = el('div', 'ins-ed-edge-world');
        edgeWorld.appendChild(svg);
        canvas.appendChild(edgeWorld);
        const world = el('div', 'ins-ed-world');
        canvas.appendChild(world);
        canvasWrap.appendChild(canvas);

        const zoomBar = el('div', 'ins-ed-zoom');
        const zoomBtn = function (iconKey, key, handler) {
            const b = el('button', 'icon-btn ins-ed-zoom-btn');
            b.type = 'button';
            b.setAttribute('aria-label', tr(key));
            b.setAttribute('data-tooltip', tr(key));
            b.innerHTML = window.ICONS[iconKey];
            b.onclick = handler;
            return b;
        };
        zoomBar.appendChild(zoomBtn('zoom_out', 'editor.zoom.out', function () { zoomBy(1 / ZOOM_STEP); }));
        const zoomVal = el('button', 'ins-ed-zoom-val', '100%');
        zoomVal.type = 'button';
        zoomVal.setAttribute('data-tooltip', tr('editor.view.reset'));
        zoomVal.onclick = function () { resetView(); };
        zoomBar.appendChild(zoomVal);
        zoomBar.appendChild(zoomBtn('zoom_in', 'editor.zoom.in', function () { zoomBy(ZOOM_STEP); }));
        // UX-02 (Owner 2026-12-17): the «Сброс» / "Reset" TEXT button becomes a
        // struck-through-magnifier icon button on the shared .icon-btn contract
        // at the same compact 26 px size as the zoom buttons beside it. Placement
        // and behaviour are unchanged (still resetView, still after the zoom-in
        // button); it carries the localized «Сбросить масштаб» / "Reset zoom"
        // tooltip and the same text as its accessible name. It deliberately does
        // NOT carry .ins-ed-zoom-btn (that class names the two zoom buttons).
        const resetBtn = el('button', 'icon-btn ins-ed-reset');
        resetBtn.type = 'button';
        resetBtn.setAttribute('aria-label', tr('editor.zoom.reset'));
        resetBtn.setAttribute('data-i18n-aria', 'editor.zoom.reset');
        resetBtn.setAttribute('data-tooltip', tr('editor.zoom.reset'));
        resetBtn.setAttribute('data-i18n-tooltip', 'editor.zoom.reset');
        resetBtn.innerHTML = window.ICONS.zoom_reset;
        resetBtn.onclick = function () { resetView(); };
        zoomBar.appendChild(resetBtn);
        // I-5B auto-layout (ADR 029 D-11), Owner UX-01 2026-12-14: the action
        // lives in the CANVAS control bar as the last element, after «Сброс» /
        // «Reset» — it arranges the very canvas this bar controls, so it sits
        // with the other canvas controls instead of the editor top bar. Same
        // shared .icon-btn contract and the same compact 26 px size as the zoom
        // buttons; a LAYOUT change that travels through the existing layout
        // path and never touches the semantic revision. It deliberately does
        // NOT carry .ins-ed-zoom-btn (that class names the two zoom buttons).
        const layoutBtn = el('button', 'icon-btn ins-ed-auto-layout');
        layoutBtn.type = 'button';
        layoutBtn.setAttribute('aria-label', tr('editor.auto_layout'));
        layoutBtn.setAttribute('data-i18n-aria', 'editor.auto_layout');
        layoutBtn.setAttribute('data-tooltip', tr('editor.auto_layout'));
        layoutBtn.setAttribute('data-i18n-tooltip', 'editor.auto_layout');
        layoutBtn.innerHTML = window.ICONS.ed_layout;
        layoutBtn.onclick = function () { autoLayout(); };
        zoomBar.appendChild(layoutBtn);
        canvasWrap.appendChild(zoomBar);
        body.appendChild(canvasWrap);

        // Right: the selected block instance, or — in type-preview mode
        // (FIX-05) — the registry metadata of the selected catalog type.
        const props = el('aside', 'ins-ed-props');
        const propHead = el('div', 'ins-ed-panel-head');
        const propTitle = el('span', 'ins-ed-panel-title', tr('editor.properties'));
        propHead.appendChild(propTitle);
        const propInfo = infoButton('editor.props_note');
        if (propInfo) propHead.appendChild(propInfo);
        // FIX-13: the independent collapse toggle (restores its stored state).
        propHead.appendChild(panelToggleButton('props', props));
        props.appendChild(propHead);
        const propBody = el('div', 'ins-ed-props-body');
        props.appendChild(propBody);
        body.appendChild(props);

        box.appendChild(body);
        host.appendChild(box);

        st.nodes = {
            cancel: cancelBtn, titleEl: titleEl, nameEl: nameEl, stateEl: stateEl, stateText: stateText, revEl: revEl,
            saveBtn: saveBtn, layoutBtn: layoutBtn, catList: catList, search: search,
            canvas: canvas, world: world, edgeWorld: edgeWorld, edgeLayer: edgeLayer, liveLayer: liveLayer,
            zoomVal: zoomVal, propBody: propBody, propTitle: propTitle,
            themeToggle: themeToggle, langToggle: langToggle
        };
        refreshAutoLayoutBtn();
        // The shell was just rebuilt, so the two shared controls need their
        // icon / RU-ENG code / tooltip from the ONE app.js render pass.
        if (window.renderThemeToggle) window.renderThemeToggle();
        if (window.renderLangToggle) window.renderLangToggle();

        canvas.addEventListener('pointerdown', onPointerDown);
        canvas.addEventListener('pointermove', onPointerMove);
        canvas.addEventListener('pointerup', onPointerUp);
        canvas.addEventListener('pointercancel', onPointerUp);
        canvas.addEventListener('wheel', onWheel, { passive: false });
        canvas.addEventListener('touchstart', onTouchStart, { passive: false });
        canvas.addEventListener('touchmove', onTouchMove, { passive: false });
        canvas.addEventListener('touchend', onTouchEnd);
        canvas.addEventListener('touchcancel', onTouchEnd);
        updateTopBar();
    }

    function updateTopBar() {
        if (!st || !st.nodes.stateEl) return;
        const n = st.nodes;
        n.titleEl.textContent = st.title;
        n.nameEl.textContent = st.name;
        n.stateText.textContent = st.dirty ? tr('editor.state.unsaved') : tr('editor.state.saved');
        n.stateEl.className = 'ins-ed-state ' + (st.dirty ? 'is-dirty' : 'is-saved');
        n.revEl.textContent = st.revision === null ? '' : tr('editor.revision', { n: st.revision });
        n.saveBtn.disabled = st.saving;
        n.saveBtn.textContent = st.saving ? tr('editor.saving') : tr('editor.save');
    }

    function renderCatalog() {
        const list = st.nodes.catList;
        list.innerHTML = '';
        const q = (st.catalogQuery || '').trim().toLowerCase();
        let shown = 0;
        catalogGroups().forEach(function (group) {
            const types = group.types.filter(function (bt) {
                if (!q) return true;
                return (tr(bt.display.name_key) || '').toLowerCase().indexOf(q) !== -1 ||
                    (tr(bt.display.description_key) || '').toLowerCase().indexOf(q) !== -1 ||
                    bt.type_id.toLowerCase().indexOf(q) !== -1;
            });
            if (types.length === 0) return;
            shown += types.length;
            // Compact catalog contract (Owner 2026-12-10): category icon +
            // block name are the visible row; the technical type_id and the
            // full description live in the shared tooltip (#goaltip), not in
            // the row. The registry stays the only type source.
            const sec = el('div', 'ins-ed-cat-group');
            sec.setAttribute('data-category', String(group.category).toLowerCase());
            const catName = el('div', 'ins-ed-cat-name');
            const catIcon = el('span', 'ins-ed-cat-icon');
            catIcon.innerHTML = categoryIconSvg(group.category);
            catName.appendChild(catIcon);
            catName.appendChild(el('span', 'ins-ed-cat-name-text', categoryLabel(group.category)));
            sec.appendChild(catName);
            types.forEach(function (bt) {
                const item = el('div', 'ins-ed-cat-item');
                item.setAttribute('role', 'button');
                item.setAttribute('tabindex', '0');
                item.setAttribute('data-type-id', bt.type_id);
                item.setAttribute('data-category', String(bt.category).toLowerCase());
                if (st.selType === bt.type_id) item.classList.add('is-preview');
                const desc = tr(bt.display.description_key) || '';
                item.setAttribute('data-tooltip', desc ? bt.type_id + ' — ' + desc : bt.type_id);
                item.setAttribute('aria-label', tr(bt.display.name_key) + ' (' + bt.type_id + ')');
                const itemIcon = el('span', 'ins-ed-cat-item-icon');
                itemIcon.innerHTML = categoryIconSvg(bt.category);
                item.appendChild(itemIcon);
                item.appendChild(el('span', 'ins-ed-cat-item-name', tr(bt.display.name_key)));
                // FIX-04/FIX-05 (Owner 2026-12-10): a plain click SELECTS the
                // type for the right-panel preview (it never creates a block);
                // the primary add path is dragging the item onto the canvas.
                // The keyboard keeps both routes: Enter/Space select the type,
                // and the panel's «Добавить блок» button adds it.
                item.onclick = function (e) {
                    // The trailing click of a drop gesture (same pointer) must
                    // not act a second time; any other activation stays alive.
                    if (st && st.suppressCatClick && st.suppressCatClick.pointerId === (e ? e.pointerId : -1)) {
                        st.suppressCatClick = null;
                        return;
                    }
                    selectType(bt.type_id);
                };
                item.onkeydown = function (e) {
                    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectType(bt.type_id); }
                };
                item.addEventListener('pointerdown', function (e) { onCatPointerDown(e, bt.type_id, item); });
                sec.appendChild(item);
            });
            list.appendChild(sec);
        });
        if (shown === 0) list.appendChild(el('div', 'ins-ed-cat-empty', tr('editor.catalog_empty')));
    }

    function selectType(typeId) {
        if (!st) return;
        // Type preview is a VIEW mode: it touches no Definition, no layout,
        // no revision and never marks the editor dirty.
        st.selType = typeId;
        st.sel = null;
        st.blockNodes.forEach(function (node) { node.classList.remove('is-selected'); });
        syncCatPreview();
        renderProperties();
    }

    function syncCatPreview() {
        if (!st || !st.nodes.catList) return;
        st.nodes.catList.querySelectorAll('.ins-ed-cat-item').forEach(function (item) {
            item.classList.toggle('is-preview', item.getAttribute('data-type-id') === st.selType);
        });
    }

    // ─── catalog drag & drop (FIX-04) ───────────────────────────────────────
    // Nothing durable exists until a successful drop: the drag carries only a
    // transient ghost preview, the block id, the Definition entry, the layout
    // and the dirty flag are all created inside addBlock() on pointerup over
    // the canvas. Escape and a release outside the canvas cancel silently.

    function ghostFor(typeId) {
        const bt = registryFor(typeId);
        const g = el('div', 'ins-ed-ghost');
        g.setAttribute('data-category', bt ? String(bt.category).toLowerCase() : '');
        const head = el('div', 'ins-ed-block-head');
        const icon = el('span', 'ins-ed-block-icon');
        icon.innerHTML = bt ? categoryIconSvg(bt.category) : '';
        head.appendChild(icon);
        head.appendChild(el('span', 'ins-ed-block-type', bt ? tr(bt.display.name_key) : typeId));
        g.appendChild(head);
        return g;
    }

    function moveGhost(g, clientX, clientY) {
        g.style.left = (clientX - BLOCK_W / 2) + 'px';
        g.style.top = (clientY - BLOCK_H / 2) + 'px';
    }

    // Ends the catalog drag: removes the ghost and the drop-target highlight.
    // No pointer capture is involved (document-level listeners only), so an
    // Escape cancel between pointerdown and pointerup leaves no capture state
    // that could poison the next gesture.
    function endCatDrag(cancelled) {
        const d = st && st.dragCat;
        if (!d) return null;
        st.dragCat = null;
        if (d.ghost && d.ghost.parentNode) d.ghost.parentNode.removeChild(d.ghost);
        st.nodes.canvas.classList.remove('is-drop-target');
        return d;
    }

    // The drag is tracked with DOCUMENT-level pointer listeners only — no
    // setPointerCapture. Document listeners already receive every move/up
    // regardless of what the pointer crosses, and skipping capture avoids the
    // Chromium capture/cancel interactions that made a cancelled (Escape)
    // gesture poison the next one with a stray pointercancel.
    function onCatPointerDown(e, typeId, item) {
        if (!st || e.button !== 0) return;
        // A new pointer gesture starts clean: any suppress left by an earlier
        // drop belongs to that gesture's trailing click, not to this one.
        st.suppressCatClick = null;
        st.dragCat = {
            typeId: typeId,
            item: item,
            pointerId: e.pointerId,
            startX: e.clientX,
            startY: e.clientY,
            ghost: null
        };
    }

    document.addEventListener('pointermove', function (e) {
        if (!st || !st.dragCat || st.dragCat.pointerId !== e.pointerId) return;
        const d = st.dragCat;
        if (!d.ghost) {
            if (Math.abs(e.clientX - d.startX) < DRAG_THRESHOLD && Math.abs(e.clientY - d.startY) < DRAG_THRESHOLD) return;
            // The drag started: create the transient ghost that follows the pointer.
            d.ghost = ghostFor(d.typeId);
            document.body.appendChild(d.ghost);
            moveGhost(d.ghost, e.clientX, e.clientY);
        }
        moveGhost(d.ghost, e.clientX, e.clientY);
        const r = st.nodes.canvas.getBoundingClientRect();
        const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
        st.nodes.canvas.classList.toggle('is-drop-target', inside);
        e.preventDefault();
    });

    document.addEventListener('pointerup', function (e) {
        if (!st || !st.dragCat || st.dragCat.pointerId !== e.pointerId) return;
        const d = st.dragCat;
        const wasDrag = !!d.ghost;
        const r = st.nodes.canvas.getBoundingClientRect();
        const inside = wasDrag && e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
        const release = { x: e.clientX, y: e.clientY };
        const typeId = d.typeId;
        endCatDrag(!inside);
        if (!inside) {
            // Cancelled (released outside the canvas, or a press without a
            // drag that ended over the catalog): the trailing click of THIS
            // pointer must never act, so a cancelled drag never turns into an
            // unintended selection or add.
            if (wasDrag) st.suppressCatClick = { pointerId: e.pointerId };
            return;
        }
        // One successful drop creates exactly ONE block. The trailing click of
        // the same pointer gesture must not select/add anything a second time.
        st.suppressCatClick = { pointerId: e.pointerId };
        addBlock(typeId, toCanvas(release.x, release.y));
    });

    document.addEventListener('pointercancel', function (e) {
        if (!st || !st.dragCat || st.dragCat.pointerId !== e.pointerId) return;
        endCatDrag(true);
    });

    function renderBlocks() {
        const world = st.nodes.world;
        world.innerHTML = '';
        st.blockNodes = new Map();
        st.blocks.forEach(function (b) {
            const p = posOf(b.id);
            const node = el('div', 'ins-ed-block');
            node.setAttribute('data-block-id', b.id);
            node.setAttribute('data-type', b.type);
            const bt = registryFor(b.type);
            node.setAttribute('data-category', bt ? String(bt.category).toLowerCase() : '');
            node.style.left = p.x + 'px';
            node.style.top = p.y + 'px';
            node.style.width = BLOCK_W + 'px';
            node.style.minHeight = BLOCK_H + 'px';
            if (st.sel && st.sel.kind === 'block' && st.sel.id === b.id) node.classList.add('is-selected');

            // One icon + the readable block name; the category is carried by
            // the shared color token and this icon, never duplicated as text
            // (Owner 2026-12-10). The full name stays reachable through the
            // shared tooltip when the row truncates it.
            const head = el('div', 'ins-ed-block-head');
            const blockIcon = el('span', 'ins-ed-block-icon');
            blockIcon.innerHTML = bt ? categoryIconSvg(bt.category) : '';
            head.appendChild(blockIcon);
            const blockName = el('span', 'ins-ed-block-type', bt ? tr(bt.display.name_key) : b.type);
            head.appendChild(blockName);
            // FIX-12 → FIX-22/23 (Owner 2026-12-10): the block's info trigger
            // now carries the USER COMMENT of this instance (FIX-23); the
            // Block Registry description stays in the catalog tooltip and is
            // never mixed with the user text (FIX-22). No comment — or a
            // whitespace-only one — means NO icon and no reserved space.
            const commentIcon = infoButtonRaw(st.comments[b.id], 'ins-ed-block-info');
            if (commentIcon) head.appendChild(commentIcon);
            // FIX-09: the delete control is a compact danger X in the block
            // header (replacing the 44 px trash that overlapped the content).
            // Its space is ALWAYS reserved — the layout never shifts when it
            // appears (opacity only); the name truncates before it; the
            // pointer contract keeps drag/connect away from it. The shared
            // ICONS.kill close glyph + the danger token, the existing
            // «Удалить блок» / "Delete block" tooltip.
            const del = el('button', 'ins-ed-block-del');
            del.type = 'button';
            del.setAttribute('aria-label', tr('editor.block.delete'));
            del.setAttribute('data-tooltip', tr('editor.block.delete'));
            del.innerHTML = window.ICONS.kill;
            del.onclick = function (e) { e.stopPropagation(); removeBlock(b.id); };
            head.appendChild(del);
            node.appendChild(head);

            const foot = el('div', 'ins-ed-block-foot');
            foot.appendChild(el('span', 'ins-ed-block-id', b.id));
            node.appendChild(foot);

            const ports = outgoingPorts(b);
            for (let i = 0; i < ports; i++) {
                const out = el('button', 'ins-ed-port ins-ed-port-out');
                out.type = 'button';
                out.setAttribute('data-port', String(i));
                out.setAttribute('aria-label', tr('editor.connect_from', { name: b.id, port: portLabel(b.type, i) }));
                out.style.top = (ports > 1 ? (100 * (i + 1) / (ports + 1)) : 50) + '%';
                if (ports > 1) out.appendChild(el('span', 'ins-ed-port-label', portLabel(b.type, i)));
                node.appendChild(out);
            }
            const inp = el('span', 'ins-ed-port ins-ed-port-in');
            inp.style.top = '50%';
            node.appendChild(inp);

            world.appendChild(node);
            // Truncation-conditional tooltip (the I-4 compact-card contract):
            // a name that fits shows no hint; a truncated one keeps its full
            // text reachable through the single canonical tooltip system.
            if (blockName.scrollWidth > blockName.clientWidth + 1) {
                blockName.setAttribute('data-tooltip', blockName.textContent);
            }
            st.blockNodes.set(b.id, node);
        });
        refreshAutoLayoutBtn();
    }

    function renderEdges() {
        const layer = st.nodes.edgeLayer;
        layer.innerHTML = '';
        st.edges.forEach(function (e) {
            const key = edgeKey(e);
            const geo = edgeGeometry(e);
            if (!geo) return;
            const selected = !!(st.sel && st.sel.kind === 'edge' && st.sel.key === key);
            // Condition branches keep their contract colors: neutral edges
            // stay neutral, the true branch is green and the false branch is
            // red (theme tokens; the text label remains the primary cue, so
            // color is never the only identifier).
            let branch = '';
            if (e.from_port === 'true') branch = ' is-true';
            else if (e.from_port === 'false') branch = ' is-false';
            // FIX-24 (Owner 2026-12-10): the user color is a purely visual
            // property of this connection — the graph semantics (ports,
            // branches, bindings) and the route geometry are untouched. The
            // semantic branch colors stay the DEFAULT; a custom color
            // overrides the visual styling only, and the arrow marker always
            // matches the line color (ONE marker id per look, selection
            // included — the line and its head never disagree).
            const custom = st.edgeColors[key] || '';
            const g = svgEl('g', { class: ('ins-ed-edge' + branch + (selected ? ' is-selected' : '') + (custom ? ' c-' + custom : '')).trim() });
            g.setAttribute('data-edge-key', key);
            const d = routeEdge(geo);
            // The custom color outranks the selection marker: the CSS gives
            // .c-{color} precedence over .is-selected for the LINE stroke, so
            // the head must follow the same order or a selected colored
            // connection would show a green line under an accent head.
            const markerId = custom ? 'ins-ed-arrow-' + custom
                : (selected ? 'ins-ed-arrow-sel'
                    : (e.from_port === 'true' ? 'ins-ed-arrow-true'
                        : (e.from_port === 'false' ? 'ins-ed-arrow-false' : 'ins-ed-arrow')));
            const hitPath = svgEl('path', { d: d, class: 'ins-ed-edge-hit', 'data-edge-key': key });
            g.appendChild(hitPath);
            g.appendChild(svgEl('path', { d: d, class: 'ins-ed-edge-line', 'marker-end': 'url(#' + markerId + ')' }));
            if (geo.ports.length > 1 && e.from_port) {
                // The branch label sits at a FIXED offset from the source port:
                // one stable position per edge, independent of the trajectory.
                const lab = svgEl('text', { x: round(geo.a.x + 12), y: round(geo.a.y - 8), class: 'ins-ed-edge-port' });
                const src = blockById(e.from);
                const portIdx = src ? declaredPorts(src.type).indexOf(e.from_port) : -1;
                lab.textContent = src && portIdx >= 0 ? portLabel(src.type, portIdx) : e.from_port;
                g.appendChild(lab);
            }
            // The delete control rides the TRUE visual midpoint of the path
            // (not the endpoint chord, which for a detour route is off the line).
            let mid = { x: (geo.a.x + geo.b.x) / 2, y: (geo.a.y + geo.b.y) / 2 };
            layer.appendChild(g);
            try {
                const len = hitPath.getTotalLength();
                if (len > 0) {
                    const mp = hitPath.getPointAtLength(len / 2);
                    mid = { x: mp.x, y: mp.y };
                }
            } catch (err) { /* detached node: keep the chord midpoint */ }
            const delHit = svgEl('circle', { cx: round(mid.x), cy: round(mid.y), r: 11, class: 'ins-ed-edge-del-hit', 'data-edge-del': key });
            g.appendChild(delHit);
            g.appendChild(svgEl('path', {
                d: 'M -4 -4 L 4 4 M 4 -4 L -4 4',
                class: 'ins-ed-edge-del-glyph',
                transform: 'translate(' + round(mid.x) + ',' + round(mid.y) + ')'
            }));
        });
    }

    function renderAll() {
        if (!st || !st.nodes.catList) return;
        renderCatalog();
        renderBlocks();
        // FIX-17: the view transform must be ON the layers BEFORE any
        // world-space measurement. renderEdges inverts live screen rects
        // through st.pan/st.zoom (the FIX-06 contract), so on open — where a
        // restored viewport meets freshly created identity layers — measuring
        // first would route every edge against a phantom layout (the Owner's
        // "connections detach from the ports" reopen defect). Idempotent for
        // the in-session callers, which already carry the current transform.
        applyViewTransform();
        renderEdges();
        renderProperties();
    }

    // ─── properties panel (registry-driven; minimal in I-5A) ────────────────

    function fieldRow(label, hint, control, required) {
        const row = el('div', 'form-group ins-ed-field');
        const labelRow = el('div', 'field-label-row');
        const lab = el('label', null, label);
        if (required) {
            lab.setAttribute('data-required', '');
            lab.classList.add('is-required');
        }
        labelRow.appendChild(lab);
        if (hint) {
            const info = el('button', 'icon-btn ctx-info field-info');
            info.type = 'button';
            info.setAttribute('data-tooltip', hint);
            info.setAttribute('aria-label', hint);
            info.innerHTML = window.ICONS.info;
            labelRow.appendChild(info);
        }
        row.appendChild(labelRow);
        row.appendChild(control);
        return row;
    }

    function propReadonly(label, value) {
        const row = el('div', 'ins-ed-prop-row');
        row.appendChild(el('span', 'ins-ed-prop-label', label));
        row.appendChild(el('span', 'ins-ed-prop-value', value));
        return row;
    }

    function renderProperties() {
        const body = st.nodes.propBody;
        body.innerHTML = '';
        // The two right-panel modes are distinct (FIX-05): type preview shows
        // the registry metadata of the selected catalog type; instance
        // editing shows the properties of the selected canvas block/edge.
        if (st.selType && !st.sel) {
            if (st.nodes.propTitle) st.nodes.propTitle.textContent = tr('editor.props.type');
            renderTypePreview(body, st.selType);
            return;
        }
        // The panel title always mirrors the active mode: leaving the preview
        // (block add, canvas selection) restores the instance-editing title.
        st.selType = null;
        if (st.nodes.propTitle) st.nodes.propTitle.textContent = tr('editor.properties');
        if (!st.sel) {
            const empty = el('div', 'ins-ed-props-empty');
            empty.appendChild(el('p', null, tr('editor.props.empty')));
            empty.appendChild(el('p', 'hint-text', tr('editor.props.empty_hint')));
            body.appendChild(empty);
            return;
        }
        if (st.sel.kind === 'edge') { renderEdgeProperties(body); return; }
        const block = blockById(st.sel.id);
        if (!block) { st.sel = null; renderProperties(); return; }
        const bt = registryFor(block.type);
        // Selected-block header: the same category icon and color token as
        // the catalog and the canvas block (one identity per category), with
        // the technical id / type as secondary monospace metadata.
        const head = el('div', 'ins-ed-props-head');
        head.setAttribute('data-category', bt ? String(bt.category).toLowerCase() : '');
        const headIcon = el('span', 'ins-ed-props-icon');
        headIcon.innerHTML = bt ? categoryIconSvg(bt.category) : '';
        head.appendChild(headIcon);
        const headText = el('div', 'ins-ed-props-head-text');
        headText.appendChild(el('div', 'ins-ed-props-kind', bt ? tr(bt.display.name_key) : block.type));
        const sub = el('div', 'ins-ed-props-sub');
        sub.appendChild(el('span', 'ins-ed-props-id', block.id));
        sub.appendChild(el('span', 'ins-ed-props-type', block.type));
        headText.appendChild(sub);
        head.appendChild(headText);
        body.appendChild(head);

        const fields = bt && Array.isArray(bt.config_fields) ? bt.config_fields : [];
        if (fields.length === 0) {
            body.appendChild(el('p', 'hint-text', tr('editor.props.no_config')));
        } else {
            fields.forEach(function (f) {
                const row = configField(block, f, bt);
                if (row) body.appendChild(row);
            });
        }

        // FIX-23 (Owner 2026-12-10): the per-instance USER COMMENT lives in the
        // non-semantic layout metadata — it is never a block config field,
        // never inside the block parameters JSON and never an execution
        // parameter. The standard form components carry it; a whitespace-only
        // or empty value stores nothing (and shows no canvas icon).
        const commentGroup = el('div', 'form-group ins-ed-field ins-ed-comment-field');
        const commentLabelRow = el('div', 'field-label-row');
        const commentLabel = el('label', null, tr('editor.props.comment'));
        const commentInputId = 'ins-ed-comment-' + cssEsc(block.id);
        commentLabel.setAttribute('for', commentInputId);
        commentLabelRow.appendChild(commentLabel);
        commentGroup.appendChild(commentLabelRow);
        const commentArea = el('textarea');
        commentArea.id = commentInputId;
        commentArea.className = 'ins-ed-comment';
        commentArea.rows = 3;
        commentArea.value = st.comments[block.id] || '';
        commentArea.placeholder = tr('editor.props.comment.placeholder');
        commentArea.oninput = function () {
            const v = commentArea.value;
            if (v.trim()) st.comments[block.id] = v;
            else delete st.comments[block.id];
            markDirty();
            syncBlockCommentIcon(block.id);
        };
        commentGroup.appendChild(commentArea);
        body.appendChild(commentGroup);

        const outputs = bt && Array.isArray(bt.output_fields) ? bt.output_fields : [];
        if (outputs.length > 0) {
            const outBox = el('div', 'ins-ed-props-outputs');
            outBox.appendChild(el('div', 'ins-ed-props-outputs-title', tr('editor.props.outputs')));
            outputs.forEach(function (o) {
                outBox.appendChild(el('code', 'ins-ed-props-output', '{{blocks.' + block.id + '.output.' + o.name + '}}'));
            });
            body.appendChild(outBox);
        }

        // Destructive actions stay visually separated from editing (Owner
        // 2026-12-10): one danger zone at the bottom of the panel.
        const danger = el('div', 'ins-ed-props-danger');
        const del = el('button', 'btn btn-danger btn-sm ins-ed-prop-del btn-block', tr('editor.block.delete'));
        del.type = 'button';
        del.onclick = function () { removeBlock(block.id); };
        danger.appendChild(del);
        body.appendChild(danger);
    }

    // Type preview (FIX-05): the right panel in view mode. EVERY line is
    // rendered from the registry entry itself (display keys, config_fields,
    // output_fields, ports) — the preview never duplicates or invents
    // metadata, and selecting a type writes nothing (no Definition, no
    // layout, no revision, no dirty).
    function renderTypePreview(body, typeId) {
        const bt = registryFor(typeId);
        if (!bt) { st.selType = null; renderProperties(); return; }
        const head = el('div', 'ins-ed-props-head');
        head.setAttribute('data-category', String(bt.category).toLowerCase());
        const headIcon = el('span', 'ins-ed-props-icon');
        headIcon.innerHTML = categoryIconSvg(bt.category);
        head.appendChild(headIcon);
        const headText = el('div', 'ins-ed-props-head-text');
        headText.appendChild(el('div', 'ins-ed-props-kind', tr(bt.display.name_key)));
        const sub = el('div', 'ins-ed-props-sub');
        sub.appendChild(el('span', 'ins-ed-props-type', bt.type_id));
        sub.appendChild(el('span', 'ins-ed-props-id', categoryLabel(bt.category)));
        headText.appendChild(sub);
        head.appendChild(headText);
        body.appendChild(head);

        const desc = tr(bt.display.description_key);
        if (desc) body.appendChild(el('p', 'ins-ed-props-desc', desc));

        // The explicit alternative to drag & drop: one standard primary
        // button adding the type at the viewport centre.
        const addBtn = el('button', 'btn btn-primary btn-block ins-ed-type-add', tr('editor.add_block'));
        addBtn.type = 'button';
        addBtn.onclick = function () { addBlock(typeId, null); };
        body.appendChild(addBtn);

        const fields = Array.isArray(bt.config_fields) ? bt.config_fields : [];
        const groups = Array.isArray(bt.config_exactly_one_of) ? bt.config_exactly_one_of : [];
        body.appendChild(el('div', 'ins-ed-props-outputs-title', tr('editor.props.params')));
        if (fields.length === 0) {
            body.appendChild(el('p', 'hint-text', tr('editor.props.no_config')));
        } else {
            const list = el('div', 'ins-ed-props-rows ins-ed-props-params');
            fields.forEach(function (f) {
                const group = groups.find(function (g) { return g.indexOf(f.name) !== -1; });
                const label = group ? group.join(' / ') : f.name;
                const row = el('div', 'ins-ed-prop-row');
                const name = el('span', 'ins-ed-prop-label', label);
                if (group || f.required) {
                    name.setAttribute('data-required', '');
                    name.classList.add('is-required');
                }
                if (f.description_key) {
                    const d = tr(f.description_key);
                    if (d) name.setAttribute('data-tooltip', d);
                }
                row.appendChild(name);
                const allowed = Array.isArray(f.allowed_values) && f.allowed_values.length > 0
                    ? f.allowed_values.join(', ') : (f.type || '');
                row.appendChild(el('span', 'ins-ed-prop-value', allowed));
                list.appendChild(row);
            });
            body.appendChild(list);
        }

        const outputs = Array.isArray(bt.output_fields) ? bt.output_fields : [];
        if (outputs.length > 0) {
            body.appendChild(el('div', 'ins-ed-props-outputs-title', tr('editor.props.outputs')));
            const outBox = el('div', 'ins-ed-props-outputs');
            outputs.forEach(function (o) {
                outBox.appendChild(el('code', 'ins-ed-props-output', o.name));
            });
            body.appendChild(outBox);
        }

        const ports = Array.isArray(bt.ports) ? bt.ports : [];
        if (ports.length > 0) {
            body.appendChild(el('div', 'ins-ed-props-outputs-title', tr('editor.props.ports')));
            const portBox = el('div', 'ins-ed-props-rows');
            ports.forEach(function (p, i) {
                const row = el('div', 'ins-ed-prop-row');
                row.appendChild(el('span', 'ins-ed-prop-label', portLabel(typeId, i)));
                row.appendChild(el('span', 'ins-ed-prop-value', p));
                portBox.appendChild(row);
            });
            body.appendChild(portBox);
        }
    }

    function renderEdgeProperties(body) {
        const e = st.edges.find(function (x) { return edgeKey(x) === st.sel.key; });
        if (!e) { st.sel = null; renderProperties(); return; }
        // The connection header carries the same branch color language as the
        // canvas edge (true green / false red / neutral), so the panel and
        // the canvas never disagree about the connection's identity.
        const head = el('div', 'ins-ed-props-head ins-ed-props-head-edge');
        const headIcon = el('span', 'ins-ed-props-icon');
        headIcon.innerHTML = window.ICONS.ed_link;
        head.appendChild(headIcon);
        const headText = el('div', 'ins-ed-props-head-text');
        headText.appendChild(el('div', 'ins-ed-props-kind', tr('editor.props.edge')));
        head.appendChild(headText);
        head.classList.add(e.from_port === 'true' ? 'is-true' : (e.from_port === 'false' ? 'is-false' : 'is-neutral'));
        body.appendChild(head);
        const rows = el('div', 'ins-ed-props-rows');
        rows.appendChild(propReadonly(tr('editor.props.from'), e.from));
        if (e.from_port) {
            const src = blockById(e.from);
            const ports = src ? declaredPorts(src.type) : [];
            const portIdx = src ? ports.indexOf(e.from_port) : -1;
            const portLabelled = src && portIdx >= 0 ? portLabel(src.type, portIdx) : e.from_port;
            rows.appendChild(propReadonly(tr('editor.props.port'), portLabelled));
        }
        rows.appendChild(propReadonly(tr('editor.props.to'), e.to));
        body.appendChild(rows);
        // FIX-24 (Owner 2026-12-10): the color of THIS connection is a compact
        // palette of swatches plus an explicit reset. The selection is a purely
        // visual override of one connection; the semantic branch colors and the
        // «Да»/«Нет» labels stay the default and are never removed. The line
        // and its arrow head always share ONE color (the shared marker ids).
        const colorGroup = el('div', 'form-group ins-ed-field ins-ed-edge-color');
        const colorLabelRow = el('div', 'field-label-row');
        colorLabelRow.appendChild(el('label', null, tr('editor.edge.color')));
        colorGroup.appendChild(colorLabelRow);
        const swatches = el('div', 'ins-ed-edge-color-swatches');
        const current = st.edgeColors[st.sel.key] || '';
        const makeSwatch = function (color) {
            const key2 = color ? 'editor.edge.color.' + color : 'editor.edge.color.standard';
            const label = tr(key2);
            const b = el('button', 'icon-btn ins-ed-edge-color-swatch c-' + (color || 'standard'));
            b.type = 'button';
            if (current === color) b.classList.add('is-current');
            b.setAttribute('data-tooltip', label);
            b.setAttribute('aria-label', label + (current === color ? ' — ' + tr('editor.edge.color.current') : ''));
            b.onclick = function () {
                if (color) st.edgeColors[st.sel.key] = color;
                else delete st.edgeColors[st.sel.key];
                markDirty();
                renderEdges();
                renderProperties();
            };
            return b;
        };
        swatches.appendChild(makeSwatch(''));
        EDGE_PALETTE.forEach(function (c) { swatches.appendChild(makeSwatch(c)); });
        colorGroup.appendChild(swatches);
        const resetColor = el('button', 'btn btn-ghost btn-sm ins-ed-edge-color-reset', tr('editor.edge.color.reset'));
        resetColor.type = 'button';
        resetColor.onclick = function () {
            delete st.edgeColors[st.sel.key];
            markDirty();
            renderEdges();
            renderProperties();
        };
        colorGroup.appendChild(resetColor);
        body.appendChild(colorGroup);
        const danger = el('div', 'ins-ed-props-danger');
        const del = el('button', 'btn btn-danger btn-sm ins-ed-prop-del btn-block', tr('editor.edge.delete'));
        del.type = 'button';
        del.onclick = function () { removeEdge(st.sel.key); };
        danger.appendChild(del);
        body.appendChild(danger);
    }

    function configValue(block, name) {
        const cfg = block.config;
        if (!cfg || typeof cfg !== 'object') return undefined;
        return cfg[name];
    }

    function hasConfigValue(block, name) {
        const cfg = block.config;
        return !!cfg && typeof cfg === 'object' && Object.prototype.hasOwnProperty.call(cfg, name);
    }

    function setConfigValue(block, name, value) {
        if (value === null || value === undefined) {
            if (block.config && typeof block.config === 'object') {
                delete block.config[name];
                if (Object.keys(block.config).length === 0) block.config = undefined;
            }
        } else {
            if (!block.config || typeof block.config !== 'object') block.config = {};
            block.config[name] = value;
        }
    }

    function configField(block, f, bt) {
        const groups = Array.isArray(bt.config_exactly_one_of) ? bt.config_exactly_one_of : [];
        const group = groups.find(function (g) { return g.indexOf(f.name) !== -1; });
        if (group) return exactlyOneGroup(block, f, bt, group);
        return configEditor(block, f);
    }

    // An exactly-one-of group renders as one radio choice so the block can
    // never carry both members (the server rejects that combination).
    function exactlyOneGroup(block, f, bt, group) {
        const row = el('div', 'form-group ins-ed-field');
        const labelRow = el('div', 'field-label-row');
        const lab = el('label', null, group.join(' / '));
        lab.setAttribute('data-required', '');
        lab.classList.add('is-required');
        labelRow.appendChild(lab);
        const info = el('button', 'icon-btn ctx-info field-info');
        info.type = 'button';
        info.setAttribute('data-tooltip', tr('editor.props.exactly_one_hint'));
        info.setAttribute('aria-label', tr('editor.props.exactly_one_hint'));
        info.innerHTML = window.ICONS.info;
        labelRow.appendChild(info);
        row.appendChild(labelRow);

        const active = group.find(function (m) { return hasConfigValue(block, m); });
        const radios = el('div', 'radio-group ins-ed-radio-group');
        group.forEach(function (member) {
            const opt = el('label', 'radio-option');
            const input = el('input');
            input.type = 'radio';
            input.name = 'ins-ed-group-' + block.id;
            input.checked = active === member;
            input.onchange = function () {
                if (!block.config || typeof block.config !== 'object') block.config = {};
                group.forEach(function (m) { delete block.config[m]; });
                block.config[member] = '';
                markDirty();
                renderProperties();
            };
            opt.appendChild(input);
            opt.appendChild(el('span', null, member));
            radios.appendChild(opt);
        });
        row.appendChild(radios);
        if (active) {
            const memberField = bt.config_fields.find(function (cf) { return cf.name === active; });
            const editor = configEditor(block, memberField);
            if (editor) row.appendChild(editor);
        }
        return row;
    }

    function configEditor(block, f) {
        if (!f) return null;
        const value = configValue(block, f.name);
        let control;
        // Set for a text control that carries a registry `pattern`; the inline
        // error element is created below and the input handler closes over it.
        let patternInput = null;
        let patternErr = null;
        // ARB-09 (MMRR-06 Cycle F): the inline error element of a `json` field
        // — created in the json branch, appended to the row below.
        let jsonErr = null;
        if (Array.isArray(f.allowed_values) && f.allowed_values.length > 0) {
            const sel = el('select');
            f.allowed_values.forEach(function (v) {
                const opt = el('option', null, v);
                opt.value = v;
                sel.appendChild(opt);
            });
            sel.value = value === undefined || value === null ? f.allowed_values[0] : String(value);
            sel.onchange = function () { setConfigValue(block, f.name, sel.value); markDirty(); };
            control = sel;
        } else if (f.type === 'json') {
            const ta = el('textarea');
            ta.rows = 4;
            ta.spellcheck = false;
            // ARB-09 (MMRR-06 Cycle F, Owner 2026-12-19): the RAW text is part
            // of the draft — an unparseable input survives a re-render instead
            // of silently reverting the field to the stored value. It is
            // reported inline (the shared UX-03.1 contract: the message beside
            // the field is the only report), it blocks both save variants until
            // fixed, and the model NEVER receives an invalid value.
            const draftKey = block.id + '|' + f.name;
            ta.value = st.jsonDraft[draftKey] !== undefined ? st.jsonDraft[draftKey] : jsonText(value);
            jsonErr = el('div', 'error-msg ins-ed-field-error');
            jsonErr.style.display = 'none';
            const syncJson = function () {
                const parsed = parseJsonText(ta.value);
                if (parsed.error) {
                    ta.classList.add('is-invalid');
                    ta.setAttribute('aria-invalid', 'true');
                    jsonErr.textContent = parsed.error;
                    jsonErr.style.display = '';
                    return false;
                }
                ta.classList.remove('is-invalid');
                ta.removeAttribute('aria-invalid');
                jsonErr.textContent = '';
                jsonErr.style.display = 'none';
                setConfigValue(block, f.name, parsed.value);
                return true;
            };
            ta.oninput = function () {
                st.jsonDraft[draftKey] = ta.value;
                syncJson();
                // ARB-09: the draft now contains the typed text — valid or not,
                // it is part of the unsaved state.
                markDirty();
            };
            control = ta;
            // The initial state is synced ONLY for a restored draft — an
            // untouched field keeps its stored value unflagged: the server
            // stays the only validator of what a stored value accepts (a bare
            // template reference is a legal literal string in the registry
            // contract for `json`).
            if (st.jsonDraft[draftKey] !== undefined) syncJson();
        } else if (f.type === 'number') {
            const inp = el('input');
            inp.type = 'number';
            inp.value = value === undefined || value === null ? '' : String(value);
            inp.oninput = function () {
                const n = inp.value === '' ? null : Number(inp.value);
                setConfigValue(block, f.name, n === null || isNaN(n) ? null : n);
                markDirty();
            };
            control = inp;
        } else if (f.type === 'boolean') {
            const lab = el('label', 'filter-switch');
            const sw = el('span', 'toggle-switch');
            const inp = el('input');
            inp.type = 'checkbox';
            inp.checked = value === true;
            inp.onchange = function () { setConfigValue(block, f.name, inp.checked); markDirty(); };
            sw.appendChild(inp);
            sw.appendChild(el('span', 'toggle-slider'));
            lab.appendChild(sw);
            lab.appendChild(el('span', null, f.name));
            control = lab;
        } else {
            const inp = el('input');
            inp.type = 'text';
            inp.autocomplete = 'off';
            inp.spellcheck = false;
            inp.value = value === undefined || value === null ? '' : String(value);
            if (f.pattern) inp.setAttribute('pattern', f.pattern);
            inp.oninput = function () {
                setConfigValue(block, f.name, inp.value);
                markDirty();
                if (f.pattern) syncPatternField(inp, f, patternErr);
            };
            control = inp;
            patternInput = inp;
        }
        // Owner UX-03.1 (2026-12-14): every REFERENCE explanation of ONE field
        // lives in that field's SINGLE I-5A info hint — the ⓘ beside the label,
        // the shared tooltip mechanism — combined into one text: the registry
        // description, the name rule and the binding restriction. No standing
        // reference text sits under the control any more, and the icon appears
        // only when at least one part exists.
        const hintParts = [];
        if (f.description_key) {
            const d = tr(f.description_key);
            if (d && d !== f.description_key) hintParts.push(d);
        }
        if (f.pattern) hintParts.push(tr('editor.props.name_pattern_hint'));
        if (f.binding_allowed === false) hintParts.push(tr('editor.props.no_binding'));
        const row = fieldRow(f.name, hintParts.length > 0 ? hintParts.join(' ') : undefined,
            control, !!f.required);
        // Owner UX-03 (2026-12-14): a registry field that carries a `pattern`
        // is validated locally against EXACTLY that pattern — the same rule the
        // server enforces — so an invalid value is flagged before the save is
        // ever sent instead of coming back as a technical server error. The
        // editor invents no restriction of its own and the alphabet is unchanged.
        // Only the SHORT localized message stays under the control; the detailed
        // rules are the ⓘ hint above.
        if (f.pattern && patternInput) {
            patternErr = el('div', 'error-msg ins-ed-field-error');
            patternErr.style.display = 'none';
            row.appendChild(patternErr);
            syncPatternField(patternInput, f, patternErr);
        }
        // ARB-09 (MMRR-06 Cycle F): the json field's inline error rides the SAME
        // shared element contract as the pattern field's.
        if (jsonErr) {
            row.appendChild(jsonErr);
        }
        return row;
    }

    // Local mirror of a registry `pattern`.
    function patternOk(pattern, value) {
        return new RegExp(pattern).test(value);
    }

    // Owner UX-03.1: the local report of ONE offending field. A required field
    // left empty is rejected with the required-field message (the server refuses
    // it too); a typed value that breaks the registry pattern gets the short
    // pattern message. The detailed rules are never repeated here — they live in
    // the field's single ⓘ hint.
    function patternErrorKey(f, value) {
        if (f.required && value === '') return 'editor.err.name_required';
        if (value !== '' && !patternOk(f.pattern, value)) return 'editor.err.name_pattern';
        return null;
    }

    function syncPatternField(inp, f, errEl) {
        const v = inp.value === undefined || inp.value === null ? '' : String(inp.value);
        const key = patternErrorKey(f, v);
        if (key) {
            inp.classList.add('is-invalid');
            inp.setAttribute('aria-invalid', 'true');
            if (errEl) { errEl.textContent = tr(key); errEl.style.display = ''; }
        } else {
            inp.classList.remove('is-invalid');
            inp.removeAttribute('aria-invalid');
            if (errEl) { errEl.textContent = ''; errEl.style.display = 'none'; }
        }
        return key !== null;
    }

    // Every block config value the local check rejects. Drives the save guard:
    // the Definition is never sent while one of them is wrong.
    function invalidPatternFields() {
        const bad = [];
        if (!st) return bad;
        st.blocks.forEach(function (b) {
            const bt = registryFor(b.type);
            if (!bt || !Array.isArray(bt.config_fields)) return;
            bt.config_fields.forEach(function (f) {
                if (!f.pattern) return;
                const v = configValue(b, f.name);
                const s = v === undefined || v === null ? '' : String(v);
                const key = patternErrorKey(f, s);
                if (key) bad.push({ blockId: b.id, field: f.name, key: key });
            });
        });
        return bad;
    }

    // ARB-09 (MMRR-06 Cycle F, Owner 2026-12-19): every RAW JSON-field draft the
    // user typed THIS session that does not parse. An untouched field keeps its
    // stored value unflagged — the server stays the only validator of what a
    // stored value accepts (the registry contract for `json` allows a bare
    // template reference as a literal string) — so the guard blocks the draft
    // the user is actually editing, never the stored state.
    function invalidJsonFields() {
        const bad = [];
        if (!st) return bad;
        st.blocks.forEach(function (b) {
            const bt = registryFor(b.type);
            if (!bt || !Array.isArray(bt.config_fields)) return;
            bt.config_fields.forEach(function (f) {
                if (f.type !== 'json') return;
                const key = b.id + '|' + f.name;
                const draft = st.jsonDraft[key];
                if (draft === undefined) return;
                const parsed = parseJsonText(draft);
                if (parsed.error) bad.push({ blockId: b.id, field: f.name, key: key });
            });
        });
        return bad;
    }

    // Owner UX-03.1: a blocked save points the user straight at the offending
    // field — the block is selected, the properties panel is opened when it was
    // collapsed, and the field takes focus. There is NO error toast: the inline
    // message beside the field is the single report, and a second one would say
    // the same thing twice.
    // ARB-09 (MMRR-06 Cycle F): the offending field is a pattern INPUT or a
    // json TEXTAREA — the shared reveal covers both.
    function revealInvalidField(bad) {
        st.sel = { kind: 'block', id: bad.blockId };
        const aside = document.querySelector('.ins-ed-props');
        const toggle = aside ? aside.querySelector('.panel-collapse-btn[data-panel="props"]') : null;
        if (aside && toggle && aside.classList.contains('is-collapsed')) {
            try { localStorage.setItem(PANEL_COLLAPSE_KEYS.props, '0'); } catch (e) { /* storage unavailable */ }
            aside.classList.remove('is-collapsed');
            applyPanelToggle('props', toggle, false);
        }
        renderAll();
        const field = document.querySelector('.ins-ed-props-body input[aria-invalid="true"], .ins-ed-props-body textarea[aria-invalid="true"]');
        if (field) field.focus();
    }

    function jsonText(v) {
        if (v === undefined) return '';
        if (typeof v === 'string') return v;
        try { return JSON.stringify(v, null, 2); } catch (err) { return ''; }
    }

    // A `json` config value is stored as JSON, or as a literal string when the
    // user types a bare reference / plain text. The registry contract for a
    // `json` field is a JSON VALUE — a bare template reference like
    // {{blocks.x.output.y}} is not valid JSON and stays flagged invalid; the
    // server remains the only validator of what a type accepts.
    function parseJsonText(text) {
        const trimmed = (text || '').trim();
        if (trimmed === '') return { value: '' };
        try { return { value: JSON.parse(trimmed) }; } catch (err) { return { error: tr('editor.err.bad_json') }; }
    }

    // ─── view: zoom / pan ───────────────────────────────────────────────────

    function zoomAt(nextZoom, clientX, clientY) {
        const z = clamp(nextZoom, MIN_ZOOM, MAX_ZOOM);
        if (Math.abs(z - st.zoom) < 1e-6) return;
        const r = st.nodes.canvas.getBoundingClientRect();
        const px = clientX === undefined ? r.width / 2 : clientX - r.left;
        const py = clientY === undefined ? r.height / 2 : clientY - r.top;
        const anchor = { x: (px - st.pan.x) / st.zoom, y: (py - st.pan.y) / st.zoom };
        st.zoom = z;
        st.pan.x = px - anchor.x * z;
        st.pan.y = py - anchor.y * z;
        applyViewTransform();
        // Cycle H (Owner 2026-12-20, decision 7): zoom/pan is auto-saved VIEW state,
        // not a schema change — it never marks the editor dirty, so a camera-only edit
        // raises no unsaved-changes dialog (the close-path write persists the camera).
    }

    function zoomBy(factor) { zoomAt(st.zoom * factor); }

    function resetView() {
        st.zoom = 1;
        st.pan = { x: 0, y: 0 };
        applyViewTransform();
        // Cycle H (decision 7): reset-view is camera state, auto-saved — never marks dirty.
    }

    function onWheel(e) {
        e.preventDefault();
        const factor = e.deltaY > 0 ? 1 / 1.1 : 1.1;
        zoomAt(st.zoom * factor, e.clientX, e.clientY);
    }

    // ─── pointer interaction ────────────────────────────────────────────────

    function onPointerDown(e) {
        if (!st) return;
        if (e.pointerType === 'touch') return;   // touch is served by the touch handlers
        const target = e.target;
        const closest = target.closest ? target : null;
        if (!closest) return;
        const port = target.closest('.ins-ed-port-out');
        const node = target.closest('.ins-ed-block');
        const edgeDel = target.closest('[data-edge-del]');
        const edgeHit = target.closest('[data-edge-key]');

        // UI elements never move a block: the delete control and the ports are
        // handled here and stop before the block-drag path.
        if (edgeDel) {
            e.preventDefault();
            e.stopPropagation();
            removeEdge(edgeDel.getAttribute('data-edge-del'));
            return;
        }
        // The in-block delete control is a real button: letting the pointer
        // event pass through untouched keeps its native click alive. Dragging
        // or connecting never starts from it.
        const blockDel = target.closest('.ins-ed-block-del');
        if (blockDel) {
            e.stopPropagation();
            return;
        }
        if (port && node) {
            e.preventDefault();
            e.stopPropagation();
            st.selType = null;
            const blockId = node.getAttribute('data-block-id');
            const portIdx = Number(port.getAttribute('data-port'));
            st.connect = {
                from: blockId,
                port: portIdx,
                fromPoint: anchorFor(blockId, portIdx),
                toPoint: toCanvas(e.clientX, e.clientY),
                hover: null
            };
            st.nodes.canvas.setPointerCapture(e.pointerId);
            drawLiveConnect();
            return;
        }
        if (node) {
            e.preventDefault();
            e.stopPropagation();
            // Selecting a canvas block returns the right panel to INSTANCE
            // editing: the type-preview mode ends (FIX-05).
            st.selType = null;
            const blockId = node.getAttribute('data-block-id');
            st.sel = { kind: 'block', id: blockId };
            syncSelection();
            const p = posOf(blockId);
            const c = toCanvas(e.clientX, e.clientY);
            st.drag = {
                id: blockId,
                pointerId: e.pointerId,
                offsetX: c.x - p.x,
                offsetY: c.y - p.y,
                startX: e.clientX,
                startY: e.clientY,
                moved: false
            };
            st.nodes.canvas.setPointerCapture(e.pointerId);
            const el2 = st.blockNodes.get(blockId);
            if (el2) el2.classList.add('is-dragging');
            return;
        }
        if (edgeHit) {
            e.preventDefault();
            st.selType = null;
            st.sel = { kind: 'edge', key: edgeHit.getAttribute('data-edge-key') };
            syncSelection();
            return;
        }
        // Canvas background: pan the view (and clear the selection).
        e.preventDefault();
        st.sel = null;
        st.selType = null;
        syncSelection();
        st.drag = {
            id: null,
            pointerId: e.pointerId,
            panStartX: st.pan.x,
            panStartY: st.pan.y,
            startX: e.clientX,
            startY: e.clientY,
            moved: false
        };
        st.nodes.canvas.setPointerCapture(e.pointerId);
        st.nodes.canvas.classList.add('is-panning');
    }

    function onPointerMove(e) {
        if (!st) return;
        if (st.connect) {
            st.connect.toPoint = toCanvas(e.clientX, e.clientY);
            st.connect.hover = hitBlockAt(e.clientX, e.clientY);
            drawLiveConnect();
            return;
        }
        const d = st.drag;
        if (!d || d.pointerId !== e.pointerId) return;
        const dx = e.clientX - d.startX;
        const dy = e.clientY - d.startY;
        if (!d.moved && Math.abs(dx) < DRAG_THRESHOLD && Math.abs(dy) < DRAG_THRESHOLD) return;
        d.moved = true;
        if (d.id) {
            const c = toCanvas(e.clientX, e.clientY);
            setPos(d.id, snap(c.x - d.offsetX), snap(c.y - d.offsetY));
            const node = st.blockNodes.get(d.id);
            const p = posOf(d.id);
            if (node) { node.style.left = p.x + 'px'; node.style.top = p.y + 'px'; }
            renderEdges();
            markDirty();
        } else {
            st.pan.x = d.panStartX + dx;
            st.pan.y = d.panStartY + dy;
            applyViewTransform();
            // Cycle H (decision 7): background-drag panning is camera state, auto-saved
            // on close — it never marks the editor dirty (the block-drag branch above is
            // a schema change and still marks dirty).
        }
    }

    function onPointerUp(e) {
        if (!st) return;
        if (st.connect) {
            const hover = hitBlockAt(e.clientX, e.clientY);
            const from = st.connect.from;
            const portIdx = st.connect.port;
            st.connect = null;
            st.nodes.liveLayer.innerHTML = '';
            if (hover && hover !== from) {
                const ports = declaredPorts((blockById(from) || {}).type);
                // from_port is written only for a multi-port (condition)
                // source, and always as the canonical port NAME (true/false):
                // the Definition contract rejects any other form (invalid_port).
                addEdge(from, ports.length > 1 ? ports[portIdx] : '', hover);
            }
            return;
        }
        const d = st.drag;
        if (!d) return;
        if (d.pointerId !== e.pointerId) return;
        try { st.nodes.canvas.releasePointerCapture(e.pointerId); } catch (err) { /* already released */ }
        st.nodes.canvas.classList.remove('is-panning');
        const dragging = st.nodes.world.querySelector('.is-dragging');
        if (dragging) dragging.classList.remove('is-dragging');
        st.drag = null;
    }

    function syncSelection() {
        st.blockNodes.forEach(function (node, id) {
            node.classList.toggle('is-selected', !!(st.sel && st.sel.kind === 'block' && st.sel.id === id));
        });
        syncCatPreview();
        renderEdges();
        renderProperties();
    }

    function hitBlockAt(clientX, clientY) {
        let found = null;
        st.blockNodes.forEach(function (node, id) {
            if (found) return;
            const r = node.getBoundingClientRect();
            if (clientX >= r.left - 8 && clientX <= r.right + 8 && clientY >= r.top - 6 && clientY <= r.bottom + 6) found = id;
        });
        return found;
    }

    function drawLiveConnect() {
        const layer = st.nodes.liveLayer;
        layer.innerHTML = '';
        const c = st.connect;
        if (!c) return;
        const hoverBlock = (c.hover && c.hover !== c.from) ? blockById(c.hover) : null;
        const b = hoverBlock ? targetAnchor(c.hover) : c.toPoint;
        // The live preview uses the SAME bounded candidate router as the
        // committed edge, with the real block rects, so a backward drag
        // previews exactly the route the drop will produce.
        const rectA = blockRectWorld(c.from);
        const rectB = hoverBlock ? blockRectWorld(c.hover) : null;
        const rects = [rectA];
        if (rectB) rects.push(rectB);
        st.blocks.forEach(function (o) {
            if (o.id !== c.from && (!hoverBlock || o.id !== c.hover)) rects.push(blockRectWorld(o.id));
        });
        layer.appendChild(svgEl('path', {
            d: routeEdge({ a: c.fromPoint, b: b, rectA: rectA, rectB: rectB, rects: rects }),
            class: 'ins-ed-edge-line is-live'
        }));
        layer.appendChild(svgEl('circle', { cx: c.toPoint.x, cy: c.toPoint.y, r: 5, class: 'ins-ed-live-dot' }));
    }

    // ─── touch: two-finger pinch zoom (single-finger pans the canvas) ───────

    function touchPoints(e) {
        const out = [];
        for (let i = 0; i < e.touches.length; i++) {
            out.push({ x: e.touches[i].clientX, y: e.touches[i].clientY });
        }
        return out;
    }

    function onTouchStart(e) {
        if (!st) return;
        if (e.touches.length !== 2) {
            // FIX-09 touch affordance: a single-finger tap on a block SELECTS
            // it (no drag, no pan) so the header X becomes reachable — the
            // touch route to the delete contract. Taps on the ports or on the
            // X itself keep their own meanings.
            if (e.touches.length === 1) {
                const t = document.elementFromPoint(e.touches[0].clientX, e.touches[0].clientY);
                const hit = t && t.closest ? t : null;
                const node = hit ? hit.closest('.ins-ed-block') : null;
                if (node && !hit.closest('.ins-ed-port-out') && !hit.closest('.ins-ed-block-del')) {
                    st.selType = null;
                    st.sel = { kind: 'block', id: node.getAttribute('data-block-id') };
                    syncSelection();
                }
            }
            return;
        }
        e.preventDefault();
        const pts = touchPoints(e);
        st.touch = {
            dist: Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y),
            zoom: st.zoom,
            mid: { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 },
            pan: { x: st.pan.x, y: st.pan.y }
        };
        st.drag = null;
    }

    function onTouchMove(e) {
        if (!st || !st.touch || e.touches.length !== 2) return;
        e.preventDefault();
        const pts = touchPoints(e);
        const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        if (st.touch.dist <= 0) return;
        const next = clamp(st.touch.zoom * (dist / st.touch.dist), MIN_ZOOM, MAX_ZOOM);
        const r = st.nodes.canvas.getBoundingClientRect();
        const mid = { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 };
        const anchor = {
            x: (st.touch.mid.x - r.left - st.touch.pan.x) / st.touch.zoom,
            y: (st.touch.mid.y - r.top - st.touch.pan.y) / st.touch.zoom
        };
        st.zoom = next;
        st.pan.x = (mid.x - r.left) - anchor.x * next;
        st.pan.y = (mid.y - r.top) - anchor.y * next;
        applyViewTransform();
        // Cycle H (decision 7): pinch-zoom is camera state, auto-saved — never marks dirty.
    }

    function onTouchEnd(e) {
        if (!st) return;
        if (!e.touches || e.touches.length < 2) st.touch = null;
    }

    // ─── keyboard ───────────────────────────────────────────────────────────

    function onKeyDown(e) {
        if (!st) return;
        const tag = (e.target && e.target.tagName) || '';
        const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' ||
            !!(e.target && e.target.isContentEditable);
        if (e.key === 'Escape') {
            // FIX-22 (I-5A round 5): an open information hint swallows the
            // FIRST Escape and is the only thing it closes — the editor, the
            // selection and the user's context stay untouched; every later
            // Escape press follows the editor contract below.
            if (window.tooltipHintVisible && window.tooltipHintVisible()) {
                window.tooltipHintHide();
                e.preventDefault();
                e.stopPropagation();
                return;
            }
            if (st.connect) {
                st.connect = null;
                st.nodes.liveLayer.innerHTML = '';
                return;
            }
            // Escape cancels an in-flight catalog drag (FIX-04) before any
            // other dismissal: the ghost disappears, nothing is created. The
            // pointer capture retargets the gesture's trailing pointerup (and
            // the click it produces) to the catalog item — the cancel
            // suppresses that click so a cancelled drag never becomes an
            // unintended type selection.
            if (st.dragCat) {
                if (st.dragCat.ghost) st.suppressCatClick = { pointerId: st.dragCat.pointerId };
                endCatDrag(true);
                return;
            }
            if (st.selType) { st.selType = null; syncSelection(); return; }
            if (st.sel) { st.sel = null; syncSelection(); return; }
            if (!typing) { e.preventDefault(); requestClose(false); }
            return;
        }
        if (typing) return;
        if (e.key === 'Delete' || e.key === 'Backspace') {
            if (!st.sel) return;
            e.preventDefault();
            if (st.sel.kind === 'block') removeBlock(st.sel.id);
            else removeEdge(st.sel.key);
            return;
        }
        if (e.key === '+' || e.key === '=') { e.preventDefault(); zoomBy(ZOOM_STEP); return; }
        if (e.key === '-' || e.key === '_') { e.preventDefault(); zoomBy(1 / ZOOM_STEP); return; }
        if (e.key === '0') { e.preventDefault(); resetView(); }
    }

    function bindKeys() {
        if (keyBound) return;
        keyBound = true;
        document.addEventListener('keydown', onKeyDown, true);
    }

    function unbindKeys() {
        if (!keyBound) return;
        keyBound = false;
        document.removeEventListener('keydown', onKeyDown, true);
    }

    // ─── public surface ─────────────────────────────────────────────────────

    window.openInstructionEditor = function (id) { return openEditor(id); };
    window.closeInstructionEditor = function () { return requestClose(false); };
    window.isInstructionEditorOpen = function () { return !!st; };
    window.__insEditorAskDiscard = askDiscard;
    // Acceptance-probe hook: sets an EXACT zoom/pan (the UI controls only
    // offer discrete steps). Test instrumentation, not a product feature.
    window.__insEditorSetView = function (zoom, panX, panY) {
        if (!st) return false;
        st.zoom = clamp(Number(zoom) || 1, MIN_ZOOM, MAX_ZOOM);
        st.pan = { x: Number(panX) || 0, y: Number(panY) || 0 };
        applyViewTransform();
        return true;
    };
    // Acceptance-probe hook: place a block at EXACT world coordinates and
    // re-render (the routing audit needs deterministic placements). Test
    // instrumentation, not a product feature; it does not mark dirty.
    window.__insEditorSetPos = function (id, x, y) {
        if (!st) return false;
        const nx = Number(x);
        const ny = Number(y);
        if (!Number.isFinite(nx) || !Number.isFinite(ny)) return false;
        setPos(id, nx, ny);
        renderBlocks();
        renderEdges();
        return true;
    };
    window.__insEditorDbg = function () {
        return st ? {
            connect: st.connect, drag: st.drag ? { id: st.drag.id } : null,
            dragCat: !!st.dragCat, sel: st.sel, selType: st.selType,
            hasCanvasNodes: !!(st.nodes && st.nodes.canvas),
            canvasIsHost: !!(st.nodes && st.nodes.canvas && st.nodes.canvas.isConnected)
        } : null;
    };

    window.__insEditorTryConnect = function (from, portIdx, toX, toY) {
        if (!st) return false;
        st.connect = { from: from, port: portIdx, fromPoint: anchorFor(from, portIdx), toPoint: { x: toX, y: toY }, hover: null };
        drawLiveConnect();
        return true;
    };

    window.__insEditorInit = function (deps) {
        api = deps.api;
        tr = deps.t;
        toast = deps.showToast;
        friendly = deps.friendlyError;
        host = document.getElementById(HOST_ID);
        // The discard modal is static markup; its three actions are wired once.
        const discardModal = document.getElementById('ins-editor-discard-modal');
        if (discardModal) {
            const closeX = document.getElementById('ins-editor-discard-x');
            if (closeX) closeX.onclick = function () { askDiscard(); };
        }
    };

    // A language switch re-renders the open editor in place (selection,
    // coordinates and unsaved state survive; the DOM is rebuilt).
    window.__insEditorRelocalize = function () {
        if (!st || !st.nodes.catList) return;
        renderShell();
        renderAll();
    };

    // FIX-F5 (Owner 2026-12-12): app.js calls this hook during init(), BEFORE
    // the shell's first visible frame (FIX-UI-RESTORE-FLICKER), with the
    // restored view's identity. A stored id outside the instructions section
    // is stale and is cleared; a failed open (deleted/unavailable instruction)
    // also clears it, so the next reload falls back to the plain list instead
    // of retrying forever. The restore is read-only: no revision bump, no
    // auto-save of an unsaved draft (the reload discards it, as the browser
    // contract requires) and never an instruction run. Returns whether the
    // editor actually opened.
    window.__insEditorRestore = async function (isInstructionsView) {
        let id = null;
        try { id = localStorage.getItem(EDITOR_INSTRUCTION_KEY); } catch (e) { return false; }
        if (!id) return false;
        if (!isInstructionsView) {
            try { localStorage.removeItem(EDITOR_INSTRUCTION_KEY); } catch (e) { /* storage unavailable */ }
            return false;
        }
        await window.openInstructionEditor(id);
        if (!st) {
            try { localStorage.removeItem(EDITOR_INSTRUCTION_KEY); } catch (e) { /* storage unavailable */ }
            return false;
        }
        return true;
    };

    // FIX-UI-RESTORE-FLICKER (Owner 2026-12-12): the read-only peek app.js
    // needs BEFORE the shell's first visible frame — whether an editor restore
    // is pending at all — without opening anything. The key stays private here.
    window.__insEditorRestoreTarget = function () {
        try { return localStorage.getItem(EDITOR_INSTRUCTION_KEY) || null; } catch (e) { return null; }
    };
})();
