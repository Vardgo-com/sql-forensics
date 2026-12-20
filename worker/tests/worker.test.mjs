// Node unit tests for the telemetry Worker. D1 is emulated with node:sqlite running the real schema.sql.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker, { MAX_BODY_BYTES } from '../src/index.js';
import { SCHEMA } from '../src/schema.js';

const ORIGIN = 'https://sql-forensics-test.pages.dev';
const SITE = new URL('../src/index.js', import.meta.url);

function makeEnv(extra = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  const calls = [];
  const DB = {
    prepare(sql) {
      const stmt = { sql, args: [], bind(...a) { stmt.args = a; return stmt; },
        async run() { calls.push(sql); db.prepare(sql).run(...stmt.args); return { success: true }; },
        async all() { calls.push(sql); return { results: db.prepare(sql).all(...stmt.args) }; } };
      return stmt;
    }
  };
  return { env: Object.assign({ DB, ALLOWED_ORIGINS: ORIGIN }, extra), db, calls };
}

function post(body, headers = {}) {
  return new Request('https://telemetry.example.workers.dev/collect', {
    method: 'POST',
    headers: Object.assign({ 'Origin': ORIGIN, 'Content-Type': 'application/json' }, headers),
    body: typeof body === 'string' ? body : JSON.stringify(body)
  });
}

function rows(db) { return db.prepare('SELECT * FROM daily_counts ORDER BY event, scenario_id, outcome, choice, ref').all().map(r => ({ ...r })); }

const VALID = [
  { event: 'page_load', ref: 'hn' },
  { event: 'scenario_start', scenario_id: 'dup-import', ref: 'hn' },
  { event: 'scenario_check_fail', scenario_id: 'dup-import', ref: 'reddit' },
  { event: 'scenario_pass', scenario_id: 'missing-index', choice: 'attempts_2-3__hints_1+', ref: 'devto' },
  { event: 'depth_bucket', choice: '2', ref: 'direct' },
  { event: 'fidelity_vote', scenario_id: 'dup-import', outcome: 'passed', choice: 'yes_realistic', ref: 'hn' },
  { event: 'fidelity_vote', scenario_id: 'dup-import', outcome: 'unsolved', choice: 'no_need_real_vm', ref: 'hn' },
  { event: 'wtp_vote', scenario_id: 'failed-migration', outcome: 'unsolved', choice: 'free_only', ref: 'github' },
  { event: 'wtp_vote', scenario_id: 'failed-migration', outcome: 'passed', choice: 'ind_pro_9mo', ref: 'other' },
  { event: 'share_copy', scenario_id: 'dup-import', ref: 'direct' },
  { event: 'page_load', ref: 'internal' },
  { event: 'page_load', ref: 'pglite' },
  { event: 'page_load', ref: 'awesome' },
  { event: 'page_load', ref: 'search' },
  { event: 'page_load', ref: 'directory' },
  { event: 'page_load', ref: 'share' },
  { event: 'engine_load_error', choice: 'engine', ref: 'direct' }
];

test('every valid event is accepted (204) and increments its daily counter atomically', async () => {
  const { env, db } = makeEnv();
  for (const e of VALID) {
    const res = await worker.fetch(post(e), env);
    assert.equal(res.status, 204, JSON.stringify(e));
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  }
  for (let i = 0; i < 4; i++) assert.equal((await worker.fetch(post(VALID[0]), env)).status, 204);
  const all = rows(db);
  assert.equal(all.length, VALID.length);
  const pl = all.find(r => r.event === 'page_load' && r.ref === 'hn');
  assert.equal(pl.count, 5);
  assert.match(pl.date_utc, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(pl.date_utc, new Date().toISOString().slice(0, 10));
  // feedback split by outcome is stored separately
  const fid = all.filter(r => r.event === 'fidelity_vote').map(r => r.outcome).sort();
  assert.deepEqual(fid, ['passed', 'unsolved']);
});

test('concurrent increments do not lose counts (single upsert statement)', async () => {
  const { env, db, calls } = makeEnv();
  await Promise.all(Array.from({ length: 50 }, () => worker.fetch(post(VALID[1]), env)));
  assert.equal(rows(db)[0].count, 50);
  assert.ok(calls.every(s => /ON CONFLICT[\s\S]*DO UPDATE SET count = count \+ 1/.test(s)));
});

test('stored columns are exactly the aggregate schema (zero PII columns)', async () => {
  const { env, db } = makeEnv();
  await worker.fetch(post(VALID[5]), env);
  const cols = db.prepare('PRAGMA table_info(daily_counts)').all().map(c => c.name);
  assert.deepEqual(cols, ['date_utc', 'event', 'scenario_id', 'outcome', 'choice', 'ref', 'count']);
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(t => t.name);
  assert.deepEqual(tables, ['daily_counts']);
});

test('worker source never reads IP, User-Agent, cookies or Referer headers and never logs', () => {
  for (const f of ['../src/index.js', '../src/schema.js']) {
    const src = readFileSync(new URL(f, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const bad of ['CF-Connecting-IP', 'cf-connecting-ip', 'X-Forwarded-For', 'x-forwarded-for', 'User-Agent', 'user-agent', 'Cookie', 'cookie', 'Referer', 'referer', 'console.', 'cf:']) {
      if (bad === 'cf:') continue;
      assert.ok(!src.includes(bad), f + ' references ' + bad);
    }
    assert.ok(!/request\.cf/.test(src), f + ' reads request.cf');
  }
});

test('PII or free-text payloads are rejected with 400 and nothing is stored', async () => {
  const { env, db } = makeEnv();
  const bad = [
    { event: 'page_load', ref: 'hn', email: 'person@example.com' },
    { event: 'page_load', ref: 'hn', ip: '203.0.113.9' },
    { event: 'page_load', ref: 'hn', user_id: 'abc' },
    { event: 'page_load', ref: 'https://news.ycombinator.com/item?id=1' },
    { event: 'fidelity_vote', scenario_id: 'dup-import', outcome: 'passed', choice: 'call me at 555 0100', ref: 'hn' },
    { event: 'wtp_vote', scenario_id: 'dup-import', outcome: 'maybe', choice: 'free_only', ref: 'hn' },
    { event: 'fidelity_vote', scenario_id: 'dup-import', choice: 'yes_realistic', ref: 'hn' }, // missing outcome
    { event: 'scenario_start', scenario_id: 'dup-import' }, // missing ref
    { event: 'scenario_start', scenario_id: 'other-scenario', ref: 'hn' },
    { event: 'scenario_start', scenario_id: 'dup-import', ref: 'hn', choice: '1' }, // field not allowed for event
    { event: 'page_load', ref: 'hn', scenario_id: 'dup-import' },
    { event: 'email_captured', ref: 'hn' },
    { event: 'page_load', ref: ['hn'] },
    { event: 'page_load', ref: 'HN' },
    ['page_load'],
    'page_load'
  ];
  for (const b of bad) {
    const res = await worker.fetch(post(b), env);
    assert.equal(res.status, 400, JSON.stringify(b));
  }
  assert.equal((await worker.fetch(post('{not json'), env)).status, 400);
  assert.equal((await worker.fetch(post(VALID[0], { 'Content-Type': 'text/plain' }), env)).status, 400);
  assert.equal(rows(db).length, 0);
});

test('oversized payloads (> 1024 bytes) are rejected with 400', async () => {
  const { env, db } = makeEnv();
  assert.equal(MAX_BODY_BYTES, 1024);
  const big = JSON.stringify({ event: 'page_load', ref: 'hn', pad: 'x'.repeat(2000) });
  assert.equal((await worker.fetch(post(big), env)).status, 400);
  // oversized even when all keys are valid: pad inside an allowed key
  const big2 = JSON.stringify({ event: 'page_load', ref: 'h' + 'n'.repeat(3000) });
  assert.equal((await worker.fetch(post(big2), env)).status, 400);
  // chunked/streamed body without Content-Length
  const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"event":"page_load","ref":"' + 'a'.repeat(5000) + '"}')); c.close(); } });
  const req = new Request('https://telemetry.example.workers.dev/collect', { method: 'POST', headers: { 'Origin': ORIGIN, 'Content-Type': 'application/json' }, body: stream, duplex: 'half' });
  assert.equal((await worker.fetch(req, env)).status, 400);
  assert.equal(rows(db).length, 0);
});

test('CORS: only allow-listed origins may post; preflight handled', async () => {
  const { env, db } = makeEnv();
  let res = await worker.fetch(post(VALID[0], { 'Origin': 'https://evil.example' }), env);
  assert.equal(res.status, 403);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), null);
  const noOrigin = new Request('https://telemetry.example.workers.dev/collect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(VALID[0]) });
  assert.equal((await worker.fetch(noOrigin, env)).status, 403);
  // suffix trick must not match
  res = await worker.fetch(post(VALID[0], { 'Origin': ORIGIN + '.evil.example' }), env);
  assert.equal(res.status, 403);
  const pre = (o) => new Request('https://telemetry.example.workers.dev/collect', { method: 'OPTIONS', headers: { 'Origin': o, 'Access-Control-Request-Method': 'POST' } });
  res = await worker.fetch(pre(ORIGIN), env);
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  assert.match(res.headers.get('Access-Control-Allow-Methods'), /POST/);
  assert.equal((await worker.fetch(pre('https://evil.example'), env)).status, 403);
  // multiple allowed origins (comma separated)
  const env2 = makeEnv({ ALLOWED_ORIGINS: 'https://a.pages.dev, ' + ORIGIN }).env;
  env2.DB = env.DB;
  assert.equal((await worker.fetch(post(VALID[0]), env2)).status, 204);
  assert.equal(rows(db).length, 1);
});

test('methods and routes', async () => {
  const { env } = makeEnv();
  assert.equal((await worker.fetch(new Request('https://t.example.workers.dev/collect', { headers: { Origin: ORIGIN } }), env)).status, 405);
  assert.equal((await worker.fetch(new Request('https://t.example.workers.dev/nope'), env)).status, 404);
  assert.equal((await worker.fetch(new Request('https://t.example.workers.dev/summary', { method: 'POST' }), env)).status, 405);
});

test('GET /summary returns read-only aggregate totals', async () => {
  const { env, db } = makeEnv();
  await worker.fetch(post(VALID[5]), env);
  await worker.fetch(post(VALID[5]), env);
  await worker.fetch(post(VALID[6]), env);
  const before = rows(db);
  const res = await worker.fetch(new Request('https://t.example.workers.dev/summary'), env);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.daily.length, 2);
  const passed = body.totals.find(t => t.event === 'fidelity_vote' && t.outcome === 'passed');
  const unsolved = body.totals.find(t => t.event === 'fidelity_vote' && t.outcome === 'unsolved');
  assert.equal(passed.count, 2);
  assert.equal(unsolved.count, 1);
  assert.deepEqual(rows(db), before);
  const s = JSON.stringify(body);
  for (const bad of ['ip', 'user_agent', 'cookie']) assert.ok(!Object.keys(body.daily[0]).includes(bad));
  assert.ok(s.includes('not unique users'));
  assert.equal(body.signals.external_interactive_events, 3);
  assert.equal(body.signals.internal_events, 0);
});

test('GET /summary signals separate internal, passive loads, interactive engagement, and commercial interest', async () => {
  const { env } = makeEnv();
  await worker.fetch(post({ event: 'page_load', ref: 'internal' }), env);
  await worker.fetch(post({ event: 'scenario_start', scenario_id: 'dup-import', ref: 'internal' }), env);
  await worker.fetch(post({ event: 'page_load', ref: 'direct' }), env);
  await worker.fetch(post({ event: 'scenario_start', scenario_id: 'dup-import', ref: 'github' }), env);
  await worker.fetch(post({ event: 'share_copy', scenario_id: 'dup-import', ref: 'github' }), env);
  await worker.fetch(post({ event: 'wtp_vote', scenario_id: 'dup-import', outcome: 'passed', choice: 'ind_pro_9mo', ref: 'github' }), env);
  const res = await worker.fetch(new Request('https://t.example.workers.dev/summary'), env);
  const body = await res.json();
  assert.deepEqual(body.signals, {
    external_passive_loads: 1,
    external_interactive_events: 3,
    external_commercial_signals: 1,
    internal_events: 2
  });
});

test('worker schema matches the browser beacon schema exactly', async () => {
  const B = (await import('../../src/beacon.js')).default || null;
  const beacon = B || globalThis.Beacon;
  assert.ok(beacon, 'beacon module');
  assert.deepEqual(Object.keys(SCHEMA).sort(), Object.keys(beacon.schema).sort());
  for (const ev of Object.keys(SCHEMA)) {
    assert.deepEqual(Object.keys(SCHEMA[ev]).sort(), Object.keys(beacon.schema[ev]).sort(), ev);
    for (const k of Object.keys(SCHEMA[ev])) assert.deepEqual([...SCHEMA[ev][k]].sort(), [...beacon.schema[ev][k]].sort(), ev + '.' + k);
  }
});
