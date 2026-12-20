/* Shared allow-list for the telemetry receiver (BD-022).
 * Mirrors src/beacon.js. Only these events, keys and values are ever accepted.
 * Payload keys are limited to: event, scenario_id, outcome, choice, ref. */
'use strict';

export const SCENARIOS = ['dup-import', 'missing-index', 'failed-migration'];
export const REFS = ['hn', 'devto', 'reddit', 'github', 'pglite', 'awesome', 'search', 'directory', 'share', 'direct', 'internal', 'other'];
export const OUTCOMES = ['passed', 'unsolved'];
export const PASS_CHOICES = ['1', '2-3', '4+'].flatMap(a => ['0', '1+'].map(h => `attempts_${a}__hints_${h}`));
export const ALLOWED_KEYS = ['event', 'scenario_id', 'outcome', 'choice', 'ref'];

// Per event: the exact set of additional fields required (ref is required on every event).
export const SCHEMA = {
  page_load: { ref: REFS },
  scenario_start: { scenario_id: SCENARIOS, ref: REFS },
  scenario_check_fail: { scenario_id: SCENARIOS, ref: REFS },
  scenario_pass: { scenario_id: SCENARIOS, choice: PASS_CHOICES, ref: REFS },
  depth_bucket: { choice: ['1', '2', '3'], ref: REFS },
  fidelity_vote: { scenario_id: SCENARIOS, outcome: OUTCOMES, choice: ['yes_realistic', 'partial_need_shell', 'no_need_real_vm'], ref: REFS },
  wtp_vote: { scenario_id: SCENARIOS, outcome: OUTCOMES, choice: ['free_only', 'ind_pro_9mo', 'team_hiring_99_245mo', 'contribute_scenarios'], ref: REFS },
  share_copy: { scenario_id: SCENARIOS, ref: REFS },
  engine_load_error: { choice: ['engine', 'scenario'], ref: REFS }
};

/** Returns { ok: true, row } with every column a string ('' when not applicable), or { ok: false, reason }. */
export function validatePayload(obj) {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return { ok: false, reason: 'body must be a JSON object' };
  const keys = Object.keys(obj);
  for (const k of keys) if (!ALLOWED_KEYS.includes(k)) return { ok: false, reason: 'unknown key' };
  const name = obj.event;
  if (typeof name !== 'string' || !Object.prototype.hasOwnProperty.call(SCHEMA, name)) return { ok: false, reason: 'unknown event' };
  const spec = SCHEMA[name];
  const row = { event: name, scenario_id: '', outcome: '', choice: '', ref: '' };
  for (const k of keys) {
    if (k === 'event') continue;
    if (!Object.prototype.hasOwnProperty.call(spec, k)) return { ok: false, reason: 'field not allowed for event' };
  }
  for (const k of Object.keys(spec)) {
    const v = obj[k];
    if (typeof v !== 'string' || !spec[k].includes(v)) return { ok: false, reason: 'missing or invalid value for ' + k };
    row[k] = v;
  }
  return { ok: true, row };
}
