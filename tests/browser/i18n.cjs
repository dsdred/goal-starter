'use strict';
const path = require('path');
const H = require('./harness.cjs');

const PORT = 19475;
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'secret123';

module.exports = { BASE };

async function main() {
  const ws = H.makeWorkspace('i18n');
  const goalBin = H.buildGoal(ws);

  H.writeConfig(ws, {
    webPort: PORT,
    authEnabled: true,
    adminUser: ADMIN_USER,
    adminPassword: ADMIN_PASS,
  });

  const server = H.startServer(goalBin, ws);
  const started = await H.waitForHealth(BASE);
  if (!started) {
    console.error('Server failed to start. Output:', server.output);
    await server.stop();
    process.exit(1);
  }
  console.log('Server started (auth ON).\n');

  const browser = await H.launchBrowser();
  const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const page = await ctx.newPage();
  const suite = H.newSuite('I18N (RU/EN nav label + localized server errors)');
  suite.watchPage(page);

  const loginErrorText = async () => {
    const el = page.locator('#login-error');
    return { visible: await el.isVisible(), text: (await el.textContent() || '').trim() };
  };
  // Wait for a specific login error to be rendered (a fixed ms sleep flaps under
  // runner/CPU contention when the login round-trip is slower than the sleep;
  // matching the exact text also avoids catching a stale previous error).
  const waitForLoginError = (expected) =>
    page.waitForFunction((exp) => {
      const e = document.querySelector('#login-error');
      return !!e && (e.textContent || '').trim() === exp;
    }, expected, { timeout: 6000 }).catch(() => {});
  // Wait for the app shell to become visible after a successful login.
  const waitForShell = () =>
    page.waitForFunction(() => {
      const s = document.querySelector('#app-shell');
      return !!s && getComputedStyle(s).display !== 'none';
    }, { timeout: 6000 }).catch(() => {});
  const navText = async view =>
    (await page.locator(`.nav-item[data-view="${view}"] span[data-i18n]`).first().textContent() || '').trim();

  let ok = false;
  try {
    // ═══ SECTION 1: RU nav labels (default language) ═══
    await page.goto(BASE, { waitUntil: 'networkidle' });
    await page.waitForTimeout(1000);

    const navRt = await navText('adv-runtimes');
    const navIns = await navText('adv-instances');
    suite.log('1.1 RU nav: runtimes item is "Рантаймы"', navRt === 'Рантаймы', `text=${JSON.stringify(navRt)}`);
    suite.log('1.2 RU nav: instances item is "Экземпляры" (control)', navIns === 'Экземпляры', `text=${JSON.stringify(navIns)}`);
    const rawNav = await page.evaluate(() =>
      [...document.querySelectorAll('.nav-item span[data-i18n]')].map(e => e.textContent.trim()));
    suite.log('1.3 RU nav: no item shows raw "Runtime"', !rawNav.includes('Runtime'), `navs=${JSON.stringify(rawNav)}`);
    const navGroups = await page.evaluate(() => {
      const groups = document.querySelectorAll('.sidebar-nav');
      return [...groups].map(g => [...g.querySelectorAll('.nav-item')].map(b => b.dataset.view));
    });
    const expectedMain = ['models', 'adv-runtimes', 'pipelines', 'commands', 'instructions'];
    const expectedAdv = ['logs', 'history', 'adv-instances', 'resources', 'adv-settings'];
    suite.log('1.4 RU nav: main group order is models→runtimes→pipelines→commands→instructions (ADR 028 I-5 + ADR 029 I-4)',
      JSON.stringify(navGroups[0]) === JSON.stringify(expectedMain), `got=${JSON.stringify(navGroups[0])}`);
    suite.log('1.4b RU nav: instructions item is "Инструкции" (ADR 029 I-4)',
      (await navText('instructions')) === 'Инструкции', `text=${JSON.stringify(await navText('instructions'))}`);
    suite.log('1.5 RU nav: additional group order is logs→history→instances→resources→settings',
      JSON.stringify(navGroups[1]) === JSON.stringify(expectedAdv), `got=${JSON.stringify(navGroups[1])}`);
    const advLabel = (await page.locator('.sidebar-label[data-i18n="nav.advanced"]').textContent() || '').trim();
    suite.log('1.6 RU nav: group label is "ДОПОЛНИТЕЛЬНО"', advLabel === 'ДОПОЛНИТЕЛЬНО', `text=${JSON.stringify(advLabel)}`);
    await H.screenshot(page, ws, '01-rw-nav-ru');

    // ═══ SECTION 2: RU login failure is localized, not the raw server string ═══
    await page.fill('#username', ADMIN_USER);
    await page.fill('#password', 'wrong-password');
    await page.click('#login-form button[type="submit"]');
    await waitForLoginError('Неверный пользователь или пароль.');
    let le = await loginErrorText();
    suite.log('2.1 RU login failure: localized message shown', le.visible && le.text === 'Неверный пользователь или пароль.', `text=${JSON.stringify(le)}`);
    suite.log('2.2 RU login failure: raw "invalid credentials" not shown', !/invalid credentials/i.test(le.text), `text=${JSON.stringify(le)}`);
    await H.screenshot(page, ws, '02-login-fail-ru');

    // ═══ SECTION 3: RU login network failure is localized ═══
    await page.route('**/api/v1/auth/login', route => route.abort());
    await page.fill('#password', 'whatever');
    await page.click('#login-form button[type="submit"]');
    await waitForLoginError('Не удалось подключиться к серверу. Проверьте соединение и повторите попытку.');
    le = await loginErrorText();
    await page.unroute('**/api/v1/auth/login');
    suite.log('3.1 RU login network failure: localized message shown', le.visible && le.text === 'Не удалось подключиться к серверу. Проверьте соединение и повторите попытку.', `text=${JSON.stringify(le)}`);
    await H.screenshot(page, ws, '03-login-net-fail-ru');

    // ═══ SECTION 4: EN mode — nav + login failure + successful login ═══
    await page.evaluate(() => window.setLanguage('en'));
    await page.waitForTimeout(500);
    const loginTitle = (await page.locator('#login-modal h2').textContent() || '').trim();
    suite.log('4.1 EN login modal title is "Sign In" (dictionary loaded)', loginTitle === 'Sign In', `title=${JSON.stringify(loginTitle)}`);

    await page.fill('#username', ADMIN_USER);
    await page.fill('#password', 'wrong-password');
    await page.click('#login-form button[type="submit"]');
    await waitForLoginError('Invalid username or password.');
    le = await loginErrorText();
    suite.log('4.2 EN login failure: localized message shown', le.visible && le.text === 'Invalid username or password.', `text=${JSON.stringify(le)}`);
    await H.screenshot(page, ws, '04-login-fail-en');

    await page.fill('#username', ADMIN_USER);
    await page.fill('#password', ADMIN_PASS);
    await page.click('#login-form button[type="submit"]');
    await waitForShell();
    const shellVisible = await page.locator('#app-shell').evaluate(el => getComputedStyle(el).display !== 'none');
    suite.log('4.3 EN correct credentials: login succeeds (app shell visible)', shellVisible);
    suite.log('4.4 EN nav: runtimes item is "Runtimes"', (await navText('adv-runtimes')) === 'Runtimes', `text=${JSON.stringify(await navText('adv-runtimes'))}`);
    suite.log('4.5 EN nav: instances item is "Instances"', (await navText('adv-instances')) === 'Instances', `text=${JSON.stringify(await navText('adv-instances'))}`);
    suite.log('4.5b EN nav: instructions item is "Instructions" (ADR 029 I-4)', (await navText('instructions')) === 'Instructions', `text=${JSON.stringify(await navText('instructions'))}`);
    const enAdvLabel = (await page.locator('.sidebar-label[data-i18n="nav.advanced"]').textContent() || '').trim();
    suite.log('4.6 EN nav: group label is "ADVANCED"', enAdvLabel === 'ADVANCED', `text=${JSON.stringify(enAdvLabel)}`);
    await H.screenshot(page, ws, '05-logged-in-en');

    // ═══ SECTION 5: server-message mapping (RU) ═══
    await page.evaluate(() => window.setLanguage('ru'));
    await page.waitForTimeout(500);
    const tr = msg => page.evaluate(m => window.translateServerMessage(m), msg);
    const fe = (msg, code) => page.evaluate(a => {
      const e = new Error(a.msg);
      e.code = a.code || '';
      return window.friendlyError(e);
    }, { msg, code });

    suite.log('5.1 RU map: invalid credentials', (await tr('invalid credentials')) === 'Неверный пользователь или пароль.');
    suite.log('5.2 RU map: rate limited', (await tr('too many login attempts, please try again later')) === 'Слишком много попыток. Повторите позже.');
    suite.log('5.3 RU map: invalid CSRF token', (await tr('invalid CSRF token')) === 'Сессия недействительна или истекла. Войдите снова.');
    suite.log('5.4 RU map: unauthorized', (await tr('unauthorized')) === 'Требуется аутентификация. Войдите в систему.');
    suite.log('5.5 RU map: password too long', (await tr('password must not exceed 72 bytes')) === 'Пароль не должен превышать 72 байта.');
    suite.log('5.6 RU map: no running instance', (await tr('no running instance for this runtime')) === 'Нет запущенных экземпляров для этого рантайма.');
    suite.log('5.7 RU map: in use', (await tr('runtime is in use: m-1')) === 'Объект используется другими записями и не может быть удалён.');
    suite.log('5.8 RU wrapper: unmatched server string stays in a localized frame',
      (await tr('totally unknown failure xyz')) === 'Ошибка сервера: «totally unknown failure xyz»',
      `got=${JSON.stringify(await tr('totally unknown failure xyz'))}`);
    suite.log('5.9 code-first: rate_limited code wins over the message',
      (await fe('whatever message', 'rate_limited')) === 'Слишком много попыток. Повторите позже.');
    suite.log('5.10 code-first: invalid_runtime code maps to localized not-found',
      (await fe('runtime not found: rt-x', 'invalid_runtime')) === 'Рантайм не найден. Возможно, он был удалён.');
    await H.screenshot(page, ws, '06-mapping-ru');

    // ═══ SECTION 6: server-message mapping (EN) ═══
    await page.evaluate(() => window.setLanguage('en'));
    await page.waitForTimeout(500);
    suite.log('6.1 EN map: invalid credentials', (await tr('invalid credentials')) === 'Invalid username or password.');
    suite.log('6.2 EN wrapper: unmatched server string stays in a localized frame',
      (await tr('totally unknown failure xyz')) === 'Server error: totally unknown failure xyz',
      `got=${JSON.stringify(await tr('totally unknown failure xyz'))}`);

    // ═══ SECTION 7: raw-key detector (i18nMissing + DOM scan) ═══
    const I18N_KEY_RE = /\b(?:app|auth|blocked|common|confirm|conn|err|history|instances|logs|models|nav|pipelines|portable|runtimes|settings|sidebar|wizard)\.[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*)+/g;
    const domRawKeys = () => page.evaluate((reSrc) => {
      const re = new RegExp(reSrc, 'g');
      const text = document.body ? document.body.innerText : '';
      const found = new Set();
      let m;
      while ((m = re.exec(text)) !== null) found.add(m[0]);
      return [...found];
    }, I18N_KEY_RE.source);

    const missingKeys = () => page.evaluate(() => Object.keys(window.i18nMissing || {}));

    // After the EN switch in Section 6, no keys should be missing.
    const missingEn = await missingKeys();
    suite.log('7.1 i18nMissing empty after EN switch (no raw keys from t())', missingEn.length === 0, `missing=${JSON.stringify(missingEn.slice(0, 5))}`);
    const rawEn = await domRawKeys();
    suite.log('7.2 No raw i18n key patterns in visible DOM (EN)', rawEn.length === 0, `raw=${JSON.stringify(rawEn.slice(0, 5))}`);

    // ═══ SECTION 8: repeated RU→EN→RU→EN→RU round-trip ═══
    for (let round = 0; round < 2; round++) {
      const tag = `R${round + 1}`;
      await page.evaluate(() => window.setLanguage('ru'));
      await page.waitForTimeout(400);
      const mRu = await missingKeys();
      const rRu = await domRawKeys();
      suite.log(`${tag}.1 RU: i18nMissing empty`, mRu.length === 0, `missing=${JSON.stringify(mRu.slice(0, 5))}`);
      suite.log(`${tag}.2 RU: no raw keys in DOM`, rRu.length === 0, `raw=${JSON.stringify(rRu.slice(0, 5))}`);
      const navRuCheck = await navText('adv-runtimes');
      suite.log(`${tag}.3 RU: nav localized`, navRuCheck.length > 0 && navRuCheck !== 'Runtimes', `text=${JSON.stringify(navRuCheck)}`);

      await page.evaluate(() => window.setLanguage('en'));
      await page.waitForTimeout(400);
      const mEn2 = await missingKeys();
      const rEn2 = await domRawKeys();
      suite.log(`${tag}.4 EN: i18nMissing empty`, mEn2.length === 0, `missing=${JSON.stringify(mEn2.slice(0, 5))}`);
      suite.log(`${tag}.5 EN: no raw keys in DOM`, rEn2.length === 0, `raw=${JSON.stringify(rEn2.slice(0, 5))}`);
      const navEnCheck = await navText('adv-runtimes');
      suite.log(`${tag}.6 EN: nav localized`, navEnCheck === 'Runtimes', `text=${JSON.stringify(navEnCheck)}`);
    }

    // ═══ SECTION 9: dynamic DOM relocalization ═══
    // Navigate to a view with JS-rendered content, switch language, verify
    // the dynamic content follows the new locale.
    await page.evaluate(() => window.navigate('models'));
    await page.waitForTimeout(400);
    await page.evaluate(() => window.setLanguage('ru'));
    await page.waitForTimeout(400);
    const modelsTitleRu = (await page.locator('#view-models h1').textContent() || '').trim();
    const modelsTitleRuKey = await page.evaluate(() => t('models.title'));
    suite.log('9.1 RU: models page title relocalizes after switch', modelsTitleRu === modelsTitleRuKey, `text=${JSON.stringify(modelsTitleRu)} expected=${JSON.stringify(modelsTitleRuKey)}`);
    const mRu2 = await missingKeys();
    suite.log('9.2 RU: i18nMissing empty after navigating + switching', mRu2.length === 0, `missing=${JSON.stringify(mRu2.slice(0, 5))}`);
    await page.evaluate(() => window.setLanguage('en'));
    await page.waitForTimeout(400);
    const modelsTitleEn = (await page.locator('#view-models h1').textContent() || '').trim();
    const modelsTitleEnKey = await page.evaluate(() => t('models.title'));
    suite.log('9.3 EN: models page title relocalizes back', modelsTitleEn === modelsTitleEnKey, `text=${JSON.stringify(modelsTitleEn)} expected=${JSON.stringify(modelsTitleEnKey)}`);

    // ═══ SECTION 10: Settings #set-auth re-localizes immediately on a language switch (I18N-SETTINGS-01) ═══
    // #set-auth is a JS-rendered t() value (not a static [data-i18n] label and not
    // part of renderAll), so a language switch while on the Settings page must
    // re-localize it in place — no navigation, no page reload — for BOTH auth states.
    const setAuthText = () => page.locator('#set-auth').evaluate(el => (el.textContent || '').trim());
    const openSettings = async () => {
      await page.evaluate(() => window.navigate('adv-settings'));
      await page.waitForFunction(() => {
        const e = document.querySelector('#set-auth');
        return e && (e.textContent || '').trim() !== '-';
      }, { timeout: 6000 }).catch(() => {});
      await page.waitForTimeout(300);
    };
    // In-page fetch carries the session cookie (the Node-side H.api does not, so it
    // 401s on the auth-ON server); reads the live server-side auth_enabled value.
    const metricsAuthEnabled = (pg) => pg.evaluate(async () => {
      try { const r = await fetch('/api/v1/metrics'); const d = await r.json(); return d.auth_enabled; }
      catch { return undefined; }
    });

    // --- 10a: Authentication ENABLED (this suite's auth-ON server) ---
    // Section 9 left the app in EN; pin RU so the initial-value assertion is
    // state-independent, then (re)enter Settings so loadSettings renders in RU.
    await page.evaluate(() => window.setLanguage('ru'));
    await page.waitForTimeout(400);
    await openSettings();
    suite.log('10.1 enabled/RU initial: #set-auth is "Включена"', (await setAuthText()) === 'Включена', `text=${JSON.stringify(await setAuthText())}`);
    await page.evaluate(() => window.setLanguage('en'));
    await page.waitForTimeout(500);
    suite.log('10.2 enabled RU→EN (no nav): #set-auth is "Enabled"', (await setAuthText()) === 'Enabled', `text=${JSON.stringify(await setAuthText())}`);
    await page.evaluate(() => window.setLanguage('ru'));
    await page.waitForTimeout(500);
    suite.log('10.3 enabled EN→RU (no nav): #set-auth is "Включена"', (await setAuthText()) === 'Включена', `text=${JSON.stringify(await setAuthText())}`);
    await page.evaluate(() => window.setLanguage('en'));
    await page.waitForTimeout(300);
    await page.evaluate(() => window.setLanguage('ru'));
    await page.waitForTimeout(300);
    await page.evaluate(() => window.setLanguage('en'));
    await page.waitForTimeout(500);
    suite.log('10.4 enabled: repeated RU/EN switches converge to "Enabled"', (await setAuthText()) === 'Enabled', `text=${JSON.stringify(await setAuthText())}`);
    suite.log('10.5 enabled: auth state unchanged (server still auth_enabled=true, value not flipped to disabled)',
      (await metricsAuthEnabled(page)) === true && (await setAuthText()) === 'Enabled',
      `auth_enabled=${JSON.stringify(await metricsAuthEnabled(page))} text=${JSON.stringify(await setAuthText())}`);

    // ═══ SECTION 11: section headers match their nav items (Owner 2026-12-08) ═══
    // The Runtimes defect: RU menu «Рантаймы» vs header "Runtime". Every
    // section header must equal its nav label in both languages; switching
    // happens without a reload and the choice must survive F5.
    const headerPairs = [
      ['models', 'models'], ['adv-runtimes', 'adv-runtimes'], ['pipelines', 'pipelines'],
      ['commands', 'commands'], ['instructions', 'instructions'], ['logs', 'logs'],
      ['history', 'history'], ['adv-instances', 'adv-instances'], ['resources', 'resources'],
      ['adv-settings', 'adv-settings'],
    ];
    const headerScan = () => page.evaluate((pairs) => {
      const out = {};
      for (const [nav, view] of pairs) {
        const navEl = document.querySelector(`.nav-item[data-view="${nav}"] span`);
        const h1 = document.querySelector(`#view-${view} h1`);
        out[nav] = { nav: navEl ? navEl.textContent.trim() : null, header: h1 ? h1.textContent.trim() : null };
      }
      return out;
    }, headerPairs);
    await page.evaluate(() => window.setLanguage('ru'));
    await page.waitForTimeout(400);
    const ruHeaders = await headerScan();
    suite.log('11.1 RU: every section header equals its nav label (models…settings)',
      headerPairs.every(([nav]) => ruHeaders[nav] && ruHeaders[nav].nav !== null && ruHeaders[nav].header === ruHeaders[nav].nav),
      JSON.stringify(ruHeaders));
    suite.log('11.2 RU runtimes: menu «Рантаймы» and section header «Рантаймы» agree',
      ruHeaders['adv-runtimes'] && ruHeaders['adv-runtimes'].header === 'Рантаймы',
      JSON.stringify(ruHeaders['adv-runtimes']));
    await page.evaluate(() => window.setLanguage('en'));
    await page.waitForTimeout(400);
    const enHeaders = await headerScan();
    suite.log('11.3 EN: every section header equals its nav label; runtimes header is "Runtimes"',
      headerPairs.every(([nav]) => enHeaders[nav] && enHeaders[nav].nav !== null && enHeaders[nav].header === enHeaders[nav].nav) &&
      enHeaders['adv-runtimes'] && enHeaders['adv-runtimes'].header === 'Runtimes',
      JSON.stringify(enHeaders));
    await page.evaluate(() => window.setLanguage('ru'));
    await page.waitForTimeout(300);
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForTimeout(600);
    const afterF5 = await page.evaluate(() => ({
      // FIX-19-R2: the language control is now a toggle button (no select to
      // read), so the stored preference is the observable.
      lang: localStorage.getItem('goal_lang'),
      runtimesHeader: (document.querySelector('#view-adv-runtimes h1') || {}).textContent.trim(),
    }));
    suite.log('11.4 language choice survives F5 (RU after reload)',
      afterF5.lang === 'ru' && afterF5.runtimesHeader === 'Рантаймы', JSON.stringify(afterF5));

    // --- 11b: UI-SERVICES-01 terminology pins (Owner 2026-12-08) ---
    // The renamed managed-entity section: nav item AND section header are
    // «Сервисы» / "Services", and no stale «Мои модели» / "My Models" string
    // survives in the served dictionaries or the DOM.
    suite.log('11.5 RU: models nav item and section header are «Сервисы» (UI-SERVICES-01)',
      ruHeaders['models'] && ruHeaders['models'].nav === 'Сервисы' && ruHeaders['models'].header === 'Сервисы',
      JSON.stringify(ruHeaders['models']));
    suite.log('11.6 EN: models nav item and section header are "Services" (UI-SERVICES-01)',
      enHeaders['models'] && enHeaders['models'].nav === 'Services' && enHeaders['models'].header === 'Services',
      JSON.stringify(enHeaders['models']));
    const dictStale = await page.evaluate(async () => {
      const hits = [];
      for (const lang of ['ru', 'en']) {
        const r = await fetch('/static/i18n/' + lang + '.json');
        const d = await r.json();
        for (const [k, v] of Object.entries(d)) if (/Мои модели|My Models/.test(v)) hits.push(lang + ':' + k);
      }
      return hits;
    });
    suite.log('11.7 no served dictionary value carries the stale «Мои модели» / "My Models" label',
      dictStale.length === 0, JSON.stringify(dictStale));
    const domStaleRu = await page.evaluate(() => (document.body.textContent || '').match(/Мои модели|My Models/g) || []);
    await page.evaluate(() => window.setLanguage('en'));
    await page.waitForTimeout(400);
    const domStaleEn = await page.evaluate(() => (document.body.textContent || '').match(/Мои модели|My Models/g) || []);
    await page.evaluate(() => window.setLanguage('ru'));
    await page.waitForTimeout(300);
    suite.log('11.8 no stale «Мои модели» / "My Models" text in the DOM (RU and EN states)',
      domStaleRu.length === 0 && domStaleEn.length === 0, JSON.stringify({ domStaleRu, domStaleEn }));

    // --- 11c: Owner acceptance finding 2026-12-08 — runtime filter dropdown localization ---
    // The Services-page runtime filter's first option must read «Выбрать рантайм» /
    // "Select runtime" (never the Latin "Runtime" in RU), across a live language switch.
    await page.evaluate(() => window.navigate('models'));
    await page.waitForTimeout(400);
    const rtOptRu = ((await page.locator('#mf-runtime option').first().textContent()) || '').trim();
    suite.log('11.9 RU: services runtime filter first option is «Выбрать рантайм»', rtOptRu === 'Выбрать рантайм', `text=${JSON.stringify(rtOptRu)}`);
    await page.evaluate(() => window.setLanguage('en'));
    await page.waitForTimeout(400);
    const rtOptEn = ((await page.locator('#mf-runtime option').first().textContent()) || '').trim();
    suite.log('11.10 EN: services runtime filter first option is "Select runtime"', rtOptEn === 'Select runtime', `text=${JSON.stringify(rtOptEn)}`);
    await page.evaluate(() => window.setLanguage('ru'));
    await page.waitForTimeout(300);

    // --- 12: Owner acceptance corrections 2026-12-08 — wizard runtime step localization ---
    // Pins against the ACTUAL DOM (not dictionary strings): the three step names
    // in both languages; step 2 has no visible duplicate heading and the mode
    // group carries the accessible name; the search placeholder and the no-
    // runtimes empty state; the new-runtime name field and the auto-create hint.
    await page.evaluate(() => window.navigate('models'));
    await page.waitForTimeout(400);
    await page.evaluate(() => window.openWizard());
    await page.waitForTimeout(400);
    const stepNames = () => page.evaluate(() => [1, 2, 3].map((n) => {
      const el = document.querySelector(`#wizard-steps .wizard-step[data-step="${n}"] span[data-i18n]`);
      return el ? (el.textContent || '').trim() : null;
    }));
    const ruSteps = await stepNames();
    suite.log('12.1 RU: wizard steps are «Название» → «Рантайм» → «Запуск»',
      JSON.stringify(ruSteps) === JSON.stringify(['Название', 'Рантайм', 'Запуск']), JSON.stringify(ruSteps));
    await page.click('#wizard-steps .wizard-step[data-step="2"]');
    await page.waitForTimeout(300);
    const step2Ru = await page.evaluate(() => {
      const panel = document.querySelector('.wizard-panel[data-panel="2"]');
      const carrier = panel.querySelector('[data-i18n-aria="wizard.rt.label"]');
      return {
        visibleHeading: !!panel.querySelector('[data-i18n="wizard.rt.label"]'),
        aria: carrier ? (carrier.getAttribute('aria-label') || '') : '',
        placeholder: document.getElementById('wiz-rt-search').getAttribute('placeholder') || '',
        emptyState: ((document.querySelector('#wiz-rt-dropdown .rt-dropdown-empty') || {}).textContent || '').trim(),
      };
    });
    suite.log('12.2 RU: step 2 has no visible duplicate heading; the mode group carries «Рантайм» as its accessible name',
      !step2Ru.visibleHeading && step2Ru.aria === 'Рантайм', JSON.stringify({ visibleHeading: step2Ru.visibleHeading, aria: step2Ru.aria }));
    suite.log('12.3 RU: the runtime search placeholder is «Поиск рантайма по имени...»',
      step2Ru.placeholder === 'Поиск рантайма по имени...', step2Ru.placeholder);
    suite.log('12.4 RU: the no-runtimes empty state reads «Нет доступных рантаймов.»',
      step2Ru.emptyState === 'Нет доступных рантаймов.', step2Ru.emptyState);
    await page.check('input[name="wiz-rt-mode"][value="new"]');
    await page.waitForTimeout(300);
    const newRu = await page.evaluate(() => {
      const l = document.querySelector('[data-i18n="wizard.rt.name"]');
      return {
        name: ((l && l.textContent) || '').trim(),
        required: l ? l.hasAttribute('data-required') : false,
        hint: (document.querySelector('[data-i18n="wizard.rt.new.hint"]').textContent || '').trim(),
      };
    });
    // Form Field Standard (Owner 2026-12-08): no asterisk in the label text;
    // requiredness is carried by the data-required marker.
    suite.log('12.5 RU: the new-runtime name field reads «Название рантайма» with the required marker',
      newRu.name === 'Название рантайма' && newRu.required, JSON.stringify(newRu));
    suite.log('12.6 RU: the auto-create hint reads «Рантайм будет создан автоматически при сохранении сервиса»',
      newRu.hint === 'Рантайм будет создан автоматически при сохранении сервиса', JSON.stringify(newRu));
    await page.evaluate(() => window.setLanguage('en'));
    await page.waitForTimeout(500);
    const enSteps = await stepNames();
    suite.log('12.7 EN: wizard steps are "Name" → "Runtime" → "Launch"',
      JSON.stringify(enSteps) === JSON.stringify(['Name', 'Runtime', 'Launch']), JSON.stringify(enSteps));
    const step2En = await page.evaluate(() => {
      const panel = document.querySelector('.wizard-panel[data-panel="2"]');
      const carrier = panel.querySelector('[data-i18n-aria="wizard.rt.label"]');
      const nameEl = panel.querySelector('[data-i18n="wizard.rt.name"]');
      return {
        visibleHeading: !!panel.querySelector('[data-i18n="wizard.rt.label"]'),
        aria: carrier ? (carrier.getAttribute('aria-label') || '') : '',
        placeholder: document.getElementById('wiz-rt-search').getAttribute('placeholder') || '',
        name: ((nameEl && nameEl.textContent) || '').trim(),
        required: nameEl ? nameEl.hasAttribute('data-required') : false,
        hint: (panel.querySelector('[data-i18n="wizard.rt.new.hint"]').textContent || '').trim(),
      };
    });
    suite.log('12.8 EN: step 2 has no visible duplicate heading; the mode group carries "Runtime" and the placeholder is "Search runtimes by name..."',
      !step2En.visibleHeading && step2En.aria === 'Runtime' && step2En.placeholder === 'Search runtimes by name...',
      JSON.stringify({ aria: step2En.aria, placeholder: step2En.placeholder }));
    suite.log('12.9 EN: the new-runtime name field reads "Runtime name" with the required marker',
      step2En.name === 'Runtime name' && step2En.required, step2En.name);
    suite.log('12.10 EN: the auto-create hint reads "The runtime will be created automatically when the service is saved"',
      step2En.hint === 'The runtime will be created automatically when the service is saved', step2En.hint);
    await page.evaluate(() => window.closeModal('wizard-modal'));
    await page.evaluate(() => window.setLanguage('ru'));
    await page.waitForTimeout(300);

    // --- 10b: Authentication DISABLED (isolated second fixture server) ---
    const PORT2 = 19476;
    const BASE2 = `http://127.0.0.1:${PORT2}`;
    const ws2 = H.makeWorkspace('i18n-settings-dis');
    const goalBin2 = H.buildGoal(ws2);
    H.writeConfig(ws2, { webPort: PORT2, authEnabled: false });
    const server2 = H.startServer(goalBin2, ws2);
    const up2 = await H.waitForHealth(BASE2);
    if (!up2) {
      suite.log('10.6 disabled: second fixture server failed to start', false, server2.output.slice(-300));
      await server2.stop();
    } else {
      const ctx2 = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
      const page2 = await ctx2.newPage();
      const setAuth2 = () => page2.locator('#set-auth').evaluate(el => (el.textContent || '').trim());
      await page2.goto(BASE2, { waitUntil: 'networkidle' });
      // #set-auth is populated only on navigate('adv-settings'); pin RU and enter
      // Settings so the initial disabled value is rendered, independent of prior state.
      await page2.evaluate(() => window.setLanguage('ru'));
      await page2.evaluate(() => window.navigate('adv-settings'));
      await page2.waitForFunction(() => {
        const e = document.querySelector('#set-auth');
        return e && (e.textContent || '').trim() !== '-';
      }, { timeout: 6000 }).catch(() => {});
      await page2.waitForTimeout(300);
      const disInitial = await setAuth2();
      suite.log('10.6 disabled/RU initial: #set-auth is "Выключена"', disInitial === 'Выключена', `text=${JSON.stringify(disInitial)}`);
      await page2.evaluate(() => window.setLanguage('en'));
      await page2.waitForTimeout(500);
      suite.log('10.7 disabled RU→EN (no nav): #set-auth is "Disabled"', (await setAuth2()) === 'Disabled', `text=${JSON.stringify(await setAuth2())}`);
      await page2.evaluate(() => window.setLanguage('ru'));
      await page2.waitForTimeout(500);
      suite.log('10.8 disabled EN→RU (no nav): #set-auth is "Выключена"', (await setAuth2()) === 'Выключена', `text=${JSON.stringify(await setAuth2())}`);
      suite.log('10.9 disabled: auth state unchanged (server auth_enabled=false, value not flipped to enabled)',
        (await metricsAuthEnabled(page2)) === false && (await setAuth2()) === 'Выключена',
        `auth_enabled=${JSON.stringify(await metricsAuthEnabled(page2))} text=${JSON.stringify(await setAuth2())}`);
      await ctx2.close();
      await server2.stop();
    }

    // --- 10c: unsaved Settings form values are preserved across a language switch ---
    await page.evaluate(() => window.navigate('adv-settings'));
    await page.waitForTimeout(300);
    await page.evaluate(() => { window.openSettingsEdit(); document.getElementById('set-edit-listen').value = '198.51.100.7'; });
    await page.waitForTimeout(200);
    await page.evaluate(() => window.setLanguage('en'));
    await page.waitForTimeout(500);
    suite.log('10.10 unsaved form value preserved (set-edit-listen keeps its typed value after a switch)',
      (await page.locator('#set-edit-listen').inputValue()) === '198.51.100.7',
      `value=${JSON.stringify(await page.locator('#set-edit-listen').inputValue())}`);
    suite.log('10.11 display still localized while the form is open (EN "Enabled")', (await setAuthText()) === 'Enabled', `text=${JSON.stringify(await setAuthText())}`);
    await page.evaluate(() => window.closeSettingsEdit());

    // ═══ SECTION 11: sanity ═══
    // The failed-logins above deliberately produce 401/aborted-request network
    // notices; filter those, keep any real JS/resource error (same rule as core.cjs).
    const unexpectedConsole = suite.consoleErrors.filter(e =>
      !/Failed to load resource[^\n]*401 \(Unauthorized\)/.test(e) &&
      !/Failed to load resource[^\n]*net::ERR_FAILED/.test(e));
    suite.log('11.1 No unexpected console errors', unexpectedConsole.length === 0,
      unexpectedConsole.slice(0, 3).join('; ') || `(${suite.consoleErrors.length} expected 401/aborted-login notices ignored)`);
    suite.log('11.2 No server 5xx errors', suite.serverErrors.length === 0, JSON.stringify(suite.serverErrors.slice(0, 3)));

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
