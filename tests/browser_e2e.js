// Headless-Chrome end-to-end test over CDP (no npm dependencies).
// Usage: node tests/browser_e2e.js <chrome-binary> <file-url> <workdir> [screenshot-dir]
const { spawn } = require('child_process');
const fs = require('fs');
const [,, chrome, url, workdir, shotdir] = process.argv;
const port = 9400 + Math.floor(Math.random() * 400);
const proc = spawn(chrome, ['--headless=new', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=' + port,
  '--user-data-dir=' + workdir + '/profile', '--window-size=1440,900', 'about:blank'], { stdio: 'ignore' });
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
  let id = 0; const pending = {}; const requests = []; const consoleErrors = [];
  ws.onmessage = m => {
    const d = JSON.parse(m.data);
    if (d.id && pending[d.id]) { pending[d.id](d); delete pending[d.id]; return; }
    if (d.method === 'Network.requestWillBeSent') requests.push(d.params.request.url);
    if (d.method === 'Runtime.exceptionThrown') consoleErrors.push(d.params.exceptionDetails.text + ' ' + ((d.params.exceptionDetails.exception && d.params.exceptionDetails.exception.description) || ''));
    if (d.method === 'Runtime.consoleAPICalled' && d.params.type === 'error') consoleErrors.push(d.params.args.map(a => a.value || a.description).join(' '));
  };
  const send = (method, params = {}) => new Promise(r => { const i = ++id; pending[i] = r; ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails)); return r.result.result.value; };
  const waitFor = async (expr, ms = 60000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await ev(expr)) return true; await sleep(150); } throw new Error('timeout waiting for ' + expr); };
  const setEditor = (sql) => ev("(() => { const t = document.getElementById('editor'); t.value = " + JSON.stringify(sql) + "; return true; })()");
  const click = (sel) => ev("document.querySelector(" + JSON.stringify(sel) + ").click(); true");
  const verdict = () => ev("(document.getElementById('verdict')||{}).textContent || ''");
  const fbState = () => ev("(() => ({ triggerVisible: !!document.getElementById('fb-open-btn') && document.getElementById('fb-open-btn').offsetParent !== null, triggerText: (document.getElementById('fb-open-btn')||{}).textContent || '', panelShown: !!document.getElementById('feedback'), outcome: document.getElementById('feedback') ? document.getElementById('feedback').getAttribute('data-outcome') : null, heading: (document.querySelector('#feedback h3')||{}).textContent || '' }))()");
  const ready = () => waitFor("document.getElementById('engine-status').classList.contains('ready') && !document.getElementById('run-btn').disabled && !document.getElementById('preview').textContent.includes('Loading')");
  const idle = () => waitFor("!document.getElementById('check-btn').disabled");

  await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable');
  const t0 = Date.now();
  await send('Page.navigate', { url });
  await ready();
  const out = { checks: [] };
  const check = (name, cond, info) => out.checks.push({ name, pass: !!cond, info: info === undefined ? null : info });

  out.loadMs = Date.now() - t0;
  out.title = await ev('document.title');
  check('local private test build note visible', await ev("document.querySelector('.notice').innerText.includes('Local private test build')"));
  check('exactly 3 scenario tabs', (await ev("document.querySelectorAll('#tabs button').length")) === 3);
  out.engineStatus = await ev("document.getElementById('engine-status').textContent");
  check('engine is real PostgreSQL', /PostgreSQL \d+/.test(out.engineStatus), out.engineStatus);

  const ids = await ev("[...document.querySelectorAll('#tabs button')].map(b => b.dataset.scenario)");
  out.scenarios = {};
  for (const sid of ids) {
    const r = {};
    await click('#tabs button[data-scenario="' + sid + '"]');
    await ready();
    r.title = await ev("document.getElementById('title').textContent");
    r.briefLen = await ev("document.getElementById('brief').innerText.length");
    r.fbOnOpen = await fbState();
    await click('#hint-btn');
    r.hintShown = await ev("!document.getElementById('hint').hidden && document.getElementById('hint').innerText.length > 20");
    await setEditor('');
    await click('#check-btn'); await idle();
    await waitFor("!!document.getElementById('verdict')");
    r.initialVerdict = await verdict();
    r.fbAfterFirstFail = await fbState();
    await setEditor('SELECT 1 AS one;');
    await click('#run-btn'); await idle();
    r.diagnostic = await ev("document.getElementById('results').innerText.includes('one')");
    await setEditor('SELEC oops;');
    await click('#run-btn'); await idle();
    r.sqlErrorShown = await ev("!!document.querySelector('#results .error')");
    await setEditor(SOLUTIONS[sid].wrong);
    await click('#check-btn'); await idle();
    r.wrongVerdict = await verdict();
    r.wrongChecks = await ev("[...document.querySelectorAll('#grade ul.checks li')].map(l => l.className)");
    r.fbAfterSecondFail = await fbState();
    r.feedbackAfterWrong = await ev("!!document.getElementById('feedback')");
    if (r.feedbackAfterWrong) {
      await click('fieldset[data-poll=fidelity] input[value=no_need_real_vm]');
      await click('fieldset[data-poll=wtp] input[value=free_only]');
      r.unsolvedPollRecorded = await ev("[...document.querySelectorAll('.poll-status')].map(p => p.textContent)");
    }
    await click('#reset-btn'); await idle();
    r.fbAfterReset = await fbState();
    r.verdictAfterReset = await verdict();
    await setEditor(SOLUTIONS[sid].correct);
    await click('#check-btn'); await idle();
    r.correctVerdict = await verdict();
    r.correctChecks = await ev("[...document.querySelectorAll('#grade ul.checks li')].map(l => l.className)");
    r.feedbackShown = await ev("!!document.getElementById('feedback')");
    r.fbAfterPass = await fbState();
    r.checkedAfterPass = await ev("[...document.querySelectorAll('#feedback input:checked')].map(i => i.value)");
    r.fidelityOptions = await ev("[...document.querySelectorAll('fieldset[data-poll=fidelity] input')].map(i => i.value)");
    r.wtpOptions = await ev("[...document.querySelectorAll('fieldset[data-poll=wtp] input')].map(i => i.value)");
    if (r.feedbackShown) {
      await click('fieldset[data-poll=fidelity] input[value=yes_realistic]');
      await click('fieldset[data-poll=wtp] input[value=ind_pro_9mo]');
      r.pollRecorded = await ev("[...document.querySelectorAll('.poll-status')].map(p => p.textContent)");
    }
    if (sid === 'dup-import' && shotdir) {
      await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
      await sleep(300);
      await ev("document.getElementById('verdict').scrollIntoView({block:'center'}); true");
      await sleep(200);
      let s = await send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(shotdir + '/sql-forensics-desktop-1440x900.png', Buffer.from(s.result.data, 'base64'));
      await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
      await sleep(400);
      await ev("document.getElementById('verdict').scrollIntoView({block:'start'}); window.scrollBy(0,-60); true");
      await sleep(200);
      r.mobileOverflow = await ev("document.documentElement.scrollWidth > window.innerWidth + 1");
      s = await send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(shotdir + '/sql-forensics-mobile-390x844.png', Buffer.from(s.result.data, 'base64'));
      await send('Emulation.clearDeviceMetricsOverride');
    }
    out.scenarios[sid] = r;
  }
  out.beaconMode = await ev("Beacon.mode()");
  out.beaconEvents = await ev("Beacon.events()");
  out.storage = await ev("({cookies: document.cookie, local: (()=>{try{return localStorage.length}catch(e){return 'blocked:'+e.name}})(), session: (()=>{try{return sessionStorage.length}catch(e){return 'blocked:'+e.name}})()})");
  out.requests = requests;
  out.nonLocalRequests = requests.filter(u => !(u.startsWith('file://') || u.startsWith('data:') || u.startsWith('blob:') || u.startsWith('about:')));
  out.consoleErrors = consoleErrors;
  console.log(JSON.stringify(out));
  ws.close(); proc.kill(); process.exit(0);
})().catch(e => { console.error(e && e.stack || e); proc.kill(); process.exit(1); });
