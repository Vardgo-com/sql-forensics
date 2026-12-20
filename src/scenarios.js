/* SQL Forensics local test artifact: scenario definitions + deterministic grading.
 * Works in the browser (window.SQLF) and in Node (module.exports).
 * The engine (PGlite, real PostgreSQL compiled to WASM) is injected by the caller. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SQLF = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function norm(v) {
    if (v === null || v === undefined) return null;
    if (v instanceof Date) return v.toISOString();
    if (typeof v === 'object') return JSON.stringify(v);
    return String(v);
  }
  function rowsNorm(rows) { return rows.map(r => Object.values(r).map(norm)); }
  async function q(db, sql) { return (await db.query(sql)).rows; }
  async function scalar(db, sql) { const r = await q(db, sql); return r.length ? Object.values(r[0])[0] : undefined; }
  function sameSet(actual, expected) {
    const a = actual.map(r => r.join('|')).sort(), e = expected.map(r => r.join('|')).sort();
    return a.length === e.length && a.every((x, i) => x === e[i]);
  }

  // ---------- Scenario 1: duplicate rows from a retried import ----------
  const S1_SEED = `
CREATE TABLE customers (
  id integer PRIMARY KEY,
  name text NOT NULL
);
CREATE TABLE orders (
  id integer PRIMARY KEY,
  external_id text NOT NULL,
  customer_id integer NOT NULL REFERENCES customers(id),
  amount_eur numeric(10,2) NOT NULL,
  ordered_at timestamptz NOT NULL
);
CREATE VIEW daily_revenue AS
  SELECT (ordered_at AT TIME ZONE 'UTC')::date AS day,
         count(*) AS order_count,
         sum(amount_eur) AS revenue_eur
  FROM orders GROUP BY 1;
INSERT INTO customers VALUES (1,'Nordlys ApS'),(2,'Bianchi SRL'),(3,'Keller GmbH'),(4,'Moreau SAS'),(5,'Silva Lda');
INSERT INTO orders VALUES
 (101,'WC-58201',1,120.00,'2026-12-14 08:12+00'),
 (102,'WC-58202',2, 49.90,'2026-12-14 09:03+00'),
 (103,'WC-58203',3,310.00,'2026-12-14 10:41+00'),
 (104,'WC-58204',1, 75.50,'2026-12-14 11:15+00'),
 (105,'WC-58205',4,220.00,'2026-12-14 13:27+00'),
 (106,'WC-58206',5, 18.00,'2026-12-14 14:02+00'),
 (107,'WC-58207',2, 99.00,'2026-12-14 15:48+00'),
 (108,'WC-58208',3, 64.25,'2026-12-14 17:31+00'),
 (109,'WC-58209',4,150.00,'2026-12-14 19:10+00'),
 (110,'WC-58210',5, 42.00,'2026-12-14 21:55+00'),
 (111,'WC-58203',3,310.00,'2026-12-14 10:41+00'),
 (112,'WC-58205',4,220.00,'2026-12-14 13:27+00'),
 (113,'WC-58205',4,220.00,'2026-12-14 13:27+00'),
 (114,'WC-58209',4,150.00,'2026-12-14 19:10+00'),
 (115,'WC-58201',1,120.00,'2026-12-14 08:12+00');
`;
  const S1_EXPECTED = [
    ['WC-58201','1','120.00'],['WC-58202','2','49.90'],['WC-58203','3','310.00'],['WC-58204','1','75.50'],
    ['WC-58205','4','220.00'],['WC-58206','5','18.00'],['WC-58207','2','99.00'],['WC-58208','3','64.25'],
    ['WC-58209','4','150.00'],['WC-58210','5','42.00']
  ];

  // ---------- Scenario 2: slow lookup, missing index ----------
  const S2_SEED = `
CREATE TABLE customers (
  id integer PRIMARY KEY,
  email text NOT NULL,
  country char(2) NOT NULL
);
CREATE TABLE orders (
  id integer PRIMARY KEY,
  customer_id integer NOT NULL REFERENCES customers(id),
  status text NOT NULL CHECK (status IN ('paid','shipped','refunded','cancelled')),
  amount_eur numeric(10,2) NOT NULL,
  created_at timestamptz NOT NULL
);
INSERT INTO customers SELECT g, 'customer' || g || '@example.test', (ARRAY['DK','DE','IT','FR','PT'])[1 + g % 5]
  FROM generate_series(1, 4000) g;
INSERT INTO orders SELECT g, 1 + (g * 7919) % 4000, (ARRAY['paid','shipped','shipped','refunded','cancelled'])[1 + g % 5],
  ((g * 37) % 40000) / 100.0 + 0.99, timestamptz '2026-10-01 00:00+00' + (g * interval '1 minute')
  FROM generate_series(1, 60000) g;
ANALYZE;
`;
  const S2_LOOKUP = "SELECT id, status, amount_eur, created_at FROM orders WHERE customer_id = 1234 ORDER BY created_at DESC";
  let s2Baseline = null;

  // ---------- Scenario 3: failed, non-transactional migration ----------
  const S3_SEED = `
CREATE TABLE accounts (
  id integer PRIMARY KEY,
  name text NOT NULL,
  balance_eur numeric(12,2) NOT NULL
);
CREATE TABLE ledger_entries (
  id integer PRIMARY KEY,
  account_id integer NOT NULL,
  amount_eur numeric(12,2) NOT NULL,
  memo text NOT NULL,
  booked_at timestamptz NOT NULL
);
-- Migration 0042 (intended): add ledger_entries.account_id -> accounts.id FK and tag legacy rows.
-- It ran WITHOUT a transaction and stopped halfway.
INSERT INTO accounts VALUES (1,'Operating', 4820.00),(2,'Payroll', 12300.00),(3,'Tax reserve', 3150.00),(4,'Vendor escrow', 980.00);
INSERT INTO ledger_entries VALUES
 (1, 1,  2500.00, 'legacy: customer payment',   '2026-11-02 09:00+00'),
 (2, 1,  -430.00, 'legacy: vendor invoice',     '2026-11-03 10:00+00'),
 (3, 2, -1800.00, 'legacy: salaries',           '2026-11-25 12:00+00'),
 (4, 3,   900.00, 'legacy: VAT set-aside',      '2026-11-30 16:00+00'),
 (5, 4,   980.00, 'legacy: escrow funding',     '2026-12-01 08:30+00'),
 (6, 2,  4200.00, 'migrated: payroll top-up',   '2026-12-05 09:00+00'),
 (7, 9,  -150.00, 'legacy: refund (acct 9 merged into 1)', '2026-11-10 11:00+00'),
 (8, 1,   320.00, 'migrated: customer payment', '2026-12-06 14:00+00'),
 (9, 9,   -75.00, 'legacy: refund (acct 9 merged into 1)', '2026-11-18 15:00+00'),
 (10, 3, -260.00, 'migrated: VAT payment',      '2026-12-10 10:00+00'),
 (11, 9,   40.00, 'legacy: refund reversal (acct 9 merged into 1)', '2026-11-21 09:45+00'),
 (12, 4, -120.00, 'migrated: escrow release',   '2026-12-11 13:00+00');
`;
  const S3_EXPECTED_LEDGER = [
    ['1','1','2500.00'],['2','1','-430.00'],['3','2','-1800.00'],['4','3','900.00'],['5','4','980.00'],['6','2','4200.00'],
    ['7','1','-150.00'],['8','1','320.00'],['9','1','-75.00'],['10','3','-260.00'],['11','1','40.00'],['12','4','-120.00']
  ];
  const S3_EXPECTED_BAL = [['1','4820.00'],['2','12300.00'],['3','3150.00'],['4','980.00']];

  const scenarios = [
    {
      id: 'dup-import', n: 1,
      title: 'Inflated daily revenue after a retried import',
      brief: [
        'On 15 Dec 2026 the finance team reported that the daily revenue dashboard for 14 Dec shows <strong>&euro;2,168.65</strong>, but the webshop&rsquo;s own export for that day totals <strong>&euro;1,148.65</strong>.',
        'The overnight job that imports webshop orders into the <code>orders</code> table timed out once that night and was retried automatically. The dashboard reads the <code>daily_revenue</code> view.',
        '<strong>Your task:</strong> investigate, then repair the database so that the revenue figures are correct again and the original, legitimate orders are preserved. Investigate freely with SELECT queries before you change anything.'
      ],
      schema: ['customers(id, name)', 'orders(id, external_id, customer_id, amount_eur, ordered_at)', 'view daily_revenue(day, order_count, revenue_eur)'],
      preview: 'SELECT day::text AS day, order_count, revenue_eur FROM daily_revenue ORDER BY day',
      hint: 'Pick one webshop order number (<code>external_id</code>) and count how many rows in <code>orders</code> carry it. Then compare those rows column by column. Which column tells two otherwise identical copies apart, and how would you keep only one of them?',
      seed: S1_SEED,
      reference: 'DELETE FROM orders o USING orders keep WHERE o.external_id = keep.external_id AND keep.id < o.id;',
      wrong: [
        { name: 'delete every row sharing a duplicated external_id', sql: 'DELETE FROM orders WHERE external_id IN (SELECT external_id FROM orders GROUP BY external_id HAVING count(*) > 1);' },
        { name: 'delete all orders', sql: 'DELETE FROM orders;' },
        { name: 'edit the view to hide duplicates but leave data corrupt', sql: "CREATE OR REPLACE VIEW daily_revenue AS SELECT (ordered_at AT TIME ZONE 'UTC')::date AS day, count(DISTINCT external_id) AS order_count, 1148.65::numeric AS revenue_eur FROM orders GROUP BY 1;" }
      ],
      alternatives: [
        { name: 'dedupe + unique constraint', sql: 'DELETE FROM orders a WHERE a.id > (SELECT min(b.id) FROM orders b WHERE b.external_id = a.external_id); ALTER TABLE orders ADD CONSTRAINT orders_external_id_key UNIQUE (external_id);' },
        { name: 'keep highest id', sql: 'DELETE FROM orders WHERE id NOT IN (SELECT max(id) FROM orders GROUP BY external_id);' }
      ],
      async grade(db) {
        const checks = [];
        const rows = rowsNorm(await q(db, 'SELECT external_id, customer_id, amount_eur FROM orders'));
        const dups = await q(db, 'SELECT external_id FROM orders GROUP BY external_id HAVING count(*) > 1');
        checks.push({ label: 'No webshop order (external_id) appears more than once', pass: dups.length === 0 });
        checks.push({ label: 'Exactly the 10 legitimate orders remain, with unchanged customer and amount', pass: sameSet(rows, S1_EXPECTED) });
        let rev = null;
        try { rev = rowsNorm(await q(db, 'SELECT day, revenue_eur FROM daily_revenue')); } catch (e) { rev = null; }
        checks.push({ label: 'daily_revenue reports 2026-12-14 revenue of 1148.65', pass: !!rev && rev.length === 1 && rev[0][1] !== null && Number(rev[0][1]) === 1148.65 });
        const cust = Number(await scalar(db, 'SELECT count(*) FROM customers'));
        checks.push({ label: 'Customer data untouched (5 customers)', pass: cust === 5 });
        return checks;
      }
    },
    {
      id: 'missing-index', n: 2,
      title: 'Support console timing out on customer order lookup',
      brief: [
        'Since the orders table passed ~60,000 rows, the support console has started timing out. The slow statement is the customer order history lookup:',
        '<pre class="sql">' + S2_LOOKUP.replace('1234', '$1') + ';</pre>',
        'The database log shows <code>canceling statement due to statement timeout</code> for this query during peak hours. No schema change was deployed recently.',
        '<strong>Your task:</strong> use <code>EXPLAIN</code> to find out why the lookup is slow, then change the database so PostgreSQL can answer it without reading the whole table. Do not modify the order or customer data, and do not rewrite the application query.'
      ],
      schema: ['customers(id, email, country) - 4,000 rows', 'orders(id, customer_id, status, amount_eur, created_at) - 60,000 rows'],
      preview: 'EXPLAIN ' + S2_LOOKUP,
      hint: 'Run the <code>EXPLAIN</code> shown in the incident snapshot and read the scan step underneath the Sort. Which column does the WHERE filter use, and does any index start with that column? The catalogue view <code>pg_indexes</code> lists existing indexes.',
      seed: S2_SEED,
      reference: 'CREATE INDEX orders_customer_id_idx ON orders (customer_id);',
      wrong: [
        { name: 'index on the wrong column (status)', sql: 'CREATE INDEX orders_status_idx ON orders (status);' },
        { name: 'delete most orders so the scan is cheap', sql: 'DELETE FROM orders WHERE customer_id <> 1234;' },
        { name: 'disable sequential scans for the session only', sql: 'SET enable_seqscan = off;' }
      ],
      alternatives: [
        { name: 'composite index (customer_id, created_at DESC)', sql: 'CREATE INDEX orders_cust_created_idx ON orders (customer_id, created_at DESC);' }
      ],
      async before(db) {
        if (!s2Baseline) {
          s2Baseline = {
            orders: String(await scalar(db, "SELECT md5(string_agg(id::text || ':' || customer_id || ':' || status || ':' || amount_eur || ':' || created_at, ',' ORDER BY id)) FROM orders")),
            customers: String(await scalar(db, "SELECT md5(string_agg(id::text || ':' || email || ':' || country, ',' ORDER BY id)) FROM customers"))
          };
        }
      },
      async grade(db) {
        const checks = [];
        // Grade with default planner settings so a session-level SET cannot fake an index plan.
        await db.exec('RESET ALL; ANALYZE orders;');
        const plan = (await q(db, 'EXPLAIN ' + S2_LOOKUP)).map(r => r['QUERY PLAN']).join('\n');
        const seq = /Seq Scan on (public\.)?orders\b/.test(plan);
        const idx = /(Index Scan|Index Only Scan|Bitmap Index Scan)/.test(plan);
        checks.push({ label: 'Query plan for the lookup no longer sequentially scans orders', pass: !seq, detail: plan });
        checks.push({ label: 'Query plan uses an index scan on orders', pass: idx && !seq });
        const o = String(await scalar(db, "SELECT md5(string_agg(id::text || ':' || customer_id || ':' || status || ':' || amount_eur || ':' || created_at, ',' ORDER BY id)) FROM orders"));
        const c = String(await scalar(db, "SELECT md5(string_agg(id::text || ':' || email || ':' || country, ',' ORDER BY id)) FROM customers"));
        checks.push({ label: 'Order and customer data unchanged (60,000 orders, 4,000 customers)', pass: !!s2Baseline && o === s2Baseline.orders && c === s2Baseline.customers });
        return checks;
      }
    },
    {
      id: 'failed-migration', n: 3,
      title: 'Half-applied ledger migration left orphan entries',
      brief: [
        'Migration <code>0042_ledger_fk</code> was meant to (a) move legacy ledger rows that still point at retired account <strong>9</strong> (merged into account <strong>1</strong> last month) over to account 1, and (b) add a foreign key <code>ledger_entries.account_id &rarr; accounts.id</code>.',
        'The migration was run <strong>without wrapping it in a transaction</strong>, and it stopped with an error. The account balances in <code>accounts</code> were confirmed by the bank reconciliation and are correct.',
        'The ledger no longer agrees with the accounts: the trial-balance check by account does not add up for every account.',
        '<strong>Your task:</strong> find what the migration left behind, bring the ledger into a consistent state that matches the migration&rsquo;s intent and the reconciled balances, and complete the migration so invalid references are rejected from now on. Do not change the reconciled account balances.'
      ],
      schema: ['accounts(id, name, balance_eur)', 'ledger_entries(id, account_id, amount_eur, memo, booked_at)'],
      preview: 'SELECT l.account_id, count(*) AS entries, sum(l.amount_eur) AS ledger_sum, max(a.balance_eur) AS stored_balance FROM ledger_entries l LEFT JOIN accounts a ON a.id = l.account_id GROUP BY l.account_id ORDER BY l.account_id',
      hint: 'Compare the distinct <code>account_id</code> values in <code>ledger_entries</code> with <code>accounts.id</code>. Then inspect <code>pg_constraint</code> for <code>ledger_entries</code>: did step (b) of the migration take effect? Consider what happens to earlier statements when a later statement fails and there is no transaction.',
      seed: S3_SEED,
      reference: 'BEGIN; UPDATE ledger_entries SET account_id = 1 WHERE account_id = 9; ALTER TABLE ledger_entries ADD CONSTRAINT ledger_entries_account_id_fkey FOREIGN KEY (account_id) REFERENCES accounts(id); COMMIT;',
      wrong: [
        { name: 'delete the orphan rows', sql: 'DELETE FROM ledger_entries WHERE account_id = 9; ALTER TABLE ledger_entries ADD FOREIGN KEY (account_id) REFERENCES accounts(id);' },
        { name: 'remap orphans but do not add the foreign key', sql: 'UPDATE ledger_entries SET account_id = 1 WHERE account_id = 9;' },
        { name: 'create missing account 9 instead of remapping', sql: "INSERT INTO accounts VALUES (9, 'Legacy', 0); ALTER TABLE ledger_entries ADD FOREIGN KEY (account_id) REFERENCES accounts(id);" },
        { name: 'remap to the wrong account', sql: 'UPDATE ledger_entries SET account_id = 2 WHERE account_id = 9; ALTER TABLE ledger_entries ADD FOREIGN KEY (account_id) REFERENCES accounts(id);' }
      ],
      alternatives: [
        { name: 'remap + FK NOT VALID then VALIDATE', sql: 'UPDATE ledger_entries SET account_id = 1 WHERE account_id NOT IN (SELECT id FROM accounts); ALTER TABLE ledger_entries ADD CONSTRAINT fk_le_acc FOREIGN KEY (account_id) REFERENCES accounts(id) NOT VALID; ALTER TABLE ledger_entries VALIDATE CONSTRAINT fk_le_acc;' }
      ],
      async grade(db) {
        const checks = [];
        const led = rowsNorm(await q(db, 'SELECT id, account_id, amount_eur FROM ledger_entries'));
        const orphans = Number(await scalar(db, 'SELECT count(*) FROM ledger_entries l WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE a.id = l.account_id)'));
        checks.push({ label: 'Every ledger entry references an existing account', pass: orphans === 0 });
        checks.push({ label: 'All 12 ledger entries kept; the 3 legacy account-9 entries now belong to account 1; amounts unchanged', pass: sameSet(led, S3_EXPECTED_LEDGER) });
        const bal = rowsNorm(await q(db, 'SELECT id, balance_eur FROM accounts'));
        checks.push({ label: 'Reconciled account balances and the 4 accounts unchanged', pass: sameSet(bal, S3_EXPECTED_BAL) });
        const fks = await q(db, "SELECT c.convalidated, pg_get_constraintdef(c.oid) AS def FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid WHERE t.relname = 'ledger_entries' AND c.contype = 'f'");
        const fkOk = fks.some(f => f.convalidated === true && /FOREIGN KEY \(account_id\) REFERENCES accounts\(id\)/.test(f.def));
        checks.push({ label: 'A validated foreign key ledger_entries.account_id -> accounts.id exists', pass: fkOk });
        return checks;
      }
    }
  ];

  // Execute learner SQL. Returns {ok, results:[{fields, rows, affected}], error}.
  async function runUserSql(db, sql) {
    const out = { ok: true, results: [], error: null };
    try {
      const res = await db.exec(sql);
      for (const r of res) out.results.push({ fields: (r.fields || []).map(f => f.name), rows: rowsNorm(r.rows || []), affected: r.affectedRows });
    } catch (e) {
      out.ok = false;
      out.error = (e && e.message) ? e.message : String(e);
    }
    // If the learner left the session in a FAILED transaction, roll it back so later runs and grading work.
    // An open, healthy transaction is left alone (its uncommitted changes stay visible in this session).
    try { await db.query('SELECT 1'); }
    catch (e) { try { await db.exec('ROLLBACK;'); } catch (e2) { /* ignore */ } }
    return out;
  }

  async function gradeScenario(db, scenario) {
    let checks;
    try { checks = await scenario.grade(db); }
    catch (e) { checks = [{ label: 'Grading could inspect the database (is the schema still intact?)', pass: false, detail: e.message }]; }
    return { passed: checks.length > 0 && checks.every(c => c.pass), checks };
  }

  return { scenarios, runUserSql, gradeScenario, rowsNorm };
});
