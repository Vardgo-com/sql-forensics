/* SQL Forensics anonymous telemetry receiver: Cloudflare Worker (free plan) + D1 (free plan).
 *
 * POST /collect  accepts one allow-listed event and atomically increments a daily UTC counter.
 * GET  /summary  read-only aggregate totals (daily rows + totals per dimension).
 * OPTIONS *      CORS preflight.
 *
 * Privacy by construction: this code never reads, logs or stores IP addresses (e.g. CF-Connecting-IP),
 * User-Agent, cookies, or the Referer header. It stores only
 *   (date_utc, event, scenario_id, outcome, choice, ref, count).
 * There are no identifiers, so unique visitors, sessions or retention cannot be derived, by design.
 */
import { validatePayload } from './schema.js';

export const MAX_BODY_BYTES = 1024;

const UPSERT_SQL = `INSERT INTO daily_counts (date_utc, event, scenario_id, outcome, choice, ref, count)
VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1)
ON CONFLICT (date_utc, event, scenario_id, outcome, choice, ref)
DO UPDATE SET count = count + 1`;

function allowedOrigins(env) {
  return String(env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim().replace(/\/$/, '')).filter(Boolean);
}

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
}

function json(body, status, extra) {
  return new Response(JSON.stringify(body), {
    status,
    headers: Object.assign({
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer'
    }, extra || {})
  });
}

async function readLimited(request, limit) {
  const declared = request.headers.get('Content-Length');
  if (declared !== null && Number(declared) > limit) return null;
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) { try { await reader.cancel(); } catch (e) { /* ignore */ } return null; }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out;
}

function utcDate(now) {
  return (now || new Date()).toISOString().slice(0, 10);
}

async function handleCollect(request, env, cors) {
  const ct = (request.headers.get('Content-Type') || '').toLowerCase();
  if (!ct.startsWith('application/json')) return json({ ok: false, error: 'content-type must be application/json' }, 400, cors);
  const bytes = await readLimited(request, MAX_BODY_BYTES);
  if (bytes === null) return json({ ok: false, error: 'payload too large' }, 400, cors);
  let obj;
  try { obj = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch (e) { return json({ ok: false, error: 'invalid JSON' }, 400, cors); }
  const v = validatePayload(obj);
  if (!v.ok) return json({ ok: false, error: v.reason }, 400, cors);
  const r = v.row;
  try {
    await env.DB.prepare(UPSERT_SQL).bind(utcDate(), r.event, r.scenario_id, r.outcome, r.choice, r.ref).run();
  } catch (e) {
    return json({ ok: false, error: 'storage unavailable' }, 503, cors);
  }
  return new Response(null, { status: 204, headers: Object.assign({ 'Cache-Control': 'no-store' }, cors) });
}

async function handleSummary(env, cors) {
  try {
    const daily = await env.DB.prepare(
      'SELECT date_utc, event, scenario_id, outcome, choice, ref, count FROM daily_counts ORDER BY date_utc, event, scenario_id, outcome, choice, ref'
    ).all();
    const rows = daily.results || [];
    const INTERACTIVE_EVENTS = new Set(['scenario_start', 'scenario_check_fail', 'scenario_pass', 'depth_bucket', 'fidelity_vote', 'wtp_vote', 'share_copy']);
    const COMMERCIAL_CHOICES = new Set(['ind_pro_9mo', 'team_hiring_99_245mo']);
    const totals = {};
    const signals = {
      external_passive_loads: 0,
      external_interactive_events: 0,
      external_commercial_signals: 0,
      internal_events: 0
    };
    for (const r of rows) {
      const n = Number(r.count);
      const key = [r.event, r.scenario_id, r.outcome, r.choice, r.ref].join('|');
      totals[key] = (totals[key] || 0) + n;
      if (r.ref === 'internal') {
        signals.internal_events += n;
      } else {
        if (r.event === 'page_load') signals.external_passive_loads += n;
        if (INTERACTIVE_EVENTS.has(r.event)) signals.external_interactive_events += n;
        if (r.event === 'wtp_vote' && COMMERCIAL_CHOICES.has(r.choice)) signals.external_commercial_signals += n;
      }
    }
    return json({
      generated_at_utc: new Date().toISOString(),
      note: 'Anonymous daily aggregate counts only. No identifiers exist, so these are event counts, not unique users or sessions.',
      signals,
      daily: rows,
      totals: Object.keys(totals).sort().map(k => {
        const [event, scenario_id, outcome, choice, ref] = k.split('|');
        return { event, scenario_id, outcome, choice, ref, count: totals[k] };
      })
    }, 200, cors);
  } catch (e) {
    return json({ ok: false, error: 'storage unavailable' }, 503, cors);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin');
    const allowed = allowedOrigins(env);
    const originOk = origin !== null && allowed.includes(origin.replace(/\/$/, ''));

    if (request.method === 'OPTIONS') {
      if (!originOk) return json({ ok: false, error: 'origin not allowed' }, 403);
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    if (url.pathname === '/collect') {
      if (request.method !== 'POST') return json({ ok: false, error: 'method not allowed' }, 405, { 'Allow': 'POST, OPTIONS' });
      // Browser requests always carry Origin; reject anything not on the allow-list.
      if (!originOk) return json({ ok: false, error: 'origin not allowed' }, 403);
      return handleCollect(request, env, corsHeaders(origin));
    }

    if (url.pathname === '/summary') {
      if (request.method !== 'GET') return json({ ok: false, error: 'method not allowed' }, 405, { 'Allow': 'GET, OPTIONS' });
      // Aggregate, non-personal totals. Readable without Origin (owner/operator curl or browser tab);
      // browser reads from another origin get CORS headers only if that origin is allow-listed.
      return handleSummary(env, originOk ? corsHeaders(origin) : {});
    }

    return json({ ok: false, error: 'not found' }, 404);
  }
};
