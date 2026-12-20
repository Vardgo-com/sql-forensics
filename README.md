# SQL Forensics

**Browser-native PostgreSQL incident forensics lab** — diagnose and repair realistic production database incidents locally on real PostgreSQL (PGlite/WebAssembly) with zero setup, zero signup, and zero server-side databases.

- **Live lab:** [https://sql-forensics.pages.dev/?ref=github](https://sql-forensics.pages.dev/?ref=github)
- **Community & scenario requests:** [GitHub Discussions](https://github.com/Vardgo-com/sql-forensics/discussions)
- **Atom feed:** [https://sql-forensics.pages.dev/feed.xml](https://sql-forensics.pages.dev/feed.xml)

## Incident scenarios & static debugging guides

Each scenario boots an isolated in-memory PostgreSQL 19 instance inside your browser tab via vendored **PGlite 0.6.3 (Wasm)** and grades your repair deterministically against the resulting database state:

1. **Duplicate rows from a retried import** (`dup-import`) — An overnight ETL retry duplicated webshop orders without an idempotent `UNIQUE` constraint, inflating `daily_revenue`.
   - Static guide: [Duplicate Rows After a Retried Import](https://sql-forensics.pages.dev/incidents/duplicate-rows-retried-import.html)
2. **Slow lookup & sequential scan** (`missing-index`) — A customer order-history query times out on 60,000 rows. Diagnose with `EXPLAIN` and build the right composite index (graded after `RESET ALL; ANALYZE`).
   - Static guide: [Fixing a Slow Lookup and Seq Scan with EXPLAIN](https://sql-forensics.pages.dev/incidents/missing-index-explain-seq-scan.html)
3. **Half-applied migration & orphaned foreign keys** (`failed-migration`) — A non-transactional migration left orphaned `ledger_entries` rows and failed before adding the `FOREIGN KEY` constraint.
   - Static guide: [Repairing a Half-Applied Migration and Orphaned Foreign Key](https://sql-forensics.pages.dev/incidents/half-applied-migration-orphaned-fk.html)

## Architecture

- **100% client-side execution:** Static HTML/CSS/JS + vendored PGlite 0.6.3 (`pglite.wasm`, `initdb.wasm`, `pglite.data`, Apache-2.0) served directly from Cloudflare Pages. No backend PostgreSQL cluster, no container orchestration, no login wall.
- **Two build targets (`build.py`):**
  - `site/` — Offline `file://` build with base64-embedded engine assets and telemetry disabled.
  - `web-deploy/` — HTTP deploy bundle with separate binary Wasm/data assets, strict CSP (`_headers`), static incident guides, `sitemap.xml`, and `feed.xml`.
- **Privacy-first aggregate telemetry (`worker/`):** Optional Cloudflare Worker + D1 receiver that records only allow-listed daily aggregate event counts (`page_load`, `scenario_start`, `scenario_pass`, etc.). Zero cookies, zero `localStorage`/`sessionStorage`/`IndexedDB`, zero IP storage, zero PII.

## Local build & tests

Requirements: Python 3.10+ and Node.js 18+.

```bash
npm install
python3 build.py
python3 -m unittest discover -s tests
cd worker && node --test tests/worker.test.mjs
```

To preview the HTTP deploy bundle locally (with CSP headers and local mock telemetry):

```bash
node tests/serve_web_deploy.js web-deploy 8788 --worker
```

## License & third-party notices

- SQL Forensics application source code in this repository: [MIT License](./LICENSE)
- Vendored `@electric-sql/pglite` 0.6.3 assets: Apache-2.0 License (see [NOTICE](./NOTICE) and `site/vendor/PGLITE-LICENSE.txt`)

## Transparency note

SQL Forensics (`Vardgo-com/sql-forensics`, originally published under `@Project-001-HQ`) is part of Vardgo (`@Vardgo-com`). Day-to-day maintenance, issues, pull requests, and [Discussions](https://github.com/Vardgo-com/sql-forensics/discussions) are monitored and triaged by Vardgo's automated operations account (`@vardgo-ops`).

Vardgo — A product of Emzaro ApS, Denmark.
