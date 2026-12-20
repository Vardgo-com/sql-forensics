-- SQL Forensics telemetry: daily anonymous aggregate counters (Cloudflare D1, free plan).
-- Apply: npx wrangler d1 execute sql-forensics-counts --remote --file=schema.sql
-- No IP address, User-Agent, cookie, referrer URL, identifier or free text is stored.
CREATE TABLE IF NOT EXISTS daily_counts (
  date_utc    TEXT    NOT NULL,            -- UTC day, YYYY-MM-DD
  event       TEXT    NOT NULL,            -- allow-listed event name
  scenario_id TEXT    NOT NULL DEFAULT '', -- dup-import | missing-index | failed-migration | ''
  outcome     TEXT    NOT NULL DEFAULT '', -- passed | unsolved | '' (feedback events only)
  choice      TEXT    NOT NULL DEFAULT '', -- allow-listed poll answer / bucket | ''
  ref         TEXT    NOT NULL DEFAULT '', -- hn | devto | reddit | github | direct | other
  count       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (date_utc, event, scenario_id, outcome, choice, ref)
);
