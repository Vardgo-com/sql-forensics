/* SQL Forensics local test artifact: UI logic. No network, no storage. */
(function () {
  'use strict';
  var scenarios = SQLF.scenarios;
  var engines = {};      // scenario id -> PGlite instance
  var progress = {};     // scenario id -> {started, attempts, hints, passed, fidelity, wtp}
  var current = null;
  var engineReady = null;

  var $ = function (id) { return document.getElementById(id); };
  function el(tag, attrs, html) {
    var e = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) { e.setAttribute(k, attrs[k]); });
    if (html !== undefined) e.innerHTML = html;
    return e;
  }
  function esc(s) { return String(s === null ? 'NULL' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }

  function b64ToBytes(b64) {
    var bin = atob(b64), out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  async function loadEngineModules() {
    if (!engineReady) {
      engineReady = (async function () {
        if (typeof window.SQLF_LOAD_ENGINE_ASSETS === 'function') return window.SQLF_LOAD_ENGINE_ASSETS();
        var fsBundle = new Blob([b64ToBytes(window.__PGLITE_FSB__)]);
        var wasm = await WebAssembly.compile(b64ToBytes(window.__PGLITE_WASM__));
        var initdb = await WebAssembly.compile(b64ToBytes(window.__PGLITE_INIT__));
        return { fsBundle: fsBundle, wasm: wasm, initdb: initdb };
      })();
    }
    return engineReady;
  }

  async function newDatabase(s) {
    var m = await loadEngineModules();
    var db = new PGL.PGlite({ fsBundle: m.fsBundle, pgliteWasmModule: m.wasm, initdbWasmModule: m.initdb });
    await db.waitReady;
    await db.exec(s.seed);
    if (s.before) await s.before(db);
    return db;
  }

  function renderTable(fields, rows, maxRows) {
    if (!fields.length) return '<p class="muted">Statement executed' + '</p>';
    maxRows = maxRows || 50;
    var h = '<div class="tablewrap"><table><thead><tr>' + fields.map(function (f) { return '<th>' + esc(f) + '</th>'; }).join('') + '</tr></thead><tbody>';
    rows.slice(0, maxRows).forEach(function (r) {
      h += '<tr>' + r.map(function (v) { return '<td' + (v === null ? ' class="null"' : '') + '>' + esc(v) + '</td>'; }).join('') + '</tr>';
    });
    h += '</tbody></table></div>';
    if (rows.length > maxRows) h += '<p class="muted">Showing ' + maxRows + ' of ' + rows.length + ' rows.</p>';
    else h += '<p class="muted">' + rows.length + ' row' + (rows.length === 1 ? '' : 's') + '.</p>';
    return h;
  }

  function renderResults(out) {
    if (!out.ok) return '<div class="error" role="alert"><strong>SQL error:</strong> ' + esc(out.error) + '</div>';
    if (!out.results.length) return '<p class="muted">No statements executed.</p>';
    return out.results.map(function (r) {
      if (r.fields.length === 1 && r.fields[0] === 'QUERY PLAN') {
        return '<pre class="plan">' + r.rows.map(function (x) { return esc(x[0]); }).join('\n') + '</pre>';
      }
      if (!r.fields.length) return '<p class="muted">OK' + (typeof r.affected === 'number' && r.affected > 0 ? ' &mdash; ' + r.affected + ' row(s) affected' : '') + '.</p>';
      return renderTable(r.fields, r.rows);
    }).join('');
  }

  async function refreshPreview(s, db) {
    var res = await db.query(s.preview);
    var fields = res.fields.map(function (f) { return f.name; });
    var rows = SQLF.rowsNorm(res.rows);
    if (fields.length === 1 && fields[0] === 'QUERY PLAN') {
      $('preview').innerHTML = '<pre class="plan">' + rows.map(function (x) { return esc(x[0]); }).join('\n') + '</pre>';
    } else {
      $('preview').innerHTML = renderTable(fields, rows);
    }
  }

  function setStatus(text, cls) {
    var st = $('engine-status');
    st.textContent = text;
    st.className = 'status ' + (cls || '');
  }

  function renderTabs() {
    var nav = $('tabs');
    nav.innerHTML = '';
    scenarios.forEach(function (s) {
      var p = progress[s.id];
      var b = el('button', { type: 'button', role: 'tab', 'data-scenario': s.id, 'aria-selected': current === s.id ? 'true' : 'false' },
        'Scenario ' + s.n + (p && p.passed ? ' <span class="tick" aria-label="passed">&#10003;</span>' : ''));
      if (current === s.id) b.className = 'active';
      b.addEventListener('click', function () { setHash(s.id); openScenario(s.id); });
      nav.appendChild(b);
    });
  }

  var FIDELITY = [
    ['yes_realistic', 'Yes, realistic enough for serious SQL troubleshooting practice'],
    ['partial_need_shell', 'Partly: fine for SQL, but I would also need a shell / OS environment'],
    ['no_need_real_vm', 'No, I would need a real VM or server']
  ];
  var WTP = [
    ['free_only', 'I would only use it if it stays free'],
    ['ind_pro_9mo', 'Individual Pro, about $9/month (larger scenario library, progress history)'],
    ['team_hiring_99_245mo', 'Team / hiring assessment pack, about $99-$245/month'],
    ['contribute_scenarios', 'I would contribute or review community scenarios (not a payment)']
  ];

  function outcomeOf(p) { return p.passed ? 'passed' : 'unsolved'; }

  function sentText() {
    return Beacon.mode() === 'send' ? 'Anonymous answer counted (aggregate only, see Privacy).' : 'Answer recorded on this page only.';
  }

  // Feedback panel. Shown to passers (after PASSED) and to non-passers: an unobtrusive trigger once the
  // scenario is started, surfaced after 2+ failed checks or a reset. Votes carry outcome passed/unsolved,
  // so feedback is not collected only from successful participants (survivorship-bias fix, BD-022).
  function feedbackHtml(s) {
    var p = progress[s.id];
    if (!p.opened && !p.started && !p.passed) return '';
    var expanded = p.passed || p.fbOpen || p.fails >= 2 || p.resets >= 1;
    if (!expanded) {
      return '<div class="fb-trigger" id="fb-trigger"><button type="button" class="linkbtn" id="fb-open-btn">Couldn\'t solve? Give 10-second feedback</button></div>';
    }
    function group(name, legend, opts, chosen) {
      return '<fieldset class="poll" data-poll="' + name + '"><legend>' + legend + '</legend>' + opts.map(function (o) {
        return '<label><input type="radio" name="' + name + '-' + s.id + '" value="' + o[0] + '"' + (chosen === o[0] ? ' checked' : '') + '> ' + o[1] + '</label>';
      }).join('') + '<p class="muted poll-status">' + (chosen ? sentText() : '') + '</p></fieldset>';
    }
    var outcome = outcomeOf(p);
    var head = p.passed ? 'Scenario passed. Two quick questions (optional)'
      : (p.resets >= 1 || p.fails >= 2 ? 'Stuck or starting over? Two quick optional questions (10 seconds)' : 'Optional 10-second feedback');
    var note = p.passed ? '' : '<p class="muted">You do not need to solve the scenario to answer. Feedback from people who get stuck matters as much as feedback from people who finish.</p>';
    return '<section class="feedback" id="feedback" data-outcome="' + outcome + '"><h3>' + head + '</h3>' + note +
      '<p class="muted fb-privacy">' + (Beacon.mode() === 'send' ? 'Answers are sent as anonymous aggregate counters only (no cookies, no identifiers).' : 'Your answers stay in this page only. Nothing is stored or sent (telemetry disabled).') + '</p>' +
      group('fidelity', 'Did this browser environment feel realistic enough, compared with troubleshooting on a real VM or server?', FIDELITY, p.fidelity) +
      group('wtp', 'If a larger library of scenarios like this existed, which option best describes you?', WTP, p.wtp) +
      '</section>';
  }

  function renderFeedback(s) {
    var slot = $('feedback-slot');
    if (!slot) return;
    slot.innerHTML = feedbackHtml(s);
    var open = $('fb-open-btn');
    if (open) open.addEventListener('click', function () { progress[s.id].fbOpen = true; renderFeedback(s); var f = $('feedback'); if (f && f.scrollIntoView) f.scrollIntoView({ block: 'nearest' }); });
    var fb = $('feedback');
    if (!fb) return;
    fb.querySelectorAll('input[type=radio]').forEach(function (inp) {
      inp.addEventListener('change', function () {
        var name = inp.closest('fieldset').getAttribute('data-poll');
        var p = progress[s.id];
        p[name] = inp.value;
        Beacon.track(name === 'fidelity' ? 'fidelity_vote' : 'wtp_vote', { scenario_id: s.id, outcome: outcomeOf(p), choice: inp.value });
        inp.closest('fieldset').querySelector('.poll-status').textContent = sentText();
      });
    });
  }

  function copyText(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      return navigator.clipboard.writeText(text).then(function () { return true; }).catch(function () { return fallbackCopy(text); });
    }
    return Promise.resolve(fallbackCopy(text));
  }

  function fallbackCopy(text) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.className = 'sr-copy';
      document.body.appendChild(ta);
      ta.select();
      var ok = document.execCommand && document.execCommand('copy');
      document.body.removeChild(ta);
      return !!ok;
    } catch (e) {
      return false;
    }
  }

  function renderGrade(s, g) {
    var box = $('grade');
    var h = '<div class="verdict ' + (g.passed ? 'pass' : 'fail') + '" id="verdict">' + (g.passed ? 'PASSED' : 'NOT YET SOLVED') + '</div><ul class="checks">';
    g.checks.forEach(function (c) {
      h += '<li class="' + (c.pass ? 'ok' : 'bad') + '"><span class="mark">' + (c.pass ? '&#10003;' : '&#10007;') + '</span> ' + esc(c.label) +
        (c.detail ? '<pre class="plan small">' + esc(c.detail) + '</pre>' : '') + '</li>';
    });
    h += '</ul>';
    if (g.passed) {
      h += '<div class="share-row" id="share-row"><button type="button" class="btn-secondary" id="copy-share-btn">Copy challenge link</button>' +
        '<span class="muted share-status" id="share-status" role="status" aria-live="polite"></span></div>';
    }
    box.innerHTML = h;
    var shareBtn = $('copy-share-btn');
    if (shareBtn) {
      shareBtn.addEventListener('click', function () {
        var base = (location.origin && location.origin !== 'null' && /^https?:/.test(location.protocol))
          ? (location.origin + location.pathname)
          : '';
        var url = base + '#' + s.id;
        var summary = 'Solved Scenario ' + s.n + ' (' + s.title + ') on SQL Forensics — real PostgreSQL in the browser, no signup: ' + url;
        Beacon.track('share_copy', { scenario_id: s.id });
        copyText(summary).then(function (ok) {
          var st = $('share-status');
          if (st) st.textContent = ok ? 'Copied challenge link!' : ('Share URL: ' + url);
        });
      });
    }
  }

  async function openScenario(id) {
    var s = scenarios.find(function (x) { return x.id === id; });
    current = id;
    renderTabs();
    $('title').textContent = 'Scenario ' + s.n + ': ' + s.title;
    $('brief').innerHTML = s.brief.map(function (b) { return b.indexOf('<pre') === 0 ? b : '<p>' + b + '</p>'; }).join('');
    $('schema').innerHTML = s.schema.map(function (x) { return '<li><code>' + esc(x) + '</code></li>'; }).join('');
    $('editor').value = '';
    $('results').innerHTML = '<p class="muted">Run a query to see results here.</p>';
    $('grade').innerHTML = '';
    if ($('feedback-slot')) $('feedback-slot').innerHTML = '';
    $('hint').hidden = true;
    $('hint').innerHTML = s.hint;
    $('hint-btn').setAttribute('aria-expanded', 'false');
    $('preview').innerHTML = '<p class="muted">Loading incident database&hellip;</p>';
    setBusy(true);
    try {
      if (!engines[id]) {
        setStatus('Starting PostgreSQL in your browser...', 'loading');
        engines[id] = await newDatabase(s);
      }
      if (current !== id) return;
      var v = await engines[id].query('select version() v');
      setStatus('Engine ready: ' + v.rows[0].v.split(' on ')[0] + ' (real PostgreSQL, running locally in this tab)', 'ready');
      await refreshPreview(s, engines[id]);
      progress[id].opened = true;  // scenario is displayed: unobtrusive feedback trigger becomes available
      if (progress[id].passed) {
        renderGrade(s, await SQLF.gradeScenario(engines[id], s));
      }
      renderFeedback(s);
    } catch (e) {
      Beacon.track('engine_load_error', { stage: engines[id] ? 'scenario' : 'engine' });
      setStatus('Engine failed to start: ' + e.message, 'error');
      $('preview').innerHTML = '<div class="error">' + esc(e.message) + '</div>';
    }
    setBusy(false);
  }

  function setBusy(b) {
    ['run-btn', 'check-btn', 'reset-btn'].forEach(function (id) { $(id).disabled = b; });
  }

  async function runSql() {
    var s = scenarios.find(function (x) { return x.id === current; });
    var sql = $('editor').value;
    if (!sql.trim()) { $('results').innerHTML = '<p class="muted">Type a SQL statement first.</p>'; return; }
    setBusy(true);
    var p = progress[s.id];
    if (!p.started) { p.started = true; Beacon.track('scenario_start', { scenario_id: s.id }); }
    var out = await SQLF.runUserSql(engines[s.id], sql);
    $('results').innerHTML = renderResults(out);
    try { await refreshPreview(s, engines[s.id]); } catch (e) { $('preview').innerHTML = '<div class="error">Snapshot unavailable: ' + esc(e.message) + '</div>'; }
    setBusy(false);
  }

  async function checkSolution() {
    var s = scenarios.find(function (x) { return x.id === current; });
    setBusy(true);
    var p = progress[s.id];
    var sql = $('editor').value;
    if (!p.started) { p.started = true; Beacon.track('scenario_start', { scenario_id: s.id }); }
    if (sql.trim()) {
      var out = await SQLF.runUserSql(engines[s.id], sql);
      $('results').innerHTML = renderResults(out);
      try { await refreshPreview(s, engines[s.id]); } catch (e) { /* shown by grading */ }
    }
    p.attempts += 1;
    var g = await SQLF.gradeScenario(engines[s.id], s);
    if (g.passed && !p.passed) {
      p.passed = true;
      Beacon.track('scenario_pass', { scenario_id: s.id, choice: Beacon.passChoice(p.attempts, p.hints) });
      var done = scenarios.filter(function (x) { return progress[x.id].passed; }).length;
      Beacon.track('depth_bucket', { choice: String(done) });
    } else if (!g.passed && !p.passed) {
      p.fails += 1;
      Beacon.track('scenario_check_fail', { scenario_id: s.id });
    }
    renderGrade(s, g);
    renderFeedback(s);
    renderTabs();
    setBusy(false);
    var v = $('verdict'); if (v && v.scrollIntoView) v.scrollIntoView({ block: 'nearest' });
  }

  async function resetScenario() {
    var s = scenarios.find(function (x) { return x.id === current; });
    progress[s.id].resets += 1;  // a reset surfaces the optional feedback panel (stuck / starting over)
    setBusy(true);
    try { if (engines[s.id]) await engines[s.id].close(); } catch (e) { /* ignore */ }
    engines[s.id] = await newDatabase(s);
    $('results').innerHTML = '<p class="muted">Scenario reset to the original broken state.</p>';
    $('grade').innerHTML = '';
    renderFeedback(s);
    await refreshPreview(s, engines[s.id]);
    setBusy(false);
  }

  // Permalink hash routing: #<scenario-id>, allowlisted against scenarios.js IDs. No storage, no history entries.
  function hashScenario() {
    var h = String(window.location.hash || '').replace(/^#/, '');
    return scenarios.some(function (x) { return x.id === h; }) ? h : null;
  }
  function setHash(id) {
    try { if (window.location.hash !== '#' + id) history.replaceState(null, '', '#' + id); } catch (e) {}
  }

  function init() {
    scenarios.forEach(function (s) { progress[s.id] = { opened: false, started: false, attempts: 0, fails: 0, resets: 0, hints: 0, passed: false, fbOpen: false, fidelity: null, wtp: null }; });
    $('run-btn').addEventListener('click', runSql);
    $('check-btn').addEventListener('click', checkSolution);
    $('reset-btn').addEventListener('click', resetScenario);
    $('hint-btn').addEventListener('click', function () {
      var h = $('hint');
      h.hidden = !h.hidden;
      $('hint-btn').setAttribute('aria-expanded', h.hidden ? 'false' : 'true');
      if (!h.hidden) progress[current].hints += 1;
    });
    $('editor').addEventListener('keydown', function (e) {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); runSql(); }
    });
    // Debug/testing hook: in-memory only.
    try { Beacon.setRef(Beacon.classifyRef(location.search, document.referrer, location.hostname)); } catch (e) { Beacon.setRef('other'); }
    Beacon.track('page_load', {});
    window.__SQLF_DEBUG__ = { progress: progress, beacon: Beacon };
    window.addEventListener('hashchange', function () {
      var h = hashScenario();
      if (h && h !== current) openScenario(h);
    });
    openScenario(hashScenario() || scenarios[0].id);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
