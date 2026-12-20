/* Pluggable anonymous event beacon adapter (BD-021, revised in BD-022).
 *
 * Default mode = 'disabled': events are validated and kept in an in-memory list only.
 * Nothing is sent, and nothing is written to cookies, localStorage, sessionStorage or IndexedDB.
 *
 * HTTP build (web-deploy/), only once a telemetry endpoint is configured in config.js:
 *   Beacon.configure({ mode: 'send', endpoint: '<collector URL>', transport: fn })
 * Each payload is a flat, allow-listed object built only from the keys
 *   event, scenario_id, outcome, choice, ref
 * with no user/device/session identifier and no free text. The coarse channel tag 'ref'
 * is derived in the page from ?ref= or the referrer host and is never a raw URL.
 *
 * KPI mapping (strategy/h-experiment-design.md, BD-022 revision; see README.md and
 * launch-readiness-audit.md for the 1-to-1 criterion -> event mapping):
 *   page_load            -> E0 page loads (denominator for engine error rate)
 *   scenario_start       -> E1 scenario starts (exposure floor, completion denominator)
 *   scenario_check_fail  -> diagnostic only (struggle signal; not a decision criterion)
 *   scenario_pass        -> E2 completion numerator; carries attempts/hints buckets in 'choice'
 *   depth_bucket         -> E3 multi-scenario depth within one page load
 *   fidelity_vote        -> E4 fidelity acceptance, split by outcome passed/unsolved
 *   wtp_vote             -> E5 willingness-to-pay & community signal, split by outcome
 *   engine_load_error    -> E8 technical guardrail
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Beacon = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  var SCENARIOS = ['dup-import', 'missing-index', 'failed-migration'];
  var REFS = ['hn', 'devto', 'reddit', 'github', 'pglite', 'awesome', 'search', 'directory', 'share', 'direct', 'internal', 'other'];
  var OUTCOMES = ['passed', 'unsolved'];
  var PASS_CHOICES = [];
  ['1', '2-3', '4+'].forEach(function (a) { ['0', '1+'].forEach(function (h) { PASS_CHOICES.push('attempts_' + a + '__hints_' + h); }); });
  // Per event: required fields and allowed values. 'ref' is required on every event.
  var SCHEMA = {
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
  var FIELDS = ['scenario_id', 'outcome', 'choice', 'ref'];
  var state = { mode: 'disabled', endpoint: null, transport: null, ref: 'direct' };
  var log = [];

  function attemptsBucket(n) { return n <= 1 ? '1' : (n <= 3 ? '2-3' : '4+'); }
  function hintsBucket(n) { return n >= 1 ? '1+' : '0'; }
  function passChoice(attempts, hints) { return 'attempts_' + attemptsBucket(attempts) + '__hints_' + hintsBucket(hints); }

  // Coarse channel tag. Allowlisted ?ref= wins; otherwise classify the referrer host.
  // Returns only one of REFS; the raw referrer is never returned, sent or stored.
  function classifyRef(search, referrer, selfHost) {
    var q = null;
    try { q = new URLSearchParams(search || '').get('ref'); } catch (e) { q = null; }
    if (q !== null && q !== '') {
      q = String(q).toLowerCase();
      return REFS.indexOf(q) !== -1 ? q : 'other';
    }
    if (!referrer) return 'direct';
    var host;
    try { host = new URL(referrer).hostname.toLowerCase(); } catch (e) { return 'other'; }
    if (selfHost && host === String(selfHost).toLowerCase()) return 'direct';
    function is(d) { return host === d || host.slice(-(d.length + 1)) === '.' + d; }
    if (is('news.ycombinator.com')) return 'hn';
    if (is('dev.to')) return 'devto';
    if (is('reddit.com') || is('redd.it')) return 'reddit';
    if (is('github.com') || is('github.io')) return 'github';
    if (is('bing.com') || is('duckduckgo.com') || is('kagi.com') || is('search.brave.com') || is('ecosia.org') || host === 'google.com' || /^([a-z0-9-]+\.)?google\.[a-z.]{2,}$/.test(host)) return 'search';
    return 'other';
  }

  function setRef(ref) { state.ref = REFS.indexOf(ref) !== -1 ? ref : 'other'; }
  function getRef() { return state.ref; }

  function validate(name, props) {
    if (!Object.prototype.hasOwnProperty.call(SCHEMA, name)) throw new Error('unknown event: ' + name);
    var spec = SCHEMA[name];
    props = props || {};
    Object.keys(props).forEach(function (k) {
      if (FIELDS.indexOf(k) === -1 || !spec[k]) throw new Error('unknown property ' + k + ' for ' + name);
    });
    var clean = { event: name };
    Object.keys(spec).forEach(function (k) {
      var v = (k === 'ref' && props.ref === undefined) ? state.ref : props[k];
      if (typeof v !== 'string' || spec[k].indexOf(v) === -1) throw new Error('invalid value for ' + k + ' in ' + name);
      clean[k] = v;
    });
    return clean;
  }

  function configure(opts) {
    opts = opts || {};
    if (opts.mode === 'send') {
      if (!opts.endpoint || typeof opts.transport !== 'function') throw new Error('send mode requires endpoint and transport');
      state.mode = 'send'; state.endpoint = opts.endpoint; state.transport = opts.transport;
    } else {
      state.mode = 'disabled'; state.endpoint = null; state.transport = null;
    }
  }

  function track(name, props) {
    var evt;
    try { evt = validate(name, props); }
    catch (e) { return { accepted: false, sent: false, reason: e.message }; }
    log.push(evt);
    if (state.mode === 'send') {
      try { state.transport(state.endpoint, evt); return { accepted: true, sent: true }; }
      catch (e) { return { accepted: true, sent: false, reason: 'transport error' }; }
    }
    return { accepted: true, sent: false, reason: 'beacon disabled (local build)' };
  }

  return {
    configure: configure, track: track, validate: validate,
    attemptsBucket: attemptsBucket, hintsBucket: hintsBucket, passChoice: passChoice,
    classifyRef: classifyRef, setRef: setRef, getRef: getRef,
    mode: function () { return state.mode; },
    events: function () { return log.slice(); },
    schema: SCHEMA, refs: REFS.slice()
  };
});
