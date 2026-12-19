(function () {
'use strict';

let csrfToken = '';
let currentView = 'models';
let logEs = null;
let logPaused = false;
let refreshTimer = null;
let lastLogSeq = 0;
let currentLogInstance = '';

// Client-side display window for the live log view: at most this many
// rendered .log-line elements are kept in #log-view. Older lines are trimmed;
// the full history stays queryable through the API (server-side retention is
// unchanged).
const LOG_VIEW_MAX_LINES = 2000;

let runtimesData = [];
let modelsData = [];
let instancesData = [];
let historyData = [];
let pipelinesData = [];
let commandsData = [];
let commandRunInFlight = {};
let instructionsData = [];
let instructionsActiveRuns = [];
let instructionsInFlight = false;
let instructionsLoaded = false;
let instructionsLoadError = false;
let instructionCopySource = null;
let instructionRunContext = null;
let instructionResultRunId = null;
let instructionResultData = null;
let instructionResultInFlight = false;
let instructionRunPollTimer = null;
let instructionRunPollId = null;
let instructionRunsModalInFlight = false;
let instructionRunsActive = [];
let instructionRunsRecent = [];

let wizStep = 1;
let wizEditId = null;

let i18nDict = {};
let currentLang = localStorage.getItem('goal_lang') || 'ru';
let currentTheme = localStorage.getItem('goal_theme') || 'system';
let versionInfo = {};

// i18nMissing tracks every key looked up while absent from the current
// dictionary. A raw key reaching the UI means a missing translation; the
// browser regression suites fail on a non-empty set.
let i18nMissing = {};

// ─── i18n ───────────────────────────────────────────────────────────────────

function t(key, params) {
    let s = i18nDict[key];
    if (s === undefined) {
        i18nMissing[key] = true;
        s = key;
    }
    if (params) {
        Object.keys(params).forEach(function (k) {
            s = s.split('{' + k + '}').join(String(params[k]));
        });
    }
    return s;
}

function applyI18n() {
    document.querySelectorAll('[data-i18n]').forEach(function (el) {
        el.textContent = t(el.dataset.i18n);
    });
    document.querySelectorAll('[data-i18n-placeholder]').forEach(function (el) {
        el.placeholder = t(el.dataset.i18nPlaceholder);
    });
    document.querySelectorAll('[data-i18n-tooltip]').forEach(function (el) {
        el.setAttribute('data-tooltip', t(el.dataset.i18nTooltip));
    });
    // Static markup cannot re-render its aria-label on a language switch the
    // way JS-generated rows do, so an explicitly marked element localizes it.
    document.querySelectorAll('[data-i18n-aria]').forEach(function (el) {
        el.setAttribute('aria-label', t(el.dataset.i18nAria));
    });
    document.title = t('app.title');
}

async function loadI18n(lang) {
    try {
        const r = await fetch('/static/i18n/' + lang + '.json');
        if (r.ok) {
            i18nDict = await r.json();
            applyI18n();
        }
    } catch {}
}

async function setLanguage(lang) {
    currentLang = lang;
    localStorage.setItem('goal_lang', lang);
    renderLangToggle();
    await loadI18n(lang);
    // Re-render the JS-generated views (lists, menus, chips, badges) so they
    // follow the new language too; applyI18n above only refreshes static
    // [data-i18n] labels, which would otherwise leave dynamic content in the
    // previous language after a switch.
    renderAll();
    // Dynamic DOM created after the initial applyI18n must be re-localized for
    // the NEW locale immediately, otherwise it keeps the previous language's
    // text (or, if a key was unknown at creation time, the raw key itself).
    // This covers: the pipeline builder (plEntries render), the wizard runtime
    // dropdown + step button label, and every open tooltip surface.
    if (isWizardOpen()) {
        renderRtDropdown();
        updateWizardStep();
    }
    // Settings' #set-auth is a JS-rendered localized value (not a static
    // [data-i18n] label and not part of renderAll): re-localize it from the
    // already-fetched lastMetrics so a language switch updates it in place
    // without a navigation or a /metrics refetch.
    if (currentView === 'adv-settings') renderSettings();
    if (isPipelineModalOpen()) renderPlBuilder();
    // The visual editor prototype (I-5A) renders its own localized shell while
    // open; re-render it in place so a language switch never leaves the open
    // editor in the previous locale.
    if (typeof window.__insEditorRelocalize === 'function') window.__insEditorRelocalize();
    // The open list re-renders so the new language reaches the row actions too.
    if (currentView === 'instructions') renderInstructions();
    if (document.getElementById('pipeline-modal').style.display === 'flex') {
        document.getElementById('pipeline-modal-title').textContent =
            document.getElementById('pipeline-form').id.value ? t('pipelines.edit.title') : t('pipelines.create.title');
    }
    // The command modal's title + submit button are JS-set (the field labels and
    // option rows are static [data-i18n] refreshed by applyI18n above); the unsaved
    // field values are left untouched so a language switch preserves the draft.
    const commandModal = document.getElementById('command-modal');
    if (commandModal && commandModal.style.display === 'flex') {
        const commandForm = document.getElementById('command-form');
        const isCommandEdit = commandForm.querySelector('[name=id]').value ? true : false;
        document.getElementById('command-modal-title').textContent = isCommandEdit ? t('commands.edit.title') : t('commands.create.title');
        document.getElementById('command-submit-btn').textContent = isCommandEdit ? t('commands.btn.save') : t('commands.btn.create');
    }
    // The instruction create/edit modal follows the same convention: the title
    // and submit button are JS-set; unsaved draft field values stay untouched.
    const instructionModal = document.getElementById('instruction-modal');
    if (instructionModal && instructionModal.style.display === 'flex') {
        const instructionForm = document.getElementById('instruction-form');
        const isInstructionEdit = instructionForm.querySelector('[name=id]').value ? true : false;
        document.getElementById('instruction-modal-title').textContent = isInstructionEdit ? t('instructions.edit.title') : t('instructions.create.title');
        document.getElementById('instruction-submit-btn').textContent = isInstructionEdit ? t('common.save') : t('instructions.btn.create');
    }
    // The run/result/runs modals are fully JS-rendered: re-render them from the
    // stored context so a language switch updates their text in place.
    if (instructionRunContext && document.getElementById('instruction-run-modal').style.display === 'flex') {
        renderInstructionRunFields(instructionRunContext);
        document.getElementById('instruction-run-title').textContent = t('instructions.run.title', { name: instructionRunContext.def.title });
    }
    if (document.getElementById('instruction-result-modal').style.display === 'flex') {
        renderInstructionResult(instructionResultData);
    }
    if (document.getElementById('instruction-runs-modal').style.display === 'flex') {
        renderInstructionRuns();
    }
}

// ─── Theme ──────────────────────────────────────────────────────────────────

function applyTheme() {
    let mode = currentTheme;
    if (mode === 'system') {
        mode = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    }
    document.documentElement.setAttribute('data-theme', mode);
}

function setTheme(theme) {
    currentTheme = theme;
    localStorage.setItem('goal_theme', theme);
    applyTheme();
    renderThemeToggle();
}

// ─── Footer toggles (I-5A FIX-19-R2, Owner re-fix 2026-12-10) ───────────────
// The theme and language controls are compact toggle BUTTONS, never dropdowns.
// The theme icon names the action the click performs: the sun while dark is
// applied (the click goes light), the moon while light is applied (the click
// goes dark); the tooltip names the target theme. A stored "system" preference
// is never an error and never reset silently: the first press resolves the
// ACTUALLY applied theme and flips it to the opposite, then persists that
// explicit choice. The language button shows the current code (RU / ENG) and
// its tooltip names the target language. Both render functions are dictionary-
// safe: before loadI18n resolves they set the visible state only, because a t()
// call with an empty dictionary would poison the session i18nMissing set.

function effectiveTheme() {
    return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
}

function toggleTheme() {
    setTheme(effectiveTheme() === 'dark' ? 'light' : 'dark');
}

function toggleLanguage() {
    setLanguage(currentLang === 'ru' ? 'en' : 'ru');
}

// I-5B UX-04 (Owner 2026-12-14): both controls are rendered for EVERY marked
// element, not only for the sidebar footer button — the visual editor top bar
// carries the same control and must stay in sync from this ONE place instead of
// keeping a second copy of the icon / code / tooltip logic.
function renderThemeToggle() {
    const btns = Array.prototype.slice.call(document.querySelectorAll('[data-theme-toggle]'));
    if (btns.length === 0) return;
    const dark = effectiveTheme() === 'dark';
    btns.forEach(function (btn) { btn.innerHTML = dark ? ICONS.sun : ICONS.moon; });
    if (!Object.keys(i18nDict).length) return;
    const key = dark ? 'sidebar.theme.to_light' : 'sidebar.theme.to_dark';
    btns.forEach(function (btn) {
        btn.setAttribute('data-i18n-tooltip', key);
        btn.setAttribute('data-i18n-aria', key);
    });
    applyI18n();
    btns.forEach(function (btn) { refreshActiveTooltip(btn); });
}

function renderLangToggle() {
    const btns = Array.prototype.slice.call(document.querySelectorAll('[data-lang-toggle]'));
    if (btns.length === 0) return;
    btns.forEach(function (btn) { btn.textContent = currentLang === 'ru' ? 'RU' : 'ENG'; });
    if (!Object.keys(i18nDict).length) return;
    const key = 'settings.interface.language.' + (currentLang === 'ru' ? 'en' : 'ru');
    btns.forEach(function (btn) {
        btn.setAttribute('data-i18n-tooltip', key);
        btn.setAttribute('data-i18n-aria', key);
    });
    applyI18n();
    btns.forEach(function (btn) { refreshActiveTooltip(btn); });
}

// ─── Init ───────────────────────────────────────────────────────────────────

async function init() {
    applyTheme();
    await loadI18n(currentLang);
    // FIX-19-R2: the theme is applied above before the dictionary loads; the
    // footer toggles are rendered here so their localized tooltip/aria text is
    // available (a t() call before loadI18n would poison i18nMissing).
    renderThemeToggle();
    renderLangToggle();
    // FIX-14: the menu-collapse state is applied after the dictionary loads,
    // so the toggle button's icon, tooltip and aria-label are localized.
    initNavCollapse();
    startHealthMonitor();
    bindTooltipSystem();
    bindTooltipModalGuard();
    bindFitObservers();
    document.getElementById('wizard-form').addEventListener('submit', handleWizardSubmit);
    document.getElementById('wiz-autostart').addEventListener('change', function () {
        document.getElementById('wiz-delay-group').style.display = this.checked ? '' : 'none';
    });
    // The visual editor prototype (ADR 029 I-5A) is a separate script over the
    // shared application primitives; it is injected before the first auth
    // check so every surface (including a post-login view) can open it.
    if (typeof window.__insEditorInit === 'function') {
        window.__insEditorInit({ api: api, t: t, showToast: showToast, friendlyError: friendlyError });
    }
    await getCSRFToken();
    const auth = await checkAuth();
    if (!auth) {
        showLogin();
        return;
    }
    // FIX-UI-RESTORE-FLICKER (Owner 2026-12-12): the restore decision happens
    // BEFORE the shell's first visible frame. A pending editor restore opens
    // the editor overlay (which lives outside #app-shell) first, so the user
    // never sees the forbidden default-section → instructions-list → editor
    // sequence; the FIX-18 section restore switches the active view before any
    // section paints, so no default-section flash remains either. The only
    // transient state is the blank page in the correctly applied theme (the
    // allowed neutral loading state) — no artificial delay, no hidden
    // interface, no re-opening of the editor.
    let savedView = null;
    try { savedView = localStorage.getItem(ACTIVE_VIEW_KEY); } catch (e) { savedView = null; }
    const editorPending = savedView === 'instructions' &&
        typeof window.__insEditorRestoreTarget === 'function' &&
        !!window.__insEditorRestoreTarget();
    if (editorPending) {
        // FIX-F5 (Owner 2026-12-12): a full page reload returns the user to
        // the visual editor of the same instruction; a stale id or a
        // deleted/unavailable instruction clears the key and falls back to
        // the plain list below.
        await window.__insEditorRestore(true);
    }
    // FIX-18: restore the last active section before the shell becomes
    // visible, through the same navigate() as a manual click.
    restoreInitialView();
    document.getElementById('app-shell').style.display = 'flex';
    await reloadAllData();
    renderAll();
    startRefresh();
    // Test hook (browser suites): resolves the "initial data loaded" moment so
    // a post-reload freshness check never rests on an arbitrary sleep. It is a
    // plain boolean mirror of the completed initial load; no production
    // behaviour depends on it.
    window.__goalDataReady = true;
}

// Restore the stored active section (FIX-18). An unknown or missing value is
// ignored and the default section stays; the restore runs through the same
// navigate() so the section's data load and page-scoped polling behave
// exactly as a manual click.
function restoreInitialView() {
    let v = null;
    try { v = localStorage.getItem(ACTIVE_VIEW_KEY); } catch (e) { v = null; }
    if (!v || v === currentView) return;
    if (!document.querySelector('.nav-item[data-view="' + v + '"]')) return;
    navigate(v);
}

// ─── Auth ───────────────────────────────────────────────────────────────────

async function getCSRFToken() {
    const m = document.cookie.match(/goal_csrf_token=([^;]+)/);
    csrfToken = m ? m[1] : '';
}

async function checkAuth() {
    try {
        const r = await fetch('/api/v1/auth/session');
        if (r.ok) {
            const d = await r.json();
            if (d.authenticated) {
                updateSidebarAuth(d.user);
                return true;
            }
        }
    } catch {}
    showLogin();
    return false;
}

function updateSidebarAuth(user) {
    const el = document.getElementById('sidebar-auth');
    const userEl = document.getElementById('sidebar-user');
    const logoutBtn = document.getElementById('sidebar-logout');
    if (user && user !== 'public') {
        el.style.display = 'flex';
        userEl.textContent = user;
        if (logoutBtn) logoutBtn.style.display = '';
    } else {
        el.style.display = 'none';
        if (logoutBtn) logoutBtn.style.display = 'none';
    }
}

function showLogin() {
    document.getElementById('login-modal').style.display = 'flex';
}

function resetLoginState() {
    var passwordEl = document.getElementById('password');
    var errorEl = document.getElementById('login-error');
    passwordEl.value = '';
    errorEl.textContent = '';
    errorEl.style.display = 'none';
}

function showLoginError(message) {
    var errorEl = document.getElementById('login-error');
    errorEl.textContent = message;
    errorEl.style.display = 'block';
}

async function handleLogin(e) {
    e.preventDefault();
    const u = document.getElementById('username').value;
    const p = document.getElementById('password').value;
    resetLoginState();
    try {
        const r = await fetch('/api/v1/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: u, password: p })
        });
        if (r.ok) {
            const d = await r.json();
            await getCSRFToken();
            updateSidebarAuth(d.user || u);
            document.getElementById('login-modal').style.display = 'none';
            document.getElementById('app-shell').style.display = 'flex';
            await reloadAllData();
            renderAll();
            startRefresh();
        } else {
            let data = {};
            try { data = await r.json(); } catch {}
            showLoginError(data.error ? translateServerMessage(data.error) : t('auth.login.failed'));
        }
    } catch (err) {
        showLoginError(t('auth.login.network_error'));
    }
    return false;
}

async function handleLogout() {
    try { await fetch('/api/v1/auth/logout', { method: 'POST', headers: { 'X-CSRF-Token': csrfToken } }); } catch {}
    csrfToken = '';
    updateSidebarAuth(null);
    resetLoginState();
    closeDrawer();
    showLogin();
}

// ─── API helper ─────────────────────────────────────────────────────────────

async function api(path, opts) {
    opts = opts || {};
    const headers = { 'Content-Type': 'application/json' };
    if (opts.method && opts.method !== 'GET') headers['X-CSRF-Token'] = csrfToken;
    const r = await fetch('/api/v1' + path, { method: opts.method || 'GET', headers: headers, body: opts.body });
    if (!r.ok) {
        let msg = r.statusText;
        let details = null;
        let code = '';
        try {
            const d = await r.json();
            msg = d.error || msg;
            code = d.code || '';
            if (Array.isArray(d.details)) details = d.details;
        } catch {}
        const err = new Error(msg);
        err.status = r.status;
        err.details = details;
        err.code = code;
        throw err;
    }
    if (r.status === 204) return null;
    return r.json();
}

// ─── Data loading ───────────────────────────────────────────────────────────

async function reloadAllData() {
    const [rt, mo, ins, hist, pl] = await Promise.allSettled([
        api('/runtimes'), api('/models'), api('/instances'), api('/history'), api('/pipelines')
    ]);
    runtimesData = rt.status === 'fulfilled' ? rt.value : [];
    modelsData = mo.status === 'fulfilled' ? mo.value : [];
    instancesData = ins.status === 'fulfilled' ? ins.value : [];
    historyData = hist.status === 'fulfilled' ? hist.value : [];
    pipelinesData = pl.status === 'fulfilled' ? pl.value : [];
    loadVersion();
    updateFilterOptions();
}

async function loadVersion() {
    try {
        const d = await api('/version');
        versionInfo = d;
        const ver = d.version || 'dev';
        document.getElementById('server-version').textContent = ver;
        document.getElementById('set-version').textContent = ver;
        document.getElementById('set-commit').textContent = d.gitCommit || '-';
        document.getElementById('set-go').textContent = d.goVersion || '-';
        document.getElementById('set-platform').textContent = (d.os || '') + '/' + (d.arch || '');
    } catch {}
}

function updateFilterOptions() {
    const mfRt = document.getElementById('mf-runtime');
    if (mfRt) {
        const cur = mfRt.value;
        mfRt.innerHTML = '<option value="">' + t('models.filter.runtime') + '</option>' +
            runtimesData.map(function (r) { return '<option value="' + escAttr(r.id) + '">' + esc(r.name) + '</option>'; }).join('');
        mfRt.value = cur;
    }
    const hfM = document.getElementById('hf-model');
    if (hfM) {
        const cur = hfM.value;
        hfM.innerHTML = '<option value="">' + t('history.filter.model') + '</option>' +
            modelsData.map(function (m) { return '<option value="' + escAttr(m.id) + '">' + esc(m.name) + '</option>'; }).join('');
        hfM.value = cur;
    }
}

// ─── Utilities ──────────────────────────────────────────────────────────────

function getRuntimeName(id) {
    const r = runtimesData.find(function (x) { return x.id === id; });
    return r ? r.name : (id || '—');
}

function getModelName(id) {
    const m = modelsData.find(function (x) { return x.id === id; });
    return m ? m.name : (id || '—');
}

function getActiveInstances(modelId) {
    return instancesData.filter(function (i) { return i.model_id === modelId && isActive(i.state); });
}

function getOrphanInstances(modelId) {
    return instancesData.filter(function (i) { return i.model_id === modelId && i.state === 'orphan'; });
}

function isActive(s) { return s === 'running' || s === 'starting' || s === 'stopping'; }

function modelStatus(model) {
    const active = getActiveInstances(model.id);
    if (active.length > 0) {
        const states = active.map(function (i) { return i.state; });
        if (states.indexOf('running') !== -1) return 'running';
        if (states.indexOf('starting') !== -1) return 'starting';
        if (states.indexOf('stopping') !== -1) return 'stopping';
    }
    if (instancesData.some(function (i) { return i.model_id === model.id && i.state === 'pending'; })) return 'pending';
    if (getOrphanInstances(model.id).length > 0) return 'orphan';
    return 'stopped';
}

function fmtUptime(startedAt) {
    if (!startedAt) return '';
    const diff = Math.floor((Date.now() - new Date(startedAt).getTime()) / 1000);
    if (diff < 0) return '';
    const h = Math.floor(diff / 3600);
    const m = Math.floor((diff % 3600) / 60);
    const s = diff % 60;
    return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
}

function isZeroDate(d) {
    return isNaN(d.getTime()) || d.getUTCFullYear() < 1000;
}

function fmtTime(ts) {
    if (!ts) return '—';
    const d = new Date(ts);
    if (isZeroDate(d)) return '—';
    return d.toLocaleString();
}

function fmtHM(ts) {
    const d = new Date(ts);
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

function fmtMD(ts) {
    const d = new Date(ts);
    return (d.getMonth() + 1) + '.' + d.getDate();
}

function sameDay(a, b) {
    const da = new Date(a), db = new Date(b);
    return da.getFullYear() === db.getFullYear() && da.getMonth() === db.getMonth() && da.getDate() === db.getDate();
}

function fmtRange(a, b) {
    if (!a || !b) return '';
    const da = new Date(a), db = new Date(b);
    if (isZeroDate(da) || isZeroDate(db)) return '';
    if (sameDay(a, b)) return fmtHM(a) + '→' + fmtHM(b);
    return fmtMD(a) + ' ' + fmtHM(a) + '→' + fmtMD(b) + ' ' + fmtHM(b);
}

function esc(s) {
    const d = document.createElement('div');
    d.textContent = s || '';
    return d.innerHTML;
}

// escAttr is the context-appropriate encoder for DOUBLE-QUOTED HTML attribute
// values (CYCLE-B / MMRR-009, Owner 2026-12-18): esc() escapes only < > & —
// enough for text nodes — and would let a quote close the attribute. Every
// JS-built attribute value goes through escAttr; text nodes keep esc().
function escAttr(s) {
    return String(s == null ? '' : s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

// Compact instance ID for display. The differentiating part of an instance
// id is its per-launch suffix (timestamp-seq), while the head is the model id
// prefix shared by every instance of the same model — so the tail is kept and
// the head elided. Display-only: routing, option values and API identity
// always use the full id. The full id stays reachable via title attributes.
// The optional `short` form keeps an 8-char tail for dense per-line contexts
// (log-line badges); it derives from the same suffix logic and stays
// distinguishing for same-model instances (the seq suffix is unique
// process-locally).
function compactInstanceId(id, short) {
    return id ? '…' + String(id).slice(-(short ? 8 : 16)) : '';
}

function safeId(id) {
    return String(id).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// iconBtn renders the canonical action icon button. Help text is carried by
// data-tooltip (the single canonical tooltip system) + aria-label; a native
// title attribute is never set, so no native browser tooltip can appear
// alongside the custom one.
// iconBtn carries the action name and the entity id as DATA (CYCLE-B /
// CYCLE-B-FINDING-01, Owner 2026-12-18); the single delegated click listener
// below resolves the action at event time. No identifier is ever interpolated
// into handler source, so HTML escaping is never the only barrier between
// data and a JS context.
function iconBtn(icon, label, color, action, id) {
    return '<button type="button" class="icon-btn ctx-info icon-btn-' + color + '" data-tooltip="' + escAttr(label) + '" aria-label="' + escAttr(label) + '" data-action="' + escAttr(action) + '" data-id="' + escAttr(id == null ? '' : String(id)) + '">' + icon + '</button>';
}

document.addEventListener('click', function (e) {
    const btn = e.target && e.target.closest ? e.target.closest('button[data-action]') : null;
    if (!btn) return;
    const fn = window[btn.dataset.action];
    if (typeof fn !== 'function') return;
    fn(btn.dataset.id || '');
});

// infoTip is the canonical contextual info button (UI-FEEDBACK-01): the same
// appearance as the action icon buttons, no onclick, and the same
// goaltip/data-tooltip/aria-label contract (never a native title attribute).
// extraClass keeps context-scoped selectors (e.g. .pl-chip-hint) working.
// tipId is the stable logical identity of a repeated control (the entity it
// describes), carried as data-tip-id for the click-latch (tipControlKey).
function infoTip(text, extraClass, tipId) {
    return '<button type="button" class="icon-btn ctx-info' + (extraClass ? ' ' + extraClass : '') + '" data-tooltip="' + escAttr(text) + '"' +
        (tipId ? ' data-tip-id="' + safeId(tipId) + '"' : '') +
        ' aria-label="' + escAttr(text) + '">' + ICONS.info + '</button>';
}

var ICONS = {
    start: '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>',
    stop: '<svg viewBox="0 0 24 24"><rect x="6" y="6" width="12" height="12" rx="1"/></svg>',
    restart: '<svg viewBox="0 0 24 24"><path d="M17.65 6.35A7.96 7.96 0 0012 4c-4.42 0-7.99 3.58-7.99 8s3.57 8 7.99 8c3.73 0 6.84-2.55 7.73-6h-2.08A5.99 5.99 0 0112 18c-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z"/></svg>',
    logs: '<svg viewBox="0 0 24 24"><path d="M3 18h12v-2H3v2zM3 6v2h18V6H3zm0 7h18v-2H3v2z"/></svg>',
    edit: '<svg viewBox="0 0 24 24"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1 1 0 000-1.41l-2.34-2.34a1 1 0 00-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>',
    copy: '<svg viewBox="0 0 24 24"><path d="M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z"/></svg>',
    del: '<svg viewBox="0 0 24 24"><path d="M6 19c0 1.1.9 2 2 2h8a2 2 0 002-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>',
    kill: '<svg viewBox="0 0 24 24"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>',
    drag: '<svg viewBox="0 0 24 24"><path d="M11 18c0 1.1-.9 2-2 2s-2-.9-2-2 .9-2 2-2 2 .9 2 2zm-2-8c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm0-6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm6 4c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zm0 6c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zm0 6c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2z"/></svg>',
    info: '<svg viewBox="0 0 24 24"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-6h2v6zm0-8h-2V7h2v2z"/></svg>',
    zoom_in: '<svg viewBox="0 0 24 24"><path d="M15.5 14h-.79l-.28-.27C15.41 12.59 16 11.11 16 9.5 16 5.91 13.09 3 9.5 3S3 5.91 3 9.5 5.91 16 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/><path d="M12 10h-2v2H9v-2H7V9h2V7h1v2h2v1z"/></svg>',
    zoom_out: '<svg viewBox="0 0 24 24"><path d="M15.5 14h-.79l-.28-.27C15.41 12.59 16 11.11 16 9.5 16 5.91 13.09 3 9.5 3S3 5.91 3 9.5 5.91 16 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14zM7 9h5v1H7z"/></svg>',
    // UX-02 (Owner 2026-12-17): struck-through magnifier = reset zoom (canvas zoom bar).
    zoom_reset: '<svg viewBox="0 0 24 24"><path d="M15.5 14h-.79l-.28-.27C15.41 12.59 16 11.11 16 9.5 16 5.91 13.09 3 9.5 3S3 5.91 3 9.5 5.91 16 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/><path d="M3.22 18.22 L18.22 3.22 L19.78 4.78 L4.78 19.78 Z"/></svg>',
    temp: '<svg viewBox="0 0 24 24"><path d="M14 14.76V3.5a2.5 2.5 0 00-5 0v11.26a4.5 4.5 0 105 0z"/></svg>',
    power: '<svg viewBox="0 0 24 24"><path d="M7 2v11h3v9l7-12h-4l4-8z"/></svg>',
    tree: '<svg viewBox="0 0 24 24"><path d="M22 11V3h-7v3H9V3H2v8h7V8h2v10h4v3h7v-8h-7v3h-2V8h2v3h7zM7 9H4V5h3v4zm10 6h3v4h-3v-4zm0-10h3v4h-3V5z"/></svg>',
    // Visual-editor block categories (I-5A-UI-POLISH): one monochrome glyph
    // per category, shared by the catalog, the canvas blocks and the
    // properties panel. No emoji, no per-surface copies.
    ed_input: '<svg viewBox="0 0 24 24"><path d="M11 7L9.59 8.41 12.17 11H3v2h9.17l-2.58 2.58L11 17l5-5-5-5zm10 12V5a2 2 0 00-2-2h-7v2h7v14h-7v2h7a2 2 0 002-2z"/></svg>',
    ed_query: '<svg viewBox="0 0 24 24"><path d="M15.5 14h-.79l-.28-.27C15.41 12.59 16 11.11 16 9.5 16 5.91 13.09 3 9.5 3S3 5.91 3 9.5 5.91 16 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/></svg>',
    ed_command: '<svg viewBox="0 0 24 24"><path d="M9.4 16.6L4.8 12l4.6-4.6L8 6l-6 6 6 6 1.4-1.4zm5.2 0l4.6-4.6-4.6-4.6L16 6l6 6-6 6-1.4-1.4z"/></svg>',
    ed_logic: '<svg viewBox="0 0 24 24"><path d="M14 4l2.29 2.29-2.88 2.88 1.42 1.42 2.88-2.88L20 10V4h-6zm-4 0H4v6l2.29-2.29 4.71 4.7V20h2v-8.41l-5.29-5.3L10 4z"/></svg>',
    ed_output: '<svg viewBox="0 0 24 24"><path d="M17 7l-1.41 1.41L18.17 11H8v2h10.17l-2.58 2.58L17 17l5-5-5-5zM4 5h8V3H4a2 2 0 00-2 2v14a2 2 0 002 2h8v-2H4V5z"/></svg>',
    // Connection glyph for the editor's edge properties header (same link
    // icon language as the canvas edges).
    ed_link: '<svg viewBox="0 0 24 24"><path d="M3.9 12c0-1.71 1.39-3.1 3.1-3.1h4V7H7c-2.76 0-5 2.24-5 5s2.24 5 5 5h4v-1.9H7c-1.71 0-3.1-1.39-3.1-3.1zM8 13h8v-2H8v2zm9-6h-4v1.9h4c1.71 0 3.1 1.39 3.1 3.1s-1.39 3.1-3.1 3.1h-4V17h4c2.76 0 5-2.24 5-5s-2.24-5-5-5z"/></svg>',
    // Auto-layout glyph (I-5B, Owner UX-01 2026-12-14): THREE connected blocks —
    // one on the left feeding two on the right, joined by lines. The previous
    // corner-bracket glyph read as fullscreen / fit-to-screen and was replaced.
    ed_layout: '<svg viewBox="0 0 24 24"><rect x="1" y="9" width="7" height="6" rx="1.2"/><rect x="16" y="2" width="7" height="6" rx="1.2"/><rect x="16" y="16" width="7" height="6" rx="1.2"/><path d="M8 11.2 L16 4.2 V5.8 L8 12.8 Z"/><path d="M8 11.2 L16 18.2 V19.8 L8 12.8 Z"/></svg>',
    // Main-menu collapse / expand (I-5A FIX-14, Owner clarification 2026-12-10):
    // one chevron pair from the shared icon language, never emoji, never a
    // per-surface copy.
    nav_collapse: '<svg viewBox="0 0 24 24"><path d="M15.41 7.41L14 6l-6 6 6 6 1.41-1.41L10.83 12z"/></svg>',
    nav_expand: '<svg viewBox="0 0 24 24"><path d="M8.59 16.59L10 18l6-6-6-6-1.41 1.41L13.17 12z"/></svg>',
    // Theme toggle pair (I-5A FIX-19-R2): the icon names the action the click
    // performs — the sun while the dark theme is applied (click goes light),
    // the moon while the light theme is applied (click goes dark).
    sun: '<svg viewBox="0 0 24 24"><path d="M12 7c-2.76 0-5 2.24-5 5s2.24 5 5 5 5-2.24 5-5-2.24-5-5-5zM2 13h2c.55 0 1-.45 1-1s-.45-1-1-1H2c-.55 0-1 .45-1 1s.45 1 1 1zm18 0h2c.55 0 1-.45 1-1s-.45-1-1-1h-2c-.55 0-1 .45-1 1s.45 1 1 1zM11 2v2c0 .55.45 1 1 1s1-.45 1-1V2c0-.55-.45-1-1-1s-1 .45-1 1zm0 18v2c0 .55.45 1 1 1s1-.45 1-1v-2c0-.55-.45-1-1-1s-1 .45-1 1zM5.99 4.58a.996.996 0 00-1.41 0 .996.996 0 000 1.41l1.06 1.06c.39.39 1.03.39 1.41 0s.39-1.03 0-1.41L5.99 4.58zm12.37 12.37a.996.996 0 00-1.41 0 .996.996 0 000 1.41l1.06 1.06c.39.39 1.03.39 1.41 0a.996.996 0 000-1.41l-1.06-1.06zm1.06-10.96a.996.996 0 000-1.41.996.996 0 00-1.41 0l-1.06 1.06c-.39.39-.39 1.03 0 1.41s1.03.39 1.41 0l1.06-1.06zM7.05 18.36a.996.996 0 000-1.41.996.996 0 00-1.41 0l-1.06 1.06c-.39.39-.39 1.03 0 1.41s1.03.39 1.41 0l1.06-1.06z"/></svg>',
    moon: '<svg viewBox="0 0 24 24"><path d="M12 3c-4.97 0-9 4.03-9 9s4.03 9 9 9 9-4.03 9-9c0-.46-.04-.92-.1-1.36-.98 1.37-2.58 2.26-4.4 2.26-2.98 0-5.4-2.42-5.4-5.4 0-1.81.89-3.42 2.26-4.4-.44-.06-.9-.1-1.36-.1z"/></svg>'
};

// parseArgs splits a launch-args string into argv tokens (ADR 013 D7). Shared by
// the pipeline editor (Custom mode) and the model wizard, so both always agree.
//
// The textarea is a command-line representation: parseArgs turns it into the
// exact []string argv tokens passed to exec.Command (Go re-escapes each token
// for the OS, so tokens must hold the real value, with no quoting). Rules:
//   • tokens are separated by UNQUOTED whitespace (space/tab/newline);
//   • a double-quoted section "..." keeps its inner whitespace in one token and
//     the quotes themselves are removed (e.g. -m "E:\models\my model.gguf" stays
//     one argument);
//   • INSIDE double quotes a backslash escapes the next character: \" → " and
//     \\ → \; any other backslash is kept literally, so Windows paths and JSON
//     survive ({"a\":\"b\"} inside quotes → {"a":"b"});
//   • OUTSIDE quotes a backslash is a literal character (Windows paths);
//   • an empty quoted section "" yields an empty token;
//   • all other characters, including Unicode, pass through verbatim.
// Example: --chat-template-kwargs "{\"reasoning_effort\":\"medium\"}" →
//   ["--chat-template-kwargs", "{\"reasoning_effort\":\"medium\"}"]
//   (second token value is {"reasoning_effort":"medium"}).
function parseArgs(raw) {
    if (!raw) return [];
    const s = String(raw);
    const out = [];
    let cur = '';
    let inQ = false;
    let tok = false;
    for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (inQ) {
            if (c === '\\' && i + 1 < s.length) {
                const n = s[i + 1];
                if (n === '"' || n === '\\') { cur += n; i++; } else { cur += c; }
            } else if (c === '"') {
                inQ = false;
            } else {
                cur += c;
            }
            tok = true;
        } else if (c === '"') {
            inQ = true;
            tok = true;
        } else if (/\s/.test(c)) {
            if (tok) { out.push(cur); cur = ''; tok = false; }
        } else {
            cur += c;
            tok = true;
        }
    }
    if (tok) out.push(cur);
    return out;
}

// renderArgs serializes argv []string back to a command-line text representation
// for the textarea. Guarantee: parseArgs(renderArgs(args)) deep-equals args.
// Tokens that contain whitespace, double quotes, or are empty get quoted with
// inner quotes/backslashes escaped. All other tokens pass through unquoted.
function renderArgs(args) {
    if (!args || args.length === 0) return '';
    return args.map(function (tok) {
        if (tok === '') return '""';
        if (/[ "\t\n]/.test(tok)) {
            return '"' + tok.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
        }
        return tok;
    }).join(' ');
}

// ─── Rendering ──────────────────────────────────────────────────────────────

function renderAll() {
    renderModels();
    renderPipelines();
    renderAdvRuntimes();
    renderAdvInstances();
    renderHistory();
    renderResources();
    renderCommands();
    renderInstructions();
    updateLogInstanceSelect();
    // The filter select options carry no data-i18n; rebuilding them on every
    // render pass keeps #mf-runtime/#hf-model following a language switch.
    updateFilterOptions();
    // Table labels change width with language/data: re-evaluate the shared
    // TABLE-iff-fits contract after the whole render pass.
    syncAllFit();
}

// ─── My Models (compact list) ──────────────────────────────────────────────

function renderModels() {
    const list = document.getElementById('model-list');
    const empty = document.getElementById('models-empty');
    const search = (document.getElementById('mf-search').value || '').toLowerCase();
    const rtFilter = document.getElementById('mf-runtime').value;
    const stateFilter = document.getElementById('mf-state').value;
    const autoOnly = document.getElementById('mf-autostart').checked;

    let filtered = modelsData.filter(function (m) {
        if (search && m.name.toLowerCase().indexOf(search) === -1) return false;
        if (rtFilter && m.runtime_id !== rtFilter) return false;
        if (stateFilter && modelStatus(m) !== stateFilter) return false;
        if (autoOnly && !m.active) return false;
        return true;
    });

    if (filtered.length === 0) {
        list.innerHTML = '';
        empty.style.display = modelsData.length === 0 ? 'block' : 'none';
        if (modelsData.length > 0) {
            list.innerHTML = '<div class="empty-state" style="padding:1.5rem;"><p style="font-size:0.85rem;">' + esc(t('models.filter.no_match')) + '</p></div>';
        }
        return;
    }
    empty.style.display = 'none';

    list.innerHTML = filtered.map(function (m) {
        const status = modelStatus(m);
        const active = getActiveInstances(m.id);
        const orphan = getOrphanInstances(m.id);
        const inst = active[0] || orphan[0];
        const uptime = (inst && isActive(inst.state)) ? fmtUptime(inst.started_at) : '';

        let actionBtns = '';
        if (status === 'running') {
            actionBtns = iconBtn(ICONS.restart, t('models.actions.restart'), 'warning', 'restartModel', m.id) +
                iconBtn(ICONS.stop, t('models.actions.stop'), 'danger', 'stopModel', m.id);
        } else if (status === 'starting' || status === 'stopping') {
            const tPhase = Date.now() % 1000;
            actionBtns = '<span class="model-transitional model-progress" aria-hidden="true">' +
                '<span class="model-progress-ring" style="animation-delay:-' + tPhase + 'ms"></span>' +
                '</span>';
        } else if (status === 'orphan') {
            actionBtns = '<button type="button" class="icon-btn icon-btn-ghost"' +
                ' data-tooltip="' + esc(t('instances.orphan.hint')) + '"' +
                ' data-tip-id="' + safeId(m.id) + '"' +
                ' aria-label="' + esc(t('instances.orphan.hint')) + '"' +
                ' onclick="toggleHint(this)">' + ICONS.info + '</button>';
        } else {
            actionBtns = iconBtn(ICONS.start, t('models.actions.start'), 'success', 'startModel', m.id);
        }

        const autoBadge = m.active ? '<span class="autostart-indicator" title="' + esc(t('models.autostart')) + '">A</span>' : '';

        return '<div class="model-row">' +
            '<div class="model-row-main">' +
                '<div class="model-row-name">' +
                    autoBadge +
                    '<span class="status-badge ' + status + '">' + t('models.status.' + status) + '</span>' +
                    '<span class="model-row-title">' + esc(m.name) + '</span>' +
                '</div>' +
                '<div class="model-row-sub">' +
                    esc(getRuntimeName(m.runtime_id)) +
                    (inst && inst.pid ? ' &middot; PID ' + inst.pid : '') +
                    (uptime ? ' &middot; ' + uptime : '') +
                '</div>' +
            '</div>' +
            '<div class="model-row-actions action-group">' +
                actionBtns +
                iconBtn(ICONS.logs, t('models.actions.logs'), 'ghost', 'viewInstanceLogs', inst ? inst.id : '') +
                iconBtn(ICONS.edit, t('models.actions.edit'), 'ghost', 'openWizard', m.id) +
                iconBtn(ICONS.copy, t('models.actions.copy'), 'ghost', 'copyModel', m.id) +
                iconBtn(ICONS.del, t('models.actions.delete'), 'danger', 'deleteModel', m.id) +
            '</div>' +
        '</div>';
    }).join('');
}

// ─── Model actions ──────────────────────────────────────────────────────────

async function startModel(modelId) {
    try {
        await api('/models/' + modelId + '/start', { method: 'POST' });
        showToast(t('common.started'), 'success');
        await reloadAllData(); renderAll();
    } catch (e) { showToast(friendlyError(e), 'error'); }
}

async function stopModel(modelId) {
    try {
        await api('/models/' + modelId + '/stop', { method: 'POST' });
        showToast(t('common.stopped'), 'success');
        await reloadAllData(); renderAll();
    } catch (e) { showToast(friendlyError(e), 'error'); }
}

async function restartModel(modelId) {
    try {
        await api('/models/' + modelId + '/restart', { method: 'POST' });
        showToast(t('common.restarted'), 'success');
        await reloadAllData(); renderAll();
    } catch (e) { showToast(friendlyError(e), 'error'); }
}

function deleteModel(id) {
    const m = modelsData.find(function (x) { return x.id === id; });
    const name = m ? m.name : id;
    const activeInsts = getActiveInstances(id);
    let msg = t('models.delete.confirm', { name: name });
    if (activeInsts.length > 0) msg += '\n' + t('models.delete.active_warning', { count: activeInsts.length });
    showConfirm(msg, async function () {
        try {
            await api('/models/' + id, { method: 'DELETE' });
            closeConfirm();
            showToast(t('common.deleted'), 'success');
            await reloadAllData(); renderAll();
        } catch (err) {
            if (err.status === 409 && err.details && err.details.length) {
                closeConfirm();
                showBlockedModal(t('blocked.title'), err.details);
            } else {
                showToast(friendlyError(err), 'error');
            }
        }
    });
}

async function toggleAutostart(id) {
    const m = modelsData.find(function (x) { return x.id === id; });
    if (!m) return;
    try {
        if (m.active) {
            await api('/models/' + id + '/deactivate', { method: 'POST' });
        } else {
            await api('/models/' + id + '/activate', { method: 'POST' });
        }
        await reloadAllData(); renderAll();
    } catch (err) { showToast(friendlyError(err), 'error'); await reloadAllData(); renderAll(); }
}

// ─── Pipelines (ADR 010) ───────────────────────────────────────────────────

// plEntries is the single source of truth for the linear pipeline builder (the
// Scratch-inspired block list). Each entry maps to one PipelineModel: id (stable
// on edit), model_id, argsMode ('model' | 'custom'), argsText (the raw custom
// args string), and autoStart (per-entry autostart). The builder re-renders from
// this array on every structural change so connectors and order stay consistent.
let plEntries = [];

function plNewEntry(modelId, mode, argsText, autoStart, entryId) {
    return { id: entryId || '', model_id: modelId || '', argsMode: mode || 'model', argsText: argsText || '', autoStart: !!autoStart };
}

// pipelineEntryInstances resolves the instance(s) owned by one entry and whether
// the attribution is precise. Mirrors the entry resolution the detail endpoint
// and pipelineEntryStatus rely on: exact (pipeline_id, pipeline_entry_id) first,
// then the D4 legacy fallback (an owned instance with no entry attribution
// resolves to the first entry of its model in list order). `precise` is true
// only when the match is by pipeline_entry_id.
function pipelineEntryInstances(p, entry, idx) {
    const owned = instancesData.filter(function (i) { return i.pipeline_id === p.id; });
    let list = owned.filter(function (i) { return i.pipeline_entry_id && i.pipeline_entry_id === entry.id; });
    let precise = true;
    if (list.length === 0) {
        const firstOfModel = p.models.findIndex(function (m) { return m.model_id === entry.model_id; });
        if (firstOfModel === idx) {
            const consumed = {};
            for (let k = 0; k < idx; k++) consumed[p.models[k].model_id] = true;
            if (!consumed[entry.model_id]) {
                list = owned.filter(function (i) { return !i.pipeline_entry_id && i.model_id === entry.model_id; });
                precise = false;
            }
        }
    }
    return { list: list, precise: precise };
}

// pipelineEntryStatus is a pure projection of pipelineEntryInstances (ADR 013 D5).
function pipelineEntryStatus(p, entry, idx) {
    const list = pipelineEntryInstances(p, entry, idx).list;
    const active = list.filter(function (i) { return isActive(i.state); });
    let st = 'stopped';
    if (active.length > 0) {
        const states = active.map(function (i) { return i.state; });
        if (states.indexOf('running') !== -1) st = 'running';
        else if (states.indexOf('starting') !== -1) st = 'starting';
        else if (states.indexOf('stopping') !== -1) st = 'stopping';
        else st = active[0].state;
    } else if (list.some(function (i) { return i.state === 'pending'; })) {
        st = 'pending';
    } else if (list.some(function (i) { return i.state === 'failed'; })) {
        st = 'failed';
    } else if (list.some(function (i) { return i.state === 'orphan'; })) {
        st = 'orphan';
    }
    return st;
}

// resolveComponent reports a component's state, the InstanceID of its CURRENT
// instance, and whether the entry -> instance attribution is precise (by
// pipeline_entry_id). Per-component control (G3-RES-01, ADR 024 D-11/D-12,
// retained-history clarification 2026-11-24) resolves the entry's current
// instance rather than requiring a single record: pipeline-level starts mint a
// fresh instance per cycle and retained terminal records are never pruned, so
// multi-record history is the normal state, not an ambiguity. Selection: a
// single 'running' attributed instance wins (Stop/Restart); otherwise the
// newest attributed 'exited'/'failed' record wins (Start). More than one live
// attributed instance is ambiguous and never resolves to an arbitrary target.
// A transitional-only live instance, an orphan/stale-only entry, or an
// imprecise (legacy model_id-fallback) attribution yields no per-component
// button — the fallback never gains one, and an entry without a resolvable
// instance keeps the pipeline-wide Start (hint).
function resolveComponent(p, entry, idx) {
    const r = pipelineEntryInstances(p, entry, idx);
    const state = pipelineEntryStatus(p, entry, idx);
    let instanceId = null;
    let targetState = null;
    if (r.precise) {
        // pending/starting/running/stopping are supervised states, orphan is an
        // unsupervised LIVE process, unknown is indeterminate: any of them
        // claims the entry and blocks terminal selection (arbitration would
        // refuse a second launch anyway — the chip never offers it either).
        const claiming = ['pending', 'starting', 'running', 'stopping', 'orphan', 'unknown'];
        const live = r.list.filter(function (i) { return claiming.indexOf(i.state) !== -1; });
        if (live.length === 1 && live[0].state === 'running') {
            instanceId = live[0].id;
            targetState = live[0].state;
        } else if (live.length === 0) {
            const terminals = r.list.filter(function (i) { return i.state === 'exited' || i.state === 'failed'; });
            if (terminals.length > 0) {
                terminals.sort(compareInstancesNewest);
                instanceId = terminals[0].id;
                targetState = terminals[0].state;
            }
        }
    }
    return { state: state, instanceId: instanceId, targetState: targetState, precise: r.precise };
}

// compareInstancesNewest orders instances newest-first, deterministically and
// locale-independently: started_at, then created_at, then InstanceID.
function compareInstancesNewest(a, b) {
    const sa = a.started_at ? new Date(a.started_at).getTime() : 0;
    const sb = b.started_at ? new Date(b.started_at).getTime() : 0;
    if (sa !== sb) return sb - sa;
    const ca = a.created_at ? new Date(a.created_at).getTime() : 0;
    const cb = b.created_at ? new Date(b.created_at).getTime() : 0;
    if (ca !== cb) return cb - ca;
    return a.id < b.id ? 1 : (a.id > b.id ? -1 : 0);
}

// pipelineChips renders one chip per entry (ADR 013 D7): a repeated model
// appears once per entry (each chip carries the model name and its own
// per-entry status); chips beyond a display budget collapse to +N with a tooltip.
// Each chip also carries per-component controls (G3-RES-01, ADR 024
// D-11/D-12): Stop/Restart for a precisely-attributed running component, Start
// for a precisely-attributed exited/failed component (instance.start, same
// InstanceID), or a hint when the entry has no resolvable instance (recovery
// is the pipeline-wide Start).
function pipelineChips(p) {
    const shown = p.models.slice(0, 6);
    const rest = p.models.slice(6);
    let html = shown.map(function (m, i) {
        const rc = resolveComponent(p, m, i);
        const name = getModelName(m.model_id);
        let actions = '';
        if (rc.instanceId) {
            // Action availability derives from the SELECTED instance's actual
            // state, not the aggregate chip state: a selected RUNNING component
            // offers Stop + Restart (D-11); a selected TERMINAL (exited/failed)
            // one offers Start (D-12, instance.start on the same InstanceID).
            // Stop/Restart on a terminal component would be refused by the
            // server anyway, so the chip offers only the action the state allows.
            const running = rc.targetState === 'running';
            actions = '<span class="pl-chip-actions">' +
                (running
                    ? iconBtn(ICONS.stop, t('pipelines.chip.stop'), 'danger', 'stopComponent', rc.instanceId) +
                      iconBtn(ICONS.restart, t('pipelines.chip.restart'), 'warning', 'restartComponent', rc.instanceId)
                    : iconBtn(ICONS.start, t('pipelines.chip.start'), 'success', 'startComponent', rc.instanceId)) +
                '</span>';
        } else if (rc.state === 'stopped') {
            const hint = t('pipelines.chip.stopped_hint');
            // m.id: every entry is one logical control; the shared hint text
            // must not let two entries share a click-latch identity.
            actions = infoTip(hint, 'pl-chip-hint', m.id);
        }
        return '<span class="pl-chip status-badge ' + rc.state + '" title="' + escAttr(name) + '"><span class="pl-chip-name">' + esc(name) + '</span>' + actions + '</span>';
    }).join(' ');
    if (rest.length > 0) {
        const names = rest.map(function (m) { return getModelName(m.model_id); }).join(', ');
        html += ' <span class="pl-chip-more" title="' + escAttr(t('pipelines.chip.more_title', { names: names })) + '">' + esc(t('pipelines.chip.more', { count: rest.length })) + '</span>';
    }
    return html;
}

// pipelineAggregateStatus is a pure projection of per-entry states (ADR 013 D7):
// any active → the dominant active state; else any failed/orphan; else stopped.
// No new backend state is introduced.
function pipelineAggregateStatus(p) {
    const sts = p.models.map(function (m, i) { return pipelineEntryStatus(p, m, i); });
    if (sts.indexOf('running') !== -1) return 'running';
    if (sts.indexOf('starting') !== -1) return 'starting';
    if (sts.indexOf('stopping') !== -1) return 'stopping';
    if (sts.indexOf('pending') !== -1) return 'pending';
    if (sts.indexOf('failed') !== -1) return 'failed';
    if (sts.indexOf('orphan') !== -1) return 'orphan';
    return 'stopped';
}

function pipelineStateBadge(st) {
    return '<span class="status-badge ' + st + '">' + t('models.status.' + st) + '</span>';
}

function pipelineHasOwnedActive(p) {
    return instancesData.some(function (i) { return i.pipeline_id === p.id && isActive(i.state); });
}

function pipelineActiveToggle(p) {
    return '<label class="filter-switch" title="' + esc(t('pipelines.field.active_hint')) + '">' +
        '<span class="toggle-switch toggle-pipeline"><input type="checkbox" data-id="' + escAttr(p.id) + '"' + (p.active ? ' checked' : '') +
        ' onchange="togglePipelineActive(this.dataset.id, this.checked)"><span class="toggle-slider"></span></span></label>';
}

// pipelineActionStrip is the Models-style inline action strip (ADR 013 UX):
// state-driven Start (stopped) or Restart + Stop (running), plus the
// always-available Edit and Delete. No overflow "…" menu — every action is a
// direct icon button on desktop and mobile alike, matching the "My Models"
// action pattern the Owner asked the pipeline list to adopt.
function pipelineActionStrip(p) {
    let s = '';
    if (pipelineHasOwnedActive(p)) {
        s += iconBtn(ICONS.restart, t('pipelines.actions.restart'), 'warning', 'restartPipeline', p.id);
        s += iconBtn(ICONS.stop, t('pipelines.actions.stop'), 'danger', 'stopPipeline', p.id);
    } else {
        s += iconBtn(ICONS.start, t('pipelines.actions.start'), 'success', 'startPipeline', p.id);
    }
    s += iconBtn(ICONS.edit, t('pipelines.actions.edit'), 'ghost', 'editPipeline', p.id);
    s += iconBtn(ICONS.copy, t('pipelines.actions.copy'), 'ghost', 'copyPipeline', p.id);
    s += iconBtn(ICONS.del, t('pipelines.actions.delete'), 'danger', 'deletePipeline', p.id);
    return s;
}

function renderPipelines() {
    const empty = document.getElementById('pipelines-empty');
    const filterEmpty = document.getElementById('pipelines-filter-empty');
    const list = document.getElementById('pipeline-list');
    if (pipelinesData.length === 0) {
        list.innerHTML = '';
        if (empty) empty.style.display = 'block';
        if (filterEmpty) filterEmpty.style.display = 'none';
        return;
    }
    if (empty) empty.style.display = 'none';
    const search = (document.getElementById('pf-search').value || '').toLowerCase();
    const autoF = document.getElementById('pf-autostart').checked;
    let filtered = pipelinesData.filter(function (p) {
        if (search && p.name.toLowerCase().indexOf(search) === -1) return false;
        if (autoF && !p.active) return false;
        return true;
    });
    if (filtered.length === 0) {
        list.innerHTML = '<div class="empty-state" style="padding:1.5rem;"><p style="font-size:0.85rem;">' + esc(t('pipelines.filter.no_match')) + '</p></div>';
        return;
    }
    if (filterEmpty) filterEmpty.style.display = 'none';
    list.innerHTML = filtered.map(function (p) {
        const st = pipelineAggregateStatus(p);
        const autoBadge = p.active ? '<span class="autostart-indicator" title="' + esc(t('pipelines.col.autostart')) + '">A</span>' : '';
        return '<div class="model-row">' +
            '<div class="model-row-main">' +
                '<div class="model-row-name">' +
                    autoBadge +
                    '<span class="status-badge ' + st + '">' + t('models.status.' + st) + '</span>' +
                    '<span class="model-row-title pl-name" title="' + escAttr(p.name) + '">' + esc(p.name) + '</span>' +
                '</div>' +
                '<div class="model-row-sub pl-chips-wrap">' + pipelineChips(p) + '</div>' +
            '</div>' +
            '<div class="model-row-actions action-group">' +
                pipelineActionStrip(p) +
            '</div>' +
        '</div>';
    }).join('');
}

async function pipelineAction(action, id, successKey) {
    try {
        await api('/pipelines/' + id + '/' + action, { method: 'POST' });
        showToast(t(successKey), 'success');
    } catch (e) {
        // A group stop/restart can return a non-200 that still executed
        // partially: show it as a warning and always re-render from the
        // server, which now holds the real per-instance state.
        const msg = (e && e.message) || '';
        const partial = msg === 'pipeline_stop_incomplete' || msg === 'pipeline_restart_incomplete';
        showToast(friendlyError(e), partial ? 'warning' : 'error');
    }
    // Always re-render from the server: a non-200 group stop/restart may have
    // executed partially, so the client's copy of the state is not trustworthy.
    try {
        await reloadAllData(); renderAll();
    } catch (e) { showToast(friendlyError(e), 'error'); }
}

function startPipeline(id) { pipelineAction('start', id, 'common.started'); }
function stopPipeline(id) { pipelineAction('stop', id, 'common.stopped'); }
function restartPipeline(id) { pipelineAction('restart', id, 'common.restarted'); }

// Per-component control (G3-RES-01, ADR 024 D-11): dispatch a single-instance
// command on the unified Commands surface, targeting the entry's InstanceID.
// The server is the source of truth, so always re-render from a fresh reload.
async function componentCommand(command, instanceId, successKey) {
    try {
        await api('/commands/execute', { method: 'POST', body: JSON.stringify({ command: command, targetId: instanceId }) });
        showToast(t(successKey), 'success');
    } catch (e) {
        showToast(friendlyError(e), 'error');
    }
    try {
        await reloadAllData(); renderAll();
    } catch (e) { showToast(friendlyError(e), 'error'); }
}

function startComponent(instanceId) { componentCommand('instance.start', instanceId, 'common.started'); }
function stopComponent(instanceId) { componentCommand('instance.stop', instanceId, 'common.stopped'); }
function restartComponent(instanceId) { componentCommand('instance.restart', instanceId, 'common.restarted'); }

async function togglePipelineActive(id, active) {
    const p = pipelinesData.find(function (x) { return x.id === id; });
    if (!p) return;
    const body = JSON.stringify({ name: p.name, active: active, models: p.models });
    try {
        await api('/pipelines/' + id, { method: 'PUT', body: body });
        await reloadAllData(); renderAll();
    } catch (err) { showToast(friendlyError(err), 'error'); await reloadAllData(); renderAll(); }
}

function deletePipeline(id) {
    const p = pipelinesData.find(function (x) { return x.id === id; });
    const name = p ? p.name : id;
    showConfirm(t('pipelines.delete.confirm', { name: name }), async function () {
        try {
            await api('/pipelines/' + id, { method: 'DELETE' });
            closeConfirm();
            showToast(t('common.deleted'), 'success');
            await reloadAllData(); renderAll();
        } catch (err) {
            closeConfirm();
            showToast(friendlyError(err), 'error');
        }
    });
}

function plModelOptions(selectedId) {
    return '<option value="">' + esc(t('pipelines.field.model_select')) + '</option>' +
        modelsData.map(function (m) {
            return '<option value="' + escAttr(m.id) + '"' + (m.id === selectedId ? ' selected' : '') + '>' + esc(m.name) + '</option>';
        }).join('');
}

// ─── Linear pipeline builder (ADR 013 Owner UI: Scratch-inspired blocks) ───
//
// renderPlBuilder renders plEntries as a vertical sequence of blocks. Each block
// is one PipelineModel entry: an order number, a model selector, a compact
// segmented args mode [From model | Custom] (Custom reveals a textarea whose
// non-empty value fully replaces the model args), and explicit reorder controls
// (move up / move down, disabled at the sequence bounds) plus a remove control.
// No DAG/branching/drag&drop and no decorative connectors: the sequence mirrors
// the existing ordered-launch contract; backend entry identity and args
// semantics are unchanged. Value edits (select/textarea) mutate the array
// without re-rendering (preserves focus); structural edits (add/remove/move)
// re-render so the order numbers stay consistent.
function renderPlBuilder() {
    const c = document.getElementById('pl-models-container');
    if (!c) return;
    if (!plEntries || plEntries.length === 0) plEntries.push(plNewEntry('', 'model', '', false));
    const n = plEntries.length;
    const upTitle = t('pipelines.btn.move_up');
    const downTitle = t('pipelines.btn.move_down');
    const removeTitle = t('pipelines.btn.remove_model');
    const argsLabel = t('pipelines.field.args');
    const segModel = t('pipelines.field.args_from_model');
    const segCustom = t('pipelines.field.args_custom');
    const overrideNote = t('pipelines.field.args_override_note');
    const overrideHint = t('pipelines.field.args_override_hint');
    let html = '';
    for (let i = 0; i < n; i++) {
        const e = plEntries[i];
        html += '<div class="pl-block" role="listitem" aria-label="' + esc(t('pipelines.block.step', { n: i + 1 })) + '" data-idx="' + i + '" ondragover="plDragOver(event,' + i + ')" ondragleave="plDragLeave(event)" ondrop="plDrop(event,' + i + ')">';
        html += '<div class="pl-block-head">';
        html += '<span class="pl-drag" draggable="true" ondragstart="plDragStart(event,' + i + ')" ondragend="plDragEnd(event)" aria-label="' + esc(t('pipelines.btn.drag')) + '">' + ICONS.drag + '</span>';
        html += '<span class="pl-step">' + (i + 1) + '</span>';
        html += '<select class="pl-model-select" onchange="plSetModel(' + i + ', this.value)">' + plModelOptions(e.model_id) + '</select>';
        html += '<div class="pl-block-actions">';
        html += '<button type="button" class="pl-act pl-act-up"' + (i > 0 ? '' : ' disabled') + ' title="' + esc(upTitle) + '" aria-label="' + esc(upTitle) + '" onclick="plMoveEntry(' + i + ',-1)"><svg viewBox="0 0 24 24"><path d="M12 8l-6 8h12z"/></svg></button>';
        html += '<button type="button" class="pl-act pl-act-down"' + (i < n - 1 ? '' : ' disabled') + ' title="' + esc(downTitle) + '" aria-label="' + esc(downTitle) + '" onclick="plMoveEntry(' + i + ',1)"><svg viewBox="0 0 24 24"><path d="M12 16l-6-8h12z"/></svg></button>';
        html += '<button type="button" class="pl-act pl-act-remove" title="' + esc(removeTitle) + '" aria-label="' + esc(removeTitle) + '" onclick="plRemoveEntry(' + i + ')">' + ICONS.del + '</button>';
        html += '</div>';
        html += '</div>';
        html += '<div class="pl-args-row">';
        html += '<span class="pl-args-label">' + argsLabel + '</span>';
        html += '<div class="pl-seg" role="radiogroup" aria-label="' + esc(argsLabel) + '">';
        html += '<label class="pl-seg-item"><input type="radio" class="pl-args-radio" name="plargs' + i + '" value="model"' + (e.argsMode !== 'custom' ? ' checked' : '') + ' onchange="plSetArgsMode(' + i + ', \'model\')"><span>' + segModel + '</span></label>';
        html += '<label class="pl-seg-item"><input type="radio" class="pl-args-radio" name="plargs' + i + '" value="custom"' + (e.argsMode === 'custom' ? ' checked' : '') + ' onchange="plSetArgsMode(' + i + ', \'custom\')"><span class="pl-seg-help" data-tooltip="' + esc(t('pipelines.help.args_custom')) + '" tabindex="0">' + segCustom + '</span></label>';
        html += '</div>';
        html += '</div>';
        if (e.argsMode === 'custom') {
            html += '<div class="pl-args-override" data-visible="1">';
            html += '<textarea class="pl-args-input" rows="4" placeholder="' + esc(overrideHint) + '" oninput="plEntryArgsText(' + i + ', this.value)">' + esc(e.argsText) + '</textarea>';
            html += '</div>';
        }
        html += '</div>';
    }
    html += '<button type="button" class="btn btn-ghost pl-add" onclick="plAddEntry()">' + t('pipelines.btn.add_model') + '</button>';
    c.innerHTML = html;
}

function plAddEntry() {
    if (!plEntries) plEntries = [];
    plEntries.push(plNewEntry('', 'model', '', false));
    renderPlBuilder();
}

function plRemoveEntry(i) {
    if (!plEntries || plEntries.length <= 1) return;
    plEntries.splice(i, 1);
    renderPlBuilder();
}

function plMoveEntry(i, dir) {
    if (!plEntries) return;
    const to = i + dir;
    if (to < 0 || to >= plEntries.length) return;
    const tmp = plEntries[i]; plEntries[i] = plEntries[to]; plEntries[to] = tmp;
    renderPlBuilder();
}

let _plDragIdx = -1;
function plDragStart(e, idx) {
    _plDragIdx = idx;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', String(idx));
    e.target.closest('.pl-block').classList.add('pl-dragging');
}
function plDragEnd(e) {
    _plDragIdx = -1;
    document.querySelectorAll('.pl-block').forEach(function (b) { b.classList.remove('pl-dragging', 'pl-drop-above', 'pl-drop-below'); });
}
function plDragOver(e, idx) {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (idx === _plDragIdx) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const above = e.clientY < rect.top + rect.height / 2;
    document.querySelectorAll('.pl-block').forEach(function (b) { b.classList.remove('pl-drop-above', 'pl-drop-below'); });
    e.currentTarget.classList.add(above ? 'pl-drop-above' : 'pl-drop-below');
}
function plDragLeave(e) {
    e.currentTarget.classList.remove('pl-drop-above', 'pl-drop-below');
}
function plDrop(e, idx) {
    e.preventDefault();
    if (_plDragIdx < 0 || _plDragIdx === idx) { plDragEnd(e); return; }
    const rect = e.currentTarget.getBoundingClientRect();
    const above = e.clientY < rect.top + rect.height / 2;
    let to = above ? idx : idx + 1;
    if (to > _plDragIdx) to--;
    const item = plEntries.splice(_plDragIdx, 1)[0];
    plEntries.splice(to, 0, item);
    _plDragIdx = -1;
    renderPlBuilder();
}

function plSetModel(i, value) {
    if (plEntries && plEntries[i]) plEntries[i].model_id = value;
}

function plSetArgsMode(i, mode) {
    if (!plEntries || !plEntries[i]) return;
    plEntries[i].argsMode = mode;
    renderPlBuilder();
}

function plEntryArgsText(i, text) {
    if (plEntries && plEntries[i]) plEntries[i].argsText = text || '';
}

function openPipelineModal(p) {
    if (modelsData.length === 0) {
        showToast(t('pipelines.error.no_models'), 'error');
        return;
    }
    const form = document.getElementById('pipeline-form');
    form.reset();
    document.getElementById('pipeline-modal-title').textContent = p ? t('pipelines.edit.title') : t('pipelines.create.title');
    document.getElementById('pipeline-submit-btn').textContent = p ? t('pipelines.btn.save') : t('pipelines.btn.create');
    form.id.value = p ? p.id : '';
    form.name.value = p ? p.name : '';
    form.active.checked = p ? !!p.active : false;
    // Build the linear builder state from the pipeline (Create: one empty
    // block; Edit: one block per entry, preserving entry id + args mode).
    plEntries = [];
    if (p && p.models && p.models.length) {
        p.models.forEach(function (m) {
            plEntries.push(plNewEntry(m.model_id, (m.args && m.args.length) ? 'custom' : 'model', renderArgs(m.args || []), m.auto_start, m.id));
        });
    } else {
        plEntries.push(plNewEntry('', 'model', '', false));
    }
    renderPlBuilder();
    document.getElementById('pipeline-modal').style.display = 'flex';
}

function openCreatePipelineModal() {
    openPipelineModal(null);
}

function editPipeline(id) {
    openPipelineModal(pipelinesData.find(function (x) { return x.id === id; }) || null);
}

// copyPipeline (ADR 027): opens the create form pre-filled from the source
// pipeline. Entry ids are cleared so the server issues new ones (ADR 013 D1);
// model references and order are preserved; active defaults to off.
function copyPipeline(id) {
    const p = pipelinesData.find(function (x) { return x.id === id; });
    if (!p) return;
    openPipelineModal(p);
    const form = document.getElementById('pipeline-form');
    form.id.value = '';
    document.getElementById('pipeline-modal-title').textContent = t('pipelines.create.title');
    document.getElementById('pipeline-submit-btn').textContent = t('pipelines.btn.create');
    document.getElementById('pl-name').value = t('entity.copy.name', { name: p.name });
    document.getElementById('pl-active').checked = false;
    plEntries.forEach(function (e) { e.id = ''; });
    renderPlBuilder();
}

async function handlePipelineSubmit(e) {
    e.preventDefault();
    const f = e.target;
    const models = [];
    for (let i = 0; i < plEntries.length; i++) {
        const entry = plEntries[i];
        if (!entry.model_id) { showToast(t('pipelines.error.model_required'), 'error'); return false; }
        // Custom mode: the parsed (quote-aware) args fully replace the model's
        // args. From-model mode: empty args → the model's args are used.
        // auto_start is a legacy per-entry field, no longer editable in the UI
        // (an Active pipeline launches every entry). It round-trips the stored
        // value unchanged so existing data is preserved on edit; on create it
        // defaults to false. The backend ignores it for launch decisions.
        const args = (entry.argsMode === 'custom') ? parseArgs(entry.argsText) : [];
        models.push({
            id: entry.id,
            model_id: entry.model_id,
            args: args,
            auto_start: !!entry.autoStart
        });
    }
    if (models.length === 0) {
        showToast(t('pipelines.error.no_models_selected'), 'error');
        return false;
    }
    const body = JSON.stringify({ name: f.name.value, active: f.active.checked, models: models });
    const id = f.id.value;
    const btn = document.getElementById('pipeline-submit-btn');
    const oldLabel = btn.textContent;
    btn.disabled = true;
    btn.textContent = t('common.loading');
    try {
        if (id) {
            await api('/pipelines/' + id, { method: 'PUT', body: body });
            showToast(t('common.saved'), 'success');
        } else {
            await api('/pipelines', { method: 'POST', body: body });
            showToast(t('common.created'), 'success');
        }
        closeModal('pipeline-modal');
        await reloadAllData(); renderAll();
    } catch (err) {
        showToast(friendlyError(err), 'error');
    } finally {
        btn.disabled = false;
        btn.textContent = oldLabel;
    }
    return false;
}

// ─── Logs ───────────────────────────────────────────────────────────────────

function updateLogInstanceSelect() {
    const sel = document.getElementById('log-instance-select');
    const cur = sel.value;
    const allInsts = instancesData.slice().sort(function (a, b) {
        const ta = a.started_at ? new Date(a.started_at).getTime() : 0;
        const tb = b.started_at ? new Date(b.started_at).getTime() : 0;
        return tb - ta;
    });
    const logsEmpty = document.getElementById('logs-empty');
    if (logsEmpty) logsEmpty.style.display = allInsts.length === 0 ? 'block' : 'none';
    sel.innerHTML = '<option value="">' + t('logs.select.all') + '</option>' +
        allInsts.map(function (i) {
            const stateLabel = historyStateLabel(i.state);
            const label = getModelName(i.model_id) + ' | ' + compactInstanceId(i.id) + ' | ' + stateLabel;
            return '<option value="' + escAttr(i.id) + '">' + esc(label) + '</option>';
        }).join('');
    sel.value = cur;
}

function switchLogInstance() {
    const instId = document.getElementById('log-instance-select').value;
    updateLogInstanceBar(instId);
    connectLogStream(instId);
}

function updateLogInstanceBar(instId) {
    const bar = document.getElementById('log-instance-bar');
    if (!bar) return;
    if (!instId) { bar.style.display = 'none'; return; }
    const inst = instancesData.find(function (i) { return i.id === instId; });
    if (!inst) { bar.style.display = 'none'; return; }
    const started = fmtTime(inst.started_at);
    const stateLabel = historyStateLabel(inst.state);
    bar.innerHTML = '<span class="log-bar-model" title="' + escAttr(getModelName(inst.model_id)) + '">' + esc(getModelName(inst.model_id)) + '</span>' +
        ' <span class="log-sep">|</span> <code title="' + escAttr(inst.id) + '">' + esc(compactInstanceId(inst.id)) + '</code>' +
        ' <span class="log-sep">|</span> ' + t('logs.bar.pid') + ': ' + (inst.pid || '—') +
        ' <span class="log-sep">|</span> <span class="status-badge ' + esc(inst.state) + '">' + esc(stateLabel) + '</span>' +
        ' <span class="log-sep">|</span> ' + t('logs.bar.started') + ': ' + started;
    bar.style.display = 'flex';
}

function connectLogStream(instanceId) {
    if (logEs) { logEs.close(); logEs = null; }
    currentLogInstance = instanceId || '';
    const url = instanceId
        ? '/api/v1/instances/' + encodeURIComponent(instanceId) + '/logs/stream'
        : '/api/v1/logs/stream';
    logEs = new EventSource(url);
    logEs.onmessage = function (e) {
        let d;
        try {
            d = JSON.parse(e.data);
        } catch { return; }
        // Client-side dedup by broker sequence: the server replays the last
        // 1000 lines on every (re)connect, so without this a reconnect (return
        // to the Logs page, stream switch, network blip) re-appends lines
        // already rendered. The broker sequence is a single monotonic counter;
        // a value below the last seen one means the counter restarted (server
        // restart), in which case accepting resumes from scratch.
        const seq = d.sequence;
        if (typeof seq === 'number') {
            if (seq < lastLogSeq) lastLogSeq = 0;
            if (seq <= lastLogSeq) return;
            lastLogSeq = seq;
        }
        if (logPaused) return;
        appendLogLine(d);
    };
    // EventSource retries by itself; probe now (instead of waiting up to the
    // 5 s interval) so a dropped server surfaces in the UI immediately.
    logEs.onerror = function () {
        if (serverOnline) probeServer();
    };
}

function appendLogLine(d) {
    const stream = d.stream || 'stdout';
    const search = document.getElementById('log-search').value.toLowerCase();
    if (search && (d.message || '').toLowerCase().indexOf(search) === -1) return;

    const view = document.getElementById('log-view');
    const emptyEl = document.getElementById('logs-empty');
    if (emptyEl) emptyEl.style.display = 'none';

    const div = document.createElement('div');
    div.className = 'log-line ' + stream;
    const ts = d.time ? new Date(d.time).toLocaleTimeString() : '';
    const instLabel = d.instance_id ? '<span class="log-inst" title="' + escAttr(d.instance_id) + '">' + esc(compactInstanceId(d.instance_id, true)) + '</span>' : '';
    div.innerHTML = '<span class="log-time">' + ts + '</span>' + instLabel + '<span class="log-source">[' + esc(stream) + ']</span>' + esc(d.message);
    view.appendChild(div);

    // querySelectorAll returns a STATIC NodeList: its .length is frozen at
    // capture time and a detached lines[0] makes .remove() a no-op, so the
    // previous `while (lines.length > 2000) lines[0].remove();` spun forever
    // and wedged the tab's main thread once 2001 lines accumulated. Compute
    // the overflow once and remove exactly that many oldest lines.
    const lines = view.querySelectorAll('.log-line');
    const overflow = lines.length - LOG_VIEW_MAX_LINES;
    for (let i = 0; i < overflow; i++) lines[i].remove();
    if (document.getElementById('log-autoscroll').checked) {
        view.scrollTop = view.scrollHeight;
    }
}

function applyLogSearch() {
    const view = document.getElementById('log-view');
    const search = document.getElementById('log-search').value.toLowerCase();
    Array.from(view.children).forEach(function (div) {
        const text = div.textContent.toLowerCase();
        div.style.display = (!search || text.indexOf(search) !== -1) ? '' : 'none';
    });
}

function toggleLogPause() {
    logPaused = !logPaused;
    document.getElementById('log-pause-btn').textContent = logPaused ? t('logs.resume') : t('logs.pause');
}

function clearLogView() {
    document.getElementById('log-view').innerHTML = '';
    // The DOM is empty now, so replayed history may be appended again on the
    // next (re)connect without duplicating rendered lines.
    lastLogSeq = 0;
}

function viewInstanceLogs(instanceId) {
    const sel = document.getElementById('log-instance-select');
    if (instanceId) {
        sel.value = instanceId;
        updateLogInstanceBar(instanceId);
    } else {
        updateLogInstanceBar('');
    }
    navigate('logs');
    if (logEs && currentLogInstance !== (instanceId || '')) connectLogStream(instanceId);
}

// ─── Navigation ─────────────────────────────────────────────────────────────

// FIX-18 (I-5A round 5, Owner 2026-12-10): the active section is a pure local
// view preference (like the menu-collapse and editor-panel states): it is
// stored in the browser and restored on the next open/reload, so a refresh
// returns the user to the section they were in. The preference never changes
// any data, poll or contract.
const ACTIVE_VIEW_KEY = 'goal_active_view';

function navigate(view) {
    currentView = view;
    try { localStorage.setItem(ACTIVE_VIEW_KEY, view); } catch (e) { /* storage unavailable */ }
    document.querySelectorAll('.view').forEach(function (v) { v.classList.remove('active'); });
    const target = document.getElementById('view-' + view);
    if (target) target.classList.add('active');
    document.querySelectorAll('.nav-item').forEach(function (n) { n.classList.remove('active'); });
    const navBtn = document.querySelector('.nav-item[data-view="' + view + '"]');
    if (navBtn) navBtn.classList.add('active');

    // The live-log stream is page-scoped: leaving the Logs page closes the
    // EventSource (frees the server subscription, network, and the main-thread
    // append work on the hidden #log-view); returning reconnects to the
    // currently selected instance. Replayed history is deduped by sequence, so
    // the view continues without duplicated lines.
    if (view === 'logs') {
        if (!logEs) {
            const sel = document.getElementById('log-instance-select');
            connectLogStream(sel ? sel.value : '');
        }
    } else if (logEs) {
        logEs.close();
        logEs = null;
    }
    // Resource sampling is page-scoped like the log stream: fetch on entry and
    // refresh only while visible; leaving stops the interval so a hidden view
    // creates no backend / GPU provider load.
    if (view === 'resources') {
        loadResources();
        startResourcesRefresh();
    } else {
        stopResourcesRefresh();
    }
    if (view === 'adv-settings') loadSettings();
    if (view === 'commands') loadCommands();
    // Instruction run-status polling is page-scoped like the resource sampling:
    // entering refetches the list (and resumes the poll when the result modal
    // is still open); leaving frees the timer so a hidden view creates no
    // backend load and no re-run happens on page refresh (state is restored
    // from the backend on the next open).
    if (view === 'instructions') {
        loadInstructions();
        if (instructionResultRunId && document.getElementById('instruction-result-modal').style.display === 'flex') {
            startInstructionRunPolling(instructionResultRunId);
        }
    } else {
        stopInstructionRunPolling();
    }
}

// ─── Wizard (create / edit model) ───────────────────────────────────────────

function openWizard(modelId) {
    wizStep = 1;
    wizEditId = modelId || null;
    rtSelectedId = null;
    const form = document.getElementById('wizard-form');
    form.reset();
    document.getElementById('wizard-error').style.display = 'none';
    document.getElementById('wiz-env-container').innerHTML = '';
    document.getElementById('wiz-env-container').setAttribute('data-original-keys', '[]');
    removeCopyEnvNotices();
    document.querySelector('input[name=wiz-rt-mode][value=existing]').checked = true;
    onWizRtModeChange();
    loadWizardRuntimeCards();

    const titleEl = document.getElementById('wizard-title');
    titleEl.textContent = wizEditId ? t('wizard.title.edit') : t('wizard.title.add');

    if (wizEditId) {
        const m = modelsData.find(function (x) { return x.id === wizEditId; });
        if (m) {
            document.getElementById('wiz-name').value = m.name || '';
            document.getElementById('wiz-args').value = renderArgs(m.args || []);
            document.getElementById('wiz-autostart').checked = !!m.active;
            document.getElementById('wiz-delay-group').style.display = m.active ? '' : 'none';
            document.getElementById('wiz-autostart-delay').value = m.autostart_delay || 0;
            if (m.runtime_id) {
                rtSelectedId = m.runtime_id;
                renderRtDropdown();
            }
            // Pre-fill existing environment keys (write-only: keys visible, values hidden)
            if (m.environment_keys && m.environment_keys.length) {
                var envContainer = document.getElementById('wiz-env-container');
                envContainer.setAttribute('data-original-keys', JSON.stringify(m.environment_keys));
                m.environment_keys.forEach(function (key) {
                    var div = document.createElement('div');
                    div.className = 'env-row';
                    div.style.display = 'flex';
                    div.style.gap = '6px';
                    div.style.marginBottom = '6px';
                    div.setAttribute('data-existing', 'true');
                    div.innerHTML = '<input type="text" value="' + escAttr(key) + '" readonly style="flex:1;padding:6px;border:1px solid var(--border);border-radius:4px;background:var(--bg-input);color:var(--text-primary);opacity:0.7;">' +
                        '<input type="text" placeholder="' + esc(t('wizard.env.write_only_placeholder')) + '" style="flex:2;padding:6px;border:1px solid var(--border);border-radius:4px;background:var(--bg-input);color:var(--text-primary);">' +
                        '<button type="button" class="btn btn-danger btn-sm" onclick="this.parentElement.remove()">&times;</button>';
                    envContainer.appendChild(div);
                });
            } else {
                document.getElementById('wiz-env-container').setAttribute('data-original-keys', '[]');
            }
        }
    }
    document.getElementById('wizard-modal').style.display = 'flex';
    updateWizardStep();
}

function closeWizard() { document.getElementById('wizard-modal').style.display = 'none'; }

// copyModel (ADR 027): reuses the edit pre-fill of the wizard, then switches
// to create mode (wizEditId = null) so the submit path is POST /models.
// Name becomes the localized copy suggestion, active defaults to off; the
// environment keys are pre-filled write-only (values are never exposed).
function copyModel(id) {
    const m = modelsData.find(function (x) { return x.id === id; });
    if (!m) return;
    openWizard(id);
    wizEditId = null;
    document.getElementById('wizard-title').textContent = t('wizard.title.add');
    document.getElementById('wiz-name').value = t('entity.copy.name', { name: m.name });
    document.getElementById('wiz-autostart').checked = false;
    document.getElementById('wiz-delay-group').style.display = 'none';
    showCopyEnvNotice('wiz-env-container', m.environment_keys);
    updateWizardStep();
}

function loadWizardRuntimeCards() {
    rtSelectedId = null;
    document.getElementById('wiz-rt-search').value = '';
    if (runtimesData.length === 0 && !wizEditId) {
        document.querySelector('input[name=wiz-rt-mode][value=new]').checked = true;
        onWizRtModeChange();
    }
    renderRtDropdown();
}

var rtSelectedId = null;

// rtDisplayPath resolves the full logical executable path for display.
// If the executable is already absolute (drive letter, POSIX root, or UNC),
// it is returned as-is; otherwise it is joined with the working directory.
// The result carries no "exe:"/"cwd:" labels.
function rtDisplayPath(r) {
    const exe = (r.executable || '').trim();
    const cwd = (r.working_directory || '').trim();
    if (!exe) return cwd;
    if (/^[A-Za-z]:[\\/]/.test(exe) || exe.charAt(0) === '/' || exe.charAt(0) === '\\') {
        return exe;
    }
    if (!cwd) return exe;
    const sep = cwd.indexOf('\\') !== -1 ? '\\' : '/';
    return cwd.replace(/[\\\/]+$/, '') + sep + exe;
}

function renderRtDropdown() {
    const dd = document.getElementById('wiz-rt-dropdown');
    const search = document.getElementById('wiz-rt-search');
    if (!dd || !search) return;
    if (runtimesData.length === 0) {
        dd.innerHTML = '<div class="rt-dropdown-empty">' + esc(t('wizard.rt.empty')) + '</div>';
        return;
    }
    const query = search.value.toLowerCase();
    const filtered = runtimesData.filter(function (r) {
        return !query || r.name.toLowerCase().indexOf(query) !== -1;
    });
    if (filtered.length === 0) {
        dd.innerHTML = '<div class="rt-dropdown-empty">' + esc(t('wizard.rt.none')) + '</div>';
        return;
    }
    dd.innerHTML = filtered.map(function (r) {
        const sel = r.id === rtSelectedId;
        const path = rtDisplayPath(r);
        return '<div class="rt-dropdown-item' + (sel ? ' selected' : '') + '" data-id="' + escAttr(r.id) + '" title="' + escAttr(path) + '" onmousedown="selectRtItem(this.dataset.id)">' +
            (sel ? '<span class="rt-check">✓</span>' : '') +
            '<span class="rt-name">' + esc(r.name) + '</span>' +
            (path ? '<span class="rt-sep"> · </span><span class="rt-path">' + esc(path) + '</span>' : '') +
        '</div>';
    }).join('');
}

function rtDropdownKeydown(e) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const dd = document.getElementById('wiz-rt-dropdown');
        const items = Array.from(dd.querySelectorAll('.rt-dropdown-item'));
        if (items.length === 0) return;
        let idx = items.findIndex(function (el) { return el.classList.contains('selected'); });
        if (e.key === 'ArrowDown') idx = Math.min(idx + 1, items.length - 1);
        else idx = Math.max(idx - 1, 0);
        items.forEach(function (el) { el.classList.remove('kb-focus'); });
        items[idx].classList.add('kb-focus');
        items[idx].scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter') {
        e.preventDefault();
        const dd = document.getElementById('wiz-rt-dropdown');
        const sel = dd.querySelector('.rt-dropdown-item.kb-focus') || dd.querySelector('.rt-dropdown-item.selected');
        if (sel) selectRtItem(sel.dataset.id);
    } else if (e.key === 'Escape') {
        e.stopPropagation();
    }
}

function selectRtItem(id) {
    rtSelectedId = id;
    const r = runtimesData.find(function (x) { return x.id === id; });
    if (!r) return;
    document.getElementById('wiz-rt-search').value = '';
    renderRtDropdown();
}

function onWizRtModeChange() {
    const mode = document.querySelector('input[name=wiz-rt-mode]:checked').value;
    document.getElementById('wiz-rt-existing-section').style.display = mode === 'existing' ? '' : 'none';
    document.getElementById('wiz-rt-new-section').style.display = mode === 'new' ? '' : 'none';
    // The mode switch changes which required fields are visible, so the
    // shared form legend must re-sync with the new mode.
    updateWizardStep();
}

function wizRuntimeReady() {
    const mode = document.querySelector('input[name=wiz-rt-mode]:checked').value;
    return mode !== 'existing' || !!rtSelectedId;
}

function wizGoto(step) {
    if (step === 3 && !wizRuntimeReady()) {
        wizStep = 2;
        updateWizardStep();
        wizError(t('wizard.error.runtime'));
        return;
    }
    wizStep = step;
    updateWizardStep();
}

function wizPrev() { if (wizStep > 1) { wizStep--; updateWizardStep(); } }

function updateWizardStep() {
    document.querySelectorAll('#wizard-steps .wizard-step').forEach(function (s) {
        const n = parseInt(s.dataset.step);
        s.classList.toggle('active', n === wizStep);
        s.classList.toggle('done', n < wizStep);
    });
    document.querySelectorAll('#wizard-modal .wizard-panel').forEach(function (p) {
        p.classList.toggle('active', parseInt(p.dataset.panel) === wizStep);
    });
    // Form Field Standard: the shared legend appears only while the active
    // wizard step carries at least one VISIBLE required field (the hidden
    // «Создать» sub-section must not keep the legend alive on «Выбрать»).
    const wizLegend = document.getElementById('wizard-legend');
    const wizPanel = document.querySelector('#wizard-modal .wizard-panel.active');
    if (wizLegend && wizPanel) {
        const visibleRequired = Array.prototype.some.call(wizPanel.querySelectorAll('[data-required]'), function (l) {
            const r = l.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
        });
        wizLegend.hidden = !visibleRequired;
    }
    document.getElementById('wiz-prev').style.display = wizStep > 1 ? '' : 'none';
    const nextBtn = document.getElementById('wiz-next');
    nextBtn.textContent = wizStep === 3 ? (wizEditId ? t('wizard.btn.save') : t('wizard.btn.create')) : t('wizard.btn.next');
}

async function handleWizardSubmit(e) {
    e.preventDefault();
    if (wizStep < 3) {
        if (wizStep === 1 && !document.getElementById('wiz-name').value.trim()) {
            wizError(t('wizard.error.name'));
            return;
        }
        if (wizStep === 2 && !wizRuntimeReady()) {
            wizError(t('wizard.error.runtime'));
            return;
        }
        wizStep++;
        updateWizardStep();
        return;
    }

    const name = document.getElementById('wiz-name').value.trim();
    if (!name) { wizError(t('wizard.error.name')); return; }

    const rtMode = document.querySelector('input[name=wiz-rt-mode]:checked').value;
    let runtimeId = '';
    if (rtMode === 'existing') {
        runtimeId = rtSelectedId || '';
        if (!runtimeId) {
            wizError(t('wizard.error.runtime')); return;
        }
    }

    const submitBtn = document.getElementById('wiz-next');
    if (submitBtn.disabled) return;
    submitBtn.disabled = true;
    const oldLabel = submitBtn.textContent;
    submitBtn.textContent = t('common.loading');

    try {
        if (rtMode === 'new') {
            const rtName = document.getElementById('wiz-rt-name').value.trim();
            const rtExe = document.getElementById('wiz-rt-executable').value.trim();
            if (!rtName || !rtExe) { wizError(t('common.error.fill_rt')); return; }
            const rtBody = { name: rtName, executable: rtExe };
            const rtWd = document.getElementById('wiz-rt-workdir').value.trim();
            if (rtWd) rtBody.working_directory = rtWd;
            const rt = await api('/runtimes', { method: 'POST', body: JSON.stringify(rtBody) });
            runtimeId = rt.id;
        }

        if (!runtimeId) { wizError(t('wizard.error.runtime')); return; }

        const body = {
            name: name,
            runtime_id: runtimeId,
            args: parseArgs(document.getElementById('wiz-args').value),
            active: document.getElementById('wiz-autostart').checked
        };
        if (body.active) {
            const delay = parseInt(document.getElementById('wiz-autostart-delay').value) || 0;
            if (delay > 0) body.autostart_delay = delay;
        }

        if (wizEditId) {
            // Build environment_patch for lossless edit
            const patch = buildEnvPatch('wiz-env-container');
            if (patch.length) body.environment_patch = patch;
            await api('/models/' + wizEditId, { method: 'PUT', body: JSON.stringify(body) });
            showToast('"' + name + '" ' + t('common.saved'), 'success');
        } else {
            const env = collectEnvRows('wiz-env-container');
            if (Object.keys(env).length) body.environment = env;
            await api('/models', { method: 'POST', body: JSON.stringify(body) });
            showToast('"' + name + '" ' + t('common.created'), 'success');
        }
        closeWizard();
        await reloadAllData(); renderAll();
    } catch (e2) {
        submitBtn.disabled = false;
        submitBtn.textContent = oldLabel;
        wizError(friendlyError(e2));
        return;
    }
    submitBtn.disabled = false;
    submitBtn.textContent = oldLabel;
}

function wizError(msg) {
    const el = document.getElementById('wizard-error');
    el.textContent = msg;
    el.style.display = 'block';
}

// ─── Environment rows ───────────────────────────────────────────────────────

function addEnvRow(containerId) {
    const div = document.createElement('div');
    div.className = 'env-row';
    div.style.display = 'flex';
    div.style.gap = '6px';
    div.style.marginBottom = '6px';
    div.innerHTML = '<input type="text" placeholder="' + esc(t('wizard.env.key_placeholder')) + '" style="flex:1;padding:6px;border:1px solid var(--border);border-radius:4px;background:var(--bg-input);color:var(--text-primary);">' +
        '<input type="text" placeholder="' + esc(t('wizard.env.value_placeholder')) + '" style="flex:2;padding:6px;border:1px solid var(--border);border-radius:4px;background:var(--bg-input);color:var(--text-primary);">' +
        '<button type="button" class="btn btn-danger btn-sm" onclick="this.parentElement.remove()">&times;</button>';
    document.getElementById(containerId).appendChild(div);
}

function addWizEnvRow() { addEnvRow('wiz-env-container'); }

// showCopyEnvNotice (ADR 027 D-9): contextual notice above an env container
// when a copy pre-filled environment keys. No notice when the source had no
// env keys. The notice is a dynamic DOM node located by class (no template
// id). It describes normal product behavior, so it is a neutral info notice
// of the .notice family (UI-FEEDBACK-01), never a warning presentation.
function removeCopyEnvNotices() {
    document.querySelectorAll('.copy-env-notice').forEach(function (n) { n.remove(); });
}

function showCopyEnvNotice(containerId, keys) {
    removeCopyEnvNotices();
    if (!keys || !keys.length) return;
    const container = document.getElementById(containerId);
    const notice = document.createElement('div');
    notice.className = 'notice notice-info copy-env-notice';
    notice.textContent = t('entity.copy.env_notice');
    container.parentNode.insertBefore(notice, container);
}

function collectEnvRows(containerId) {
    const env = {};
    document.querySelectorAll('#' + containerId + ' .env-row').forEach(function (row) {
        const inputs = row.querySelectorAll('input');
        if (inputs[0] && inputs[0].value.trim()) env[inputs[0].value.trim()] = inputs[1] ? inputs[1].value : '';
    });
    return env;
}

// buildEnvPatch constructs the environment_patch array for a lossless model edit.
// Existing keys (pre-filled rows with data-existing="true"):
//   - still present, value empty => KEEP (no op emitted)
//   - still present, value filled => SET
//   - removed from DOM => DELETE
// New rows (no data-existing):
//   - => SET (ADD)
function buildEnvPatch(containerId) {
    const container = document.getElementById(containerId);
    const originalKeys = JSON.parse(container.getAttribute('data-original-keys') || '[]');
    const patch = [];
    // Check which original keys are still present and their values
    const presentKeys = {};
    container.querySelectorAll('.env-row').forEach(function (row) {
        const inputs = row.querySelectorAll('input');
        if (!inputs[0]) return;
        const key = inputs[0].value.trim();
        if (!key) return;
        const val = inputs[1] ? inputs[1].value : '';
        const isExisting = row.getAttribute('data-existing') === 'true';
        if (isExisting) {
            presentKeys[key] = val;
            if (val !== '') {
                patch.push({ key: key, action: 'set', value: val });
            }
        } else {
            // New key (ADD)
            patch.push({ key: key, action: 'set', value: val });
        }
    });
    // Deleted keys
    originalKeys.forEach(function (key) {
        if (!(key in presentKeys)) {
            patch.push({ key: key, action: 'delete' });
        }
    });
    return patch;
}

// ─── Advanced: Runtimes ─────────────────────────────────────────────────────

function renderAdvRuntimes() {
    const empty = document.getElementById('runtimes-empty');
    const tableWrap = document.getElementById('runtimes-table-wrap');
    if (runtimesData.length === 0) {
        document.getElementById('adv-runtimes-body').innerHTML = '';
        if (empty) empty.style.display = 'block';
        if (tableWrap) tableWrap.dataset.has = '0';
        const compact = document.getElementById('runtimes-compact');
        if (compact) compact.classList.remove('visible');
        return;
    }
    if (empty) empty.style.display = 'none';
    if (tableWrap) tableWrap.dataset.has = '1';
    document.getElementById('adv-runtimes-body').innerHTML = runtimesData.map(function (r) {
        return '<tr><td>' + esc(r.name) + '</td><td title="' + escAttr(r.executable || '') + '">' + esc(r.executable) + '</td><td title="' + escAttr(r.working_directory || '') + '">' + esc(r.working_directory || '—') + '</td>' +
            '<td class="actions-cell"><div class="action-group">' + iconBtn(ICONS.edit, t('runtimes.actions.edit'), 'ghost', 'editRuntime', r.id) +
            iconBtn(ICONS.copy, t('runtimes.actions.copy'), 'ghost', 'copyRuntime', r.id) +
            iconBtn(ICONS.del, t('runtimes.actions.delete'), 'danger', 'deleteRuntime', r.id) + '</div></td></tr>';
    }).join('');
    const compact = document.getElementById('runtimes-compact');
    if (compact) {
        compact.classList.add('visible');
        compact.innerHTML = runtimesData.map(function (r) {
            const cwd = r.working_directory || '';
            return '<div class="compact-row crt-row">' +
                '<div class="compact-main">' +
                    '<div class="compact-l1">' + esc(r.name) + '</div>' +
                    '<div class="compact-l2" title="' + escAttr(r.executable || '') + '">' + esc(r.executable || '—') + '</div>' +
                    (cwd ? '<div class="compact-l3" title="' + escAttr(cwd) + '">' + esc(cwd) + '</div>' : '') +
                '</div>' +
                '<div class="compact-actions">' +
                    iconBtn(ICONS.edit, t('runtimes.actions.edit'), 'ghost', 'editRuntime', r.id) +
                    iconBtn(ICONS.copy, t('runtimes.actions.copy'), 'ghost', 'copyRuntime', r.id) +
                    iconBtn(ICONS.del, t('runtimes.actions.delete'), 'danger', 'deleteRuntime', r.id) +
                '</div>' +
            '</div>';
        }).join('');
    }
    applyFit(fitViews[0]);
}

function showCreateRuntimeModal() {
    const f = document.querySelector('#create-runtime-modal form');
    f.reset();
    document.getElementById('rt-create-env-container').innerHTML = '';
    removeCopyEnvNotices();
    document.getElementById('create-runtime-modal').style.display = 'flex';
}

// copyRuntime (ADR 027): opens the create modal pre-filled from the source
// runtime. Environment keys are pre-filled with empty values (write-only:
// values are never exposed or copied).
function copyRuntime(id) {
    const r = runtimesData.find(function (x) { return x.id === id; });
    if (!r) return;
    showCreateRuntimeModal();
    const f = document.querySelector('#create-runtime-modal form');
    f.querySelector('[name=name]').value = t('entity.copy.name', { name: r.name });
    f.querySelector('[name=executable]').value = r.executable || '';
    f.querySelector('[name=working_directory]').value = r.working_directory || '';
    const keys = r.environment_keys || [];
    keys.forEach(function (key) {
        addEnvRow('rt-create-env-container');
        const lastRow = document.querySelector('#rt-create-env-container .env-row:last-child');
        if (lastRow) lastRow.querySelector('input').value = key;
    });
    showCopyEnvNotice('rt-create-env-container', keys);
}

async function handleCreateRuntime(e) {
    e.preventDefault();
    const f = e.target;
    const body = { name: f.name.value, executable: f.executable.value };
    if (f.working_directory.value) body.working_directory = f.working_directory.value;
    const env = collectEnvRows('rt-create-env-container');
    if (Object.keys(env).length) body.environment = env;
    try {
        await api('/runtimes', { method: 'POST', body: JSON.stringify(body) });
        closeModal('create-runtime-modal');
        showToast(t('common.saved'), 'success');
        await reloadAllData(); renderAll();
    } catch (err) { showToast(friendlyError(err), 'error'); }
    return false;
}

function editRuntime(id) {
    const r = runtimesData.find(function (x) { return x.id === id; });
    if (!r) return;
    const modal = document.getElementById('edit-runtime-modal');
    const f = modal.querySelector('form');
    f.querySelector('[name=id]').value = r.id;
    f.querySelector('[name=name]').value = r.name;
    f.querySelector('[name=executable]').value = r.executable;
    f.querySelector('[name=working_directory]').value = r.working_directory || '';
    const envC = document.getElementById('rt-edit-env-container');
    envC.innerHTML = '';
    envC.setAttribute('data-original-keys', JSON.stringify(r.environment_keys || []));
    if (r.environment_keys && r.environment_keys.length) {
        r.environment_keys.forEach(function (k) {
            const row = document.createElement('div');
            row.className = 'env-row';
            row.setAttribute('data-existing', 'true');
            row.style.display = 'flex';
            row.style.gap = '6px';
            row.style.marginBottom = '6px';
            const i1 = document.createElement('input');
            i1.type = 'text';
            i1.value = k;
            i1.style.cssText = 'flex:1;padding:6px;border:1px solid var(--border);border-radius:4px;background:var(--bg-input);color:var(--text-primary);';
            const i2 = document.createElement('input');
            i2.type = 'text';
            i2.placeholder = t('wizard.env.value_write_only_placeholder');
            i2.style.cssText = 'flex:2;padding:6px;border:1px solid var(--border);border-radius:4px;background:var(--bg-input);color:var(--text-primary);';
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'btn btn-danger btn-sm';
            btn.onclick = function () { row.remove(); };
            btn.innerHTML = '&times;';
            row.appendChild(i1);
            row.appendChild(i2);
            row.appendChild(btn);
            envC.appendChild(row);
        });
    }
    modal.style.display = 'flex';
}

async function handleEditRuntime(e) {
    e.preventDefault();
    const f = e.target;
    const body = { name: f.name.value, executable: f.executable.value };
    if (f.working_directory.value) body.working_directory = f.working_directory.value;
    // Lossless environment edit: untouched keys are KEPT (no op), typed
    // values are SET, removed rows are DELETE, new rows are ADD. The full
    // environment map is never sent on update (write-only values).
    const patch = buildEnvPatch('rt-edit-env-container');
    if (patch.length) body.environment_patch = patch;
    try {
        await api('/runtimes/' + f.querySelector('[name=id]').value, { method: 'PUT', body: JSON.stringify(body) });
        closeModal('edit-runtime-modal');
        showToast(t('common.saved'), 'success');
        await reloadAllData(); renderAll();
    } catch (err) { showToast(friendlyError(err), 'error'); }
    return false;
}

// ─── Runtime delete (replace / cascade) ─────────────────────────────────────

let rtDeleteId = null;

function deleteRuntime(id) {
    const rt = runtimesData.find(function (x) { return x.id === id; });
    if (!rt) return;
    const depModels = modelsData.filter(function (m) { return m.runtime_id === id; });
    if (depModels.length > 0) {
        rtDeleteId = id;
        const content = document.getElementById('rt-delete-content');
        content.innerHTML = '<p><strong>' + esc(rt.name) + '</strong></p>' +
            '<p style="margin-top:0.5rem;">' + t('runtimes.delete.dependents', { count: depModels.length }) + '</p>' +
            '<ul style="margin:0.5rem 0 0.5rem 1.2rem;font-size:0.88rem;color:var(--text-secondary);">' +
            depModels.map(function (m) { return '<li>' + esc(m.name) + '</li>'; }).join('') + '</ul>';
        const otherRt = runtimesData.filter(function (r) { return r.id !== id; });
        document.getElementById('rt-delete-replace-btn').style.display = otherRt.length > 0 ? '' : 'none';
        document.getElementById('rt-delete-modal').style.display = 'flex';
    } else {
        showConfirm(t('runtimes.delete.confirm', { name: rt.name }), async function () {
            try {
                await api('/runtimes/' + id, { method: 'DELETE' });
                closeConfirm();
                showToast(t('common.deleted'), 'success');
                await reloadAllData(); renderAll();
            } catch (err) {
                showToast(friendlyError(err), 'error');
            }
        });
    }
}

function closeRTDelete() {
    document.getElementById('rt-delete-modal').style.display = 'none';
}

function openRTReplace() {
    if (!rtDeleteId) return;
    closeRTDelete();
    const depCount = modelsData.filter(function (m) { return m.runtime_id === rtDeleteId; }).length;
    document.getElementById('rt-replace-msg').textContent = t('runtimes.replace.select', { count: depCount });
    const sel = document.getElementById('rt-replace-select');
    const otherRt = runtimesData.filter(function (r) { return r.id !== rtDeleteId; });
    sel.innerHTML = otherRt.map(function (r) {
        return '<option value="' + escAttr(r.id) + '">' + esc(r.name) + '</option>';
    }).join('');
    document.getElementById('rt-replace-modal').style.display = 'flex';
}

function closeRTReplace() {
    document.getElementById('rt-replace-modal').style.display = 'none';
}

async function confirmRTReplace() {
    const newId = document.getElementById('rt-replace-select').value;
    if (!newId || !rtDeleteId) return;
    const btn = document.getElementById('rt-replace-btn');
    btn.disabled = true;
    btn.textContent = t('confirm.executing');
    try {
        await api('/runtimes/' + rtDeleteId + '/replace', { method: 'POST', body: JSON.stringify({ new_runtime_id: newId }) });
        rtDeleteId = null;
        closeRTReplace();
        showToast(t('common.saved'), 'success');
        await reloadAllData(); renderAll();
    } catch (err) {
        showToast(friendlyError(err), 'error');
    }
    btn.disabled = false;
    btn.textContent = t('runtimes.replace.confirm');
}

function openRTCascade() {
    if (!rtDeleteId) return;
    closeRTDelete();
    const depCount = modelsData.filter(function (m) { return m.runtime_id === rtDeleteId; }).length;
    document.getElementById('rt-cascade-msg').textContent = t('runtimes.cascade.confirm', { count: depCount });
    document.getElementById('rt-cascade-modal').style.display = 'flex';
}

function closeRTCascade() { document.getElementById('rt-cascade-modal').style.display = 'none'; }

async function confirmRTCascade() {
    if (!rtDeleteId) return;
    const btn = document.getElementById('rt-cascade-btn');
    btn.disabled = true;
    btn.textContent = t('confirm.executing');
    try {
        const res = await api('/runtimes/' + rtDeleteId + '/cascade-delete', { method: 'POST' });
        rtDeleteId = null;
        closeRTCascade();
        showToast(t('common.deleted') + (res.models_deleted ? ' (' + res.models_deleted + ' models)' : ''), 'success');
        await reloadAllData(); renderAll();
    } catch (err) {
        showToast(friendlyError(err), 'error');
    }
    btn.disabled = false;
    btn.textContent = t('runtimes.cascade.btn');
}

// ─── Advanced: Instances ────────────────────────────────────────────────────

function renderAdvInstances() {
    const empty = document.getElementById('instances-empty');
    const tableWrap = document.getElementById('instances-table-wrap');
    const visible = instancesData.filter(function (i) { return isActive(i.state) || i.state === 'orphan'; });
    if (visible.length === 0) {
        document.getElementById('adv-instances-body').innerHTML = '';
        if (empty) empty.style.display = 'block';
        if (tableWrap) tableWrap.dataset.has = '0';
        const compact = document.getElementById('instances-compact');
        if (compact) compact.classList.remove('visible');
        return;
    }
    if (empty) empty.style.display = 'none';
    if (tableWrap) tableWrap.dataset.has = '1';
    document.getElementById('adv-instances-body').innerHTML = visible.map(function (i) {
        var isOrphan = i.state === 'orphan';
        var badge = '<span class="status-badge ' + esc(i.state) + '" title="' + esc(t(isOrphan ? 'instances.orphan.hint' : 'models.status.' + i.state) || i.state) + '">' + esc(t('models.status.' + i.state) || i.state) + '</span>';
        var actions;
        if (isOrphan) {
            actions = iconBtn(ICONS.logs, t('instances.actions.logs'), 'ghost', 'viewInstanceLogs', i.id) +
                iconBtn(ICONS.kill, t('instances.actions.kill'), 'danger', 'killInstance', i.id) +
                iconBtn(ICONS.stop, t('instances.actions.dismiss'), 'warning', 'dismissInstance', i.id);
        } else {
            actions = iconBtn(ICONS.logs, t('instances.actions.logs'), 'ghost', 'viewInstanceLogs', i.id) +
                iconBtn(ICONS.stop, t('instances.actions.stop'), 'danger', 'stopInstance', i.id) +
                iconBtn(ICONS.restart, t('instances.actions.restart'), 'warning', 'restartInstance', i.id);
        }
        return '<tr><td class="inst-mono" title="' + escAttr(i.id) + '">' + esc(compactInstanceId(i.id)) + '</td>' +
            '<td class="inst-model" title="' + escAttr(getModelName(i.model_id)) + '">' + esc(getModelName(i.model_id)) + '</td>' +
            '<td class="inst-state">' + badge + '</td>' +
            '<td class="inst-mono">' + (i.pid || '—') + '</td><td class="inst-time" title="' + esc(fmtTime(i.started_at)) + '">' + fmtTime(i.started_at) + '</td><td class="inst-time">' + fmtTime(i.stopped_at) + '</td>' +
            '<td class="inst-mono">' + (i.exit_code != null ? i.exit_code : '—') + '</td>' +
            '<td class="actions-cell"><div class="action-group">' + actions + '</div></td></tr>';
    }).join('');
    const compact = document.getElementById('instances-compact');
    if (compact) {
        compact.classList.add('visible');
        compact.innerHTML = visible.map(function (i) {
            var isOrphan = i.state === 'orphan';
            const range = fmtRange(i.started_at, i.stopped_at) || fmtUptime(i.started_at);
            var badge = '<span class="status-badge ' + esc(i.state) + '" title="' + esc(t(isOrphan ? 'instances.orphan.hint' : 'models.status.' + i.state) || i.state) + '">' + esc(t('models.status.' + i.state) || i.state) + '</span>';
            var actions;
            if (isOrphan) {
                actions = iconBtn(ICONS.logs, t('instances.actions.logs'), 'ghost', 'viewInstanceLogs', i.id) +
                    iconBtn(ICONS.kill, t('instances.actions.kill'), 'danger', 'killInstance', i.id) +
                    iconBtn(ICONS.stop, t('instances.actions.dismiss'), 'warning', 'dismissInstance', i.id);
            } else {
                actions = iconBtn(ICONS.logs, t('instances.actions.logs'), 'ghost', 'viewInstanceLogs', i.id) +
                    iconBtn(ICONS.stop, t('instances.actions.stop'), 'danger', 'stopInstance', i.id) +
                    iconBtn(ICONS.restart, t('instances.actions.restart'), 'warning', 'restartInstance', i.id);
            }
            return '<div class="compact-row cinst-row">' +
                '<div class="compact-main">' +
                    '<div class="compact-l1">' +
                        badge +
                        '<span class="compact-title" title="' + escAttr(getModelName(i.model_id)) + '">' + esc(getModelName(i.model_id)) + '</span>' +
                    '</div>' +
                    '<div class="compact-l2" title="' + escAttr(i.id) + '">' + esc(compactInstanceId(i.id)) + ' · PID ' + (i.pid || '—') + (range ? ' · ' + range : '') + '</div>' +
                '</div>' +
                '<div class="compact-actions">' + actions + '</div>' +
            '</div>';
        }).join('');
    }
    applyFit(fitViews[1]);
}

async function stopInstance(id) {
    try { await api('/instances/' + id + '/stop', { method: 'POST' }); await reloadAllData(); renderAll(); }
    catch (err) { showToast(friendlyError(err), 'error'); }
}

async function restartInstance(id) {
    try { await api('/instances/' + id + '/restart', { method: 'POST' }); await reloadAllData(); renderAll(); }
    catch (err) { showToast(friendlyError(err), 'error'); }
}

async function dismissInstance(id) {
    try { await api('/instances/' + id + '/dismiss', { method: 'POST' }); await reloadAllData(); renderAll(); }
    catch (err) { showToast(friendlyError(err), 'error'); }
}

function killInstance(id) {
    const inst = instancesData.find(function (x) { return x.id === id; });
    const pid = inst && inst.pid ? inst.pid : '—';
    showConfirm(t('instances.kill.confirm', { pid: pid }), async function () {
        try {
            const res = await api('/instances/' + id + '/kill', { method: 'POST' });
            closeConfirm();
            if (res && res.status === 'reconciled') {
                showToast(t('instances.reconciled'), 'success');
            } else {
                showToast(t('instances.killed', { method: res ? res.method : '—' }), 'success');
            }
            await reloadAllData(); renderAll();
        } catch (err) {
            closeConfirm();
            showToast(friendlyError(err), 'error');
        }
    });
}

// ─── Instance History (with filters) ────────────────────────────────────────

function isTerminal(s) { return s === 'exited' || s === 'failed' || s === 'stale'; }

function historyStateLabel(s) {
    var key = 'history.state.' + s;
    var val = t(key);
    if (val !== key) return val;
    var mkey = 'models.status.' + s;
    var mval = t(mkey);
    return mval !== mkey ? mval : s;
}

// Human-readable termination reason for a terminal history row. Maps the
// persisted exit_class (plus state / last_error / recovery_reason) to a
// user-facing label. The raw exit code is NEVER the primary reason: a routine
// GoAl stop shows 3221225786 on Windows (CTRL_BREAK 0xC000013A) or 143 on
// Linux (SIGTERM) — both are normal stops, not crashes. Returns null when no
// reason is known (the state badge still carries the state).
function exitReason(i) {
    if (i.state === 'stale') {
        switch (i.recovery_reason) {
            case 'killed-by-user': return t('history.reason.force_stopped');
            case 'pid-gone':
            case 'pid-not-found': return t('history.reason.process_not_found');
            case 'identity-unconfirmed': return t('history.reason.identity_unconfirmed');
            case 'reconciled-by-user': return t('history.reason.dismissed');
            default: break;
        }
        if (i.exit_class === 'killed') return t('history.reason.force_stopped');
        return null;
    }
    switch (i.exit_class) {
        case 'normal': return t('history.reason.completed');
        case 'signaled':
        case 'context': return t('history.reason.stopped');
        case 'killed':
        case 'timeout': return t('history.reason.force_stopped');
        case 'failure': return t('history.reason.crashed');
        case 'error':
            return i.last_error ? t('history.reason.start_failed', { error: i.last_error }) : t('history.reason.start_failed.short');
        default:
            if (i.state === 'failed' && i.last_error) {
                return t('history.reason.start_failed', { error: i.last_error });
            }
            return null;
    }
}

// Dense-row variant: long start-failure diagnostics are abbreviated in the
// compact row; the full text stays reachable via the row tooltip.
function exitReasonShort(i, reason) {
    if (reason && i.last_error && i.state === 'failed') {
        return t('history.reason.start_failed.short');
    }
    return reason;
}

function renderHistory() {
    const empty = document.getElementById('history-empty');
    const tableWrap = document.getElementById('history-table-wrap');
    const stateF = document.getElementById('hf-state').value;
    const modelF = document.getElementById('hf-model').value;

    let filtered = historyData.filter(function (i) {
        if (stateF && i.state !== stateF) return false;
        if (modelF && i.model_id !== modelF) return false;
        return true;
    });
    filtered.sort(function (a, b) {
        const ta = a.started_at ? new Date(a.started_at).getTime() : 0;
        const tb = b.started_at ? new Date(b.started_at).getTime() : 0;
        return tb - ta;
    });

    if (filtered.length === 0) {
        // Clear the previous render: the filter's onchange path calls
        // renderHistory() without applyFit, so stale rows must not survive
        // into the empty state (same clear contract as renderAdvRuntimes /
        // renderAdvInstances).
        document.getElementById('history-body').innerHTML = '';
        const compact = document.getElementById('history-compact');
        if (compact) compact.classList.remove('visible');
        if (empty) empty.style.display = 'block';
        if (tableWrap) tableWrap.dataset.has = '0';
        return;
    }
    if (empty) empty.style.display = 'none';
    if (tableWrap) tableWrap.dataset.has = '1';
    document.getElementById('history-body').innerHTML = filtered.slice(0, 200).map(function (i) {
        const modelName = i.model_name || getModelName(i.model_id);
        const reason = exitReason(i);
        const reasonText = reason || '—';
        const reasonTitle = i.exit_code != null
            ? ' title="' + escAttr(t('history.reason.exit_code', { code: i.exit_code })) + '"'
            : '';
        return '<tr><td class="inst-model" title="' + escAttr(modelName) + '">' + esc(modelName) + '</td>' +
            '<td class="inst-mono" title="' + escAttr(i.id) + '">' + esc(compactInstanceId(i.id)) + '</td>' +
            '<td class="inst-state"><span class="status-badge ' + esc(i.state) + '">' + esc(historyStateLabel(i.state)) + '</span></td>' +
            '<td class="inst-mono">' + (i.pid || '—') + '</td>' +
            '<td class="inst-time" title="' + esc(fmtTime(i.started_at)) + '">' + fmtTime(i.started_at) + '</td><td class="inst-time" title="' + esc(fmtTime(i.stopped_at)) + '">' + fmtTime(i.stopped_at) + '</td>' +
            '<td class="inst-reason"' + reasonTitle + '>' + esc(reasonText) + '</td>' +
            '<td class="actions-cell"><div class="action-group">' + iconBtn(ICONS.logs, t('instances.actions.logs'), 'ghost', 'viewInstanceLogs', i.id) + '</div></td></tr>';
    }).join('');
    const compact = document.getElementById('history-compact');
    if (compact) {
        compact.classList.add('visible');
        compact.innerHTML = filtered.slice(0, 200).map(function (i) {
            const modelName = i.model_name || getModelName(i.model_id);
            const range = fmtRange(i.started_at, i.stopped_at);
            const title = [fmtTime(i.started_at), fmtTime(i.stopped_at)].join(' → ');
            const reason = exitReason(i);
            let tooltipText = i.id;
            if (range) tooltipText += ' · ' + title;
            if (i.exit_code != null) tooltipText += ' · ' + t('history.reason.exit_code', { code: i.exit_code });
            if (reason && reason !== exitReasonShort(i, reason)) tooltipText += ' · ' + reason;
            const rangeTitle = ' title="' + escAttr(tooltipText) + '"';
            const reasonPart = reason ? ' · ' + esc(exitReasonShort(i, reason)) : '';
            return '<div class="compact-row chist-row">' +
                '<div class="compact-main">' +
                    '<div class="compact-l1">' +
                        '<span class="status-badge ' + esc(i.state) + '">' + esc(historyStateLabel(i.state)) + '</span>' +
                        '<span class="compact-title" title="' + escAttr(modelName) + '">' + esc(modelName) + '</span>' +
                    '</div>' +
                    '<div class="compact-l2"' + rangeTitle + '>' + esc(compactInstanceId(i.id)) + ' · PID ' + (i.pid || '—') + reasonPart + (range ? ' · ' + range : '') + '</div>' +
                '</div>' +
                '<div class="compact-actions">' +
                    iconBtn(ICONS.logs, t('instances.actions.logs'), 'ghost', 'viewInstanceLogs', i.id) +
                '</div>' +
            '</div>';
        }).join('');
    }
    applyFit(fitViews[2]);
}

// ─── Instance Cleanup ───────────────────────────────────────────────────────

function openCleanup() {
    document.querySelectorAll('input[name=cleanup-mode]').forEach(function (r) { r.checked = r.value === 'all_terminal'; });
    document.getElementById('cleanup-modal').style.display = 'flex';
}

function closeCleanup() { document.getElementById('cleanup-modal').style.display = 'none'; }

async function confirmCleanup() {
    const mode = document.querySelector('input[name=cleanup-mode]:checked').value;
    const body = { mode: mode };
    try {
        const res = await api('/instances/cleanup', { method: 'POST', body: JSON.stringify(body) });
        closeCleanup();
        showToast(t('instances.cleanup.result', { count: res.deleted }), 'success');
        await reloadAllData(); renderAll();
    } catch (err) {
        showToast(friendlyError(err), 'error');
    }
}

// ─── Settings ───────────────────────────────────────────────────────────────

async function loadSettings() {
    try {
        lastMetrics = await api('/metrics');
    } catch {}
    renderSettings();
    portableUpdateEntitySelector();
}

// Pure re-render of the Settings read-only values from the already-fetched
// lastMetrics. Split from loadSettings so a UI language switch can re-localize
// #set-auth (a JS-rendered t() value, not a static [data-i18n] label) without
// re-fetching /metrics and without re-entering the edit form's unsaved values.
function renderSettings() {
    const m = lastMetrics || {};
    if (!('auth_enabled' in m)) return;
    document.getElementById('set-listen').textContent = m.listen_address || '127.0.0.1';
    document.getElementById('set-port').textContent = m.web_port ? String(m.web_port) : '-';
    document.getElementById('set-auth').textContent = m.auth_enabled ? t('settings.server.auth.on') : t('settings.server.auth.off');
}

// ─── Error messages ─────────────────────────────────────────────────────────

const errorPatterns = [
    [/invalid credentials/i, 'err.invalid_credentials'],
    [/too many login attempts|rate.?limited/i, 'err.rate_limited'],
    [/invalid csrf token/i, 'err.invalid_csrf'],
    [/^unauthorized$/i, 'err.unauthorized'],
    [/model not found/i, 'err.model_not_found'],
    [/runtime not found/i, 'err.runtime_not_found'],
    [/instance not found/i, 'err.instance_not_found'],
    [/no running instance/i, 'err.no_running_instance'],
    [/in use|referenced|depend/i, 'err.in_use'],
    [/port.*in use|address already in use/i, 'err.port_in_use'],
    [/executable.*not found|no such file/i, 'err.executable_not_found'],
    [/cannot enable auth/i, 'err.auth_credentials'],
    [/not a valid bind address/i, 'err.addr_invalid'],
    [/web_port must be/i, 'err.port_invalid'],
    [/password must not exceed/i, 'err.password_too_long'],
    [/failed to save config/i, 'err.config_save_failed'],
    [/failed to load config/i, 'err.config_load_failed'],
    [/validation failed/i, 'err.validation_failed'],
    [/failed to hash password|failed to create session|template error|internal server error/i, 'err.internal'],
    [/not found/i, 'err.not_found'],
];

const errorCodeKeys = {
    rate_limited: 'err.rate_limited',
    conflict: 'err.in_use',
    invalid_runtime: 'err.runtime_not_found',
    invalid_model: 'err.model_not_found',
    not_found: 'err.not_found',
    unauthorized: 'err.unauthorized',
    internal_server_error: 'err.internal',
};

// Bounded lifecycle error tokens (API.md). They win over the HTTP code: 409
// conflict also covers "object is in use", which is a different message.
const lifecycleTokenKeys = {
    launch_in_flight: 'err.launch_in_flight',
    not_restartable: 'err.not_restartable',
    shutting_down: 'err.shutting_down',
    launch_aborted: 'err.shutting_down',
    instance_not_found: 'err.instance_not_found',
    pipeline_stop_incomplete: 'err.pipeline_stop_incomplete',
    pipeline_restart_incomplete: 'err.pipeline_restart_incomplete',
};

function translateServerMessage(msg) {
    if (!msg) return t('err.unknown');
    for (let i = 0; i < errorPatterns.length; i++) {
        if (errorPatterns[i][0].test(msg)) return t(errorPatterns[i][1]);
    }
    return t('err.server_wrap', { detail: msg });
}

function friendlyError(err) {
    const msg = (err && err.message) || '';
    if (lifecycleTokenKeys[msg]) return t(lifecycleTokenKeys[msg]);
    if (err && err.code && errorCodeKeys[err.code]) return t(errorCodeKeys[err.code]);
    return translateServerMessage(msg);
}

// ─── Canonical tooltip (single system) ──────────────────────────────────────
// The only user-visible tooltip mechanism: one floating #goaltip element whose
// content comes from the data-tooltip attribute. Trigger elements must not also
// carry a native title attribute (a double tooltip is a defect). Positioning:
// above the target when it fits, otherwise below; horizontally clamped to the
// viewport so the tooltip is never clipped or causes horizontal overflow.
let tipActiveEl = null;
// Set by a touch activation of the info control, so that a second touch
// activation hides the hint. Hover and focus already run tipShow() before the
// click fires, so tooltip visibility alone cannot tell an activation from a
// passive reveal.
let tipHintLatched = false;
// Logical identity of the latched control. Row re-renders (renderModels on the
// 3 s refresh, renderResources on the 5 s poll) rebuild their innerHTML and
// replace the trigger node, so tipActiveEl alone can no longer recognize the
// same control after a refresh: the latched hint must then be hideable by a
// second activation of the re-rendered node, and a re-render that detaches the
// focused trigger must not count as a user blur.
let tipLatchKey = null;
function tipControlKey(el) {
    if (!el || !el.getAttribute) return null;
    // Tooltip text + onclick alone are not a control identity: repeated
    // controls (orphan hints, pipeline chip hints) carry identical pairs.
    // data-tip-id carries the entity id the control belongs to (model /
    // pipeline entry) — stable across row re-renders — so two visually and
    // textually identical controls count as the same logical control only
    // when they describe the same entity.
    return (el.getAttribute('data-tooltip') || '') + '|' +
        (el.getAttribute('onclick') || '') + '|' +
        (el.getAttribute('data-tip-id') || '');
}
// A click only acts when the tap behind it was a real touch. Armed by a touch
// pointerup and cleared by every pointerdown, so a mouse click — and Enter or
// Space, which have no pointer at all — reach toggleHint unarmed and do nothing.
let tipTouchActivation = false;
// Last pointer position, used only by the mouseout re-render rebinding above.
let tipLastPointer = { x: -1, y: -1 };
document.addEventListener('pointermove', function (e) {
    tipLastPointer = { x: e.clientX, y: e.clientY };
}, true);


// The full-screen instruction editor is a background surface like a modal:
// while it is open, no tooltip of an element behind it may show or survive
// (I-5A-UI-POLISH FIX-01, Owner 2026-12-10). The guard lives inside the one
// canonical tooltip system — tipHide()/the latch state are the single
// cleanup, never a second manager, a z-index trick or a synthetic event.
function instructionEditorOpen() {
    const h = document.getElementById('ins-editor-host');
    return !!(h && h.style.display === 'flex');
}

// A toggle changes its OWN tooltip text under the pointer that just clicked
// it: refresh the visible #goaltip from the same attribute source instead of
// leaving the pre-click text latched until the next hover.
function refreshActiveTooltip(target) {
    const tipEl = document.getElementById('goaltip');
    if (!tipEl || !tipEl.classList.contains('visible')) return;
    if (tipActiveEl !== target) return;
    const text = target.getAttribute('data-tooltip');
    if (text) tipEl.textContent = text;
}

function tipShow(target) {
    const tipEl = document.getElementById('goaltip');
    if (!tipEl) return;
    // A tooltip behind an open full-screen surface must never (re)appear: the
    // list keeps polling under the editor, and the re-render survival path
    // below must not resurrect the hint of the detached trigger node.
    if (instructionEditorOpen() && !(target.closest && target.closest('.ins-editor-host'))) return;
    const text = target.getAttribute('data-tooltip');
    if (!text) return;
    tipEl.textContent = text;
    // FIX-23 (Owner 2026-12-10): a hint trigger marked data-tip-scroll (the
    // block user comment) gets the bounded, scrollable variant of the SAME
    // single tooltip element — wrapped text, capped height and pointer access
    // to the full content. Every other trigger keeps the plain
    // pointer-events-none hint contract.
    tipEl.classList.toggle('is-scrollable', target.hasAttribute('data-tip-scroll'));
    if (target.hasAttribute('data-tip-scroll')) tipEl.scrollTop = 0;
    tipEl.classList.add('visible');
    tipEl.setAttribute('aria-hidden', 'false');
    const r = target.getBoundingClientRect();
    const tr = tipEl.getBoundingClientRect();
    const margin = 8;
    let left = r.left + r.width / 2 - tr.width / 2;
    if (left < margin) left = margin;
    if (left + tr.width > window.innerWidth - margin) left = window.innerWidth - margin - tr.width;
    if (left < margin) left = margin;
    let top = r.top - tr.height - 8;
    if (top < margin) top = r.bottom + 8;
    // FIX-BLOCK-COMMENT-MULTILINE (Owner 2026-12-12): a tall hint placed
    // below its trigger must never leave the viewport bottom (the comment
    // variant is capped at 50vh, so the clamp always fits).
    if (top + tr.height > window.innerHeight - margin) top = window.innerHeight - margin - tr.height;
    if (top < margin) top = margin;
    tipEl.style.left = Math.round(left) + 'px';
    tipEl.style.top = Math.round(top) + 'px';
    target.setAttribute('aria-describedby', 'goaltip');
    if (tipActiveEl !== target) tipHintLatched = false;
    tipActiveEl = target;
}

function tipHide() {
    const tipEl = document.getElementById('goaltip');
    if (!tipEl) return;
    tipEl.classList.remove('visible');
    tipEl.setAttribute('aria-hidden', 'true');
    tipHintLatched = false;
    tipLatchKey = null;
    if (tipActiveEl) {
        tipActiveEl.removeAttribute('aria-describedby');
        tipActiveEl = null;
    }
}

// FIX-22 (I-5A round 5): the visual editor's Escape contract closes an open
// information hint FIRST (one Escape per effect), so it needs to ask and act
// on the shared manager without re-implementing it.
window.tooltipHintVisible = function () {
    const tipEl = document.getElementById('goaltip');
    return !!(tipEl && tipEl.classList.contains('visible'));
};
window.tooltipHintHide = function () { tipHide(); };

function toggleHint(el) {
    const fromTouch = tipTouchActivation;
    tipTouchActivation = false;
    if (!el || !fromTouch) return;
    if (tipHintLatched && (tipActiveEl === el || tipControlKey(el) === tipLatchKey)) { tipHide(); return; }
    tipShow(el);
    tipHintLatched = true;
    tipLatchKey = tipControlKey(el);
}

function tipTargetFromEvent(e) {
    const el = e && e.target ? e.target : null;
    return el && el.closest ? el.closest('[data-tooltip]') : null;
}

function anyModalOverlayOpen() {
    const els = document.querySelectorAll('.modal-overlay');
    for (let i = 0; i < els.length; i++) {
        if (els[i].style.display === 'flex') return true;
    }
    return false;
}

// A row re-render (renderModels / renderResources / ...) replaces the latched
// control's node. When hover or focus reaches the fresh node of the same
// logical control, rebind the visible hint to it instead of re-showing —
// re-showing would clear the latch and break the second-activation-hides
// contract. Returns true when the hint was rebound (caller must not call
// tipShow).
function tipRebindAfterRerender(tEl) {
    if (!(tipHintLatched && tipActiveEl && tipActiveEl.isConnected === false && tipControlKey(tEl) === tipLatchKey)) return false;
    tipActiveEl = tEl;
    tEl.setAttribute('aria-describedby', 'goaltip');
    return true;
}

function bindTooltipSystem() {
    document.addEventListener('mouseover', function (e) {
        const tEl = tipTargetFromEvent(e);
        if (tEl && tEl !== tipActiveEl) {
            if (tipRebindAfterRerender(tEl)) return;
            tipShow(tEl);
        }
    });
    document.addEventListener('mouseout', function (e) {
        // A tap emits a mouseover/mouseout pair around the gesture, and the
        // trailing mouseout is Chromium restoring the pre-tap hover target even
        // though the finger never left the control. A touch-activated hint
        // therefore outlives a hover-leave; a second touch activation hides it.
        if (!tipActiveEl || tipHintLatched) return;
        // The editor opening (or any open background surface) dismisses the
        // hint outright — the re-render survival rebinding below must not run.
        if (instructionEditorOpen()) { tipHide(); return; }
        // The scrollable comment hint is pointer-interactive: moving the
        // pointer INTO it (reading or scrolling the full comment) must not
        // dismiss it.
        const tipElNow = document.getElementById('goaltip');
        if (e.relatedTarget && tipElNow && tipElNow.contains(e.relatedTarget)) return;
        const related = tipTargetFromEvent({ target: e.relatedTarget });
        if (related !== tipActiveEl) {
            // Re-render survival (I-4 UI consistency, Owner: no regression
            // during polling and list updates): when the hidden trigger was
            // REPLACED by a list re-render (disconnected node) and the pointer
            // never moved, the fresh trigger under the last known pointer
            // position rebinds the hint through the same tipShow path. A real
            // pointer leave (connected trigger, nothing usable under the
            // cursor) still hides the hint.
            if (tipActiveEl.isConnected === false && tipLastPointer.x >= 0) {
                const under = document.elementFromPoint(tipLastPointer.x, tipLastPointer.y);
                const fresh = under && under.closest ? under.closest('[data-tooltip]') : null;
                if (fresh && fresh !== tipActiveEl) { tipShow(fresh); return; }
            }
            tipHide();
        }
    });
    // Touch is the only modality that toggles (C-4 (a)): pointerup arms the
    // activation for a touch pointer, pointerdown and keydown disarm it, so a
    // mouse click and a keyboard activation reach toggleHint unarmed and
    // hover/focus alone own the tooltip. keydown also clears a flag left armed by
    // a touch pointerup that never produced a click.
    document.addEventListener('pointerdown', function () { tipTouchActivation = false; });
    document.addEventListener('keydown', function (e) {
        tipTouchActivation = false;
        // Escape dismisses a visible tooltip (UI-FEEDBACK-01) without moving
        // focus: the trigger keeps focus, so the focusout contract is untouched.
        if (e.key === 'Escape' && tipActiveEl) tipHide();
    });
    // Click-to-toggle: a .ctx-info trigger shows (or hides) the tooltip on
    // click/tap, so touch and keyboard users are not limited to hover/focus.
    document.addEventListener('click', function (e) {
        const tEl = tipTargetFromEvent(e);
        if (tEl && tEl.classList && tEl.classList.contains('ctx-info')) {
            // tipControlKey makes the toggle survive a re-render of the same
            // logical control (the row rebuild replaces the DOM node).
            if (tipHintLatched && (tipActiveEl === tEl || tipControlKey(tEl) === tipLatchKey)) { tipHide(); return; }
            tipShow(tEl);
            tipHintLatched = true;
            tipLatchKey = tipControlKey(tEl);
            // A SYNCHRONOUS modal open (the target-phase handler already
            // flipped the overlay) would otherwise leave the opening click's
            // own hint above the overlay: microtask checkpoints run between
            // listener callbacks, so the modal guard hides BEFORE this
            // bubble-phase latch re-shows. Dismiss immediately in that case
            // (Owner 2026-12-08: opening a modal closes background tooltips,
            // including the one latched by the click that opened it). A
            // trigger living INSIDE the open overlay is not background: its
            // own click-toggle keeps working there (UI-SERVICES-01 field help).
            if (anyModalOverlayOpen()) {
                const host = tEl.closest ? tEl.closest('.modal-overlay') : null;
                const hostOpen = host && host.getBoundingClientRect().width > 0;
                if (!hostOpen) tipHide();
            }
            return;
        }
        // Outside click dismisses a latched (click/tap-activated) tooltip.
        if (tipActiveEl && tipHintLatched && (!tEl || tEl !== tipActiveEl)) tipHide();
    });
    document.addEventListener('pointerup', function (e) { tipTouchActivation = e.pointerType === 'touch'; });
    document.addEventListener('focusin', function (e) {
        const tEl = tipTargetFromEvent(e);
        if (tEl && tEl !== tipActiveEl) {
            if (tipRebindAfterRerender(tEl)) return;
            tipShow(tEl);
        }
    });
    document.addEventListener('focusout', function (e) {
        if (!tipActiveEl) return;
        // A latched (click/tap-activated) hint outlives focus changes, exactly
        // as it already outlives hover-leave; it is dismissed by a second
        // activation of the same control, an outside click, or Escape. This
        // also covers the incidental blur a row re-render causes when it
        // detaches the focused trigger (Chromium still reports the node as
        // connected while dispatching focusout, so isConnected cannot tell
        // the two apart).
        if (tipHintLatched) return;
        // Only hide when focus actually leaves the trigger (not on unrelated
        // focus changes elsewhere, which would hide a hover tooltip).
        const from = e.target;
        if (from === tipActiveEl || (from && from.contains && from.contains(tipActiveEl))) tipHide();
    });
    window.addEventListener('scroll', function () { tipHide(); }, true);
    window.addEventListener('resize', function () { tipHide(); });
}

// Modal-open guard (I-4 Owner 2.6 + final visual pass): NO tooltip of a
// background element may stay visible above an open modal overlay — including
// the hint latched by the very click that opened it. The Owner clarified the
// UI-FEEDBACK-01 1.10 contract on 2026-12-08: opening a modal closes
// background tooltips; deferred (pending) background activations are
// cancelled; the click-toggle keeps working for ordinary non-modal triggers.
// This is ONE guard inside the single canonical tooltip system — not a second
// manager: the moment any .modal-overlay becomes visible, the shared tipHide()
// runs, clearing hover, focus and latched state together, so a pending
// activation cannot outlive the overlay either. A z-index change alone is not
// the fix: the tooltip is dismissed, not merely buried. The hover/focus/
// Escape and re-render contracts otherwise stay untouched; tooltips inside
// the overlay keep working because the guard fires only on the overlay's own
// visibility transition, not on interactions within it.
function bindTooltipModalGuard() {
    if (typeof MutationObserver !== 'function') return;
    const mo = new MutationObserver(function (muts) {
        for (let i = 0; i < muts.length; i++) {
            const el = muts[i].target;
            if (el.style && el.style.display === 'flex') { tipHide(); return; }
        }
    });
    document.querySelectorAll('.modal-overlay').forEach(function (el) {
        mo.observe(el, { attributes: true, attributeFilter: ['style'] });
    });
    // The editor host opens asynchronously (two API calls after the click),
    // so the opening click's own latch survives the synchronous check above;
    // the visibility transition of the host runs the same single tipHide().
    const editorHost = document.getElementById('ins-editor-host');
    if (editorHost) mo.observe(editorHost, { attributes: true, attributeFilter: ['style'] });
}

// ─── Shared responsive contract: TABLE iff it fits, otherwise CARDS ─────────
// One contract for every list view (Runtimes / Instances / History), driven by
// the ACTUAL content width (the wrapper's own width, sidebar included) — never
// by a viewport breakpoint. The table wrapper is overflow:hidden (a horizontal
// table scrollbar is a defect, not a state) and the mode is re-evaluated after
// every render, every language switch, and on any size change via
// ResizeObserver. While in card mode the table stays laid out at the same
// width but invisible (height 0), so its scrollWidth is a live measurement of
// the width the table would require.
const fitViews = [
    { table: 'runtimes-table-wrap', cards: 'runtimes-compact' },
    { table: 'instances-table-wrap', cards: 'instances-compact' },
    { table: 'history-table-wrap', cards: 'history-compact' },
    { table: 'commands-table-wrap', cards: 'commands-compact' },
    { table: 'instructions-table-wrap', cards: 'instructions-compact' },
    { table: 'res-tree-wrap', cards: 'res-tree-cards' }
];

function applyFit(view) {
    const wrap = document.getElementById(view.table);
    const cards = document.getElementById(view.cards);
    if (!wrap || !cards) return;
    if (wrap.dataset.has !== '1') {
        wrap.classList.remove('fit-table');
        cards.classList.remove('visible');
        return;
    }
    // FRACTIONAL right-edge comparison, not the integer scrollWidth: scrollWidth
    // rounds the table's fractional max-content width to nearest, so a natural
    // width in (clientWidth+1, clientWidth+1.5] rounded DOWN to clientWidth+1 and
    // passed a +1 tolerance while the table actually rendered wider — selecting
    // table mode with the actions column past wrap.right+1. The wrapper box is
    // mode-invariant (static width:auto vs absolute width:100% of the same
    // positioned .view), so this verdict is stable across both modes.
    const table = wrap.querySelector('table');
    const fits = table.getBoundingClientRect().right <= wrap.getBoundingClientRect().right + 1;
    wrap.classList.toggle('fit-table', fits);
    cards.classList.toggle('visible', !fits);
}

// Truncation-conditional canonical hint (I-4 UI consistency, Owner 2026-12-08):
// a candidate carries data-full-text; when its content is ACTUALLY clipped
// (scrollWidth > clientWidth) it becomes a hint trigger — tabindex for the
// keyboard plus data-tooltip for the SINGLE #goaltip system (mouse hover, tap
// mouseover and focus all reach it; Escape and leaving hide it). When the text
// fits or is empty there is no trigger and no hint at all. Re-evaluated after
// every list render and on every width change (syncAllFit is already driven by
// the shared ResizeObserver and by language switches). User text stays
// escaped; #goaltip assigns it via textContent, never as markup.
function applyTruncationHints() {
    document.querySelectorAll('.trunc-candidate').forEach(function (el) {
        const full = el.getAttribute('data-full-text') || '';
        const clipped = !!full && el.scrollWidth > el.clientWidth + 1;
        if (clipped) {
            el.setAttribute('data-tooltip', full);
            el.setAttribute('tabindex', '0');
        } else {
            el.removeAttribute('data-tooltip');
            el.removeAttribute('tabindex');
        }
    });
}

function syncAllFit() {
    fitViews.forEach(applyFit);
    applyTruncationHints();
}

let fitObserversBound = false;

function bindFitObservers() {
    if (fitObserversBound) return;
    fitObserversBound = true;
    if (typeof ResizeObserver === 'function') {
        const ro = new ResizeObserver(function () { syncAllFit(); });
        fitViews.forEach(function (v) {
            const el = document.getElementById(v.table);
            if (el) ro.observe(el);
        });
    } else {
        window.addEventListener('resize', syncAllFit);
    }
}

// ─── Modal helpers ──────────────────────────────────────────────────────────

function closeModal(id) { document.getElementById(id).style.display = 'none'; }

function isWizardOpen() {
    const w = document.getElementById('wizard-modal');
    return !!w && w.style.display === 'flex';
}

function isPipelineModalOpen() {
    const m = document.getElementById('pipeline-modal');
    return !!m && m.style.display === 'flex';
}

function showConfirm(msg, onYes) {
    const el = document.getElementById('confirm-message');
    el.textContent = '';
    el.style.whiteSpace = 'pre-line';
    msg.split('\n').forEach(function (line, idx) {
        if (idx > 0) el.appendChild(document.createElement('br'));
        el.appendChild(document.createTextNode(line));
    });
    const btn = document.getElementById('confirm-yes');
    btn.disabled = false;
    btn.textContent = t('common.confirm');
    btn.onclick = async function () {
        btn.disabled = true;
        btn.textContent = t('confirm.executing');
        try {
            await onYes();
        } finally {
            btn.disabled = false;
            btn.textContent = t('common.confirm');
        }
    };
    document.getElementById('confirm-modal').style.display = 'flex';
}

function closeConfirm() { document.getElementById('confirm-modal').style.display = 'none'; }

function showBlockedModal(title, dependents) {
    const content = document.getElementById('rt-delete-content');
    let html = '<p><strong>' + esc(title) + '</strong></p>';
    html += '<p class="hint-text" style="margin-top:0.8rem;">' + t('blocked.used_by') + '</p><ul style="margin:0.5rem 0 0.5rem 1.2rem;font-size:0.88rem;color:var(--text-secondary);">';
    dependents.forEach(function (d) { html += '<li>' + esc(d) + '</li>'; });
    html += '</ul><p class="hint-text" style="margin-top:0.8rem;">' + t('blocked.hint') + '</p>';
    content.innerHTML = html;
    document.getElementById('rt-delete-modal').style.display = 'flex';
}

// ─── Toast ──────────────────────────────────────────────────────────────────

// Toast live regions (UI-FEEDBACK-01): routine/success/warning go to the
// polite region, errors to the assertive one, so each message is announced
// exactly once at the urgency its severity warrants. Containers never take
// keyboard focus.
function showToast(msg, type) {
    const div = document.createElement('div');
    div.className = 'toast ' + (type || '');
    div.textContent = msg;
    const container = document.getElementById(type === 'error' ? 'toast-error-container' : 'toast-container');
    container.appendChild(div);
    setTimeout(function () { div.remove(); }, 4000);
}

// ─── Server connection monitor ────────────────────────────────────────────

let serverOnline = true;
let healthProbeInFlight = false;
let healthTimer = null;

async function probeServer() {
    if (healthProbeInFlight) return;
    healthProbeInFlight = true;
    try {
        // Any HTTP response (even non-2xx) proves the server is reachable;
        // only a fetch-level network failure means the connection is down.
        // The body is consumed (and discarded): an unconsumed fetch body keeps
        // the request in-flight in the browser's network stack.
        const r = await fetch('/api/v1/health', { cache: 'no-store' });
        await r.text();
        setServerOnline(true);
    } catch {
        setServerOnline(false);
    } finally {
        healthProbeInFlight = false;
    }
}

function setServerOnline(online) {
    if (serverOnline === online) return;
    serverOnline = online;
    const dot = document.getElementById('server-dot');
    if (dot) dot.className = 'status-dot ' + (online ? 'online' : 'offline');
    const banner = document.getElementById('conn-banner');
    if (banner) banner.style.display = online ? 'none' : 'flex';
    if (online) showToast(t('conn.restored'), 'success');
}

function startHealthMonitor() {
    if (healthTimer) return;
    probeServer();
    healthTimer = setInterval(probeServer, 5000);
}

window.addEventListener('offline', function () {
    setServerOnline(false);
});
window.addEventListener('online', function () {
    probeServer();
});

// ─── Refresh loop ───────────────────────────────────────────────────────────

function startRefresh() {
    if (refreshTimer) clearInterval(refreshTimer);
    refreshTimer = setInterval(async function () {
        await reloadAllData();
        renderAll();
    }, 3000);
}

// ─── Mobile Drawer ──────────────────────────────────────────────────────────

function toggleDrawer() {
    const sidebar = document.getElementById('sidebar');
    const overlay = document.getElementById('drawer-overlay');
    const isOpen = sidebar.classList.contains('open');
    if (isOpen) { closeDrawer(); } else {
        sidebar.classList.add('open');
        overlay.classList.add('open');
    }
}

function closeDrawer() {
    document.getElementById('sidebar').classList.remove('open');
    document.getElementById('drawer-overlay').classList.remove('open');
}

// ─── Main-menu collapse (I-5A FIX-14, Owner clarification 2026-12-10) ───────
// A pure view preference: one body class plus the --sidebar-w CSS variable.
// It never touches the Definition, the layout, any server contract or the
// mobile drawer; the preference itself lives in localStorage only. The button
// keeps ONE vertical position in both states (the logo row is a fixed-height
// anchor) and the compact panel never widens to fit it — collapsed, the
// button straddles the panel boundary from app.js-side CSS, not by resizing.
const NAV_COLLAPSE_KEY = 'goal_nav_collapsed';

function navCollapsed() {
    return document.body.classList.contains('nav-collapsed');
}

function applyNavCollapse() {
    const btn = document.getElementById('nav-collapse-btn');
    if (!btn) return;
    const collapsed = navCollapsed();
    const key = collapsed ? 'nav.expand' : 'nav.collapse';
    btn.setAttribute('data-i18n-tooltip', key);
    btn.setAttribute('data-i18n-aria', key);
    btn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    btn.innerHTML = collapsed ? ICONS.nav_expand : ICONS.nav_collapse;
    // Collapsed, the section labels are hidden: every item keeps its
    // accessible name and the shared tooltip from its OWN i18n key. Expanded,
    // both are removed — the visible text stays the only label (no duplicate
    // tooltip on a visible name).
    document.querySelectorAll('.sidebar-nav .nav-item').forEach(function (item) {
        const label = item.querySelector('span[data-i18n]');
        if (!label) return;
        if (collapsed) {
            item.setAttribute('data-i18n-tooltip', label.dataset.i18n);
            item.setAttribute('data-i18n-aria', label.dataset.i18n);
        } else {
            item.removeAttribute('data-i18n-tooltip');
            item.removeAttribute('data-i18n-aria');
            item.removeAttribute('data-tooltip');
        }
    });
    applyI18n();
    // The button's own tooltip text just changed under the pointer that
    // clicked it: refresh the visible #goaltip from the same attribute.
    refreshActiveTooltip(btn);
}

function toggleNavCollapse() {
    const next = !navCollapsed();
    document.body.classList.toggle('nav-collapsed', next);
    try { localStorage.setItem(NAV_COLLAPSE_KEY, next ? '1' : '0'); } catch (e) { /* storage unavailable */ }
    applyNavCollapse();
}

function initNavCollapse() {
    let collapsed = false;
    try { collapsed = localStorage.getItem(NAV_COLLAPSE_KEY) === '1'; } catch (e) { collapsed = false; }
    document.body.classList.toggle('nav-collapsed', collapsed);
    applyNavCollapse();
}

if (window.matchMedia) {
    window.matchMedia('(max-width: 768px)').addEventListener('change', function () {
        closeDrawer();
    });
}

document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') {
        closeDrawer();
    }
});

// Override navigate to close drawer on mobile
const _origNavigate = navigate;
navigate = function (view) {
    _origNavigate(view);
    closeDrawer();
};

// ─── Settings Edit ──────────────────────────────────────────────────────────

function openSettingsEdit() {
    const m = lastMetrics || {};
    document.getElementById('set-edit-listen').value = m.listen_address || '127.0.0.1';
    document.getElementById('set-edit-port').value = m.web_port || 8088;
    document.getElementById('set-edit-auth').checked = !!m.auth_enabled;
    document.getElementById('set-edit-admin-user').value = m.admin_user || '';
    document.getElementById('set-edit-admin-pass').value = '';
    document.getElementById('set-edit-admin-pass2').value = '';
    onSettingsAuthToggle();
    document.getElementById('settings-edit-modal').style.display = 'flex';
}

function closeSettingsEdit() {
    document.getElementById('settings-edit-modal').style.display = 'none';
}

function onSettingsAuthToggle() {
    const auth = document.getElementById('set-edit-auth').checked;
    document.getElementById('set-edit-auth-section').style.display = auth ? '' : 'none';
    // Form Field Standard: the conditional admin credentials are required only
    // while the auth section is visible; the marker follows that state.
    document.querySelectorAll('#set-edit-auth-section label[data-i18n]').forEach(function (l) {
        if (auth) l.setAttribute('data-required', '');
        else l.removeAttribute('data-required');
    });
    updateAdminPassHint();
}

function updateAdminPassHint() {
    const hint = document.getElementById('set-edit-admin-pass-hint');
    const pwSet = !!(lastMetrics && lastMetrics.admin_password_set);
    hint.textContent = pwSet ? t('settings.auth.keep_hint') : '';
}

async function saveSettingsEdit() {
    const addr = document.getElementById('set-edit-listen').value.trim();
    const port = parseInt(document.getElementById('set-edit-port').value) || 0;
    const auth = document.getElementById('set-edit-auth').checked;
    if (!addr) { showToast(t('settings.edit.err.addr'), 'error'); return; }
    if (port < 1 || port > 65535) { showToast(t('settings.edit.err.port'), 'error'); return; }

    let adminUser = '';
    let adminPassword = '';
    if (auth) {
        adminUser = document.getElementById('set-edit-admin-user').value.trim();
        adminPassword = document.getElementById('set-edit-admin-pass').value;
        const adminPassword2 = document.getElementById('set-edit-admin-pass2').value;
        if (!adminUser) { showToast(t('settings.edit.err.user'), 'error'); return; }
        // An empty password is only acceptable when one is already configured
        // (it then means "keep the current password"); otherwise it is required.
        const pwSet = !!(lastMetrics && lastMetrics.admin_password_set);
        if (!adminPassword && !pwSet) { showToast(t('settings.edit.err.password'), 'error'); return; }
        if (adminPassword && adminPassword !== adminPassword2) { showToast(t('settings.edit.err.password_match'), 'error'); return; }
        if (adminPassword && new TextEncoder().encode(adminPassword).length > 72) { showToast(t('settings.edit.err.password_length'), 'error'); return; }
    }

    const body = { listen_address: addr, web_port: port, auth_enabled: auth };
    if (auth) {
        body.admin_user = adminUser;
        if (adminPassword) body.admin_password = adminPassword;
    }

    const btn = document.getElementById('settings-save-btn');
    btn.disabled = true;
    const oldLabel = btn.textContent;
    btn.textContent = t('common.loading');
    try {
        await api('/settings', { method: 'PUT', body: JSON.stringify(body) });
        // api() throws on any non-2xx, so reaching here guarantees success.
        closeSettingsEdit();
        showToast(t('settings.edit.saved'), 'success');
    } catch (e) {
        // 4xx/5xx or network failure: keep the modal open with the entered
        // values intact, reset the button label, and surface a localized error.
        showToast(friendlyError(e), 'error');
    } finally {
        btn.disabled = false;
        btn.textContent = oldLabel;
    }
}

// ─── Portable Configuration ─────────────────────────────────────────────────

let portableImportFileContent = null;

function portableUpdateEntitySelector() {
    const scopeSel = document.getElementById('portable-export-scope');
    const entitySel = document.getElementById('portable-export-entity');
    if (!scopeSel || !entitySel) return;
    const scope = scopeSel.value;
    if (!scope) {
        entitySel.style.display = 'none';
        entitySel.innerHTML = '';
        return;
    }
    entitySel.style.display = '';
    let options = '<option value="">' + t('portable.export.scope') + '</option>';
    if (scope === 'runtime') {
        options += runtimesData.map(function (r) { return '<option value="' + escAttr(r.id) + '">' + esc(r.name) + '</option>'; }).join('');
    } else if (scope === 'model') {
        options += modelsData.map(function (m) { return '<option value="' + escAttr(m.id) + '">' + esc(m.name) + '</option>'; }).join('');
    } else if (scope === 'pipeline') {
        options += pipelinesData.map(function (p) { return '<option value="' + escAttr(p.id) + '">' + esc(p.name) + '</option>'; }).join('');
    }
    entitySel.innerHTML = options;
}

function portableSelectScope() {
    portableUpdateEntitySelector();
}

// ADR 014 SC-5 fixes the exported file name. The save picker only suggests it:
// the browser/OS dialog owns the destination, and GoAl never learns that path.
const PORTABLE_EXPORT_FILENAME = 'goal-portable-config.json';

async function portableExport() {
    const btn = document.getElementById('portable-export-btn');
    const scopeSel = document.getElementById('portable-export-scope');
    const entitySel = document.getElementById('portable-export-entity');
    const scope = scopeSel.value;
    let query = '';
    if (scope === 'runtime') query = '?runtime_id=' + encodeURIComponent(entitySel.value);
    else if (scope === 'model') query = '?model_id=' + encodeURIComponent(entitySel.value);
    else if (scope === 'pipeline') query = '?pipeline_id=' + encodeURIComponent(entitySel.value);
    btn.disabled = true;
    const oldLabel = btn.textContent;
    btn.textContent = t('common.loading');
    let handle = null;
    try {
        // The save picker consumes the click's transient user activation, so it is
        // opened before the export fetch; the destination file is not created or
        // truncated until createWritable() runs on the handle the user chose.
        if (typeof window.showSaveFilePicker === 'function') {
            try {
                handle = await window.showSaveFilePicker({
                    suggestedName: PORTABLE_EXPORT_FILENAME,
                    types: [{ description: 'JSON', accept: { 'application/json': ['.json'] } }],
                });
            } catch (e) {
                if (e && e.name === 'AbortError') return;
                showToast(t('portable.export.save_error'), 'error');
                return;
            }
        }
        const r = await fetch('/api/v1/export' + query, { headers: { 'Accept': 'application/json' } });
        if (!r.ok) {
            let msg = r.statusText;
            try { const d = await r.json(); msg = d.error || msg; } catch {}
            throw new Error(msg);
        }
        const blob = await r.blob();
        if (handle) {
            let writable = null;
            try {
                writable = await handle.createWritable();
                await writable.write(blob);
                await writable.close();
            } catch (e) {
                if (writable) { try { await writable.abort(); } catch {} }
                showToast(t('portable.export.write_error'), 'error');
                return;
            }
            showToast(t('portable.export.success'), 'success');
            return;
        }
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = PORTABLE_EXPORT_FILENAME;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        showToast(t('portable.export.success'), 'success');
    } catch (e) {
        showToast(t('portable.export.error') + ': ' + (e.message || e), 'error');
    } finally {
        btn.disabled = false;
        btn.textContent = oldLabel;
    }
}

// The visible picker is a GoAl button; the native input stays a real
// input[type=file] (so selection semantics are unchanged) but clipped out of
// view, which keeps its caption under GoAl i18n control instead of the OS.
function portableChooseFile() {
    const input = document.getElementById('portable-import-file');
    if (input) input.click();
}

function portableSetFileLabel(name) {
    const el = document.getElementById('portable-import-filename');
    if (!el) return;
    if (name) {
        delete el.dataset.i18n;
        el.textContent = name;
        el.classList.add('has-file');
    } else {
        el.dataset.i18n = 'portable.import.no_file';
        el.textContent = t('portable.import.no_file');
        el.classList.remove('has-file');
    }
}

function portableOnFileChange() {
    const fileInput = document.getElementById('portable-import-file');
    const file = fileInput.files[0];
    portableImportFileContent = null;
    const iBtn = document.getElementById('portable-import-btn');
    const vBtn = document.getElementById('portable-validate-btn');
    const result = document.getElementById('portable-import-result');
    if (iBtn) iBtn.disabled = true;
    if (result) { result.style.display = 'none'; result.innerHTML = ''; }
    if (!file) { portableSetFileLabel(null); return; }
    portableSetFileLabel(file.name);
    if (file.size > 10 * 1024 * 1024) {
        portableShowResult('error', esc(t('portable.import.file_too_large')));
        fileInput.value = '';
        portableSetFileLabel(null);
        if (vBtn) vBtn.disabled = true;
        return;
    }
    const reader = new FileReader();
    reader.onload = function () {
        portableImportFileContent = reader.result;
        if (vBtn) vBtn.disabled = false;
    };
    reader.onerror = function () {
        portableShowResult('error', esc(t('portable.import.invalid')));
    };
    reader.readAsText(file);
}

function portableResetImport() {
    portableImportFileContent = null;
    const vBtn = document.getElementById('portable-validate-btn');
    const iBtn = document.getElementById('portable-import-btn');
    const fileInput = document.getElementById('portable-import-file');
    if (vBtn) vBtn.disabled = true;
    if (iBtn) iBtn.disabled = true;
    if (fileInput) fileInput.value = '';
    portableSetFileLabel(null);
    const result = document.getElementById('portable-import-result');
    if (result) { result.style.display = 'none'; result.innerHTML = ''; }
}

function portableShowResult(type, html) {
    const el = document.getElementById('portable-import-result');
    el.innerHTML = '<div class="portable-result-' + type + '">' + html + '</div>';
    el.style.display = '';
}

// countsTotal sums one {runtimes, models, pipelines} count object.
function countsTotal(obj) {
    if (!obj) return 0;
    return (obj.runtimes || 0) + (obj.models || 0) + (obj.pipelines || 0);
}

// planListHtml renders the per-type NEW/UPDATE/UNCHANGED breakdown. It is shown
// for every outcome that parsed a valid file — the plan is about the repository,
// not about the file being correct or not.
function planListHtml(summary) {
    if (!summary) return '';
    const rows = [
        ['runtimes', summary.runtimes, 'portable.import.plan.runtimes'],
        ['models', summary.models, 'portable.import.plan.models'],
        ['pipelines', summary.pipelines, 'portable.import.plan.pipelines'],
    ];
    const lines = [];
    rows.forEach(function (row) {
        const s = row[1];
        if (!s || !s.total) return;
        // new + update + unchanged + blocked always adds up to the type total, so a
        // blocked entity is visible in the plan as well as in the reason list.
        const blocked = s.blocked ? t('portable.import.plan.blocked_suffix', { blocked: s.blocked }) : '';
        lines.push('<li>' + esc(t(row[2], { new: s.new, update: s.update, unchanged: s.unchanged }) + blocked) + '</li>');
    });
    return lines.length ? '<ul class="portable-plan-list">' + lines.join('') + '</ul>' : '';
}

function planTotalsHtml(created, updated) {
    const parts = [];
    if (created) parts.push(esc(t('portable.import.plan.will_import', { count: created })));
    if (updated) parts.push(esc(t('portable.import.plan.will_restore', { count: updated })));
    return parts.length ? '<p class="portable-plan-totals">' + parts.join(' · ') + '</p>' : '';
}

// BLOCKED_KEYS maps the storage reason codes to user-facing text. An unknown
// code falls back to the raw-reason frame rather than leaking a missing key.
const PORTABLE_BLOCKED_KEYS = {
    runtime_name_taken_other_id: 'portable.import.blocked_reason.runtime_name',
    runtime_ref_unresolved: 'portable.import.blocked_reason.runtime_ref',
    model_ref_unresolved: 'portable.import.blocked_reason.model_ref',
    dependency_blocked: 'portable.import.blocked_reason.dependency',
    pipeline_entries_empty: 'portable.import.blocked_reason.pipeline_entries',
};

function blockedReasonText(c) {
    const key = PORTABLE_BLOCKED_KEYS[c.reason] || 'portable.import.blocked_reason.other';
    return t(key, { name: c.name || c.id, ref: c.related_id || '', id: c.id, reason: c.reason });
}

// technicalDetailsHtml keeps the machine-readable conflict strings available for
// diagnostics below the localized explanation, never instead of it.
function technicalDetailsHtml(items) {
    if (!items || !items.length) return '';
    let html = '<details class="portable-plan-details"><summary>' + esc(t('portable.import.details')) + '</summary><ul class="portable-result-conflicts">';
    items.forEach(function (c) {
        let line = c.type + ' ' + c.id + ': ' + c.reason;
        if (c.name) line += ' (name: ' + c.name + ')';
        if (c.related_id) line += ' (related: ' + c.related_id + ')';
        html += '<li>' + esc(line) + '</li>';
    });
    return html + '</ul></details>';
}

// portableShowPlan renders an import plan returned by a request that DID parse
// the file. Repository conflicts are shown as a plan with reasons, never as a
// bare "invalid configuration", so file validity and repository state stay two
// separate statements. The Import button follows the server-side can_import flag.
function portableShowPlan(d) {
    const iBtn = document.getElementById('portable-import-btn');
    const blocked = Array.isArray(d.blocked) ? d.blocked : [];
    const created = countsTotal(d.created);
    const updated = countsTotal(d.updated);
    if (iBtn) iBtn.disabled = true;
    if (blocked.length) {
        let html = '<p class="portable-plan-title">' + esc(t('portable.import.blocked_title')) + '</p>' +
            planListHtml(d.summary) + '<ul class="portable-plan-blocked">';
        blocked.forEach(function (c) { html += '<li>' + esc(blockedReasonText(c)) + '</li>'; });
        portableShowResult('error', html + '</ul>' + technicalDetailsHtml(blocked));
        return;
    }
    if (!created && !updated) {
        portableShowResult('info', '<p class="portable-plan-title">' + esc(t('portable.import.nothing_to_import')) + '</p>' +
            planListHtml(d.summary));
        return;
    }
    portableShowResult('success', '<p class="portable-plan-title">' + esc(t('portable.import.plan_valid')) + '</p>' +
        planListHtml(d.summary) + planTotalsHtml(created, updated));
    if (iBtn) iBtn.disabled = !d.can_import;
}

async function portableValidate() {
    const vBtn = document.getElementById('portable-validate-btn');
    const iBtn = document.getElementById('portable-import-btn');
    if (!portableImportFileContent) return;
    vBtn.disabled = true;
    iBtn.disabled = true;
    const oldLabel = vBtn.textContent;
    vBtn.textContent = t('common.loading');
    const result = document.getElementById('portable-import-result');
    result.style.display = 'none';
    result.innerHTML = '';
    try {
        const r = await fetch('/api/v1/import?dry_run=true', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
            body: portableImportFileContent
        });
        let d = null;
        try { d = await r.json(); } catch {}
        const detail = friendlyError({ message: (d && d.error) || r.statusText, code: (d && d.code) || '', status: r.status });
        if (r.status === 200 || r.status === 409) {
            portableShowPlan(d || {});
        } else {
            // The heading must not claim more than the status supports: 400 and
            // 413 say something about the file, a server fault says something
            // about the check, and neither is a repository conflict.
            const heading = r.status === 400 ? 'portable.import.file_invalid'
                : r.status === 413 ? 'portable.import.file_too_large'
                    : 'portable.import.validate_failed';
            portableShowResult('error', '<p class="portable-plan-title">' + esc(t(heading)) + '</p>' +
                '<ul class="portable-plan-list"><li>' + esc(detail) + '</li></ul>');
        }
    } catch (e) {
        portableShowResult('error', esc(friendlyError(e)));
    } finally {
        vBtn.disabled = false;
        vBtn.textContent = oldLabel;
    }
}

async function portableImport() {
    if (!portableImportFileContent) return;
    const content = portableImportFileContent;
    showConfirm(t('portable.import.confirm'), async function () {
        const iBtn = document.getElementById('portable-import-btn');
        const oldLabel = iBtn.textContent;
        iBtn.disabled = true;
        iBtn.textContent = t('common.loading');
        try {
            const r = await fetch('/api/v1/import', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
                body: content
            });
            if (!r.ok) {
                let d = null;
                try { d = await r.json(); } catch {}
                closeConfirm();
                if (r.status === 409) {
                    // The repository moved after validation: the fresh plan is
                    // shown instead of the stale one, and nothing was written.
                    portableShowPlan(d || {});
                    showToast(t('portable.import.stale'), 'warning');
                } else {
                    const msg = friendlyError({ message: (d && d.error) || r.statusText, code: (d && d.code) || '', status: r.status });
                    portableShowResult('error', '<p class="portable-plan-title">' + esc(t('portable.import.error')) + '</p>' +
                        '<ul class="portable-plan-list"><li>' + esc(msg) + '</li></ul>');
                    showToast(t('portable.import.error'), 'error');
                }
                iBtn.disabled = true;
                return;
            }
            const d = await r.json();
            closeConfirm();
            const created = countsTotal(d.created);
            const updated = countsTotal(d.updated);
            const unchanged = countsTotal(d.unchanged);
            portableResetImport();
            const done = t('portable.import.success', { created: created, updated: updated, unchanged: unchanged });
            portableShowResult('success', '<p class="portable-plan-title">' + esc(done) + '</p>');
            showToast(done, 'success');
            await reloadAllData();
            renderAll();
        } catch (e) {
            closeConfirm();
            portableShowResult('error', esc(friendlyError(e)));
            showToast(t('portable.import.error'), 'error');
        } finally {
            iBtn.textContent = oldLabel;
        }
    });
}

// ─── Resource Monitoring (G3-RES-04) ─────────────────────────────────────────
// Read-only observation over the published GET /api/v1/system/resources (ADR 026).
// Fetching is page-scoped: data is loaded on navigate + a manual refresh + a 5 s
// interval that runs ONLY while the resources view is visible. It is never part
// of the global 3 s reloadAllData loop, so a hidden view creates no backend / GPU
// provider load. Rendering re-runs from the cached report (renderAll) so a
// language switch re-localizes it without a new sample.

let resourcesData = null;
let resourcesTimer = null;
let resourcesInFlight = false;

function resDecimal(n, digits) {
    const loc = (typeof currentLang === 'string' && currentLang.startsWith('ru')) ? 'ru-RU' : 'en-US';
    return n.toLocaleString(loc, { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

// Temperature is stored as integer milli-celsius (celsius*1000); this converts to
// celsius presentation-only, at most 2 fractional digits with no trailing zeros
// (77250 -> "77.25", 64000 -> "64", 0 -> "0"). The decimal separator follows the
// locale (EN "." / RU ","), matching resDecimal.
function resTempCelsiusText(m) {
    const loc = (typeof currentLang === 'string' && currentLang.startsWith('ru')) ? 'ru-RU' : 'en-US';
    return (m / 1000).toLocaleString(loc, { minimumFractionDigits: 0, maximumFractionDigits: 2, useGrouping: false });
}

function fmtBytes(v) {
    if (v === null || v === undefined || isNaN(v)) return '—';
    const n = Number(v);
    if (n < 0) return '—';
    const gib = 1024 * 1024 * 1024, mib = 1024 * 1024, kib = 1024;
    if (n >= gib) return resDecimal(n / gib, 1) + ' ' + t('resources.unit.gib');
    if (n >= mib) return Math.round(n / mib) + ' ' + t('resources.unit.mib');
    if (n >= kib) return Math.round(n / kib) + ' ' + t('resources.unit.kib');
    return n + ' ' + t('resources.unit.b');
}

// resNum returns the reading's numeric value, or null when unavailable. A
// measured zero IS a value (ADR 026 D-6); only null/absent means unavailable.
function resNum(reading) {
    return reading && typeof reading.value === 'number' ? reading.value : null;
}

function resPercent(usedReading, totalReading) {
    const u = resNum(usedReading), t = resNum(totalReading);
    if (u === null || t === null || t <= 0) return null;
    return Math.max(0, Math.min(100, (u / t) * 100));
}

function resPctText(pct) {
    return pct === null ? '—' : Math.round(pct) + '%';
}

function resMeter(pct) {
    if (pct === null) return '<div class="res-meter"><div class="res-meter-fill" style="width:0%"></div></div>';
    const p = Math.max(0, Math.min(100, pct));
    const lvl = p >= 85 ? 'high' : (p >= 60 ? 'mid' : 'low');
    return '<div class="res-meter"><div class="res-meter-fill res-meter-' + lvl + '" style="width:' + p.toFixed(1) + '%"></div></div>';
}

// resProvTag labels estimated / unavailable readings; measured carries no tag.
function resProvTag(reading) {
    const pr = reading ? reading.provenance : 'unavailable';
    if (pr === 'estimated') return '<span class="res-prov res-prov-estimated">' + t('resources.provenance.estimated') + '</span>';
    if (pr === 'unavailable') return '<span class="res-prov res-prov-unavailable">' + t('resources.provenance.unavailable') + '</span>';
    return '';
}

// resRow renders one metric row. When head is given (the section's headline
// reading), a row whose provenance matches the headline's repeats no tag:
// the headline tag covers it, and every reading whose meaning differs
// (measured vs estimated vs unavailable) keeps its own tag, so mixed
// provenance stays unambiguous (UI-FEEDBACK-01; ADR 026 D-5 semantics).
function resRow(labelKey, reading, kind, head) {
    const v = resNum(reading);
    let val;
    if (v === null) val = '—';
    else if (kind === 'bytes') val = fmtBytes(v);
    else if (kind === 'percent') val = v + '%';
    else val = String(v);
    const sameHead = head !== undefined && head !== null && reading !== null && reading !== undefined && reading.provenance === head.provenance;
    const tag = sameHead ? '' : resProvTag(reading);
    return '<div class="res-row"><span>' + t(labelKey) + '</span><span class="res-row-val">' + esc(val) + tag + '</span></div>';
}

function resVendorLabel(v) {
    return (v === 'nvidia' || v === 'amd' || v === 'intel' || v === 'apple' || v === 'system') ? t('resources.vendor.' + v) : v;
}

// Owner 2026-12-06 (R-3.1 final polish): the vendor chip already states the
// vendor, so a device name whose FIRST word repeats it shows the remainder only.
// Display-layer only — the API keeps the full name. Vendor-neutral: any vendor
// token is matched the same way (case-insensitive, whole-word prefix); a name
// that does not start with its own vendor, or is exactly the vendor, renders
// verbatim (never an empty name).
function resDevName(d) {
    const name = d.name || '';
    const v = (d.vendor || '').toLowerCase();
    if (!v || !name.toLowerCase().startsWith(v)) return name;
    const rest = name.slice(v.length);
    if (!/^\s/.test(rest)) return name;
    const trimmed = rest.replace(/^\s+/, '');
    return trimmed === '' ? name : trimmed;
}

function resMemClassLabel(c) {
    return (c === 'dedicated' || c === 'shared' || c === 'unified') ? t('resources.memory_class.' + c) : c;
}

function resStatusBar(r) {
    const st = r.state || 'unavailable';
    const cls = st === 'measurement_failed' ? 'failed' : st;
    let h = '<div class="res-statusbar"><span class="res-state res-state-' + cls + '">' + t('resources.state.' + st) + '</span>';
    if (r.sampled_at) h += '<span class="res-sampled">' + t('resources.sampled_at') + ': ' + esc(fmtTime(r.sampled_at)) + '</span>';
    h += '</div>';
    return h;
}

function resErrors(errors) {
    if (!errors || !errors.length) return '';
    let h = '<div class="res-errors"><div class="res-errors-title">' + t('resources.errors.title') + '</div>';
    errors.forEach(function (e) {
        h += '<div class="res-error-row"><span class="res-error-prov">' + esc(e.provider || '') + '</span>' +
            '<span class="res-error-state">' + t('resources.state.' + (e.state || 'unavailable')) + '</span>' +
            '<span class="res-error-reason">' + esc(e.reason || '') + '</span></div>';
    });
    h += '</div>';
    return h;
}

function resSystem(sys) {
    const ram = sys.ram || {}, cpu = sys.cpu || {};
    const cu = resNum(cpu.utilization);
    const rp = resPercent(ram.used, ram.total);
    let h = '<div class="res-section-title"><span class="res-section-name">' + esc(t('resources.system.title')) + '</span></div><div class="res-grid">';
    h += '<div class="res-card"><div class="res-card-title">' + t('resources.cpu.title') + '</div>' +
        '<div class="res-metric">' + (cu === null ? '—' : Math.round(cu) + '%') + resProvTag(cpu.utilization) + '</div>' +
        resMeter(cu) + '<div class="res-rows">' + resRow('resources.cpu.cores', cpu.logical_cores, 'count', cpu.utilization) + '</div></div>';
    h += '<div class="res-card"><div class="res-card-title">' + t('resources.ram.title') + '</div>' +
        '<div class="res-metric">' + resPctText(rp) + resProvTag(ram.used) + '</div>' +
        resMeter(rp) + '<div class="res-rows">' +
        resRow('resources.ram.total', ram.total, 'bytes', ram.used) +
        resRow('resources.ram.used', ram.used, 'bytes', ram.used) +
        resRow('resources.ram.available', ram.available, 'bytes', ram.used) + '</div></div>';
    h += '</div>';
    return h;
}

// R-2 (G3-RES-04): the bounded R-1 reason for a present-but-unavailable optional
// GPU metric is shown by its localized UI label + a tooltip; the raw nvidia_metric_*
// token never reaches the DOM. unsupported is a fact about this source's response,
// never a proven hardware-capability limitation (R-1 reason semantics).
function resGpuReasonChip(reading) {
    const reason = reading && reading.reason ? reading.reason : '';
    if (reason === 'nvidia_metric_unsupported') {
        return '<span class="res-metric-reason res-metric-reason-unavailable" data-tooltip="' + esc(t('resources.gpu.reason_unsupported_tooltip')) + '">' + esc(t('resources.gpu.reason_unsupported')) + '</span>';
    }
    if (reason === 'nvidia_metric_invalid') {
        return '<span class="res-metric-reason res-metric-reason-invalid" data-tooltip="' + esc(t('resources.gpu.reason_invalid_tooltip')) + '">' + esc(t('resources.gpu.reason_invalid')) + '</span>';
    }
    return '<span class="res-prov res-prov-unavailable">' + esc(t('resources.provenance.unavailable')) + '</span>';
}

// Tag for one extended GPU metric: measured => the existing empty measured tag,
// estimated => the existing estimated tag, present-but-unavailable => the localized
// reason chip. A missing key is handled by resGpuExt (no tag).
function resGpuTag(reading) {
    if (reading === undefined || reading === null) return '';
    if (resNum(reading) !== null) return resProvTag(reading);
    return resGpuReasonChip(reading);
}

// The three R-1 optional GPU metrics (utilization / temperature / power), rendered
// vendor-neutrally inside the GPU card (no averaging, no cross-device rollup).
// Utilization keeps its own percent + meter row; temperature and power share ONE
// compact horizontal icon row (Owner 2026-12-06 compact GPU card): each icon is
// an inline SVG carrying the localized metric label as tooltip and aria-label —
// never an emoji, never a native title attribute. Measured zero IS a value;
// unavailable is "—"; power is stored in milliwatts and displayed in watts
// (display-only conversion). When none of the three keys is present the block
// renders nothing (missing keys tolerated).
function resGpuExt(res) {
    const util = res.gpu_util, temp = res.gpu_temperature, power = res.gpu_power;
    if ((util === undefined || util === null) &&
        (temp === undefined || temp === null) &&
        (power === undefined || power === null)) {
        return '';
    }
    const u = resNum(util), tp = resNum(temp), pw = resNum(power);
    let h = '<div class="res-ext">';
    // Utilization: numeric percent + a compact progress indicator (the meter fills
    // only from a measured value; an unavailable value leaves an empty meter).
    h += '<div class="res-ext-item"><div class="res-row"><span>' + t('resources.gpu.util') + '</span>' +
        '<span class="res-row-val">' + (u === null ? '—' : Math.round(u) + '%') + resGpuTag(util) + '</span></div>' +
        resMeter(u === null ? null : Math.max(0, Math.min(100, u))) + '</div>';
    // Temperature (milli-celsius → celsius) and power (milliwatts → watts,
    // display-only) on one horizontal row.
    h += '<div class="res-tp">' +
        '<span class="res-tp-item"><span class="res-metric-icon" role="img" tabindex="0" data-tooltip="' + esc(t('resources.gpu.temperature')) + '" aria-label="' + esc(t('resources.gpu.temperature')) + '">' + ICONS.temp + '</span>' +
        '<span class="res-row-val">' + (tp === null ? '—' : resTempCelsiusText(tp) + ' ' + t('resources.unit.deg_c')) + resGpuTag(temp) + '</span></span>' +
        '<span class="res-tp-item"><span class="res-metric-icon" role="img" tabindex="0" data-tooltip="' + esc(t('resources.gpu.power')) + '" aria-label="' + esc(t('resources.gpu.power')) + '">' + ICONS.power + '</span>' +
        '<span class="res-row-val">' + (pw === null ? '—' : resDecimal(pw / 1000, 1) + ' ' + t('resources.unit.watt')) + resGpuTag(power) + '</span></span>' +
        '</div>';
    h += '</div>';
    return h;
}

// R-3.1: observed GPU <-> GoAl process association. This is an OBSERVED
// association, never an ownership or placement claim: it shows which GoAl
// instance process the GPU source reports holding a GPU context, and which GPUs
// each process reports. A per-edge VRAM value renders ONLY when the source
// reported one (a measured 0 is a value); an unavailable reading is an absence —
// never a repeated '—' row, never 0 — covered by ONE muted explanation per
// block. The shared placement semantics note lives once at view level
// (renderResources), never repeated per card.

// resAssocGpuChip renders one GPU edge's compact visible label on a process
// card: "GPU #<index>" for a resolved device, a stable id suffix for an
// unknown-UUID edge (never dropped nor attributed to another GPU).
function resAssocGpuChip(g) {
    if (typeof g.gpu_index === 'number' && g.gpu_index >= 0) return 'GPU #' + g.gpu_index;
    const id = g.device_id || '';
    return 'GPU ' + (id.length > 13 ? '…' + id.slice(-8) : (id || '—'));
}

// resAssocGpuLabel renders one GPU edge's identity: "#<index> <name>" when the
// aggregator resolved the device, else a stable suffix of the device id (an
// edge whose UUID was not among the enumerated devices is never dropped nor
// attributed to another GPU).
function resAssocGpuLabel(g) {
    if (g.gpu_name) return '#' + g.gpu_index + ' ' + g.gpu_name;
    const id = g.device_id || '';
    return 'GPU ' + (id.length > 13 ? '…' + id.slice(-8) : (id || '—'));
}

// resAssocComponent distinguishes pipeline entries / plain instances on a GPU
// card, so duplicate instances of one model stay distinct.
function resAssocComponent(row) {
    if (!row.pipeline_id) return '';
    return '<span class="res-vendor res-vendor-system">' + esc(compactInstanceId(row.pipeline_entry_id || row.pipeline_id, true)) + '</span>';
}

// Disclosure-state persistence (Owner Acceptance 2026-12-06 round 3):
// renderResources rebuilds the container HTML on every 5 s poll and on every
// language switch, so freshly built <details> nodes are natively collapsed.
// The per-block open state lives in this in-memory map, keyed by STABLE
// identity — a GPU card by its device id (never the volatile index), a
// process card by its instance id plus the launch's pid (the pid is a fact
// of the launch record, so a restart yields a fresh key and starts collapsed;
// a reordering of cards can never move a state onto another card). The state
// is captured from the live DOM before every replacement, pruned to the
// blocks a render actually shows, and never persisted (no localStorage, no
// server state, no shared global "all blocks" flag).
const resAssocOpen = new Map();

function resAssocOpenAttr(key) {
    return ' data-res-key="' + esc(key) + '"' + (resAssocOpen.get(key) ? ' open' : '');
}

function resAssocCaptureOpen(el) {
    el.querySelectorAll('details.res-assoc-list[data-res-key]').forEach(function (d) {
        resAssocOpen.set(d.getAttribute('data-res-key'), d.open);
    });
}

function resAssocPruneOpen(el) {
    const live = new Set();
    el.querySelectorAll('details.res-assoc-list[data-res-key]').forEach(function (d) {
        live.add(d.getAttribute('data-res-key'));
    });
    resAssocOpen.forEach(function (_, k) { if (!live.has(k)) resAssocOpen.delete(k); });
}

// resGpuAssoc lists the GoAl instances the source observed on this GPU (UI
// requirement A). Renders nothing unless the association is observed and this
// device has ≥1 associated instance. The list is collapsed by default: the
// title carries the count, the items live in a <details>.
function resGpuAssoc(deviceId, assoc) {
    if (!assoc || assoc.status !== 'observed') return '';
    const items = [];
    (assoc.rows || []).forEach(function (row) {
        (row.gpus || []).forEach(function (g) {
            if (g.device_id === deviceId) items.push({ row: row, g: g });
        });
    });
    if (!items.length) return '';
    let anyVram = false;
    items.forEach(function (it) { if (resNum(it.g.memory) !== null) anyVram = true; });
    let h = '<div class="res-assoc"><details class="res-assoc-list"' + resAssocOpenAttr('gpu:' + deviceId) + '>' +
        '<summary class="res-assoc-title"><span>' + t('resources.association.instances') + '</span>' +
        '<span class="res-count">' + items.length + '</span></summary>';
    items.forEach(function (it) {
        const v = resNum(it.g.memory);
        h += '<div class="res-assoc-item"><span class="res-assoc-name">' + esc(getModelName(it.row.model_id)) +
            '</span>' + resAssocComponent(it.row) +
            '<span class="res-assoc-meta">' + t('resources.processes.pid') + ' ' + esc(String(it.row.pid)) +
            (v === null ? '' : ' · ' + t('resources.association.vram') + ' ' + esc(fmtBytes(v))) + '</span></div>';
    });
    if (!anyVram) h += '<div class="res-assoc-note">' + t('resources.association.vram_unavailable') + '</div>';
    return h + '</details></div>';
}

// ─── R-3.1B process tree (Owner decision 2026-12-09: a modal, not an inline
// disclosure) ────────────────────────────────────────────────────────────────
// The card keeps a compact open button «Дерево процессов (N)»; the tree lives
// in ONE modal over the existing modal system. The WIRE ORDER is the display
// order (root first, then confirmed descendants): no hierarchy between
// descendants is ever drawn because the API does not provide one. The shipped
// 5 s poll refreshes the open modal in place through renderResources (no new
// timer, no close, the scroll position survives); a service whose process
// entries vanished renders the bounded stopped fact, never fabricated rows
// and never zeros. An unavailable ownership mechanism keeps rendering as the
// availability fact on the card, never as an empty promise of a tree.
let resTreeKey = null;
let resTreeBound = false;

function resTreeButton(p) {
    const support = (resourcesData && resourcesData.owned_support) || "supported";
    const owned = p.owned || [];
    if (support === "unavailable") {
        return '<div class="res-banner res-banner-muted">' + t('resources.owned.unavailable') + '</div>';
    }
    if (!owned.length) return '';
    const key = String(p.instance_id) + ':' + String(p.pid);
    return '<div class="res-tree-open"><button type="button" class="btn btn-ghost res-tree-btn" data-res-tree="' + esc(key) + '">' +
        ICONS.tree + '<span>' + esc(t('resources.owned.title')) + ' (' + owned.length + ')</span></button></div>';
}

function bindResTree() {
    if (resTreeBound) return;
    resTreeBound = true;
    document.addEventListener('click', function (e) {
        const btn = e.target && e.target.closest ? e.target.closest('.res-tree-btn') : null;
        if (btn) openResTreeModal(btn.getAttribute('data-res-tree') || '');
    });
    document.addEventListener('keydown', function (e) {
        if (e.key !== 'Escape') return;
        const el = document.getElementById('res-tree-modal');
        if (el && el.style.display !== 'none') closeResTreeModal();
    });
}

function openResTreeModal(key) {
    if (!key) return;
    resTreeKey = key;
    const el = document.getElementById('res-tree-modal');
    if (!el) return;
    el.style.display = 'flex';
    refreshResTreeModal();
}

function closeResTreeModal() {
    resTreeKey = null;
    closeModal('res-tree-modal');
}

function resTreeFindProcess(key) {
    const idx = key.indexOf(':');
    if (!resourcesData || !resourcesData.processes || idx < 0) return null;
    const id = key.slice(0, idx), pid = key.slice(idx + 1);
    const found = (resourcesData.processes || []).find(function (p) {
        return String(p.instance_id) === id && String(p.pid) === pid;
    });
    return found || null;
}

// refreshResTreeModal re-renders the OPEN modal's dynamic region from the
// current resourcesData, preserving the scroll position of the scroll host.
function refreshResTreeModal() {
    if (!resTreeKey) return;
    const box = document.getElementById('res-tree-modal');
    if (!box || box.style.display === 'none') return;
    const body = box.querySelector('.modal-body');
    const sub = document.getElementById('res-tree-sub');
    const wrap = document.getElementById('res-tree-wrap');
    if (!sub || !wrap) return;
    const cards = document.getElementById('res-tree-cards');
    const empty = document.getElementById('res-tree-empty');
    const prevScroll = body ? body.scrollTop : 0;
    const p = resTreeFindProcess(resTreeKey);
    const owned = (p && p.owned) || [];
    if (!p || !owned.length || !cards || !empty) {
        // The service stopped or its confirmed processes vanished: the bounded
        // fact renders in its OWN element (the table-fit wrapper hides its
        // content at has='0'), never fabricated rows and never zeros.
        sub.textContent = '';
        wrap.innerHTML = '';
        wrap.dataset.has = '0';
        cards.innerHTML = '';
        empty.style.display = '';
    } else {
        sub.innerHTML = '<span class="res-tree-sub-svc">' + esc(getModelName(p.model_id)) + '</span>' +
            ' · <span>' + esc(t('resources.processes.runtime')) + ': ' + esc(getRuntimeName(p.runtime_id)) + '</span>';
        wrap.innerHTML = resTreeTable(p, owned);
        wrap.dataset.has = '1';
        cards.innerHTML = resTreeCards(p, owned);
        empty.style.display = 'none';
    }
    applyFit({ table: 'res-tree-wrap', cards: 'res-tree-cards' });
    if (body) body.scrollTop = prevScroll;
}

function resTreeTable(p, owned) {
    const assoc = (resourcesData && resourcesData.association) || null;
    let h = '<table class="data-table res-tree-table"><thead><tr>' +
        '<th>' + esc(t('resources.tree.col.process')) + '</th>' +
        '<th>' + esc(t('resources.tree.col.pid')) + '</th>' +
        '<th>' + esc(t('resources.tree.col.rss')) + '</th>' +
        '<th>' + esc(t('resources.tree.col.gpu')) + '</th></tr></thead><tbody>';
    owned.forEach(function (o) { h += resTreeRow(o, assoc); });
    return h + '</tbody></table>';
}

// resTreeCards renders the SAME membership data in the shared compact-card
// form (the established narrow-width adaptation: applyFit switches table →
// cards, the table never scrolls horizontally). One card per process: the
// role marker + executable file name, PID + own RSS reading, and the GPU
// chips or the compact note; the full path lives in the canonical tooltip
// carried by the action-slot info button.
function resTreeCards(p, owned) {
    const assoc = (resourcesData && resourcesData.association) || null;
    return owned.map(function (o) { return resTreeCard(o, assoc); }).join('');
}

function resTreeCard(o, assoc) {
    const isRoot = o.role === 'root';
    const mem = o.memory || {};
    const memText = typeof mem.value === 'number' ? fmtBytes(mem.value) : '—';
    const exe = o.executable || '';
    const name = exe ? exe.replace(/^.*[\\/]/, '') : '';
    const gpus = [];
    if (assoc && assoc.status === 'observed') {
        (assoc.rows || []).forEach(function (row) {
            const matched = (row.matched_pids && row.matched_pids.length) ? row.matched_pids : [row.pid];
            if (matched.indexOf(o.pid) === -1) return;
            (row.gpus || []).forEach(function (g) { gpus.push(g); });
        });
    }
    let gpuCell;
    if (gpus.length) {
        gpuCell = gpus.map(function (g) {
            const v = resNum(g.memory);
            return '<span class="res-gpu-chip" title="' + esc(resAssocGpuLabel(g)) + '">' + esc(resAssocGpuChip(g)) +
                (v === null ? '' : ' · ' + esc(fmtBytes(v))) + '</span>';
        }).join(' ');
    } else if (assoc && assoc.status === 'observed') {
        gpuCell = '<span class="res-assoc-note">' + esc(t('resources.association.none_for_pid')) + '</span>';
    } else {
        gpuCell = '<span class="res-assoc-note">—</span>';
    }
    let l1 = '<span class="res-tree-role">' + esc(t(isRoot ? 'resources.owned.root' : 'resources.owned.descendant')) + '</span> ' +
        '<span class="res-tree-exe">' + esc(name || '—') + '</span>';
    return '<div class="compact-row res-tree-card' + (isRoot ? ' res-tree-card-root' : '') + '">' +
        '<div class="compact-main">' +
            '<div class="compact-l1">' + l1 + '</div>' +
            '<div class="compact-l2">' + esc(t('resources.processes.pid')) + ' ' + esc(String(o.pid)) +
                ' · ' + esc(t('resources.tree.col.rss')) + ' ' + esc(memText) + resProvTag(mem) +
                (mem.reason ? '<span class="res-proc-reason">' + esc(mem.reason) + '</span>' : '') + '</div>' +
            '<div class="compact-l2">' + gpuCell + '</div>' +
        '</div>' +
        (exe ? '<div class="compact-actions">' + infoTip(exe, 'res-tree-path', 'res-tree-card-path-' + String(o.pid)) + '</div>' : '') +
        '</div>';
}

// resTreeRow renders ONE flat membership row: the role marker first, then the
// executable's OWN basename (the full path lives in the canonical info tooltip
// only, so a long Windows/Linux path never leaves the cell), the PID, its OWN
// per-process RSS reading (an absence is never 0) and the GPU edges the source
// observed for THAT pid (matched_pids), or the compact no-association note.
function resTreeRow(o, assoc) {
    const isRoot = o.role === 'root';
    const mem = o.memory || {};
    const memText = typeof mem.value === 'number' ? fmtBytes(mem.value) : '—';
    const exe = o.executable || '';
    const name = exe ? exe.replace(/^.*[\\/]/, '') : '';
    const gpus = [];
    if (assoc && assoc.status === 'observed') {
        (assoc.rows || []).forEach(function (row) {
            const matched = (row.matched_pids && row.matched_pids.length) ? row.matched_pids : [row.pid];
            if (matched.indexOf(o.pid) === -1) return;
            (row.gpus || []).forEach(function (g) { gpus.push(g); });
        });
    }
    let gpuCell;
    if (gpus.length) {
        gpuCell = gpus.map(function (g) {
            const v = resNum(g.memory);
            return '<span class="res-gpu-chip" title="' + esc(resAssocGpuLabel(g)) + '">' + esc(resAssocGpuChip(g)) +
                (v === null ? '' : ' · ' + esc(fmtBytes(v))) + '</span>';
        }).join(' ');
    } else if (assoc && assoc.status === 'observed') {
        gpuCell = '<span class="res-assoc-note">' + esc(t('resources.association.none_for_pid')) + '</span>';
    } else {
        gpuCell = '<span class="res-assoc-note">—</span>';
    }
    let nameCell = '<span class="res-tree-role">' + esc(t(isRoot ? 'resources.owned.root' : 'resources.owned.descendant')) + '</span>';
    if (name) nameCell += '<span class="res-tree-exe">' + esc(name) + '</span>';
    if (exe) nameCell += infoTip(exe, 'res-tree-path', 'res-tree-path-' + String(o.pid));
    return '<tr class="res-tree-row' + (isRoot ? ' res-tree-row-root' : '') + '">' +
        '<td class="res-tree-td-name"><div class="res-tree-namecell">' + nameCell + '</div></td>' +
        '<td class="res-tree-td-pid">' + esc(String(o.pid)) + '</td>' +
        '<td class="res-tree-td-mem">' + esc(memText) + resProvTag(mem) +
            (mem.reason ? '<span class="res-proc-reason">' + esc(mem.reason) + '</span>' : '') + '</td>' +
        '<td class="res-tree-td-gpu">' + gpuCell + '</td></tr>';
}
// resProcAssoc lists the GPUs the source observed this process on (UI
// requirement B): compact "GPU #0" chips always visible (full identity in the
// chip tooltip and the collapsed details), VRAM values only where the source
// reported one, ONE muted explanation when no edge carries a value.
function resProcAssoc(p, assoc) {
    if (!assoc || assoc.status !== 'observed' || !p || !p.instance_id) return '';
    let row = null;
    (assoc.rows || []).forEach(function (r) { if (r.instance_id === p.instance_id) row = r; });
    if (!row || !row.gpus || !row.gpus.length) return '';
    let anyVram = false;
    row.gpus.forEach(function (g) { if (resNum(g.memory) !== null) anyVram = true; });
    let h = '<div class="res-assoc"><div class="res-assoc-chips">';
    row.gpus.forEach(function (g) {
        const v = resNum(g.memory);
        h += '<span class="res-gpu-chip" title="' + esc(resAssocGpuLabel(g)) + '">' + esc(resAssocGpuChip(g)) +
            (v === null ? '' : ' · ' + esc(fmtBytes(v))) + '</span>';
    });
    // The key carries the launch identity (instance id + pid): a restarted
    // process is a new key and starts collapsed instead of inheriting the
    // previous launch's disclosure state.
    h += '</div><details class="res-assoc-list"' + resAssocOpenAttr('proc:' + p.instance_id + ':' + p.pid) + '><summary class="res-assoc-title"><span>' +
        t('resources.association.details') + '</span></summary>';
    row.gpus.forEach(function (g) {
        const v = resNum(g.memory);
        h += '<div class="res-assoc-item"><span class="res-assoc-name">' + esc(resAssocGpuLabel(g)) + '</span>' +
            (v === null ? '' : '<span class="res-assoc-meta">' + t('resources.association.vram') + ' ' +
                esc(fmtBytes(v)) + '</span>') +
            '</div>';
    });
    if (!anyVram) h += '<div class="res-assoc-note">' + t('resources.association.vram_unavailable') + '</div>';
    return h + '</details></div>';
}

// Owner 2026-12-06 (R-3.1 compact GPU card): ONE unified video-memory block
// replaces the percent headline plus the three separate VRAM rows. Every
// displayed value is read from the source's own vram_* readings — the free
// figure is NEVER computed here (total − used would be a fabricated measurement
// when the source reports its own free value). The percent, the provenance tag
// and the meter keep their exact previous semantics, including the resRow
// head-reading tag rule: the headline carries the vram_used provenance tag, and
// a sibling value repeats no tag when its provenance matches the headline's.
function resVramBlock(res, vp) {
    const head = res.vram_used;
    const tagFor = function (reading) {
        const sameHead = head !== undefined && head !== null &&
            reading !== undefined && reading !== null &&
            reading.provenance === head.provenance;
        return sameHead ? '' : resProvTag(reading);
    };
    let h = '<div class="res-vram">';
    h += '<div class="res-vram-head">' +
        '<span class="res-metric">' + resPctText(vp) + resProvTag(head) + '</span>' +
        '<span class="res-vram-label">' + t('resources.gpu.vram') + '</span>' +
        '<span class="res-row-val res-vram-total">' + fmtBytes(resNum(res.vram_total)) + tagFor(res.vram_total) + '</span></div>';
    h += resMeter(vp);
    h += '<div class="res-vram-sub">' +
        '<span class="res-vram-sub-item"><span>' + t('resources.gpu.used') + ':</span><span class="res-row-val">' + fmtBytes(resNum(res.vram_used)) + '</span></span>' +
        '<span class="res-vram-sub-item"><span>' + t('resources.gpu.free') + ':</span><span class="res-row-val">' + fmtBytes(resNum(res.vram_free)) + tagFor(res.vram_free) + '</span></span></div>';
    return h + '</div>';
}

function resGpuCard(d, assoc) {
    const res = d.resources || {};
    const vp = resPercent(res.vram_used, res.vram_total);
    const vendor = d.vendor || '', mc = d.memory_class || '';
    let h = '<div class="res-card res-gpu-card"><div class="res-card-head">' +
        '<span class="res-vendor res-vendor-' + esc(vendor) + '">' + esc(resVendorLabel(vendor)) + '</span>' +
        '<span class="res-dev-name">' + esc(resDevName(d)) + '</span>' +
        '<span class="res-dev-index">#' + esc(String(d.index)) + '</span></div>';
    h += '<div class="res-dev-meta">';
    if (d.driver) h += '<span>' + t('resources.gpu.driver') + ': ' + esc(d.driver) + '</span>';
    if (mc) h += '<span>' + t('resources.gpu.memory_class') + ': ' + esc(resMemClassLabel(mc)) + '</span>';
    h += '</div>';
    h += resVramBlock(res, vp);
    h += resGpuExt(res);
    h += resGpuAssoc(d.device_id, assoc);
    h += '</div>';
    return h;
}

function resGpu(devices, assoc) {
    // Owner 2026-12-09: ONE compact header row — name, counter — unified 6 px
    // gaps come from the shared .res-section-title flex contract.
    let h = '<div class="res-section-title"><span class="res-section-name">' + esc(t('resources.gpu.title')) + '</span>';
    if (devices.length) h += '<span class="res-count">' + devices.length + '</span>';
    h += '</div>';
    if (!devices.length) {
        return h + '<div class="empty-state"><p>' + t('resources.gpu.empty') + '</p><small class="hint-text">' + t('resources.gpu.empty_hint') + '</small></div>';
    }
    h += '<div class="res-grid">';
    devices.forEach(function (d) { h += resGpuCard(d, assoc); });
    if (assoc && assoc.status === 'unavailable') {
        h += '<div class="res-banner res-banner-muted">' + t('resources.association.unavailable') + '</div>';
    }
    return h + '</div>';
}

// G3-RES-06: per-process RAM attribution (ADR 026 A-026-1, read-only). An
// unavailable RSS is rendered as an absence ('—' + tag + bounded reason), never
// as 0; a measured zero IS a value (D-6). Entries are never hidden and never
// summed into the system RAM figures above (live launches only per A-1:
// terminal records drop out; RSS is accounting, not GPU VRAM). Names resolve
// through the existing listing caches (same fallbacks as the Instances view);
// no extra fetch or timer runs here.
function resProcessCard(p, assoc) {
    const res = p.resources || {};
    const rss = res.process_rss || {};
    const pipe = p.pipeline_id ? pipelinesData.find(function (x) { return x.id === p.pipeline_id; }) : null;
    let h = '<div class="res-card res-proc">';
    h += '<div class="res-card-head"><span class="res-dev-name">' + esc(getModelName(p.model_id)) + '</span>';
    if (p.pipeline_id) h += '<span class="res-vendor res-vendor-system">' + t('resources.processes.pipeline_chip') + '</span>';
    h += '</div>';
    if (p.pipeline_id) {
        h += '<div class="res-dev-meta"><span>' + t('resources.processes.pipeline') + ': ' + esc(pipe ? pipe.name : compactInstanceId(p.pipeline_id)) + '</span>';
        if (p.pipeline_entry_id) h += '<span>' + t('resources.processes.component') + ': ' + esc(compactInstanceId(p.pipeline_entry_id, true)) + '</span>';
        h += '</div>';
    }
    const rssText = typeof rss.value === 'number' ? fmtBytes(rss.value) : '—';
    h += '<div class="res-rows">';
    h += '<div class="res-row"><span>' + t('resources.processes.runtime') + '</span><span class="res-row-val">' + esc(getRuntimeName(p.runtime_id)) + '</span></div>';
    h += '<div class="res-row"><span>' + t('resources.processes.pid_root') + '</span><span class="res-row-val">' + esc(p.pid ? String(p.pid) : '—') + '</span></div>';
    h += '<div class="res-row res-proc-rss"><span>' + t('resources.processes.rss_root') + '</span><span class="res-row-val">' + esc(rssText) + resProvTag(rss) +
        (rss.reason ? '<span class="res-proc-reason">' + esc(rss.reason) + '</span>' : '') + '</span></div>';
    h += '</div>';
    h += resTreeButton(p);
    h += resProcAssoc(p, assoc);
    h += '</div>';
    return h;
}

function resProcesses(procs, assoc) {
    // RSS explanation (UI-FEEDBACK-01): the canonical info button beside the
    // process RAM section label; the note lives in the shared tooltip only —
    // there is no standalone visible paragraph.
    // Owner 2026-12-09: ONE compact header row — name, info icon, counter —
    // unified 6 px gaps; the compact icon never inflates the heading row.
    let h = '<div class="res-section-title"><span class="res-section-name">' + esc(t('resources.processes.title')) + '</span>'
        + infoTip(t('resources.processes.rss_note'), 'res-proc-note');
    if (procs.length) h += '<span class="res-count">' + procs.length + '</span>';
    h += '</div>';
    if (assoc && assoc.status === "none_observed") {
        // A healthy empty is an explanation, never a zero and never silence.
        h += '<div class="res-banner res-banner-muted">' + t('resources.association.none_observed_note') + '</div>';
    }
    if (!procs.length) {
        return h + '<div class="empty-state"><p>' + t('resources.processes.empty') + '</p><small class="hint-text">' + t('resources.processes.empty_hint') + '</small></div>';
    }
    h += '<div class="res-grid">';
    procs.forEach(function (p) { h += resProcessCard(p, assoc); });
    return h + '</div>';
}

function renderResources() {
    // The process tree modal is refreshed from the CURRENT resourcesData on
    // every render/poll: the open modal never closes on refresh and its scroll
    // position is preserved (Owner decision 2026-12-09).
    bindResTree();
    refreshResTreeModal();
    const el = document.getElementById('resources-content');
    if (!el) return;
    // Capture the live disclosure state BEFORE any innerHTML replacement
    // below rebuilds the <details> nodes (round-3 defect: every rebuild
    // silently collapsed them).
    resAssocCaptureOpen(el);
    if (!resourcesData) {
        el.innerHTML = '<div class="empty-state"><p>' + t('resources.loading') + '</p></div>';
        return;
    }
    const r = resourcesData;
    let html = resStatusBar(r);
    if (r.state === 'unavailable') {
        html += '<div class="empty-state"><p>' + t('resources.empty.title') + '</p><small class="hint-text">' + t('resources.empty.hint') + '</small></div>';
        el.innerHTML = html;
        return;
    }
    if (r.state === 'measurement_failed') {
        html += '<div class="res-banner res-banner-failed">' + t('resources.failed.banner') + '</div>' + resErrors(r.errors);
    } else if (r.state === 'partial') {
        html += '<div class="res-banner res-banner-partial">' + t('resources.partial.banner') + '</div>' + resErrors(r.errors);
    }
    html += r.system ? resSystem(r.system) : '<div class="res-banner res-banner-muted">' + t('resources.system.unavailable') + '</div>';
    html += resGpu(r.devices || [], r.association);
    html += resProcesses(r.processes || [], r.association);
    el.innerHTML = html;
    // Prune to the identities this render shows: a vanished block drops its
    // key, so a later newcomer (e.g. a relaunched process) starts collapsed.
    resAssocPruneOpen(el);
}

async function loadResources() {
    if (resourcesInFlight) return;
    resourcesInFlight = true;
    try {
        resourcesData = await api('/system/resources');
    } catch {
        resourcesData = null;
        const el = document.getElementById('resources-content');
        if (el) el.innerHTML = '<div class="empty-state"><p>' + t('resources.load_error') + '</p></div>';
        resourcesInFlight = false;
        return;
    }
    resourcesInFlight = false;
    renderResources();
}

function startResourcesRefresh() {
    if (resourcesTimer) return;
    resourcesTimer = setInterval(function () {
        if (currentView === 'resources') loadResources();
    }, 5000);
}

function stopResourcesRefresh() {
    if (resourcesTimer) { clearInterval(resourcesTimer); resourcesTimer = null; }
}

let lastMetrics = {};

// ─── Commands (ADR 028 I-5) ────────────────────────────────────────────────

let commandsInFlight = false;

async function loadCommands() {
    if (commandsInFlight) return;
    commandsInFlight = true;
    try {
        commandsData = await api('/commands');
    } catch {
        commandsData = [];
    }
    commandsInFlight = false;
    renderCommands();
}

function commandActionLabel(action) {
    return t('commands.action.' + action);
}

function commandTargetTypeLabel(type) {
    return t('commands.target_type.' + type);
}

function commandStatusBadge(missing) {
    return missing
        ? '<span class="status-badge stale">' + esc(t('commands.status.missing')) + '</span>'
        : '<span class="status-badge running">' + esc(t('commands.status.available')) + '</span>';
}

// Action order: Run / Edit / Copy / Delete. Run is omitted entirely when the
// saved target no longer exists (Owner UI adjustment, ADR-028 D-7); Edit, Copy
// and Delete stay so the command can be repointed, duplicated, or removed.
function commandActionButtons(c, missing) {
    const runBtn = missing ? '' : iconBtn(ICONS.start, t('commands.run'), 'success', 'runCommand', c.id);
    return runBtn +
        iconBtn(ICONS.edit, t('commands.edit'), 'ghost', 'openCommandModal', c.id) +
        iconBtn(ICONS.copy, t('commands.copy'), 'ghost', 'copyCommand', c.id) +
        iconBtn(ICONS.del, t('commands.delete'), 'danger', 'deleteCommand', c.id);
}

function commandTargetLabel(missing, c) {
    return missing ? '—' : (c.target_name || c.target_id);
}

function renderCommands() {
    const empty = document.getElementById('commands-empty');
    const wrap = document.getElementById('commands-table-wrap');
    const body = document.getElementById('commands-body');
    const compact = document.getElementById('commands-compact');
    if (!body) return;
    if (commandsData.length === 0) {
        body.innerHTML = '';
        if (empty) empty.style.display = '';
        if (wrap) { wrap.style.display = 'none'; wrap.dataset.has = '0'; }
        if (compact) { compact.classList.remove('visible'); compact.innerHTML = ''; }
        return;
    }
    if (empty) empty.style.display = 'none';
    if (wrap) { wrap.style.display = ''; wrap.dataset.has = '1'; }
    body.innerHTML = commandsData.map(function (c) {
        const missing = c.target_missing;
        const targetName = commandTargetLabel(missing, c);
        // Status first (left), per the shared list contract: the Models view
        // puts its status badge before the name; the Commands and
        // Instructions tables follow the same pattern.
        return '<tr>' +
            '<td class="cmd-status">' + commandStatusBadge(missing) + '</td>' +
            '<td class="cmd-name"><span class="trunc-candidate" data-full-text="' + escAttr(c.name) + '">' + esc(c.name) + '</span></td>' +
            '<td class="cmd-target">' +
            '<span class="cmd-target-name trunc-candidate" data-full-text="' + escAttr(targetName) + '">' + esc(targetName) + '</span>' +
            '<span class="cmd-target-type">' + esc(commandTargetTypeLabel(c.target_type)) + '</span></td>' +
            '<td class="cmd-action">' + esc(commandActionLabel(c.action)) + '</td>' +
            '<td class="actions-cell"><div class="action-group">' + commandActionButtons(c, missing) + '</div></td>' +
            '</tr>';
    }).join('');
    if (compact) {
        compact.classList.add('visible');
        compact.innerHTML = commandsData.map(function (c) {
            const missing = c.target_missing;
            const targetLine = commandTargetLabel(missing, c) + ' · ' + commandTargetTypeLabel(c.target_type);
            // Compact card mirrors the Models reference: [status] name,
            // supplementary line below, actions right.
            return '<div class="compact-row">' +
                '<div class="compact-main">' +
                    '<div class="compact-l1">' + commandStatusBadge(missing) +
                        '<span class="compact-title trunc-candidate" data-full-text="' + escAttr(c.name) + '">' + esc(c.name) + '</span></div>' +
                    '<div class="compact-l2 trunc-candidate" data-full-text="' + escAttr(targetLine) + '">' + esc(targetLine) + '</div>' +
                    '<div class="compact-l3">' + esc(commandActionLabel(c.action)) + '</div>' +
                '</div>' +
                '<div class="compact-actions">' + commandActionButtons(c, missing) + '</div>' +
            '</div>';
        }).join('');
    }
    applyTruncationHints();
    applyFit(fitViews[3]);
}

function commandTargetOptions(type, selectedId) {
    const src = type === 'pipeline' ? pipelinesData : modelsData;
    return src.map(function (e) {
        return '<option value="' + escAttr(e.id) + '"' + (e.id === selectedId ? ' selected' : '') + '>' + esc(e.name) + '</option>';
    }).join('');
}

function populateCommandTargets(selectedId, missing, mode) {
    const typeSel = document.getElementById('command-target-type');
    const targetSel = document.getElementById('command-target-select');
    if (!typeSel || !targetSel) return;
    let html = commandTargetOptions(typeSel.value, selectedId);
    if (missing && mode === 'edit') {
        // CMD-EDIT-MISSING-TARGET-01 (Owner Decision B, 2026-12-13): EDITING a
        // command whose target is missing keeps the stored reference as an
        // inert (unselectable) placeholder whose value IS the stored target_id,
        // so a name-only save round-trips it byte-exactly (the server treats an
        // unchanged target_id as a no-op, ADR 028 D-6(b)) and the first live
        // option is never auto-chosen. Picking a live target explicitly still
        // saves through the existing contract. COPY keeps its own semantics
        // (value="" — a new command requires an existing target).
        html = '<option value="' + escAttr(selectedId) + '" disabled selected>' + esc(t('commands.edit.missing_target')) + '</option>' + html;
    } else if (missing) {
        // A copied missing-target command keeps its original target reference as an
        // inert (unselectable) placeholder: value="" so the server rejects a save
        // until the user picks a live target — never re-binding by name.
        html = '<option value="" disabled selected>' + esc(t('commands.copy.missing_target')) + '</option>' + html;
    }
    targetSel.innerHTML = html;
}

// The single repoint-hint element (#command-copy-hint) serves both missing
// semantics: COPY (a new command requires an existing target) and EDIT (the
// command can be saved as-is, or repointed explicitly). The text is set per
// open; the markup keeps the COPY default for the static template.
function showCommandHint(text) {
    const hint = document.getElementById('command-copy-hint');
    if (!hint) return;
    hint.textContent = text;
    hint.style.display = '';
}

// FIX-COMMAND-TARGET-VALIDATION: the «Цель» field is required for CREATE and
// COPY (a new command must point at an existing target) and OPTIONAL for EDIT
// of a command whose target is missing (Owner Decision B keeps that stored
// reference saveable). The required marker and the shared legend follow that
// state, exactly like the conditional admin-credential markers.
function syncCommandTargetFieldMode(required) {
    const label = document.getElementById('command-target-label');
    if (label) {
        if (required) label.setAttribute('data-required', '');
        else label.removeAttribute('data-required');
    }
    const legend = document.querySelector('#command-form .form-legend');
    if (legend) legend.hidden = !required;
}

function clearCommandTargetError() {
    const err = document.getElementById('command-target-error');
    if (err) { err.textContent = ''; err.style.display = 'none'; }
    const sel = document.getElementById('command-target-select');
    if (sel) sel.classList.remove('is-invalid');
}

// Local validation of the required target: the request is never sent, the form
// stays open with the entered data, and the field is highlighted and focused.
function commandTargetRequiredError() {
    const err = document.getElementById('command-target-error');
    const sel = document.getElementById('command-target-select');
    if (err) { err.textContent = t('commands.create.target_required'); err.style.display = ''; }
    if (sel) {
        sel.classList.add('is-invalid');
        sel.focus();
    }
}

// Picking any target (including the first live option a type change selects)
// makes the field valid, so the local error goes away without a submit.
function onCommandTargetChange() {
    clearCommandTargetError();
}

function onCommandTargetTypeChange() {
    populateCommandTargets('');
    // Actively switching the target type discards the copied missing-target
    // placeholder; the new (live) target is valid, so clear the repoint hint.
    const copyHint = document.getElementById('command-copy-hint');
    if (copyHint) copyHint.style.display = 'none';
    clearCommandTargetError();
}

function openCommandModal(id) {
    const modal = document.getElementById('command-modal');
    const form = document.getElementById('command-form');
    if (!modal || !form) return;
    form.reset();
    const isEdit = !!id;
    let entry = null;
    if (isEdit) {
        entry = commandsData.find(function (c) { return c.id === id; });
        if (!entry) return;
    }
    form.querySelector('[name=id]').value = isEdit ? id : '';
    form.querySelector('[name=name]').value = entry ? entry.name : '';
    form.querySelector('[name=target_type]').value = entry ? entry.target_type : 'model';
    form.querySelector('[name=action]').value = entry ? entry.action : 'start';
    populateCommandTargets(entry ? entry.target_id : '', entry ? entry.target_missing : false, isEdit ? 'edit' : 'create');
    // A freshly opened form never shows a stale validation error.
    clearCommandTargetError();
    // FIX-COMMAND-TARGET-VALIDATION: required for CREATE (and COPY, which
    // opens this same form); EDIT keeps the field optional so a missing stored
    // target stays saveable (Owner Decision B).
    syncCommandTargetFieldMode(!isEdit);
    document.getElementById('command-modal-title').textContent = isEdit ? t('commands.edit.title') : t('commands.create.title');
    document.getElementById('command-submit-btn').textContent = isEdit ? t('commands.btn.save') : t('commands.btn.create');
    const copyHint = document.getElementById('command-copy-hint');
    if (copyHint) copyHint.style.display = 'none';
    // CMD-EDIT-MISSING-TARGET-01: the EDIT hint says the rest of the command
    // can still be saved; the COPY hint (below) requires a new target.
    if (isEdit && entry && entry.target_missing) {
        showCommandHint(t('commands.edit.missing_hint'));
    }
    modal.style.display = 'flex';
}

// Duplicate (ENTITY-DUPLICATE-01 convention): open the create dialog prefilled
// with the source's name (localized "Copy of {name}" default), target type,
// action, and target. No auto-submit; a new ID and timestamps are assigned only
// after a successful create, and the original entry is never mutated. For a
// missing-target source the original target reference is preserved (an inert
// placeholder option) and a localized hint requires an explicit valid target
// before saving — the target is never re-bound by name.
function copyCommand(id) {
    const src = commandsData.find(function (c) { return c.id === id; });
    if (!src) return;
    openCommandModal();
    const form = document.getElementById('command-form');
    form.querySelector('[name=id]').value = '';
    form.querySelector('[name=name]').value = t('entity.copy.name', { name: src.name });
    form.querySelector('[name=target_type]').value = src.target_type;
    form.querySelector('[name=action]').value = src.action;
    populateCommandTargets(src.target_id, src.target_missing, 'copy');
    // A copy is a NEW command: the target is required here too, and a copy of
    // a missing-target source starts without a valid one (openCommandModal
    // already marked the field required and cleared any previous error).
    const copyHint = document.getElementById('command-copy-hint');
    if (src.target_missing) {
        showCommandHint(t('commands.copy.missing_target'));
    } else if (copyHint) {
        copyHint.style.display = 'none';
    }
}

async function handleCommandSubmit(e) {
    e.preventDefault();
    const f = e.target;
    const id = f.querySelector('[name=id]').value;
    // FIX-COMMAND-TARGET-VALIDATION: a CREATE / COPY without a target is
    // refused LOCALLY — the server's "target_id is required" 400 is never
    // shown to the user in this scenario. The form stays open, the entered
    // data is kept, and EDIT is untouched (its stored target may be missing).
    if (!id && !f.target_id.value) {
        commandTargetRequiredError();
        return false;
    }
    const body = {
        name: f.name.value,
        target_type: f.target_type.value,
        action: f.action.value,
        target_id: f.target_id.value,
    };
    const method = id ? 'PUT' : 'POST';
    const url = id ? '/commands/' + id : '/commands';
    try {
        await api(url, { method: method, body: JSON.stringify(body) });
        closeModal('command-modal');
        showToast(t('common.saved'), 'success');
        await loadCommands();
    } catch (err) {
        showToast(friendlyError(err), 'error');
    }
    return false;
}

function deleteCommand(id) {
    const entry = commandsData.find(function (c) { return c.id === id; });
    const label = entry ? entry.name : id;
    showConfirm(t('commands.delete.confirm', { name: label }), async function () {
        try {
            await api('/commands/' + id, { method: 'DELETE' });
            closeConfirm();
            showToast(t('common.deleted'), 'success');
            await loadCommands();
        } catch (err) {
            showToast(friendlyError(err), 'error');
        }
    });
}

async function runCommand(id) {
    if (commandRunInFlight[id]) return;
    commandRunInFlight[id] = true;
    try {
        await api('/commands/' + id + '/execute', { method: 'POST' });
        showToast(t('commands.run.accepted'), 'success');
        await loadCommands();
    } catch (err) {
        showToast(friendlyError(err), 'error');
    } finally {
        commandRunInFlight[id] = false;
    }
}

// ─── Instructions (ADR 029 I-4) ────────────────────────────────────────────

// The minimal safe Definition template: goalm.input → goalm.output passing the
// whole input map through. No command blocks, so creating never launches
// anything; edges stay empty and the output block is the sink (registry rule).
// The graph editor itself is I-5 — I-4 never fabricates graph state.
function instructionMinimalTemplate() {
    return [
        { id: 'input', type: 'goalm.input' },
        { id: 'output', type: 'goalm.output', config: { fields: [{ name: 'result', source: '{{blocks.input.output.values}}' }] } }
    ];
}

async function loadInstructions() {
    if (instructionsInFlight) return;
    instructionsInFlight = true;
    // Paint the loading state BEFORE the fetch so the list area is never an
    // unexplained empty region (I-4 Owner 2.5): loading / empty / search-empty
    // / error stay four distinct states.
    renderInstructions();
    try {
        const [list, active] = await Promise.all([api('/instructions'), api('/runs')]);
        instructionsData = list || [];
        instructionsActiveRuns = active || [];
        instructionsLoadError = false;
        instructionsLoaded = true;
    } catch {
        instructionsData = [];
        instructionsActiveRuns = [];
        instructionsLoaded = false;
        instructionsLoadError = true;
    }
    instructionsInFlight = false;
    renderInstructions();
}

function instructionActiveRun(id) {
    return instructionsActiveRuns.find(function (r) { return r.instruction_id === id; }) || null;
}

const INSTRUCTION_RUN_STATES = { running: 1, succeeded: 1, failed: 1, cancelled: 1, timeout: 1 };
const INSTRUCTION_STEP_STATES = { succeeded: 1, failed: 1, skipped: 1 };

function instructionRunStateBadge(state) {
    // Only the five backend run states exist; an unknown value renders raw
    // (never folded into a known state) so the UI cannot invent lifecycle.
    const label = INSTRUCTION_RUN_STATES[state] ? t('instructions.run.state.' + state) : String(state);
    return '<span class="status-badge ' + esc(state) + '">' + esc(label) + '</span>';
}

function instructionStepBadge(state) {
    const cls = state === 'skipped' ? 'stale' : state;
    const label = INSTRUCTION_STEP_STATES[state] ? t('instructions.result.step.' + state) : String(state);
    return '<span class="status-badge ' + esc(cls) + '">' + esc(label) + '</span>';
}

function instructionAgentBadge(e) {
    return '<span class="status-badge ' + (e.agent_visible ? 'agent-on' : 'agent-off') + '" data-tooltip="' + esc(t('instructions.agent.tooltip')) + '">' +
        esc(e.agent_visible ? t('instructions.agent.visible') : t('instructions.agent.hidden')) + '</span>';
}

// Action order: Run / Runs / Edit / Copy / Delete. Run starts through the
// existing POST runs endpoint; Runs opens the existing recent-runs surfaces.
function instructionActionButtons(e) {
    return iconBtn(ICONS.start, t('instructions.action.run'), 'success', 'openInstructionRunModal', e.id) +
        iconBtn(ICONS.logs, t('instructions.action.runs'), 'ghost', 'openRunsModal', e.id) +
        iconBtn(ICONS.edit, t('instructions.action.edit'), 'ghost', 'openInstructionModal', e.id) +
        iconBtn(ICONS.tree, t('instructions.action.editor'), 'ghost', 'openInstructionEditor', e.id) +
        iconBtn(ICONS.copy, t('instructions.action.copy'), 'ghost', 'copyInstruction', e.id) +
        iconBtn(ICONS.del, t('instructions.action.delete'), 'danger', 'deleteInstruction', e.id);
}

// Compact supplementary line: machine name + block count. The revision left
// the list and the compact cards (Owner 2026-12-08): it stays a technical
// property — edit form, run modal, result record and run history.
function instructionMetaLine(e) {
    return t('instructions.meta.name', { name: e.name }) + ' · ' +
        t('instructions.meta.blocks', { count: (e.blocks || []).length });
}

function renderInstructions() {
    const empty = document.getElementById('instructions-empty');
    const searchEmpty = document.getElementById('instructions-search-empty');
    const errorEl = document.getElementById('instructions-error');
    const loadingEl = document.getElementById('instructions-loading');
    const wrap = document.getElementById('instructions-table-wrap');
    const body = document.getElementById('instructions-body');
    const compact = document.getElementById('instructions-compact');
    const fitView = fitViews.find(function (v) { return v.table === 'instructions-table-wrap'; });
    const searchInput = document.getElementById('if-search');
    if (!body || !fitView) return;

    const hideAll = function () {
        body.innerHTML = '';
        if (wrap) { wrap.style.display = 'none'; wrap.dataset.has = '0'; }
        if (compact) { compact.classList.remove('visible'); compact.innerHTML = ''; }
    };
    const showOnly = function (el) {
        hideAll();
        [empty, searchEmpty, errorEl, loadingEl].forEach(function (x) { if (x && x !== el) x.style.display = 'none'; });
        if (el) el.style.display = '';
    };

    // Four distinct states (I-4 Owner 2.5): loading (first fetch in flight),
    // load error, empty list, search-with-no-results. A refresh after a
    // successful load never re-shows loading.
    if (instructionsInFlight && !instructionsLoaded) { showOnly(loadingEl); return; }
    if (instructionsLoadError) { showOnly(errorEl); return; }
    if (instructionsData.length === 0) { showOnly(empty); return; }

    const q = (searchInput && searchInput.value ? searchInput.value : '').trim().toLowerCase();
    const visible = q ? instructionsData.filter(function (e) {
        return (e.title || '').toLowerCase().indexOf(q) !== -1 ||
            (e.name || '').toLowerCase().indexOf(q) !== -1 ||
            (e.description || '').toLowerCase().indexOf(q) !== -1;
    }) : instructionsData;
    if (visible.length === 0) { showOnly(searchEmpty); return; }

    if (empty) empty.style.display = 'none';
    if (searchEmpty) searchEmpty.style.display = 'none';
    if (errorEl) errorEl.style.display = 'none';
    if (loadingEl) loadingEl.style.display = 'none';
    if (wrap) { wrap.style.display = ''; wrap.dataset.has = '1'; }
    body.innerHTML = visible.map(function (e) {
        const active = instructionActiveRun(e.id);
        // Owner-approved layout (2026-12-08): AGENT first, then the ACTUAL run
        // state (a neutral «—» while the instruction never ran — never an
        // invented state), then ONE instruction column carrying title,
        // machine name and description with a clear hierarchy, then the block
        // count; actions stay right. Visibility and execution state remain
        // separate badges with their own semantics.
        return '<tr>' +
            '<td class="cmd-status">' + instructionAgentBadge(e) + '</td>' +
            '<td class="cmd-status">' + (active ? instructionRunStateBadge(active.state) : '—') + '</td>' +
            '<td class="cmd-name ins-col"><div class="ins-cell">' +
                '<span class="ins-title trunc-candidate" data-full-text="' + escAttr(e.title) + '">' + esc(e.title) + '</span>' +
                '<span class="ins-machine trunc-candidate" data-full-text="' + escAttr(e.name) + '">' + esc(e.name) + '</span>' +
                (e.description ? '<span class="ins-desc trunc-candidate" data-full-text="' + escAttr(e.description) + '">' + esc(e.description) + '</span>' : '') +
                '</div></td>' +
            '<td class="cmd-action">' + ((e.blocks || []).length) + '</td>' +
            '<td class="actions-cell"><div class="action-group">' + instructionActionButtons(e) + '</div></td>' +
            '</tr>';
    }).join('');
    if (compact) {
        compact.classList.add('visible');
        compact.innerHTML = visible.map(function (e) {
            const active = instructionActiveRun(e.id);
            const metaLine = instructionMetaLine(e);
            // Compact card (Owner-approved layout): [visibility][run state if
            // any] title, supplementary line (machine name · blocks), then the
            // description; actions right; revision absent.
            return '<div class="compact-row">' +
                '<div class="compact-main">' +
                    '<div class="compact-l1">' + instructionAgentBadge(e) +
                        (active ? instructionRunStateBadge(active.state) : '') +
                        '<span class="compact-title trunc-candidate" data-full-text="' + escAttr(e.title) + '">' + esc(e.title) + '</span></div>' +
                    '<div class="compact-l2 trunc-candidate" data-full-text="' + escAttr(metaLine) + '">' + esc(metaLine) + '</div>' +
                    (e.description
                        ? '<span class="compact-l3 ins-desc-full trunc-candidate" data-full-text="' + escAttr(e.description) + '">' + esc(e.description) + '</span>'
                        : '') +
                '</div>' +
                '<div class="compact-actions">' + instructionActionButtons(e) + '</div>' +
            '</div>';
        }).join('');
    }
    applyTruncationHints();
    applyFit(fitView);
}

function openInstructionModal(id, prefill) {
    const modal = document.getElementById('instruction-modal');
    const form = document.getElementById('instruction-form');
    if (!modal || !form) return;
    form.reset();
    instructionCopySource = null;
    const isEdit = !!id;
    const isCopy = !isEdit && !!(prefill && prefill.copyFrom);
    let entry = null;
    if (isEdit) {
        entry = instructionsData.find(function (e) { return e.id === id; });
        if (!entry) return;
    }
    form.querySelector('[name=id]').value = isEdit ? id : '';
    const src = isEdit ? entry : prefill;
    form.querySelector('[name=name]').value = src ? (src.name || '') : '';
    form.querySelector('[name=title]').value = src ? (src.title || '') : '';
    form.querySelector('[name=description]').value = src ? (src.description || '') : '';
    form.querySelector('[name=agent_visible]').checked = src ? !!src.agent_visible : false;
    const execution = src && src.execution ? src.execution : null;
    form.querySelector('[name=timeout_seconds]').value = execution && execution.timeout_seconds ? execution.timeout_seconds : 30;
    form.querySelector('[name=max_steps]').value = execution && execution.max_steps ? execution.max_steps : 128;
    document.getElementById('instruction-modal-title').textContent = isEdit ? t('instructions.edit.title') : t('instructions.create.title');
    document.getElementById('instruction-submit-btn').textContent = isEdit ? t('common.save') : t('instructions.btn.create');
    // The revision left the list and the compact cards; the edit form carries
    // it as a compact read-only field (Owner 2026-12-08). Create/copy hide it.
    const revGroup = document.getElementById('instruction-revision-group');
    const revValue = document.getElementById('instruction-revision-value');
    if (revGroup && revValue) {
        revGroup.style.display = isEdit ? '' : 'none';
        revValue.value = isEdit && entry ? String(entry.revision) : '';
    }
    // The minimal-template hint describes a plain create; edit keeps the stored
    // graph and copy carries the source graph, so the hint is create-only.
    const hint = document.getElementById('instruction-create-hint');
    if (hint) hint.style.display = (isEdit || isCopy) ? 'none' : '';
    modal.style.display = 'flex';
}

// Duplicate (ENTITY-DUPLICATE-01 convention): no server endpoint — the copy is
// a client-side prefill of the create modal plus the existing POST. Block IDs
// and edges are copied verbatim (block IDs are Definition-scoped, so no
// remapping is needed or performed); layout is NOT copied (the write contract
// never accepts it); agent_visible defaults to false — a copy never gains
// discovery availability it did not have; revision comes from the server (=1).
function copyInstruction(id) {
    const src = instructionsData.find(function (e) { return e.id === id; });
    if (!src) return;
    openInstructionModal(null, {
        copyFrom: src.id,
        name: (src.name + '-copy').slice(0, 64),
        title: t('entity.copy.name', { name: src.title }),
        description: src.description || '',
        agent_visible: false,
        execution: src.execution
    });
    instructionCopySource = src;
}

// The three Instruction 409s (duplicate machine name, run_in_flight,
// run_limit_reached) all arrive with the generic wire code `conflict`, and
// friendlyError resolves a wire code BEFORE it scans the message patterns — so
// the generic `err.in_use` ("Object is used by other records and cannot be
// deleted.") would mask the actual cause. These surfaces disambiguate by
// message first and only then fall back to the shared mapping; the global
// precedence is untouched.
function instructionErrorText(err) {
    const msg = (err && err.message) || '';
    if (/^instruction name already exists/i.test(msg)) return t('instructions.err.name_exists');
    if (/^run_in_flight/i.test(msg)) return t('instructions.err.run_in_flight');
    if (/^run_limit_reached/i.test(msg)) return t('instructions.err.run_limit');
    return friendlyError(err);
}

async function handleInstructionSubmit(e) {
    e.preventDefault();
    const f = e.target;
    const id = f.querySelector('[name=id]').value;
    const timeoutSeconds = parseInt(f.timeout_seconds.value, 10);
    const maxSteps = parseInt(f.max_steps.value, 10);
    const execution = {
        timeout_seconds: isNaN(timeoutSeconds) ? 30 : timeoutSeconds,
        max_steps: isNaN(maxSteps) ? 128 : maxSteps
    };
    let body;
    if (id || instructionCopySource) {
        // PUT is a FULL semantic replacement and a copy must not lose anything:
        // the stored (or copied-source) graph passes through verbatim; only the
        // metadata this form owns is replaced. The graph is never overwritten
        // with an empty array and bindings are never dropped.
        const src = id
            ? instructionsData.find(function (en) { return en.id === id; })
            : instructionCopySource;
        if (!src) return false;
        body = {
            name: f.name.value,
            title: f.title.value,
            description: f.description.value,
            inputs: src.inputs || [],
            output: src.output || [],
            blocks: src.blocks || [],
            edges: src.edges || [],
            execution: execution,
            agent_visible: f.agent_visible.checked
        };
    } else {
        body = {
            name: f.name.value,
            title: f.title.value,
            description: f.description.value,
            inputs: [],
            output: [{ name: 'result', type: 'json' }],
            blocks: instructionMinimalTemplate(),
            edges: [],
            execution: execution,
            agent_visible: f.agent_visible.checked
        };
    }
    const method = id ? 'PUT' : 'POST';
    const url = id ? '/instructions/' + id : '/instructions';
    try {
        await api(url, { method: method, body: JSON.stringify(body) });
        const wasEdit = !!id;
        instructionCopySource = null;
        closeModal('instruction-modal');
        showToast(t(wasEdit ? 'instructions.updated' : 'instructions.created'), 'success');
        await loadInstructions();
    } catch (err) {
        showToast(instructionErrorText(err), 'error');
    }
    return false;
}

function deleteInstruction(id) {
    const entry = instructionsData.find(function (e) { return e.id === id; });
    const label = entry ? entry.title : id;
    showConfirm(t('instructions.delete.confirm', { name: label }), async function () {
        try {
            await api('/instructions/' + id, { method: 'DELETE' });
            closeConfirm();
            showToast(t('instructions.deleted'), 'success');
            await loadInstructions();
        } catch (err) {
            showToast(friendlyError(err), 'error');
        }
    });
}

async function openInstructionRunModal(id) {
    let def = null;
    try {
        // Fetch the fresh Definition: the run form must reflect the current
        // input contract, not a stale cached list snapshot.
        def = await api('/instructions/' + id);
    } catch (err) {
        showToast(friendlyError(err), 'error');
        return;
    }
    if (!def) return;
    instructionRunContext = { def: def, controls: [] };
    document.getElementById('instruction-run-title').textContent = t('instructions.run.title', { name: def.title });
    document.getElementById('instruction-run-meta').textContent = def.name + ' · ' + t('instructions.run.revision', { n: def.revision });
    renderInstructionRunFields(instructionRunContext);
    const btn = document.getElementById('instruction-run-submit-btn');
    if (btn) btn.disabled = false;
    document.getElementById('instruction-run-modal').style.display = 'flex';
}

function instructionDefaultText(inp) {
    if (inp.default === undefined || inp.default === null) return null;
    if (inp.type === 'json') {
        try { return JSON.stringify(inp.default); } catch { return null; }
    }
    return String(inp.default);
}

// The run-input form is rendered with the DOM API (never innerHTML string
// assembly) so no user-declared value can become markup. The form only shapes
// arguments — every validation decision stays with the backend (a required
// input is never satisfied by merely having a default; absent vs empty vs
// false vs 0 remain distinct on the wire).
function renderInstructionRunFields(ctx) {
    const holder = document.getElementById('instruction-run-fields');
    if (!holder) return;
    holder.innerHTML = '';
    ctx.controls = [];
    const inputs = ctx.def.inputs || [];
    if (inputs.length === 0) {
        const none = document.createElement('p');
        none.className = 'hint-text';
        none.textContent = t('instructions.run.no_inputs');
        holder.appendChild(none);
        return;
    }
    const heading = document.createElement('p');
    heading.className = 'hint-text';
    heading.style.marginBottom = '0.5rem';
    heading.textContent = t('instructions.run.inputs');
    holder.appendChild(heading);

    inputs.forEach(function (inp) {
        const group = document.createElement('div');
        group.className = 'form-group ins-input-group';

        const lab = document.createElement('label');
        lab.textContent = inp.name + ' ';
        const badge = document.createElement('span');
        badge.className = 'ins-req' + (inp.required ? '' : ' ins-opt');
        badge.textContent = inp.required ? t('instructions.run.required') : t('instructions.run.optional');
        lab.appendChild(badge);
        group.appendChild(lab);

        let provide = null;
        if (!inp.required) {
            provide = document.createElement('label');
            provide.className = 'filter-switch ins-provide';
            const sw = document.createElement('span');
            sw.className = 'toggle-switch';
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            const sl = document.createElement('span');
            sl.className = 'toggle-slider';
            sw.appendChild(cb);
            sw.appendChild(sl);
            provide.appendChild(sw);
            provide.appendChild(document.createTextNode(t('instructions.run.provide')));
            group.appendChild(provide);
        }

        const defText = instructionDefaultText(inp);
        let control;
        if (inp.type === 'boolean') {
            control = document.createElement('select');
            [['', t('instructions.run.value_absent')], ['true', 'true'], ['false', 'false']].forEach(function (opt) {
                const o = document.createElement('option');
                o.value = opt[0];
                o.textContent = opt[1];
                control.appendChild(o);
            });
            if (defText === 'true' || defText === 'false') control.value = defText;
        } else if (inp.type === 'json') {
            control = document.createElement('textarea');
            control.rows = 2;
            control.spellcheck = false;
            if (defText !== null) control.value = defText;
        } else {
            control = document.createElement('input');
            control.type = inp.type === 'number' ? 'number' : 'text';
            if (inp.type === 'number') control.step = 'any';
            control.autocomplete = 'off';
            control.spellcheck = false;
            if (defText !== null) control.value = defText;
        }
        if (provide) control.disabled = true;
        group.appendChild(control);

        if (provide) {
            provide.querySelector('input').addEventListener('change', function () {
                control.disabled = !this.checked;
            });
        }
        if (defText !== null) {
            const hint = document.createElement('small');
            hint.className = 'hint-text';
            hint.textContent = t('instructions.run.default', { value: defText });
            group.appendChild(hint);
        }
        if (inp.description) {
            const desc = document.createElement('small');
            desc.className = 'hint-text';
            desc.textContent = inp.description;
            group.appendChild(desc);
        }
        holder.appendChild(group);
        ctx.controls.push({ input: inp, control: control, provide: provide });
    });
}

async function submitInstructionRun(e) {
    e.preventDefault();
    if (!instructionRunContext) return false;
    const btn = document.getElementById('instruction-run-submit-btn');
    if (btn && btn.disabled) return false; // double-click protection
    const def = instructionRunContext.def;
    const args = {};
    let jsonError = null;
    instructionRunContext.controls.forEach(function (c) {
        const inp = c.input;
        const provided = inp.required || !!(c.provide && c.provide.querySelector('input').checked);
        if (!provided) return;
        if (inp.type === 'boolean') {
            const v = c.control.value;
            if (v === 'true') args[inp.name] = true;
            else if (v === 'false') args[inp.name] = false;
            // '' stays absent: the backend decides default vs missing_input.
        } else if (inp.type === 'number') {
            if (c.control.value !== '') args[inp.name] = Number(c.control.value);
        } else if (inp.type === 'json') {
            if (c.control.value !== '') {
                try { args[inp.name] = JSON.parse(c.control.value); } catch { jsonError = inp.name; }
            }
        } else {
            // A provided string is sent even when empty: empty ≠ absent.
            args[inp.name] = c.control.value;
        }
    });
    if (jsonError) {
        showToast(t('instructions.run.json_invalid', { name: jsonError }), 'error');
        return false;
    }
    if (btn) btn.disabled = true;
    try {
        const receipt = await api('/instructions/' + def.id + '/runs', { method: 'POST', body: JSON.stringify({ args: args }) });
        closeModal('instruction-run-modal');
        // accepted ≠ completed: the receipt only admits the run; the terminal
        // record is read from the status endpoint through the result modal.
        showToast(t('instructions.run.accepted'), 'success');
        openInstructionResult(receipt.run_id);
        loadInstructions();
    } catch (err) {
        if (err.status === 409 && /^run_in_flight/.test(err.message || '')) {
            showToast(t('instructions.err.run_in_flight'), 'error');
            closeModal('instruction-run-modal');
            // Show the existing run's actual state instead of a bare conflict.
            try {
                const active = await api('/runs');
                instructionsActiveRuns = active || [];
                const run = instructionsActiveRuns.find(function (r) { return r.instruction_id === def.id; });
                if (run) openInstructionResult(run.run_id);
            } catch { /* the list refresh covers the badge */ }
            renderInstructions();
        } else {
            showToast(instructionErrorText(err), 'error');
        }
    } finally {
        if (btn) btn.disabled = false;
    }
    return false;
}

function fmtRunTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    return isNaN(d.getTime()) ? '—' : d.toLocaleString();
}

function fmtRunDuration(startIso, endIso) {
    if (!startIso || !endIso) return '—';
    const ms = new Date(endIso).getTime() - new Date(startIso).getTime();
    if (isNaN(ms) || ms < 0) return '—';
    return ms < 1000 ? ms + ' ms' : (ms / 1000).toFixed(1) + ' s';
}

function insMetaRow(label, valueHtml) {
    return '<div class="ins-meta-row"><span class="ins-meta-label">' + esc(label) + '</span><span class="ins-meta-value">' + valueHtml + '</span></div>';
}

function openInstructionResult(runId) {
    closeModal('instruction-runs-modal');
    instructionResultRunId = runId;
    instructionResultData = null;
    const body = document.getElementById('instruction-result-body');
    const actions = document.getElementById('instruction-result-actions');
    if (body) body.innerHTML = '<p class="hint-text">' + esc(t('instructions.result.waiting')) + '</p>';
    if (actions) actions.innerHTML = '';
    document.getElementById('instruction-result-modal').style.display = 'flex';
    refreshInstructionResult(runId);
    startInstructionRunPolling(runId);
}

async function refreshInstructionResult(runId) {
    if (instructionResultInFlight) return; // no overlapping status requests
    instructionResultInFlight = true;
    let res;
    try {
        res = await api('/runs/' + runId);
    } catch (err) {
        instructionResultInFlight = false;
        if (instructionResultRunId !== runId) return; // superseded: a settled stale request never stops or rewrites the current run view (MMRR-010)
        if (err.status === 404) {
            // An expired/unknown run ID is terminal for this view: stop and
            // show the bounded message, never a fabricated state.
            stopInstructionRunPolling();
            const body = document.getElementById('instruction-result-body');
            if (body) body.innerHTML = '<p class="hint-text">' + esc(friendlyError(err)) + '</p>';
            const actions = document.getElementById('instruction-result-actions');
            if (actions) actions.innerHTML = '<button type="button" class="btn btn-ghost" onclick="closeInstructionResult()">' + esc(t('instructions.runs.close')) + '</button>';
        }
        return;
    }
    instructionResultInFlight = false;
    if (instructionResultRunId !== runId) return; // superseded by another run
    instructionResultData = res;
    renderInstructionResult(res);
    if (res.state !== 'running') {
        stopInstructionRunPolling();
        loadInstructions(); // keep the list run badge in sync with the terminal state
    }
}

function renderInstructionResult(res) {
    const body = document.getElementById('instruction-result-body');
    const actions = document.getElementById('instruction-result-actions');
    if (!body || !actions) return;
    if (!res) {
        body.innerHTML = '<p class="hint-text">' + esc(t('common.loading')) + '</p>';
        actions.innerHTML = '';
        return;
    }
    const nameLine = esc(res.instruction_name || '') + (res.instruction_id ? ' <span class="hint-text">(' + esc(res.instruction_id) + ')</span>' : '');
    let html = '<div class="ins-result-meta">';
    html += insMetaRow(t('instructions.result.instruction'), nameLine);
    html += insMetaRow(t('instructions.result.revision'), esc(String(res.revision)));
    html += insMetaRow(t('instructions.result.state'), instructionRunStateBadge(res.state));
    html += insMetaRow(t('instructions.result.run_id'), '<span class="ins-run-id">' + esc(res.run_id) + '</span>');
    html += insMetaRow(t('instructions.result.started'), esc(fmtRunTime(res.started_at)));
    // Finished time and duration belong to a TERMINAL record only (accepted ≠
    // completed): a running record must never show a finished row, and a
    // zero-value wire timestamp is not a time either.
    if (res.state !== 'running' && res.finished_at && !/^0001-01-01/.test(res.finished_at)) {
        html += insMetaRow(t('instructions.result.finished'), esc(fmtRunTime(res.finished_at)));
        html += insMetaRow(t('instructions.result.duration'), esc(fmtRunDuration(res.started_at, res.finished_at)));
    }
    html += '</div>';

    if (Array.isArray(res.steps) && res.steps.length > 0) {
        html += '<h3 class="ins-section-h">' + esc(t('instructions.result.steps')) + '</h3><div class="ins-steps">' +
            res.steps.map(function (s) {
                return '<div class="ins-step">' +
                    '<span class="ins-step-id">' + esc(s.block_id) + '</span>' +
                    '<span class="ins-step-type">' + esc(s.type) + '</span>' +
                    instructionStepBadge(s.state) +
                    (s.error ? '<span class="ins-step-error">' + esc(s.error) + '</span>' : '') +
                    '</div>';
            }).join('') + '</div>';
    }

    html += '<h3 class="ins-section-h">' + esc(t('instructions.result.result')) + '</h3>';
    const hasResult = res.result !== undefined && res.result !== null;
    if (hasResult) {
        html += '<pre class="ins-json">' + esc(JSON.stringify(res.result, null, 2)) + '</pre>';
    } else if (res.state === 'running') {
        html += '<p class="hint-text">' + esc(t('instructions.result.polling')) + '</p>';
    } else {
        // null/absent result is not an error by itself: the backend state decides.
        html += '<p class="hint-text">' + esc(t('instructions.result.none')) + '</p>';
    }
    if (res.error) {
        html += '<h3 class="ins-section-h">' + esc(t('instructions.result.error')) + '</h3><pre class="ins-json ins-error">' + esc(res.error) + '</pre>';
    }
    body.innerHTML = html;

    let act = '';
    if (res.state === 'running') {
        act += '<button type="button" class="btn btn-ghost btn-sm" onclick="cancelInstructionRun()">' + esc(t('instructions.result.cancel')) + '</button>';
    }
    if (hasResult) {
        act += '<button type="button" class="btn btn-ghost btn-sm" onclick="copyInstructionResult()">' + esc(t('instructions.result.copy')) + '</button>';
    }
    act += '<button type="button" class="btn btn-ghost btn-sm" onclick="closeInstructionResult()">' + esc(t('instructions.runs.close')) + '</button>';
    actions.innerHTML = act;
}

function closeInstructionResult() {
    stopInstructionRunPolling();
    instructionResultRunId = null;
    instructionResultData = null;
    closeModal('instruction-result-modal');
}

async function cancelInstructionRun() {
    if (!instructionResultRunId) return;
    const runId = instructionResultRunId;
    try {
        await api('/runs/' + runId + '/cancel', { method: 'POST' });
        // Sending the request is NOT proof of terminal cancellation (an already
        // dispatched delegated operation is never recalled): the shown state
        // comes from the status record.
        showToast(t('instructions.result.cancel_sent'), 'success');
        await refreshInstructionResult(runId);
    } catch (err) {
        showToast(friendlyError(err), 'error');
    }
}

async function copyInstructionResult() {
    const res = instructionResultData;
    if (!res || res.result === undefined || res.result === null) return;
    const text = JSON.stringify(res.result, null, 2);
    try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(text);
        } else {
            const ta = document.createElement('textarea');
            ta.value = text;
            document.body.appendChild(ta);
            ta.select();
            document.execCommand('copy');
            document.body.removeChild(ta);
        }
        showToast(t('instructions.result.copied'), 'success');
    } catch {
        showToast(t('instructions.result.copy_failed'), 'error');
    }
}

function openRunsModal() {
    document.getElementById('instruction-runs-modal').style.display = 'flex';
    loadRunsModal();
}

async function loadRunsModal() {
    if (instructionRunsModalInFlight) return;
    instructionRunsModalInFlight = true;
    let active, recent;
    try {
        const res = await Promise.all([api('/runs'), api('/runs/recent')]);
        active = res[0] || [];
        recent = res[1] || [];
    } catch (err) {
        instructionRunsModalInFlight = false;
        showToast(friendlyError(err), 'error');
        return;
    }
    instructionRunsModalInFlight = false;
    instructionRunsActive = active;
    instructionRunsRecent = recent;
    renderInstructionRuns();
}

function renderInstructionRuns() {
    const body = document.getElementById('instruction-runs-body');
    if (!body) return;
    const section = function (title, runs) {
        let html = '<h3 class="ins-section-h">' + esc(t(title)) + '</h3>';
        if (!runs.length) {
            html += '<p class="hint-text">' + esc(t('instructions.runs.empty')) + '</p>';
            return html;
        }
        html += '<div class="ins-runs">' + runs.map(function (r) {
            return '<button type="button" class="ins-run-row" data-action="openInstructionResult" data-id="' + escAttr(r.run_id) + '">' +
                '<span class="ins-run-name" title="' + safeId(r.instruction_name || r.instruction_id) + '">' + esc(r.instruction_name || r.instruction_id) + '</span>' +
                '<span class="ins-run-rev">r' + esc(String(r.revision)) + '</span>' +
                instructionRunStateBadge(r.state) +
                '<span class="ins-run-time">' + esc(fmtRunTime(r.started_at)) + '</span>' +
                '</button>';
        }).join('') + '</div>';
        return html;
    };
    body.innerHTML = section('instructions.runs.active', instructionRunsActive) +
        section('instructions.runs.recent', instructionRunsRecent);
}

// Run-status polling: one bounded interval, one in-flight guard, stopped at the
// terminal state, on modal close, and on navigation away (navigate()). There is
// no per-card polling and no polling storm — a hidden view creates no load.
function startInstructionRunPolling(runId) {
    stopInstructionRunPolling();
    instructionRunPollId = runId;
    instructionRunPollTimer = setInterval(function () {
        if (currentView !== 'instructions') { stopInstructionRunPolling(); return; }
        const modal = document.getElementById('instruction-result-modal');
        if (!modal || modal.style.display !== 'flex') { stopInstructionRunPolling(); return; }
        refreshInstructionResult(instructionRunPollId);
    }, 1500);
}

function stopInstructionRunPolling() {
    if (instructionRunPollTimer) { clearInterval(instructionRunPollTimer); instructionRunPollTimer = null; }
    instructionRunPollId = null;
}

// Escape closes the topmost open instruction modal (run > result > runs >
// create/edit). The confirm modal is NOT touched here — its own Escape
// contract is untouched; while a confirm is open the list is behind it and no
// instruction modal is flex, so this handler stays idle.
document.addEventListener('keydown', function (ev) {
    if (ev.key !== 'Escape') return;
    const stack = [
        ['instruction-run-modal', function () { closeModal('instruction-run-modal'); }],
        ['instruction-result-modal', closeInstructionResult],
        ['instruction-runs-modal', function () { closeModal('instruction-runs-modal'); }],
        ['instruction-modal', function () { closeModal('instruction-modal'); }]
    ];
    for (let i = 0; i < stack.length; i++) {
        const el = document.getElementById(stack[i][0]);
        if (el && el.style.display === 'flex') { stack[i][1](); return; }
    }
});

// ─── Expose to global scope for inline onclick handlers ────────────────────

window.handleLogin = handleLogin;
window.handleLogout = handleLogout;
window.navigate = navigate;
window.openWizard = openWizard;
window.closeWizard = closeWizard;
window.copyModel = copyModel;
window.wizPrev = wizPrev;
window.wizGoto = wizGoto;
window.viewInstanceLogs = viewInstanceLogs;
window.startModel = startModel;
window.stopModel = stopModel;
window.restartModel = restartModel;
window.deleteModel = deleteModel;
window.stopInstance = stopInstance;
window.restartInstance = restartInstance;
window.dismissInstance = dismissInstance;
window.killInstance = killInstance;
window.startComponent = startComponent;
window.stopComponent = stopComponent;
window.restartComponent = restartComponent;
window.showCreateRuntimeModal = showCreateRuntimeModal;
window.handleCreateRuntime = handleCreateRuntime;
window.editRuntime = editRuntime;
window.copyRuntime = copyRuntime;
window.handleEditRuntime = handleEditRuntime;
window.deleteRuntime = deleteRuntime;
window.toggleAutostart = toggleAutostart;
window.switchLogInstance = switchLogInstance;
window.applyLogSearch = applyLogSearch;
window.toggleLogPause = toggleLogPause;
window.clearLogView = clearLogView;
window.closeModal = closeModal;
window.closeConfirm = closeConfirm;
window.reloadAllData = reloadAllData;
window.loadResources = loadResources;
window.loadCommands = loadCommands;
window.renderCommands = renderCommands;
window.openCommandModal = openCommandModal;
window.copyCommand = copyCommand;
window.handleCommandSubmit = handleCommandSubmit;
window.onCommandTargetTypeChange = onCommandTargetTypeChange;
window.onCommandTargetChange = onCommandTargetChange;
window.deleteCommand = deleteCommand;
window.runCommand = runCommand;
window.showToast = showToast;
window.addWizEnvRow = addWizEnvRow;
window.addEnvRow = addEnvRow;
window.onWizRtModeChange = onWizRtModeChange;
window.renderRtDropdown = renderRtDropdown;
window.rtDropdownKeydown = rtDropdownKeydown;
window.selectRtItem = selectRtItem;
window.setTheme = setTheme;
window.setLanguage = setLanguage;
window.toggleTheme = toggleTheme;
window.toggleLanguage = toggleLanguage;
// I-5B UX-04: the visual editor renders its own copy of the two shared controls
// and needs this ONE pass to give them their icon / RU-ENG code / tooltip.
window.renderThemeToggle = renderThemeToggle;
window.renderLangToggle = renderLangToggle;
window.friendlyError = friendlyError;
window.translateServerMessage = translateServerMessage;
window.t = t;
window.ICONS = ICONS;
window.parseArgs = parseArgs;
window.renderModels = renderModels;
window.renderHistory = renderHistory;
window.closeRTDelete = closeRTDelete;
window.openRTReplace = openRTReplace;
window.closeRTReplace = closeRTReplace;
window.confirmRTReplace = confirmRTReplace;
window.openRTCascade = openRTCascade;
window.closeRTCascade = closeRTCascade;
window.confirmRTCascade = confirmRTCascade;
window.openCleanup = openCleanup;
window.closeCleanup = closeCleanup;
window.confirmCleanup = confirmCleanup;
window.openResTreeModal = openResTreeModal;
window.closeResTreeModal = closeResTreeModal;
window.toggleDrawer = toggleDrawer;
window.closeDrawer = closeDrawer;
window.toggleNavCollapse = toggleNavCollapse;
window.refreshActiveTooltip = refreshActiveTooltip;
window.toggleHint = toggleHint;
window.openSettingsEdit = openSettingsEdit;
window.closeSettingsEdit = closeSettingsEdit;
window.saveSettingsEdit = saveSettingsEdit;
window.onSettingsAuthToggle = onSettingsAuthToggle;
window.renderPipelines = renderPipelines;
window.startPipeline = startPipeline;
window.stopPipeline = stopPipeline;
window.restartPipeline = restartPipeline;
window.deletePipeline = deletePipeline;
window.togglePipelineActive = togglePipelineActive;
window.openCreatePipelineModal = openCreatePipelineModal;
window.editPipeline = editPipeline;
window.copyPipeline = copyPipeline;
window.handlePipelineSubmit = handlePipelineSubmit;
window.renderPlBuilder = renderPlBuilder;
window.plAddEntry = plAddEntry;
window.plRemoveEntry = plRemoveEntry;
window.plMoveEntry = plMoveEntry;
window.plSetModel = plSetModel;
window.plSetArgsMode = plSetArgsMode;
window.plEntryArgsText = plEntryArgsText;
window.plDragStart = plDragStart;
window.plDragEnd = plDragEnd;
window.plDragOver = plDragOver;
window.plDragLeave = plDragLeave;
window.plDrop = plDrop;
window.portableSelectScope = portableSelectScope;
window.portableExport = portableExport;
window.portableOnFileChange = portableOnFileChange;
window.portableChooseFile = portableChooseFile;
window.portableValidate = portableValidate;
window.portableImport = portableImport;
window.loadInstructions = loadInstructions;
window.renderInstructions = renderInstructions;
window.openInstructionModal = openInstructionModal;
window.copyInstruction = copyInstruction;
window.handleInstructionSubmit = handleInstructionSubmit;
window.deleteInstruction = deleteInstruction;
window.openInstructionRunModal = openInstructionRunModal;
window.submitInstructionRun = submitInstructionRun;
window.openInstructionResult = openInstructionResult;
window.closeInstructionResult = closeInstructionResult;
window.cancelInstructionRun = cancelInstructionRun;
window.copyInstructionResult = copyInstructionResult;
window.openRunsModal = openRunsModal;
window.loadRunsModal = loadRunsModal;
window.i18nMissing = i18nMissing;

// ─── Boot ───────────────────────────────────────────────────────────────────

init();
})();
