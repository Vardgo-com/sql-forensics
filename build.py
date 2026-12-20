#!/usr/bin/env python3
"""Assemble the offline site (site/) and the HTTP deploy bundle (web-deploy/) from src/.

site/        offline file:// build: PGlite engine assets base64-embedded in vendor/pglite-assets.js,
             telemetry always disabled.
web-deploy/  HTTP build for free static hosting (e.g. Cloudflare Pages): PGlite .wasm/.data served as
             separate binary assets, strict-CSP _headers, Atom feed, static PostgreSQL incident
             debugging guides, IndexNow verification file, configurable telemetry endpoint
             and community link (both off until configured). Vendored engine files in site/vendor/ are kept.

Usage: python3 build.py [--telemetry-endpoint URL] [--community-url URL] [--site-url URL] [--indexnow-verification HEX32]
Defaults can also come from deploy-config.json (keys: telemetry_endpoint, community_url, site_url, indexnow_verification).
"""
import base64, json, os, re, shutil, sys
from xml.sax.saxutils import escape

ROOT = os.path.dirname(os.path.abspath(__file__))
SRC, SITE, WEB = (os.path.join(ROOT, d) for d in ('src', 'site', 'web-deploy'))
VENDOR = os.path.join(SITE, 'vendor')
APP_FILES = ['index.html', 'style.css', 'scenarios.js', 'beacon.js', 'app.js']

CSP = ("default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; "
       "connect-src 'self' https://sql-forensics-telemetry.emzaro.workers.dev; img-src 'self' data:; object-src 'none'; "
       "base-uri 'none'; frame-ancestors 'none'")


def arg(name):
    flag = '--' + name.replace('_', '-')
    if flag in sys.argv:
        return sys.argv[sys.argv.index(flag) + 1]
    return None


def load_config():
    cfg = {'telemetry_endpoint': '', 'community_url': '', 'site_url': '', 'indexnow_verification': ''}
    p = os.path.join(ROOT, 'deploy-config.json')
    if os.path.exists(p):
        with open(p, encoding='utf-8') as f:
            cfg.update({k: v for k, v in json.load(f).items() if k in cfg})
    for k in list(cfg):
        v = arg(k)
        if v is not None:
            cfg[k] = v
    ep = cfg['telemetry_endpoint']
    if ep and not (re.fullmatch(r'https://[a-z0-9.-]+(/[A-Za-z0-9._/-]*)?', ep) or re.fullmatch(r'/[A-Za-z0-9._/-]*', ep)):
        raise SystemExit('telemetry_endpoint must be an https:// URL (or a same-origin /path for local tests)')
    for k in ('community_url', 'site_url'):
        if cfg[k] and not re.fullmatch(r'https://[^\s"\'<>]+', cfg[k]):
            raise SystemExit(k + ' must be an https:// URL')
    if cfg['indexnow_verification'] and not re.fullmatch(r'[0-9a-f]{32}', cfg['indexnow_verification']):
        raise SystemExit('indexnow_verification must be a 32-character lowercase hex string')
    return cfg


def read(p):
    with open(p, encoding='utf-8') as f:
        return f.read()


def write(p, s):
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, 'w', encoding='utf-8') as f:
        f.write(s)


def embedded_asset(key):
    s = read(os.path.join(VENDOR, 'pglite-assets.js'))
    m = re.search(key + r"\s*=\s*['\"]([^'\"]*)['\"]", s)
    if not m:
        raise SystemExit('cannot find %s in site/vendor/pglite-assets.js' % key)
    return base64.b64decode(m.group(1))


def build_site():
    os.makedirs(SITE, exist_ok=True)
    for f in APP_FILES:
        shutil.copyfile(os.path.join(SRC, f), os.path.join(SITE, f))
    missing = [f for f in ['vendor/pglite-bundle.js', 'vendor/pglite-assets.js', 'vendor/PGLITE-LICENSE.txt'] if not os.path.exists(os.path.join(SITE, f))]
    if missing:
        raise SystemExit('missing vendored engine files: %s (see README.md, Rebuilding the engine)' % missing)
    write(os.path.join(SITE, 'feed.xml'), atom_feed('', include_guides=False))
    print('built site:', ', '.join(sorted(os.listdir(SITE))))


ENGINE_LOADER = """/* HTTP build engine loader (BD-022): fetch PGlite assets as separate binary files (same origin only). */
window.SQLF_LOAD_ENGINE_ASSETS = async function () {
  async function get(path) {
    var r = await fetch(path, { credentials: 'omit', cache: 'force-cache' });
    if (!r.ok) throw new Error('Could not load ' + path + ' (HTTP ' + r.status + ')');
    return r;
  }
  var parts = await Promise.all([get('vendor/pglite.data'), get('vendor/pglite.wasm'), get('vendor/initdb.wasm')]);
  var fsBundle = await parts[0].blob();
  var wasm = await WebAssembly.compile(await parts[1].arrayBuffer());
  var initdb = await WebAssembly.compile(await parts[2].arrayBuffer());
  return { fsBundle: fsBundle, wasm: wasm, initdb: initdb };
};
"""

WEB_CONFIG_JS = r"""/* HTTP build runtime (BD-022). Configuration is written by build.py into config.js. */
(function () {
  'use strict';
  var cfg = window.SQLF_WEB_CONFIG || {};
  var st = document.getElementById('telemetry-state');
  if (cfg.telemetryEndpoint) {
    Beacon.configure({
      mode: 'send', endpoint: cfg.telemetryEndpoint,
      transport: function (endpoint, evt) {
        // Only the allow-listed event object is sent. No cookies or credentials are attached.
        fetch(endpoint, {
          method: 'POST', mode: 'cors', credentials: 'omit', keepalive: true,
          referrerPolicy: 'no-referrer',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(evt)
        }).catch(function () { /* telemetry failure must never break the page */ });
      }
    });
    if (st) st.textContent = 'Telemetry is enabled on this deployment: anonymous daily aggregate counters are sent to ' + cfg.telemetryEndpoint + '. Zero cookies, browser storage, IP addresses, or personal data are collected.';
  } else if (st) {
    st.textContent = 'Telemetry is currently disabled on this deployment: nothing leaves this page.';
  }
  if (cfg.communityUrl && /^https:\/\//.test(cfg.communityUrl)) {
    var slot = document.getElementById('community-slot'), link = document.getElementById('community-link');
    if (slot && link) { link.href = cfg.communityUrl; link.textContent = cfg.communityUrl; slot.hidden = false; }
  }
  var feed = document.getElementById('feed-slot');
  if (feed) feed.hidden = false;
})();
"""

SUMMARIES = {
    'dup-import': 'A retried overnight import duplicated webshop orders and inflated daily revenue. Investigate with SQL and repair the data.',
    'missing-index': 'A customer order-history lookup times out on 60,000 orders. Use EXPLAIN to diagnose and fix the missing index.',
    'failed-migration': 'A migration run without a transaction left orphaned ledger rows and never added the foreign key. Repair and complete it.',
}

INCIDENT_GUIDES = [
    {
        'slug': 'duplicate-rows-retried-import',
        'scenario_id': 'dup-import',
        'scenario_num': 1,
        'short_title': 'Duplicate rows after a retried import',
        'title': 'PostgreSQL Incident Guide: Duplicate Rows After a Retried Import',
        'description': 'How to diagnose and safely deduplicate PostgreSQL rows created by a retried non-idempotent import job without losing legitimate orders.',
        'symptom': 'The daily_revenue reporting view suddenly reports roughly double the revenue of the upstream webshop export after an overnight ETL import timed out and retried automatically.',
        'root_cause': 'The orders table has a surrogate primary key (id) but no UNIQUE constraint on the upstream business key (external_id). When the batch job retried without ON CONFLICT DO NOTHING, previously inserted orders were written a second (or third) time with higher id values.',
        'diagnostic_sql': (
            "-- 1. Find duplicated business keys and how many extra rows exist\n"
            "SELECT external_id, count(*) AS copies, min(id) AS keep_id, max(id) AS latest_id\n"
            "FROM orders\n"
            "GROUP BY external_id\n"
            "HAVING count(*) > 1\n"
            "ORDER BY external_id;\n\n"
            "-- 2. Verify whether duplicate copies have identical payloads before deleting\n"
            "SELECT id, external_id, customer_id, amount_eur, ordered_at\n"
            "FROM orders\n"
            "WHERE external_id IN (\n"
            "  SELECT external_id FROM orders GROUP BY external_id HAVING count(*) > 1\n"
            ")\n"
            "ORDER BY external_id, id;"
        ),
        'repair_sql': (
            "BEGIN;\n"
            "-- Delete only duplicate copies, keeping the earliest row (lowest id) per external_id\n"
            "DELETE FROM orders o\n"
            "USING orders keep\n"
            "WHERE o.external_id = keep.external_id\n"
            "  AND keep.id < o.id;\n\n"
            "-- Verify revenue and order counts match the upstream export before committing\n"
            "SELECT day, order_count, revenue_eur FROM daily_revenue ORDER BY day;\n"
            "COMMIT;"
        ),
        'prevention': 'Add a UNIQUE constraint on orders(external_id) and make the importer idempotent with INSERT INTO orders (...) VALUES (...) ON CONFLICT (external_id) DO NOTHING so retries are always safe.',
    },
    {
        'slug': 'missing-index-explain-seq-scan',
        'scenario_id': 'missing-index',
        'scenario_num': 2,
        'short_title': 'Slow lookup & Seq Scan diagnosed with EXPLAIN',
        'title': 'PostgreSQL Incident Guide: Fixing a Slow Lookup and Seq Scan with EXPLAIN',
        'description': 'How to use PostgreSQL EXPLAIN to spot a sequential scan and sort bottleneck on an orders table and fix it with the right composite B-tree index.',
        'symptom': 'A customer order-history endpoint slows down and hits statement timeouts as the orders table grows to 60,000+ rows, even though each customer only owns a handful of orders.',
        'root_cause': 'PostgreSQL does not automatically index foreign-key columns. Filtering by customer_id and sorting by created_at DESC without a supporting index forces a full Seq Scan over every row followed by a Sort step.',
        'diagnostic_sql': (
            "-- Inspect the actual query plan and buffer/cost profile\n"
            "EXPLAIN (ANALYZE, BUFFERS)\n"
            "SELECT id, status, amount_eur, created_at\n"
            "FROM orders\n"
            "WHERE customer_id = 1234\n"
            "ORDER BY created_at DESC;\n\n"
            "-- List existing indexes on the orders table\n"
            "SELECT indexname, indexdef\n"
            "FROM pg_indexes\n"
            "WHERE tablename = 'orders';"
        ),
        'repair_sql': (
            "-- Create a composite B-tree index matching the WHERE filter and ORDER BY direction\n"
            "CREATE INDEX idx_orders_customer_created\n"
            "  ON orders (customer_id, created_at DESC);\n\n"
            "-- Refresh planner statistics and verify the plan switches to an Index Scan\n"
            "ANALYZE orders;\n"
            "EXPLAIN (ANALYZE, BUFFERS)\n"
            "SELECT id, status, amount_eur, created_at\n"
            "FROM orders\n"
            "WHERE customer_id = 1234\n"
            "ORDER BY created_at DESC;"
        ),
        'prevention': 'Index foreign-key access paths that serve customer-facing queries, use CREATE INDEX CONCURRENTLY in live production databases to avoid blocking writes, and monitor top total-time queries in pg_stat_statements.',
    },
    {
        'slug': 'half-applied-migration-orphaned-fk',
        'scenario_id': 'failed-migration',
        'scenario_num': 3,
        'short_title': 'Half-applied migration & orphaned foreign key',
        'title': 'PostgreSQL Incident Guide: Repairing a Half-Applied Migration and Orphaned Foreign Key',
        'description': 'How to find orphaned foreign-key rows left by a non-transactional PostgreSQL migration, reconcile them safely, and add the missing FOREIGN KEY constraint.',
        'symptom': 'A schema migration that intended to add ledger_entries.account_id -> accounts(id) failed halfway without rolling back, leaving no foreign key constraint and legacy rows referencing a merged account ID.',
        'root_cause': 'The migration ran outside an explicit transaction and assumed all historical rows in ledger_entries pointed to existing rows in accounts. When ADD CONSTRAINT FOREIGN KEY ran, PostgreSQL rejected it because account_id = 9 no longer existed in accounts.',
        'diagnostic_sql': (
            "-- 1. Find all orphaned ledger_entries rows whose account_id is missing from accounts\n"
            "SELECT l.id, l.account_id, l.amount_eur, l.memo, l.booked_at\n"
            "FROM ledger_entries l\n"
            "LEFT JOIN accounts a ON a.id = l.account_id\n"
            "WHERE a.id IS NULL\n"
            "ORDER BY l.id;\n\n"
            "-- 2. Confirm whether any foreign key constraint currently exists\n"
            "SELECT conname, pg_get_constraintdef(oid)\n"
            "FROM pg_constraint\n"
            "WHERE conrelid = 'ledger_entries'::regclass AND contype = 'f';"
        ),
        'repair_sql': (
            "BEGIN;\n"
            "-- Re-point orphaned rows from merged account 9 to Operating account 1\n"
            "UPDATE ledger_entries\n"
            "SET account_id = 1\n"
            "WHERE account_id = 9;\n\n"
            "-- Add the enforced foreign key constraint now that referential integrity holds\n"
            "ALTER TABLE ledger_entries\n"
            "  ADD CONSTRAINT ledger_entries_account_id_fkey\n"
            "  FOREIGN KEY (account_id) REFERENCES accounts(id);\n"
            "COMMIT;"
        ),
        'prevention': 'PostgreSQL supports transactional DDL: wrap migrations in BEGIN ... COMMIT so failures roll back cleanly. On large production tables, use ADD CONSTRAINT ... NOT VALID followed by VALIDATE CONSTRAINT to avoid long AccessExclusive locks.',
    },
]


def atom_feed(site_url, include_guides=False):
    base = site_url.rstrip('/') + '/' if site_url else ''
    self_url = base + 'feed.xml' if base else 'feed.xml'
    alt = base if base else './'
    meta = re.findall(r"id: '([a-z-]+)', n: (\d+),\s*title: '([^']+)'", read(os.path.join(SRC, 'scenarios.js')))
    if len(meta) != 3:
        raise SystemExit('expected 3 scenarios for feed, found %d' % len(meta))
    entries = []
    for sid, n, title in meta:
        link = (base if base else './') + '#' + sid
        entries.append(
            '  <entry>\n'
            '    <title>Scenario %s: %s</title>\n'
            '    <id>urn:sql-forensics:scenario:%s</id>\n'
            '    <link href="%s"/>\n'
            '    <updated>2026-12-20T00:00:00Z</updated>\n'
            '    <summary>%s</summary>\n'
            '  </entry>\n' % (escape(n), escape(title), escape(sid), escape(link, {'"': '&quot;'}), escape(SUMMARIES.get(sid, title))))
    if include_guides:
        for g in INCIDENT_GUIDES:
            link = (base if base else './') + 'incidents/' + g['slug'] + '.html'
            entries.append(
                '  <entry>\n'
                '    <title>%s</title>\n'
                '    <id>urn:sql-forensics:guide:%s</id>\n'
                '    <link href="%s"/>\n'
                '    <updated>2026-12-20T00:00:00Z</updated>\n'
                '    <summary>%s</summary>\n'
                '  </entry>\n' % (escape(g['title']), escape(g['slug']), escape(link, {'"': '&quot;'}), escape(g['description'])))
    return ('<?xml version="1.0" encoding="utf-8"?>\n'
            '<feed xmlns="http://www.w3.org/2005/Atom">\n'
            '  <title>SQL Forensics: production incident practice scenarios</title>\n'
            '  <subtitle>Browser-native PostgreSQL troubleshooting scenarios, graded by a real PostgreSQL engine. Synthetic training data only.</subtitle>\n'
            '  <id>urn:sql-forensics:feed</id>\n'
            '  <link rel="self" href="%s"/>\n'
            '  <link rel="alternate" href="%s"/>\n'
            '  <updated>2026-12-20T00:00:00Z</updated>\n'
            '  <author><name>SQL Forensics</name></author>\n'
            '%s</feed>\n' % (escape(self_url, {'"': '&quot;'}), escape(alt, {'"': '&quot;'}), ''.join(entries)))


def robots_txt(site_url):
    lines = ['User-agent: *', 'Allow: /']
    if site_url:
        lines.append('Sitemap: ' + site_url.rstrip('/') + '/sitemap.xml')
    return '\n'.join(lines) + '\n'


def sitemap_xml(site_url):
    base = (site_url.rstrip('/') + '/') if site_url else 'https://sql-forensics.pages.dev/'
    meta = re.findall(r"id: '([a-z-]+)', n: (\d+),\s*title: '([^']+)'", read(os.path.join(SRC, 'scenarios.js')))
    urls = (
        [base]
        + [base + 'incidents/' + g['slug'] + '.html' for g in INCIDENT_GUIDES]
        + [base + '#' + sid for sid, _, _ in meta]
        + [base + 'feed.xml']
    )
    items = ''.join(
        '  <url>\n    <loc>%s</loc>\n    <lastmod>2026-12-20</lastmod>\n  </url>\n' % escape(u)
        for u in urls
    )
    return ('<?xml version="1.0" encoding="utf-8"?>\n'
            '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
            '%s</urlset>\n' % items)


def seo_head_tags(site_url):
    base = (site_url.rstrip('/') + '/') if site_url else 'https://sql-forensics.pages.dev/'
    desc = ('Practice real PostgreSQL production incident forensics in your browser. '
            '3 graded troubleshooting scenarios powered by local WebAssembly PostgreSQL. Free, no signup, zero cookies.')
    ld = {
        '@context': 'https://schema.org',
        '@type': 'WebApplication',
        'name': 'SQL Forensics',
        'url': base,
        'applicationCategory': 'DeveloperApplication',
        'operatingSystem': 'Any (WebAssembly browser)',
        'isAccessibleForFree': True,
        'offers': {'@type': 'Offer', 'price': '0', 'priceCurrency': 'USD'},
        'description': desc,
    }
    return (
        '<meta name="description" content="' + escape(desc, {'"': '&quot;'}) + '">\n'
        '<link rel="canonical" href="' + escape(base, {'"': '&quot;'}) + '">\n'
        '<meta property="og:type" content="website">\n'
        '<meta property="og:title" content="SQL Forensics - Browser-Native PostgreSQL Incident Practice">\n'
        '<meta property="og:description" content="' + escape(desc, {'"': '&quot;'}) + '">\n'
        '<meta property="og:url" content="' + escape(base, {'"': '&quot;'}) + '">\n'
        '<meta name="twitter:card" content="summary">\n'
        '<meta name="twitter:title" content="SQL Forensics - Browser-Native PostgreSQL Incident Practice">\n'
        '<meta name="twitter:description" content="' + escape(desc, {'"': '&quot;'}) + '">\n'
        '<link rel="alternate" type="application/atom+xml" title="SQL Forensics scenarios" href="feed.xml">\n'
        '<script type="application/ld+json">' + json.dumps(ld, separators=(',', ':')) + '</script>\n'
        '</head>'
    )


def incident_page_html(guide, cfg):
    base = (cfg['site_url'].rstrip('/') + '/') if cfg['site_url'] else 'https://sql-forensics.pages.dev/'
    canonical = base + 'incidents/' + guide['slug'] + '.html'
    cta_href = '../?ref=search#' + guide['scenario_id']
    ld = {
        '@context': 'https://schema.org',
        '@type': 'TechArticle',
        'headline': guide['title'],
        'description': guide['description'],
        'url': canonical,
        'datePublished': '2026-12-20',
        'dateModified': '2026-12-20',
        'author': {'@type': 'Organization', 'name': 'SQL Forensics'},
        'isAccessibleForFree': True,
    }
    other_links = ''.join(
        '      <a href="%s.html">%s</a>\n' % (escape(o['slug'], {'"': '&quot;'}), escape(o['short_title']))
        for o in INCIDENT_GUIDES if o['slug'] != guide['slug']
    )
    tel_note = (
        'This static guide sends zero telemetry. Launching the interactive SQL lab enables anonymous daily aggregate counters sent to <code>'
        + escape(cfg['telemetry_endpoint'])
        + '</code> with zero cookies, browser storage, IP addresses, or personal data.'
        if cfg['telemetry_endpoint']
        else 'This static guide sends zero telemetry.'
    )
    return (
        '<!doctype html>\n'
        '<html lang="en">\n'
        '<head>\n'
        '<meta charset="utf-8">\n'
        '<meta name="viewport" content="width=device-width, initial-scale=1">\n'
        '<meta name="referrer" content="no-referrer">\n'
        '<title>' + escape(guide['title']) + ' | SQL Forensics</title>\n'
        '<meta name="description" content="' + escape(guide['description'], {'"': '&quot;'}) + '">\n'
        '<link rel="canonical" href="' + escape(canonical, {'"': '&quot;'}) + '">\n'
        '<meta property="og:type" content="article">\n'
        '<meta property="og:title" content="' + escape(guide['title'], {'"': '&quot;'}) + '">\n'
        '<meta property="og:description" content="' + escape(guide['description'], {'"': '&quot;'}) + '">\n'
        '<meta property="og:url" content="' + escape(canonical, {'"': '&quot;'}) + '">\n'
        '<meta name="twitter:card" content="summary">\n'
        '<meta name="twitter:title" content="' + escape(guide['title'], {'"': '&quot;'}) + '">\n'
        '<meta name="twitter:description" content="' + escape(guide['description'], {'"': '&quot;'}) + '">\n'
        '<link rel="icon" href="data:,">\n'
        '<link rel="stylesheet" href="../style.css">\n'
        '<link rel="alternate" type="application/atom+xml" title="SQL Forensics scenarios" href="../feed.xml">\n'
        '<script type="application/ld+json">' + json.dumps(ld, separators=(',', ':')) + '</script>\n'
        '</head>\n'
        '<body>\n'
        '<header>\n'
        '  <h1>' + escape(guide['title']) + '</h1>\n'
        '  <p>Concise PostgreSQL troubleshooting runbook paired with a free, browser-native live PostgreSQL practice scenario.</p>\n'
        '</header>\n'
        '<div class="notice" role="note"><strong>Practice it live:</strong> No accounts, no cookies, no setup. Run real PostgreSQL 19 in your browser and verify your fix with automated grading.</div>\n'
        '<main class="guide-main">\n'
        '  <article class="guide-card">\n'
        '    <h2>Incident overview</h2>\n'
        '    <h3>Symptom</h3>\n'
        '    <p>' + escape(guide['symptom']) + '</p>\n'
        '    <h3>Root cause</h3>\n'
        '    <p>' + escape(guide['root_cause']) + '</p>\n'
        '    <h3>Diagnostic SQL</h3>\n'
        '    <pre><code>' + escape(guide['diagnostic_sql']) + '</code></pre>\n'
        '    <h3>Safe repair pattern</h3>\n'
        '    <pre><code>' + escape(guide['repair_sql']) + '</code></pre>\n'
        '    <h3>Prevention</h3>\n'
        '    <p>' + escape(guide['prevention']) + '</p>\n'
        '    <p><a class="guide-cta" href="' + escape(cta_href, {'"': '&quot;'}) + '">Launch Scenario ' + str(guide['scenario_num']) + ' in live PostgreSQL (in-browser, free)</a></p>\n'
        '    <nav class="guide-nav" aria-label="More incident guides">\n'
        '      <a href="../?ref=search">All 3 interactive scenarios</a>\n'
        + other_links +
        '    </nav>\n'
        '  </article>\n'
        '</main>\n'
        '<footer>\n'
        '  <section class="privacy" aria-labelledby="privacy-title">\n'
        '    <h2 id="privacy-title">Privacy &amp; Licensing</h2>\n'
        '    <ul>\n'
        '      <li><strong>Zero cookies and zero browser storage.</strong> No cookies, no localStorage, no sessionStorage, and no personal data.</li>\n'
        '      <li><strong>Telemetry:</strong> ' + tel_note + '</li>\n'
        '      <li><strong>Synthetic training data.</strong> All tables, values, and incidents are fictional training examples.</li>\n'
        '      <li><strong>Licensing.</strong> The interactive lab runs PGlite 0.6.3 (PostgreSQL compiled to WebAssembly) under the Apache License 2.0: <a href="../vendor/PGLITE-LICENSE.txt">vendor/PGLITE-LICENSE.txt</a>.</li>\n'
        '    </ul>\n'
        '    <p class="muted"><a href="../feed.xml" type="application/atom+xml">Atom feed of scenarios and guides</a></p>\n'
        '  </section>\n'
        '</footer>\n'
        '</body>\n'
        '</html>\n'
    )


def footer_guides_html():
    items = ''.join(
        '      <li><a href="incidents/%s.html">%s</a></li>\n' % (escape(g['slug'], {'"': '&quot;'}), escape(g['short_title']))
        for g in INCIDENT_GUIDES
    )
    return (
        '    <div class="guides-footer">\n'
        '      <p><strong>Incident debugging guides:</strong></p>\n'
        '      <ul>\n'
        + items +
        '      </ul>\n'
        '    </div>\n'
    )


def build_web(cfg):
    if os.path.isdir(WEB):
        shutil.rmtree(WEB)
    os.makedirs(os.path.join(WEB, 'vendor'))
    os.makedirs(os.path.join(WEB, 'incidents'))
    for f in ['style.css', 'scenarios.js', 'beacon.js', 'app.js']:
        shutil.copyfile(os.path.join(SRC, f), os.path.join(WEB, f))
    shutil.copyfile(os.path.join(VENDOR, 'pglite-bundle.js'), os.path.join(WEB, 'vendor', 'pglite-bundle.js'))
    shutil.copyfile(os.path.join(VENDOR, 'PGLITE-LICENSE.txt'), os.path.join(WEB, 'vendor', 'PGLITE-LICENSE.txt'))
    for key, fn in [('__PGLITE_FSB__', 'pglite.data'), ('__PGLITE_WASM__', 'pglite.wasm'), ('__PGLITE_INIT__', 'initdb.wasm')]:
        with open(os.path.join(WEB, 'vendor', fn), 'wb') as f:
            f.write(embedded_asset(key))

    html = read(os.path.join(SRC, 'index.html'))
    html = html.replace('<title>SQL Forensics - local private test build</title>', '<title>SQL Forensics - production incident practice</title>')
    old_notice = '<div class="notice" role="note"><strong>Local private test build.</strong> Not published. No accounts, no tracking, no personal data: nothing you type or answer leaves this page.</div>'
    if old_notice not in html:
        raise SystemExit('notice block not found in src/index.html')
    html = html.replace(old_notice, '<div class="notice" role="note"><strong>Free practice experiment.</strong> No accounts, no cookies, no personal data. Optional feedback is counted anonymously in aggregate only (see Privacy &amp; Licensing below).</div>')
    html = html.replace('<script src="vendor/pglite-assets.js"></script>', '<script src="engine-loader.js"></script>')
    html = html.replace('<script src="app.js"></script>', '<script src="config.js"></script>\n<script src="web-config.js"></script>\n<script src="app.js"></script>')
    old_tel_state = '<span id="telemetry-state">Telemetry is disabled in this local build: nothing leaves this page.</span>'
    if old_tel_state not in html:
        raise SystemExit('telemetry-state span not found in src/index.html')
    if cfg['telemetry_endpoint']:
        html = html.replace(
            'Anonymous aggregate counters (only when telemetry is enabled):',
            'Anonymous aggregate counters (enabled on this live deployment):'
        )
        html = html.replace(
            old_tel_state,
            '<span id="telemetry-state">Telemetry is enabled on this deployment: anonymous daily aggregate counters are sent to <code>'
            + escape(cfg['telemetry_endpoint'])
            + '</code>. Zero cookies, browser storage, IP addresses, or personal data are collected.</span>'
        )
    else:
        html = html.replace(
            old_tel_state,
            '<span id="telemetry-state">Telemetry is currently disabled on this deployment: nothing leaves this page.</span>'
        )
    feed_marker = '    <p class="muted" id="feed-slot" hidden>'
    if feed_marker not in html:
        raise SystemExit('feed-slot marker not found in src/index.html')
    html = html.replace(feed_marker, footer_guides_html() + feed_marker)
    html = html.replace('</head>', seo_head_tags(cfg['site_url']))
    if ('Local private test build' in html or 'pglite-assets.js' in html
            or 'disabled in this local build' in html or 'stays in this page only' in html):
        raise SystemExit('web index transform failed')
    write(os.path.join(WEB, 'index.html'), html)
    for g in INCIDENT_GUIDES:
        write(os.path.join(WEB, 'incidents', g['slug'] + '.html'), incident_page_html(g, cfg))
    write(os.path.join(WEB, 'engine-loader.js'), ENGINE_LOADER)
    write(os.path.join(WEB, 'web-config.js'), WEB_CONFIG_JS)
    write(os.path.join(WEB, 'config.js'), '/* Generated by build.py. Set values in deploy-config.json or via CLI flags. */\n'
          'window.SQLF_WEB_CONFIG = ' + json.dumps({'telemetryEndpoint': cfg['telemetry_endpoint'], 'communityUrl': cfg['community_url']}) + ';\n')
    write(os.path.join(WEB, 'feed.xml'), atom_feed(cfg['site_url'], include_guides=True))
    write(os.path.join(WEB, 'robots.txt'), robots_txt(cfg['site_url']))
    write(os.path.join(WEB, 'sitemap.xml'), sitemap_xml(cfg['site_url']))
    headers = (
          '/*\n'
          '  Content-Security-Policy: ' + CSP + '\n'
          '  X-Content-Type-Options: nosniff\n'
          '  Referrer-Policy: strict-origin-when-cross-origin\n'
          '  X-Frame-Options: DENY\n'
          '  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=()\n'
          '\n'
          '/vendor/*\n'
          '  Cache-Control: public, max-age=86400\n'
          '\n'
          '/feed.xml\n'
          '  Content-Type: application/atom+xml; charset=utf-8\n'
          '\n'
          '/sitemap.xml\n'
          '  Content-Type: application/xml; charset=utf-8\n'
          '\n'
          '/robots.txt\n'
          '  Content-Type: text/plain; charset=utf-8\n'
    )
    if cfg['indexnow_verification']:
        idx_name = cfg['indexnow_verification'] + '.txt'
        write(os.path.join(WEB, idx_name), cfg['indexnow_verification'])
        headers += '\n/' + idx_name + '\n  Content-Type: text/plain; charset=utf-8\n'
    write(os.path.join(WEB, '_headers'), headers)
    files = []
    for d, _, fs in os.walk(WEB):
        for fn in fs:
            p = os.path.join(d, fn)
            files.append((os.path.relpath(p, WEB), os.path.getsize(p)))
    print('built web-deploy:')
    for f in sorted(files):
        print('  %s (%d B)' % f)


if __name__ == '__main__':
    build_site()
    build_web(load_config())
