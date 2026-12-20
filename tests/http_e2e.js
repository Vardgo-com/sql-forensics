// Headless-Chrome end-to-end test of web-deploy/ over local HTTP with the _headers CSP applied,
// telemetry pointed at the same-origin mock collector /collect, which forwards to the real Worker
// code backed by node:sqlite (worker/schema.sql). No npm dependencies.
// Usage: node tests/http_e2e.js <chrome-binary> <base-url> <workdir> [screenshot-dir]
const { spawn } = require('child_process');
const fs = require('fs');
const [,, chrome, base, workdir, shotdir] = process.argv;
const port = 9500 + Math.floor(Math.random() * 400);
const proc = spawn(chrome, ['--headless=new', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=' + port,
  '--user-data-dir=' + workdir + '/profile-http', '--window-size=1440,900', 'about:blank'], { stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));

const SOLUTIONS = {
  'dup-import': {
    correct: "DELETE FROM orders o USING orders keep WHERE o.external_id = keep.external_id AND keep.id < o.id;",
    wrong: "DELETE FROM orders WHERE external_id IN (SELECT external_id FROM orders GROUP BY external_id HAVING count(*) > 1);"
  },
  'missing-index': {
    correct: "CREATE INDEX orders_customer_id_idx ON orders (customer_id);",
    wrong: "CREATE INDEX orders_status_idx ON orders (status);"
  },
  'failed-migration': {
    correct: "BEGIN; UPDATE ledger_entries SET account_id = 1 WHERE account_id = 9; ALTER TABLE ledger_entries ADD CONSTRAINT ledger_entries_account_id_fkey FOREIGN KEY (account_id) REFERENCES accounts(id); COMMIT;",
    wrong: "UPDATE ledger_entries SET account_id = 1 WHERE account_id = 9;"
  }
};

(async () => {
  let targets;
  for (let i = 0; i < 60; i++) { try { targets = await (await fetch('http://127.0.0.1:' + port + '/json')).json(); break; } catch (e) { await sleep(200); } }
  const page = targets.find(t => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise(r => ws.onopen = r);
  let id = 0; const pending = {}; const requests = []; const responses = []; const consoleErrors = []; const cspViolations = [];
  ws.onmessage = m => {
    const d = JSON.parse(m.data);
    if (d.id && pending[d.id]) { pending[d.id](d); delete pending[d.id]; return; }
    if (d.method === 'Network.requestWillBeSent') requests.push({ url: d.params.request.url, method: d.params.request.method, type: d.params.type });
    if (d.method === 'Network.responseReceived') responses.push({ url: d.params.response.url, status: d.params.response.status, mime: d.params.response.mimeType, csp: d.params.response.headers['Content-Security-Policy'] || d.params.response.headers['content-security-policy'] || null, encoded: d.params.response.encodedDataLength });
    if (d.method === 'Network.loadingFailed') consoleErrors.push('loadingFailed ' + d.params.errorText + ' ' + (d.params.blockedReason || ''));
    if (d.method === 'Runtime.exceptionThrown') consoleErrors.push(d.params.exceptionDetails.text + ' ' + ((d.params.exceptionDetails.exception && d.params.exceptionDetails.exception.description) || ''));
    if (d.method === 'Runtime.consoleAPICalled' && d.params.type === 'error') consoleErrors.push(d.params.args.map(a => a.value || a.description).join(' '));
    if (d.method === 'Log.entryAdded' && (d.params.entry.level === 'error')) {
      const t = d.params.entry.text + ' ' + (d.params.entry.url || '');
      consoleErrors.push(t);
      if (/Content Security Policy/i.test(t)) cspViolations.push(t);
    }
  };
  const send = (method, params = {}) => new Promise(r => { const i = ++id; pending[i] = r; ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails)); return r.result.result.value; };
  const waitFor = async (expr, ms = 60000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await ev(expr)) return true; await sleep(150); } throw new Error('timeout waiting for ' + expr); };
  const setEditor = (sql) => ev("(() => { const t = document.getElementById('editor'); t.value = " + JSON.stringify(sql) + "; return true; })()");
  const click = (sel) => ev("document.querySelector(" + JSON.stringify(sel) + ").click(); true");
  const verdict = () => ev("(document.getElementById('verdict')||{}).textContent || ''");
  const ready = () => waitFor("!!document.getElementById('engine-status') && document.getElementById('engine-status').classList.contains('ready') && !document.getElementById('run-btn').disabled && !document.getElementById('preview').textContent.includes('Loading')");
  const idle = () => waitFor("!document.getElementById('check-btn').disabled");
  const fbState = () => ev("(() => ({ triggerVisible: !!document.getElementById('fb-open-btn') && document.getElementById('fb-open-btn').offsetParent !== null, panelShown: !!document.getElementById('feedback'), outcome: document.getElementById('feedback') ? document.getElementById('feedback').getAttribute('data-outcome') : null, heading: (document.querySelector('#feedback h3')||{}).textContent || '' }))()");
  const collected = async () => (await fetch(base + '/__collected')).json();
  const shot = async (name, w, h, mobile) => {
    if (!shotdir) return;
    await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile });
    await sleep(400);
    const s = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(shotdir + '/' + name, Buffer.from(s.result.data, 'base64'));
    await send('Emulation.clearDeviceMetricsOverride');
  };

  await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable'); await send('Log.enable');
  const out = { checks: [], scenarios: {} };
  const check = (name, cond, info) => out.checks.push({ name, pass: !!cond, info: info === undefined ? null : info });

  // ---- Load with channel tag ?ref=hn ----
  const t0 = Date.now();
  await send('Page.navigate', { url: base + '/?ref=hn' });
  await ready();
  out.loadMs = Date.now() - t0;
  out.title = await ev('document.title');
  out.engineStatus = await ev("document.getElementById('engine-status').textContent");
  check('engine is real PostgreSQL over HTTP', /PostgreSQL \d+/.test(out.engineStatus), out.engineStatus);
  check('exactly 3 scenario tabs', (await ev("document.querySelectorAll('#tabs button').length")) === 3);
  out.beaconMode = await ev('Beacon.mode()');
  check('telemetry send mode enabled by test config', out.beaconMode === 'send', out.beaconMode);
  out.ref = await ev('Beacon.getRef()');
  check('?ref=hn classified as hn', out.ref === 'hn', out.ref);
  out.privacyText = await ev("document.getElementById('privacy').innerText");
  out.telemetryState = await ev("document.getElementById('telemetry-state').textContent");
  out.communityHidden = await ev("document.getElementById('community-slot').hidden");
  out.feedLinkVisible = await ev("!document.getElementById('feed-slot').hidden");
  out.notice = await ev("document.querySelector('.notice').innerText");

  // desktop screenshot of landing
  await shot('sql-forensics-web-desktop-1440x900.png', 1440, 900, false);

  // ---- Scenario 1: dup-import. Unsolved path via manual trigger after one failed check ----
  let sid = 'dup-import';
  let r = {};
  r.fbOnOpen = await fbState();
  await setEditor('SELECT 1 AS one;'); await click('#run-btn'); await idle();
  await setEditor(SOLUTIONS[sid].wrong); await click('#check-btn'); await idle();
  r.afterWrong = await verdict();
  r.fbAfterOneFail = await fbState();
  if (r.fbAfterOneFail.triggerVisible) { await click('#fb-open-btn'); }
  r.fbAfterTriggerClick = await fbState();
  await click('fieldset[data-poll=fidelity] input[value=partial_need_shell]');
  await click('fieldset[data-poll=wtp] input[value=contribute_scenarios]');
  r.unsolvedStatus = await ev("[...document.querySelectorAll('.poll-status')].map(p => p.textContent)");
  await click('#reset-btn'); await idle();  // the wrong fix deleted originals; restore the incident state first
  r.fbAfterResetBeforePass = await fbState();
  await setEditor(SOLUTIONS[sid].correct); await click('#check-btn'); await idle();
  r.afterCorrect = await verdict();
  r.fbAfterPass = await fbState();
  await click('fieldset[data-poll=fidelity] input[value=yes_realistic]');
  await click('fieldset[data-poll=wtp] input[value=ind_pro_9mo]');
  out.scenarios[sid] = r;

  // ---- Scenario 2: missing-index. Unsolved path via 2 failed checks, then reset, then pass ----
  sid = 'missing-index';
  r = {};
  await click('#tabs button[data-scenario="' + sid + '"]'); await ready();
  await setEditor(''); await click('#check-btn'); await idle();
  r.fbAfterOneFail = await fbState();
  await setEditor(SOLUTIONS[sid].wrong); await click('#check-btn'); await idle();
  r.afterWrong = await verdict();
  r.fbAfterTwoFails = await fbState();
  await click('fieldset[data-poll=fidelity] input[value=no_need_real_vm]');
  await click('#reset-btn'); await idle();
  r.fbAfterReset = await fbState();
  await setEditor('EXPLAIN SELECT * FROM orders WHERE customer_id = 42;'); await click('#run-btn'); await idle();
  r.explainShown = await ev("document.getElementById('results').innerText.length > 10");
  await setEditor(SOLUTIONS[sid].correct); await click('#check-btn'); await idle();
  r.afterCorrect = await verdict();
  r.fbAfterPass = await fbState();
  await click('fieldset[data-poll=wtp] input[value=team_hiring_99_245mo]');
  out.scenarios[sid] = r;

  // ---- Scenario 3: failed-migration. Reset surfaces feedback; pass ----
  sid = 'failed-migration';
  r = {};
  await click('#tabs button[data-scenario="' + sid + '"]'); await ready();
  await setEditor('SELECT 1;'); await click('#run-btn'); await idle();
  await click('#reset-btn'); await idle();
  r.fbAfterReset = await fbState();
  await click('fieldset[data-poll=wtp] input[value=free_only]');
  await setEditor(SOLUTIONS[sid].correct); await click('#check-btn'); await idle();
  r.afterCorrect = await verdict();
  r.fbAfterPass = await fbState();
  await click('fieldset[data-poll=fidelity] input[value=yes_realistic]');
  out.scenarios[sid] = r;

  // mobile rendering check + screenshot with feedback panel visible
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await sleep(400);
  await ev("document.getElementById('feedback-slot').scrollIntoView({block:'start'}); true");
  out.mobileOverflow = await ev("document.documentElement.scrollWidth > window.innerWidth + 1");
  out.mobileFeedbackVisible = await ev("!!document.getElementById('feedback') && document.getElementById('feedback').getBoundingClientRect().width <= window.innerWidth");
  if (shotdir) { const s = await send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(shotdir + '/sql-forensics-web-mobile-390x844.png', Buffer.from(s.result.data, 'base64')); }
  await send('Emulation.clearDeviceMetricsOverride');

  // privacy footer screenshot (desktop)
  if (shotdir) {
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await ev("document.getElementById('privacy').scrollIntoView({block:'start'}); true"); await sleep(300);
    const s = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(shotdir + '/sql-forensics-web-privacy-footer-1440x900.png', Buffer.from(s.result.data, 'base64'));
    await send('Emulation.clearDeviceMetricsOverride');
  }

  await sleep(800); // let keepalive POSTs finish
  out.collected = await collected();
  out.summary = await (await fetch(base + '/worker/summary')).json();
  out.beaconEvents = await ev('Beacon.events()');
  out.storage = await ev("(async () => ({cookies: document.cookie, local: (()=>{try{return localStorage.length}catch(e){return 'blocked:'+e.name}})(), session: (()=>{try{return sessionStorage.length}catch(e){return 'blocked:'+e.name}})(), idb: (indexedDB.databases ? (await indexedDB.databases()).length : 'n/a'), cacheStorage: (self.caches ? (await caches.keys()).length : 'n/a')}))()");

  // ---- Second page load: referrer classification (same-origin -> direct) and engine assets served separately ----
  await send('Page.navigate', { url: base + '/' });
  await ready();
  out.refSecondLoad = await ev('Beacon.getRef()');

  // feed.xml reachable
  await sleep(500);
  out.collected = await collected();
  out.summary = await (await fetch(base + '/worker/summary')).json();
  out.feed = await ev("fetch('feed.xml').then(r => r.text().then(t => ({status: r.status, type: r.headers.get('content-type'), entries: (t.match(/<entry>/g)||[]).length})))");
  out.license = await ev("fetch('vendor/PGLITE-LICENSE.txt').then(r => r.status)");

  const origin = new URL(base).origin;
  out.requests = requests;
  out.responses = responses;
  out.crossOriginRequests = requests.filter(q => !(q.url.startsWith(origin) || q.url.startsWith('data:') || q.url.startsWith('blob:') || q.url.startsWith('about:') || q.url.startsWith('chrome-extension://')));
  out.postRequests = requests.filter(q => q.method === 'POST').map(q => q.url);
  out.consoleErrors = consoleErrors;
  out.cspViolations = cspViolations;
  console.log(JSON.stringify(out));
  ws.close(); proc.kill(); process.exit(0);
})().catch(e => { console.error(e && e.stack || e); proc.kill(); process.exit(1); });
