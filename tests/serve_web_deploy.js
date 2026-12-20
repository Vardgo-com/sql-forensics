// Local static server for web-deploy/ that applies the Cloudflare Pages _headers rules,
// serves a test config.js pointing telemetry at the same-origin mock collector /collect,
// and optionally mounts the real Worker (/worker/collect, /worker/summary) backed by node:sqlite + worker/schema.sql.
// Usage: node tests/serve_web_deploy.js <web-deploy-dir> <port> [--worker] [--community URL]
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const [,, rootArg, portArg] = process.argv;
const root = path.resolve(rootArg);
const port = Number(portArg || 8788);
const useWorker = process.argv.includes('--worker');
const ci = process.argv.indexOf('--community');
const community = ci !== -1 ? process.argv[ci + 1] : '';

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm', '.data': 'application/octet-stream', '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/atom+xml; charset=utf-8', '.json': 'application/json' };

function parseHeadersFile(file) {
  const rules = [];
  let cur = null;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!/^\s/.test(line)) { cur = { pattern: line.trim(), headers: [] }; rules.push(cur); continue; }
    const i = line.indexOf(':');
    if (i !== -1 && cur) cur.headers.push([line.slice(0, i).trim(), line.slice(i + 1).trim()]);
  }
  return rules;
}
function matchRule(pattern, p) {
  const re = new RegExp('^' + pattern.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
  return re.test(p);
}
const rules = parseHeadersFile(path.join(root, '_headers'));
function headersFor(p) {
  const h = {};
  for (const r of rules) if (matchRule(r.pattern, p)) for (const [k, v] of r.headers) h[k] = v;
  return h;
}

const collected = [];
let workerMod = null, db = null, env = null;
async function setupWorker() {
  const { DatabaseSync } = require('node:sqlite');
  const wdir = path.resolve(__dirname, '..', 'worker');
  workerMod = (await import(path.join(wdir, 'src', 'index.js'))).default;
  db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(path.join(wdir, 'schema.sql'), 'utf8'));
  const DB = { prepare(sql) { const st = { args: [], bind(...a) { st.args = a; return st; },
    async run() { db.prepare(sql).run(...st.args); return { success: true }; },
    async all() { return { results: db.prepare(sql).all(...st.args) }; } }; return st; } };
  env = { DB, ALLOWED_ORIGINS: 'http://127.0.0.1:' + port };
}

function readBody(req) {
  return new Promise((resolve) => { const chunks = []; req.on('data', c => chunks.push(c)); req.on('end', () => resolve(Buffer.concat(chunks))); });
}

async function handleWorker(req, res, sub, body) {
  if (body === undefined) body = await readBody(req);
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
  const init = { method: req.method, headers };
  if (!['GET', 'HEAD'].includes(req.method)) init.body = body;
  const out = await workerMod.fetch(new Request('http://127.0.0.1:' + port + sub, init), env);
  const h = {};
  out.headers.forEach((v, k) => { h[k] = v; });
  res.writeHead(out.status, h);
  res.end(Buffer.from(await out.arrayBuffer()));
}

async function main() {
  if (useWorker) await setupWorker();
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1:' + port);
    const p = decodeURIComponent(u.pathname);
    try {
      if (p === '/collect' && req.method === 'POST') {
        const body = await readBody(req);
        let parsed = null; try { parsed = JSON.parse(body.toString('utf8')); } catch (e) { /* keep null */ }
        collected.push({ body: parsed, bytes: body.length, headers: { origin: req.headers.origin || null, cookie: req.headers.cookie || null, contentType: req.headers['content-type'] || null, referer: req.headers.referer || null } });
        if (useWorker) { return handleWorker(req, res, '/collect', body); }
        res.writeHead(204); return res.end();
      }
      if (p === '/__collected') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(collected)); }
      if (useWorker && p.startsWith('/worker/')) return handleWorker(req, res, p.slice('/worker'.length));
      if (p === '/config.js') {
        res.writeHead(200, Object.assign({ 'Content-Type': MIME['.js'] }, headersFor(p)));
        return res.end('window.SQLF_WEB_CONFIG = ' + JSON.stringify({ telemetryEndpoint: '/collect', communityUrl: community }) + ';\n');
      }
      let rel = p === '/' ? '/index.html' : p;
      const file = path.normalize(path.join(root, rel));
      if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404, headersFor(rel)); return res.end('not found'); }
      const ext = path.extname(file);
      res.writeHead(200, Object.assign({ 'Content-Type': MIME[ext] || 'application/octet-stream' }, headersFor(rel)));
      fs.createReadStream(file).pipe(res);
    } catch (e) {
      res.writeHead(500); res.end(String(e && e.stack || e));
    }
  });
  server.listen(port, '127.0.0.1', () => console.log('serving ' + root + ' on http://127.0.0.1:' + port + (useWorker ? ' (worker mounted)' : '')));
}
main();
