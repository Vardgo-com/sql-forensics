// Headless-Chrome test of #<scenario-id> permalink routing on web-deploy/ over HTTP.
// Usage: node tests/hash_e2e.js <chrome> <base-url> <workdir>
const { spawn } = require('child_process');
const [,, chrome, base, workdir] = process.argv;
const port = 9100 + Math.floor(Math.random() * 300);
const proc = spawn(chrome, ['--headless=new', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=' + port,
  '--user-data-dir=' + workdir + '/profile-hash', 'about:blank'], { stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  let targets;
  for (let i = 0; i < 60; i++) { try { targets = await (await fetch('http://127.0.0.1:' + port + '/json')).json(); break; } catch (e) { await sleep(200); } }
  const ws = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
  await new Promise(r => ws.onopen = r);
  let id = 0; const pending = {};
  ws.onmessage = m => { const d = JSON.parse(m.data); if (d.id && pending[d.id]) { pending[d.id](d); delete pending[d.id]; } };
  const send = (method, params = {}) => new Promise(r => { const i = ++id; pending[i] = r; ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async expr => (await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })).result.result.value;
  const state = () => ev("JSON.stringify({sel:(document.querySelector('#tabs [aria-selected=true]')||{}).dataset.scenario||null,title:document.getElementById('title').textContent,hash:location.hash,hist:history.length})");
  const waitSel = async want => { for (let i = 0; i < 100; i++) { const s = JSON.parse(await state()); if (s.sel === want) return s; await sleep(100); } return JSON.parse(await state()); };
  await send('Page.enable');
  const checks = [];
  for (const sid of ['missing-index', 'failed-migration']) {
    await send('Page.navigate', { url: base + '/#' + sid }); await sleep(800);
    const s = await waitSel(sid);
    checks.push({ name: 'direct ' + sid, pass: s.sel === sid && s.hash === '#' + sid, s });
  }
  await send('Page.navigate', { url: 'about:blank' }); await sleep(300);
  await send('Page.navigate', { url: base + '/#bogus<script>' }); await sleep(800);
  let s = await waitSel('dup-import');
  checks.push({ name: 'unknown hash falls back to first scenario', pass: s.sel === 'dup-import', s });
  await send('Page.navigate', { url: base + '/' }); await sleep(800);
  s = await waitSel('dup-import'); const h0 = s.hist;
  await ev("document.querySelector('#tabs [data-scenario=\"missing-index\"]').click()");
  s = await waitSel('missing-index');
  checks.push({ name: 'tab click updates hash without history entry', pass: s.hash === '#missing-index' && s.hist === h0, s });
  await ev("document.querySelector('#tabs [data-scenario=\"failed-migration\"]').click()");
  s = await waitSel('failed-migration');
  checks.push({ name: 'second tab click updates hash', pass: s.hash === '#failed-migration' && s.hist === h0, s });
  await ev("location.hash = '#dup-import'");
  s = await waitSel('dup-import');
  checks.push({ name: 'hashchange switches scenario', pass: s.sel === 'dup-import', s });
  const storage = await ev("localStorage.length + sessionStorage.length + document.cookie.length");
  checks.push({ name: 'no storage or cookies', pass: storage === 0 });
  console.log(JSON.stringify({ checks }));
  proc.kill(); process.exit(0);
})().catch(e => { console.error(e); proc.kill(); process.exit(1); });
