// Slack daily reports — scheduled reports posted to #packtrack-alerts.
// Env vars required:
//   SLACK_REPORTS_WEBHOOK  — Incoming Webhook URL for #packtrack-alerts (text messages)
//   SLACK_BOT_TOKEN        — xoxb-... Bot Token (for CSV file uploads)
//   SLACK_CHANNEL_ID       — Channel ID for #packtrack-alerts (e.g. C08XXXXXXXX)
//   DATABASE_URL           — Neon connection string (shared with index.js)
//
// Cron schedule (Asia/Kolkata / IST) — all Bangalore facilities only (BLR_FACILITIES):
//   21:00  — CC consumption run and auto-accept (CC_FACILITIES) — moved earlier 2026-10-15
//   00:00  — FC consumption run and auto-accept (FC_FACILITIES) — unchanged
//   PM Zero-Sum (CS-001) — fires dynamically when the audit is closed (POST /api/v1/audits), not on a cron — added 2026-10-15
//   21:05  — Audit-not-done alert (CS-001), only fires if no audit landed that day — added 2026-10-15
//   21:10  — CC/FC inventory vs prior-week avg consumption, flags 2x+ overstock — added 2026-10-15
//   09:00  — Indents Uploaded (date & facility-wise) — disabled 2026-10-15
//   15:00  — Indent Fulfillment Status (uploaded vs issued/force-completed/pending) — disabled 2026-10-15
//   21:00  — FC Dispatch vs CC GRN report (today's dispatches + backlog from earlier dates) — disabled 2026-10-15
//   CC Balance vs Audit — sendCCBalanceVsAudit() is ready; cron TBD

// Bangalore FC (9382) + all Bangalore CCs — only these run in the nightly cron.
const FC_FACILITIES = ['9382'];
const CC_FACILITIES = ['3202', '3404', '3949', '9924', '9948', '10013', '10023', '10070', '10147', '10152'];
const BLR_FACILITIES = [...FC_FACILITIES, ...CC_FACILITIES];

require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const { Pool } = require('pg');
const cron = require('node-cron');
const { runConsumption } = require('./consumptionScraper');

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
// Neon periodically kills idle connections ("terminating connection due to
// administrator command"); without this handler that error is uncaught and
// crashes the whole process (seen 2026-10-20, orphaned consumption_runs id 103).
pool.on('error', (err) => console.error('[slackReports] pool error (connection dropped, pool recovers):', err.message));

// ── Helpers ───────────────────────────────────────────────────────────────────

function displayUnit(row) {
  return row.meters_per_unit ? 'm' : row.stickers_per_roll ? 'units' : row.pieces_per_kg ? 'Kg' : row.unit;
}

function fmt(n) {
  return Number(n).toLocaleString();
}

const ISSUE_STATUS_LABEL = {
  DISPATCHED: 'Awaiting Receipt',
  PARTIALLY_RECEIVED: 'Partial',
  RECEIVED: 'Fully Completed',
  FORCE_COMPLETED: 'Force Completed',
  CANCELLED: 'Cancelled',
};

const INDENT_STATUS_LABEL = {
  PENDING: 'Pending',
  PARTIALLY_ISSUED: 'Partial',
  FULLY_ISSUED: 'Fully Issued',
  FORCE_COMPLETED: 'Force Completed',
  CANCELLED: 'Cancelled',
};

// Split text into ≤3900-char chunks on newline boundaries (Slack 4000-char limit).
function chunkText(text, max = 3900) {
  const chunks = [];
  while (text.length > max) {
    let cut = text.lastIndexOf('\n', max);
    if (cut <= 0) cut = max;
    chunks.push(text.slice(0, cut));
    text = text.slice(cut + 1);
  }
  if (text.trim()) chunks.push(text);
  return chunks;
}

// Post text via webhook (fallback when no bot token).
async function postSlack(text) {
  const webhook = process.env.SLACK_REPORTS_WEBHOOK;
  if (!webhook) { console.warn('[slackReports] SLACK_REPORTS_WEBHOOK not set'); return; }
  for (const chunk of chunkText(text)) {
    await fetch(webhook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: chunk }),
    }).catch((e) => console.error('[slackReports] Slack POST failed:', e.message));
  }
}

// Post text to a specific channel via the bot token (city-wise reports — a
// single incoming webhook can only ever post to one fixed channel, so
// per-city routing has to go through chat.postMessage instead).
async function postSlackToChannel(text, channelId) {
  const token = process.env.SLACK_BOT_TOKEN;
  if (!token) { console.warn('[slackReports] SLACK_BOT_TOKEN not set — cannot post to channel', channelId); return; }
  for (const chunk of chunkText(text)) {
    const res = await fetch('https://slack.com/api/chat.postMessage', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: channelId, text: chunk }),
    }).then((r) => r.json()).catch((e) => ({ ok: false, error: e.message }));
    if (!res.ok) console.error(`[slackReports] chat.postMessage to ${channelId} failed:`, res.error);
  }
}

// city → Slack channel_id, for cities with a channel configured (is_active, channel_id not null).
async function getCityChannelMap() {
  const { rows } = await pool.query(`SELECT city, channel_id FROM city_slack_channels WHERE is_active AND channel_id IS NOT NULL`);
  return new Map(rows.map((r) => [r.city, r.channel_id]));
}

// Track which runIds have already had a Slack report sent this process lifetime.
// Guards against double-send when both the nightly cron and the HTTP accept endpoint
// would otherwise call sendDailyConsumption for the same run.
const _reportedRunIds = new Set();

// Send a report: if bot token available, upload CSV with text as initial_comment (one message).
// If no bot token, fall back to webhook text-only post. channelIdOverride lets
// city-wise reports target a specific city's channel instead of the default one.
async function sendReport(text, csvString, filename, title, channelIdOverride = null) {
  const token = process.env.SLACK_BOT_TOKEN;
  const channelId = channelIdOverride || process.env.SLACK_CHANNEL_ID;

  if (!token || !channelId) {
    console.warn('[slackReports] SLACK_BOT_TOKEN or SLACK_CHANNEL_ID not set — posting text only via webhook');
    return postSlack(text);
  }

  const byteLength = Buffer.byteLength(csvString, 'utf8');

  const urlRes = await fetch('https://slack.com/api/files.getUploadURLExternal', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ filename, length: byteLength }).toString(),
  });
  const urlData = await urlRes.json();
  if (!urlData.ok) throw new Error(`Slack getUploadURL failed: ${urlData.error}`);

  await fetch(urlData.upload_url, {
    method: 'POST',
    headers: { 'Content-Type': 'text/csv' },
    body: csvString,
  });

  const completeRes = await fetch('https://slack.com/api/files.completeUploadExternal', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ files: [{ id: urlData.file_id, title }], channel_id: channelId, initial_comment: text }),
  });
  const completeData = await completeRes.json();
  if (!completeData.ok) throw new Error(`Slack completeUpload failed: ${completeData.error}`);
}

// Upload one or more binary files (xlsx/png/...) in a single Slack message —
// used by the reports/ engine (doi, auditLoss, variance) to post the same
// xlsx it already emails, plus colored PNGs of the summary tables (Slack
// can't render the HTML email's cell colors, an image is the only way to
// keep them), to the report's city channel. `files`: [{ buffer, filename,
// contentType }].
async function sendFilesToSlack(files, text, channelId) {
  const token = process.env.SLACK_BOT_TOKEN;
  if (!token || !channelId) { console.warn('[slackReports] SLACK_BOT_TOKEN or channelId missing — skipping Slack post'); return; }

  const uploaded = [];
  for (const f of files) {
    const urlRes = await fetch('https://slack.com/api/files.getUploadURLExternal', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ filename: f.filename, length: f.buffer.length }).toString(),
    });
    const urlData = await urlRes.json();
    if (!urlData.ok) throw new Error(`Slack getUploadURL failed for ${f.filename}: ${urlData.error}`);

    await fetch(urlData.upload_url, {
      method: 'POST',
      headers: { 'Content-Type': f.contentType },
      body: f.buffer,
    });
    uploaded.push({ id: urlData.file_id, title: f.filename });
  }

  const completeRes = await fetch('https://slack.com/api/files.completeUploadExternal', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ files: uploaded, channel_id: channelId, initial_comment: text }),
  });
  const completeData = await completeRes.json();
  if (!completeData.ok) throw new Error(`Slack completeUpload failed: ${completeData.error}`);
}

// Kept for anything still calling the single-xlsx form directly.
async function sendXlsxReport(buffer, filename, text, channelId) {
  return sendFilesToSlack([{ buffer, filename, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }], text, channelId);
}

function istDateLabel(d = new Date()) {
  return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
}

// ── Auto-accept a PENDING_REVIEW run (mirrors the HTTP accept endpoint) ───────

async function acceptRun(runId) {
  const runRes = await pool.query('SELECT * FROM consumption_runs WHERE id = $1', [runId]);
  if (!runRes.rows.length) throw new Error(`Run ${runId} not found`);
  const run = runRes.rows[0];
  if (run.status !== 'PENDING_REVIEW') throw new Error(`Run ${runId} is ${run.status}, expected PENDING_REVIEW`);

  const groups = await pool.query(`
    SELECT crl.warehouse_id, crl.material_code, m.id AS material_id,
           SUM(crl.qty_deducted) AS total_qty, ARRAY_AGG(crl.id) AS line_ids
    FROM consumption_run_lines crl
    JOIN materials m ON m.code = crl.material_code
    WHERE crl.run_id = $1 AND crl.status = 'PENDING'
    GROUP BY crl.warehouse_id, crl.material_code, m.id
  `, [runId]);

  let committed = 0;
  const movementDate = new Date(new Date(run.scraped_to).getTime() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);

  for (const g of groups.rows) {
    const totalQty = Number(g.total_qty);
    const { rows: [{ qty }] } = await pool.query(
      `SELECT COALESCE(SUM(qty_delta), 0) AS qty FROM stock_ledger WHERE warehouse_id = $1 AND material_id = $2`,
      [g.warehouse_id, g.material_id]
    );
    const lineStatus = Number(qty) - totalQty < 0 ? 'STOCK_BELOW_ZERO' : 'DEDUCTED';

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [{ id: ledgerId }] } = await client.query(
        `INSERT INTO stock_ledger (warehouse_id, material_id, movement_type, qty_delta, unit_cost, ref_table, ref_id, movement_date)
         VALUES ($1,$2,'CONSUMPTION',$3,0,'consumption_runs',$4,$5) RETURNING id`,
        [g.warehouse_id, g.material_id, -totalQty, runId, movementDate]
      );
      await client.query(
        `UPDATE consumption_run_lines SET status = $1, ledger_id = $2 WHERE id = ANY($3)`,
        [lineStatus, ledgerId, g.line_ids]
      );
      await client.query('COMMIT');
      committed += g.line_ids.length;
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally { client.release(); }
  }

  await pool.query(
    `UPDATE consumption_runs SET status = 'COMPLETED', deducted_lines = $1, completed_at = now() WHERE id = $2`,
    [committed, runId]
  );
  return committed;
}

// ── Nightly consumption run (00:00 IST) ───────────────────────────────────────
// Creates and auto-accepts a run for all facilities for the previous day.

async function runAndAcceptConsumption(facilityCodes = null) {
  const nowIst = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
  const runDate = nowIst.toISOString().slice(0, 10);
  // CC: same day as the run (no lag, since 2026-10-28). FC (and any other call): previous day.
  const isCcOnly = facilityCodes?.length > 0 && facilityCodes.every((c) => CC_FACILITIES.includes(c));
  let scrapedDate;
  if (isCcOnly) {
    scrapedDate = runDate;
  } else {
    const yest = new Date(nowIst);
    yest.setUTCDate(yest.getUTCDate() - 1);
    scrapedDate = yest.toISOString().slice(0, 10);
  }
  const facilityFilter = facilityCodes ? [...facilityCodes].sort().join(',') : null;

  // If a non-failed run already exists for today (matching same facility scope), accept or skip.
  const existing = await pool.query(
    `SELECT id, status FROM consumption_runs WHERE run_date = $1
     AND (($2::text IS NULL AND facility_filter IS NULL) OR facility_filter = $2)
     AND status NOT IN ('FAILED','CANCELLED')`,
    [runDate, facilityFilter]
  );
  if (existing.rows.length > 0) {
    const ex = existing.rows[0];
    if (ex.status === 'PENDING_REVIEW') {
      console.log(`[slackReports] Existing PENDING_REVIEW run ${ex.id} — auto-accepting`);
      await acceptRun(ex.id);
    } else {
      console.log(`[slackReports] Run for ${runDate} already in status ${ex.status} — skipping`);
    }
    return ex.id;
  }

  // Clean up stale FAILED/CANCELLED rows so the INSERT doesn't hit a unique conflict.
  await pool.query(
    `DELETE FROM consumption_run_lines WHERE run_id IN (
       SELECT id FROM consumption_runs WHERE run_date = $1 AND status IN ('FAILED','CANCELLED')
       AND (($2::text IS NULL AND facility_filter IS NULL) OR facility_filter = $2)
     )`, [runDate, facilityFilter]
  );
  await pool.query(
    `DELETE FROM consumption_runs WHERE run_date = $1 AND status IN ('FAILED','CANCELLED')
     AND (($2::text IS NULL AND facility_filter IS NULL) OR facility_filter = $2)`,
    [runDate, facilityFilter]
  );

  const { rows: [{ id: runId }] } = await pool.query(
    `INSERT INTO consumption_runs (run_date, scraped_from, scraped_to, status, facility_filter, progress_pct, progress_msg)
     VALUES ($1,$2,$2,'RUNNING',$3,0,'Starting up…') RETURNING id`,
    [runDate, scrapedDate, facilityFilter]
  );

  console.log(`[slackReports] Nightly consumption run ${runId} started for ${scrapedDate} (facilities: ${facilityFilter ?? 'all'})`);
  await runConsumption({ runId, facilityCodes, scrapedDate });
  const committed = await acceptRun(runId);
  console.log(`[slackReports] Run ${runId} accepted — ${committed} lines committed`);
  // Slack report disabled 2026-10-15 pending new report formats — consumption
  // deduction above still runs on schedule as normal, only this Slack send is off.
  // await sendDailyConsumption(runId);
  return runId;
}

// ── Report 1: FC Dispatch vs CC GRN (17:00 IST) ──────────────────────────────

async function sendFCDispatchVsCCGRN() {
  // Use IST date for "today"
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }); // YYYY-MM-DD
  const dateLabel = istDateLabel();

  const { rows } = await pool.query(`
    SELECT
      fw.name AS fc_name, fw.code AS fc_code,
      tw.name AS cc_name, tw.code AS cc_code,
      m.code  AS material_code, m.unit, m.meters_per_unit, m.stickers_per_roll,
      si.status,
      SUM(si.issued_qty) AS issued_qty,
      COALESCE(SUM(sr.received_qty), 0)  AS received_qty,
      COALESCE(SUM(sr.shortage_qty), 0)  AS shortage_qty,
      COALESCE(SUM(sr.damage_qty),   0)  AS damage_qty,
      SUM(si.issued_qty)
        - COALESCE(SUM(sr.received_qty + sr.shortage_qty + sr.damage_qty), 0) AS pending_qty,
      COALESCE(cs.on_hand_qty, 0) AS current_stock
    FROM stock_issues si
    JOIN warehouses fw  ON fw.id = si.from_warehouse_id
    JOIN warehouses tw  ON tw.id = si.to_warehouse_id
    JOIN materials  m   ON m.id  = si.material_id
    LEFT JOIN stock_receipts sr ON sr.stock_issue_id = si.id
    LEFT JOIN v_current_stock cs ON cs.warehouse_id = si.to_warehouse_id AND cs.material_id = si.material_id
    WHERE si.issue_date = $1 AND tw.code = ANY($2)
    GROUP BY fw.name, fw.code, tw.name, tw.code,
             m.code, m.unit, m.meters_per_unit, m.stickers_per_roll,
             si.status, cs.on_hand_qty
    ORDER BY tw.name, m.code
  `, [today, BLR_FACILITIES]);

  const { rows: backlogRows } = await pool.query(`
    SELECT
      fw.name AS fc_name, fw.code AS fc_code,
      tw.name AS cc_name, tw.code AS cc_code,
      m.code  AS material_code, m.unit, m.meters_per_unit, m.stickers_per_roll,
      si.status,
      TO_CHAR(MIN(si.issue_date), 'YYYY-MM-DD') AS oldest_pending_since,
      SUM(si.issued_qty) AS issued_qty,
      COALESCE(SUM(sr.received_qty), 0)  AS received_qty,
      COALESCE(SUM(sr.shortage_qty), 0)  AS shortage_qty,
      COALESCE(SUM(sr.damage_qty),   0)  AS damage_qty,
      SUM(si.issued_qty)
        - COALESCE(SUM(sr.received_qty + sr.shortage_qty + sr.damage_qty), 0) AS pending_qty
    FROM stock_issues si
    JOIN warehouses fw  ON fw.id = si.from_warehouse_id
    JOIN warehouses tw  ON tw.id = si.to_warehouse_id
    JOIN materials  m   ON m.id  = si.material_id
    LEFT JOIN stock_receipts sr ON sr.stock_issue_id = si.id
    WHERE si.issue_date < $1 AND si.status IN ('DISPATCHED','PARTIALLY_RECEIVED')
      AND tw.code = ANY($2)
    GROUP BY fw.name, fw.code, tw.name, tw.code,
             m.code, m.unit, m.meters_per_unit, m.stickers_per_roll, si.status
    ORDER BY tw.name, m.code
  `, [today, BLR_FACILITIES]);

  if (rows.length === 0 && backlogRows.length === 0) {
    return postSlack(`📦 *FC Dispatch → CC GRN Report*  |  ${dateLabel}\n_No dispatches recorded for today, and no pending items from earlier dates._`);
  }

  // Crisp summary: headline counts only, full material-level detail moves to the CSV.
  const todayCcSet = new Set(rows.map((r) => r.cc_code));
  const todayStatusCounts = {};
  for (const r of rows) todayStatusCounts[r.status] = (todayStatusCounts[r.status] || 0) + 1;
  const todaySummary = Object.entries(todayStatusCounts).map(([s, n]) => `${n} ${ISSUE_STATUS_LABEL[s] || s}`).join(' · ');

  let text = `📦 *FC Dispatch → CC GRN — ${dateLabel}*\n`;
  text += rows.length > 0
    ? `Today: ${rows.length} lines dispatched across ${todayCcSet.size} facilities · ${todaySummary}\n`
    : `Today: no dispatches recorded.\n`;

  if (backlogRows.length > 0) {
    const backlogCcSet = new Set(backlogRows.map((r) => r.cc_code));
    const oldestSince = backlogRows.reduce((min, r) => (!min || r.oldest_pending_since < min ? r.oldest_pending_since : min), null);
    text += `Backlog: ${backlogRows.length} lines still pending from earlier dates (oldest since ${oldestSince}) across ${backlogCcSet.size} facilities\n`;
  }

  text += `\nFull detail attached as CSV.`;

  let csv = 'Bucket,FC,CC,Material,Unit,Status,Dispatched,Received,Shortage,Pending,Current Stock,Pending Since\n';
  for (const r of rows) {
    const u = displayUnit(r);
    const label = ISSUE_STATUS_LABEL[r.status] || r.status;
    csv += `"Today","${r.fc_name} (${r.fc_code})","${r.cc_name} (${r.cc_code})","${r.material_code}","${u}","${label}",${r.issued_qty},${r.received_qty},${r.shortage_qty},${r.pending_qty},${r.current_stock},\n`;
  }
  for (const r of backlogRows) {
    const u = displayUnit(r);
    const label = ISSUE_STATUS_LABEL[r.status] || r.status;
    csv += `"Backlog","${r.fc_name} (${r.fc_code})","${r.cc_name} (${r.cc_code})","${r.material_code}","${u}","${label}",${r.issued_qty},${r.received_qty},${r.shortage_qty},${r.pending_qty},,${r.oldest_pending_since}\n`;
  }

  const dateSlug = today.replace(/-/g, '');
  await sendReport(text, csv, `fc-dispatch-cc-grn-${dateSlug}.csv`, `FC Dispatch → CC GRN — ${dateLabel}`);
}

// ── Report: Indents Uploaded — Date & Facility-wise (09:00 IST) ──────────────

async function sendIndentsUploadedReport() {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const dateLabel = istDateLabel();

  const uploaded = await pool.query(`
    SELECT w.code AS facility_code, w.name AS facility_name, w.warehouse_type,
           ARRAY_AGG(DISTINCT ib.batch_ref) AS batch_refs,
           MIN(ib.created_at) AS first_upload_at,
           COUNT(il.id)::int AS line_count,
           COUNT(DISTINCT il.material_id)::int AS material_count
    FROM indent_lines il
    JOIN warehouses w ON w.id = il.warehouse_id
    JOIN indent_batches ib ON ib.id = il.batch_id
    WHERE il.indent_date = $1 AND w.code = ANY($2)
    GROUP BY w.code, w.name, w.warehouse_type
    ORDER BY w.name
  `, [today, BLR_FACILITIES]);

  const missing = await pool.query(`
    SELECT code, name, warehouse_type FROM warehouses
    WHERE warehouse_type IN ('CC','FC') AND is_active = true AND code = ANY($2)
      AND id NOT IN (SELECT DISTINCT warehouse_id FROM indent_lines WHERE indent_date = $1)
    ORDER BY name
  `, [today, BLR_FACILITIES]);

  const totalFacilities = uploaded.rows.length + missing.rows.length;
  const totalLines = uploaded.rows.reduce((sum, r) => sum + r.line_count, 0);

  let text = `📋 *Indents Uploaded — ${dateLabel}*\n`;
  text += `${missing.rows.length === 0 ? '✅' : '⚠️'} ${uploaded.rows.length}/${totalFacilities} facilities uploaded · ${totalLines} lines total\n`;

  if (missing.rows.length > 0) {
    text += `\n*Not yet uploaded:* ${missing.rows.map((r) => `${r.name} (${r.code})`).join(', ')}`;
  }

  return postSlack(text);
}

// ── Report: Indent Fulfillment Status (15:00 IST) ────────────────────────────

async function sendIndentFulfillmentReport() {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const dateLabel = istDateLabel();

  const { rows } = await pool.query(`
    SELECT w.code AS facility_code, w.name AS facility_name,
           m.code AS material_code, m.unit, m.meters_per_unit, m.stickers_per_roll,
           il.status,
           SUM(il.requested_qty) AS requested_qty,
           SUM(il.issued_qty) AS issued_qty,
           SUM(il.requested_qty - il.issued_qty) AS pending_qty,
           COUNT(*)::int AS line_count
    FROM indent_lines il
    JOIN warehouses w ON w.id = il.warehouse_id
    JOIN materials m ON m.id = il.material_id
    WHERE il.indent_date = $1 AND w.code = ANY($2)
    GROUP BY w.code, w.name, m.code, m.unit, m.meters_per_unit, m.stickers_per_roll, il.status
    ORDER BY w.name, m.code
  `, [today, BLR_FACILITIES]);

  if (rows.length === 0) {
    return postSlack(`📈 *Indent Fulfillment Status*  |  ${dateLabel}\n_No indents found for today._`);
  }

  // Crisp summary: overall + per-facility status counts, only calling out facilities
  // that actually have Pending/Partial lines. Full material-level detail moves to CSV.
  const byWh = new Map();
  let totalLines = 0;
  const overallStatusCounts = {};
  for (const r of rows) {
    const key = r.facility_code;
    if (!byWh.has(key)) byWh.set(key, { name: r.facility_name, code: r.facility_code, statusCounts: {} });
    byWh.get(key).statusCounts[r.status] = (byWh.get(key).statusCounts[r.status] || 0) + r.line_count;
    overallStatusCounts[r.status] = (overallStatusCounts[r.status] || 0) + r.line_count;
    totalLines += r.line_count;
  }

  const overallSummary = Object.entries(overallStatusCounts).map(([s, n]) => `${INDENT_STATUS_LABEL[s] || s}: ${n}`).join(' · ');

  let text = `📈 *Indent Fulfillment Status — ${dateLabel}*\n`;
  text += `${totalLines} lines across ${byWh.size} facilities: ${overallSummary}\n`;

  const needsAttention = [...byWh.values()].filter((f) => (f.statusCounts.PENDING || 0) > 0 || (f.statusCounts.PARTIALLY_ISSUED || 0) > 0);
  if (needsAttention.length > 0) {
    text += `\n*Facilities needing attention:*\n`;
    for (const f of needsAttention) {
      const parts = [];
      if (f.statusCounts.PENDING) parts.push(`${f.statusCounts.PENDING} pending`);
      if (f.statusCounts.PARTIALLY_ISSUED) parts.push(`${f.statusCounts.PARTIALLY_ISSUED} partial`);
      text += `• ${f.name} — ${parts.join(', ')}\n`;
    }
  }
  text += `\nFull material-level breakdown attached as CSV.`;

  let csv = 'Facility,Material,Unit,Requested,Issued,Pending,Status\n';
  for (const r of rows) {
    const u = displayUnit(r);
    const label = INDENT_STATUS_LABEL[r.status] || r.status;
    csv += `"${r.facility_name}","${r.material_code}","${u}",${r.requested_qty},${r.issued_qty},${r.pending_qty},"${label}"\n`;
  }

  const dateSlug = today.replace(/-/g, '');
  await sendReport(text, csv, `indent-fulfillment-${dateSlug}.csv`, `Indent Fulfillment — ${dateLabel}`);
}

// ── Report 2: Daily Consumption Details (00:15 IST) ──────────────────────────

async function sendDailyConsumption(runId = null) {
  if (runId && _reportedRunIds.has(runId)) {
    console.log(`[slackReports] Run ${runId} already reported — skipping duplicate Slack send`);
    return;
  }

  // Resolve which run to report on:
  // - If runId provided (called from nightly cron), use that run.
  // - Otherwise fall back to the most recently completed run.
  let runRow;
  if (runId) {
    const r = await pool.query('SELECT * FROM consumption_runs WHERE id = $1', [runId]);
    runRow = r.rows[0];
  } else {
    const r = await pool.query(`SELECT * FROM consumption_runs WHERE status = 'COMPLETED' ORDER BY completed_at DESC LIMIT 1`);
    runRow = r.rows[0];
  }

  if (!runRow) {
    return postSlack(`🏭 *Daily Consumption Report*\n_No completed consumption run found._`);
  }

  // Label using scraped_to converted to IST date
  const scrapedToIst = new Date(runRow.scraped_to).toLocaleDateString('en-IN', {
    day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata',
  });
  const dateSlug = new Date(runRow.scraped_to).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).replace(/-/g, '');

  const { rows } = await pool.query(`
    SELECT
      w.name AS warehouse_name, w.code AS warehouse_code,
      crl.material_code, m.unit, m.meters_per_unit, m.stickers_per_roll, m.pieces_per_kg,
      SUM(crl.qty_deducted) AS qty_consumed
    FROM consumption_run_lines crl
    JOIN warehouses w ON w.id  = crl.warehouse_id
    JOIN materials  m ON m.code = crl.material_code
    WHERE crl.run_id = $1
      AND crl.status IN ('DEDUCTED', 'STOCK_BELOW_ZERO')
    GROUP BY w.name, w.code, crl.material_code, m.unit, m.meters_per_unit, m.stickers_per_roll, m.pieces_per_kg
    ORDER BY w.name, crl.material_code
  `, [runRow.id]);

  if (rows.length === 0) {
    return postSlack(`🏭 *Daily Consumption Report*  |  ${scrapedToIst}\n_No consumption lines found for this run._`);
  }

  const byWh = new Map();
  for (const r of rows) {
    if (!byWh.has(r.warehouse_code)) byWh.set(r.warehouse_code, { name: r.warehouse_name, code: r.warehouse_code, lines: [] });
    byWh.get(r.warehouse_code).lines.push(r);
  }

  let text = `🏭 *Daily Consumption Report*  |  ${scrapedToIst}\n\n`;
  let csv = 'Facility,Material Code,Unit,Qty Consumed\n';

  for (const { name, code, lines } of byWh.values()) {
    text += `*${name} (${code})*\n\`\`\``;
    text += `${'MATERIAL'.padEnd(16)}CONSUMED\n`;
    for (const r of lines) {
      const u = displayUnit(r);
      text += `${r.material_code.padEnd(16)}${fmt(r.qty_consumed)} ${u}\n`;
      csv += `"${name} (${code})","${r.material_code}","${u}",${r.qty_consumed}\n`;
    }
    text += '```\n';
  }

  await sendReport(text, csv, `consumption-${dateSlug}.csv`, `Daily Consumption — ${scrapedToIst}`);
  if (runId) _reportedRunIds.add(runId);
}

// ── Report 3: CC Balance vs Audit (schema ready — cron TBD) ──────────────────

async function sendCCBalanceVsAudit() {
  const dateLabel = istDateLabel();

  const { rows } = await pool.query(`
    WITH latest_audits AS (
      SELECT DISTINCT ON (warehouse_id)
        id, warehouse_id, audit_date, audit_ref
      FROM audit_entries
      ORDER BY warehouse_id, audit_date DESC, id DESC
    )
    SELECT
      w.name  AS warehouse_name, w.code AS warehouse_code,
      ae.audit_ref, ae.audit_date,
      m.code  AS material_code, m.unit, m.meters_per_unit, m.stickers_per_roll,
      ael.physical_qty                          AS audit_qty,
      COALESCE(cs.on_hand_qty, 0)               AS current_balance,
      COALESCE(cs.on_hand_qty, 0) - ael.physical_qty AS delta
    FROM latest_audits la
    JOIN audit_entries ae     ON ae.id          = la.id
    JOIN warehouses w         ON w.id           = ae.warehouse_id
    JOIN audit_entry_lines ael ON ael.audit_entry_id = ae.id
    JOIN materials m          ON m.id           = ael.material_id
    LEFT JOIN v_current_stock cs ON cs.warehouse_id = ae.warehouse_id AND cs.material_id = m.id
    ORDER BY w.name, m.code
  `);

  if (rows.length === 0) {
    return postSlack(`📊 *CC Balance vs Audit*  |  ${dateLabel}\n_No audit data available._`);
  }

  const byWh = new Map();
  for (const r of rows) {
    const key = r.warehouse_code;
    if (!byWh.has(key)) byWh.set(key, { name: r.warehouse_name, code: r.warehouse_code, audit_ref: r.audit_ref, audit_date: r.audit_date, lines: [] });
    byWh.get(key).lines.push(r);
  }

  let text = `📊 *CC Balance vs Audit*  |  ${dateLabel}\n\n`;
  for (const { name, code, audit_ref, audit_date, lines } of byWh.values()) {
    const auditOn = String(audit_date).slice(0, 10);
    text += `*${name} (${code})*  |  Audit: ${audit_ref} (${auditOn})\n\`\`\``;
    text += `${'MATERIAL'.padEnd(14)}${'CURRENT'.padEnd(16)}${'AUDIT QTY'.padEnd(16)}DELTA\n`;
    for (const r of lines) {
      const u = displayUnit(r);
      const delta = Number(r.delta);
      const sign = delta >= 0 ? '+' : '';
      text += `${r.material_code.padEnd(14)}${`${fmt(r.current_balance)} ${u}`.padEnd(16)}${`${fmt(r.audit_qty)} ${u}`.padEnd(16)}${sign}${fmt(delta)} ${u}\n`;
    }
    text += '```\n';
  }

  return postSlack(text);
}

// ── Report 4: PM Zero-Sum (loss/gain) — per PM Store ─────────────────────────
// Fires dynamically right when any PM Store's audit is closed (called from
// POST /api/v1/audits in server/index.js), not on a fixed schedule. The 9pm
// cron below only sends the "audit not done" alert when no audit landed that day.
// City-wise (2026-12-09): posts to that PM Store's own city channel instead of
// the single default channel — was CS-001/Bangalore-only before this.

// Track entry ids already reported this process lifetime, mirroring the
// consumption-run dedup guard — guards double-send if ever called twice for the same entry.
const _reportedAuditEntryIds = new Set();

async function sendPmZeroSumForEntry(entryId) {
  if (_reportedAuditEntryIds.has(entryId)) {
    console.log(`[slackReports] Audit entry ${entryId} already reported — skipping duplicate Slack send`);
    return;
  }

  const entryRes = await pool.query(
    `SELECT ae.id, ae.warehouse_id, ae.audit_ref, ae.audit_date, w.code AS warehouse_code, w.city
     FROM audit_entries ae JOIN warehouses w ON w.id = ae.warehouse_id WHERE ae.id = $1`,
    [entryId]
  );
  const todayEntry = entryRes.rows[0];
  if (!todayEntry) throw new Error(`Audit entry ${entryId} not found`);

  const channelMap = await getCityChannelMap();
  const channelId = channelMap.get(todayEntry.city);
  if (!channelId) { console.warn(`[slackReports] No Slack channel configured for city ${todayEntry.city} — skipping PM zero-sum report for entry ${entryId}`); return; }

  const todayIst = String(todayEntry.audit_date).slice(0, 10);
  const dateLabel = istDateLabel(new Date(todayEntry.audit_date));

  const prevAudit = await pool.query(
    `SELECT id, audit_date FROM audit_entries
     WHERE warehouse_id = $1 AND audit_date < $2
     ORDER BY audit_date DESC, id DESC LIMIT 1`,
    [todayEntry.warehouse_id, todayEntry.audit_date]
  );
  const prevEntryId = prevAudit.rows[0]?.id ?? null;
  const windowStart = prevAudit.rows[0]?.audit_date ?? null; // null = since beginning

  const prevLines = prevEntryId
    ? await pool.query(`SELECT material_id, physical_qty FROM audit_entry_lines WHERE audit_entry_id = $1`, [prevEntryId])
    : { rows: [] };
  const openingMap = new Map(prevLines.rows.map((r) => [r.material_id, Number(r.physical_qty)]));

  const todayLines = await pool.query(`
    SELECT ael.material_id, ael.physical_qty, m.code AS material_code, m.unit, m.meters_per_unit, m.stickers_per_roll
    FROM audit_entry_lines ael
    JOIN materials m ON m.id = ael.material_id
    WHERE ael.audit_entry_id = $1
    ORDER BY m.code
  `, [todayEntry.id]);

  const movements = await pool.query(`
    SELECT material_id,
           SUM(CASE WHEN movement_type IN ('GRN_INWARD','RECEIPT_IN') THEN qty_delta ELSE 0 END) AS inward,
           SUM(CASE WHEN movement_type = 'ISSUE_OUT' THEN -qty_delta ELSE 0 END) AS issuance
    FROM stock_ledger
    WHERE warehouse_id = $1
      AND movement_date <= $2
      AND ($3::date IS NULL OR movement_date > $3)
    GROUP BY material_id
  `, [todayEntry.warehouse_id, todayEntry.audit_date, windowStart]);
  const moveMap = new Map(movements.rows.map((r) => [r.material_id, { inward: Number(r.inward), issuance: Number(r.issuance) }]));

  const lines = todayLines.rows.map((r) => {
    const opening = openingMap.get(r.material_id) ?? 0;
    const closing = Number(r.physical_qty);
    const { inward, issuance } = moveMap.get(r.material_id) ?? { inward: 0, issuance: 0 };
    const lossGain = (opening + inward) - (closing + issuance);
    return { ...r, opening, inward, issuance, closing, lossGain };
  });

  const windowLabel = windowStart ? `${String(windowStart).slice(0, 10)} → ${todayIst}` : `(first audit) → ${todayIst}`;
  const nonZero = lines.filter((l) => l.lossGain !== 0);

  let text = `📒 *PM Zero-Sum — ${todayEntry.warehouse_code}*  |  ${dateLabel}\nAudit window: ${windowLabel} · ${todayEntry.audit_ref}\n`;
  text += nonZero.length === 0
    ? `✅ All ${lines.length} PM codes balanced — no loss/gain.\n`
    : `⚠️ ${nonZero.length}/${lines.length} PM codes show loss/gain.\n`;
  text += `\nFull detail attached as CSV.`;

  let csv = 'Material,Unit,Opening,Inward,Issuance,Closing,Loss/Gain\n';
  for (const l of lines) {
    const u = displayUnit(l);
    csv += `"${l.material_code}","${u}",${l.opening},${l.inward},${l.issuance},${l.closing},${l.lossGain}\n`;
  }

  const dateSlug = todayIst.replace(/-/g, '');
  await sendReport(text, csv, `pm-zero-sum-${todayEntry.warehouse_code}-${dateSlug}.csv`, `PM Zero-Sum — ${todayEntry.warehouse_code} — ${dateLabel}`, channelId);
  _reportedAuditEntryIds.add(entryId);
}

// ── Report 4b: Audit-not-done alert (21:00 IST) ──────────────────────────────
// The zero-sum report itself now fires dynamically (see sendPmZeroSumForEntry,
// called from POST /api/v1/audits) — this cron only covers the "nothing happened" case.
// City-wise (2026-12-09): loops every PM Store, not just CS-001/Bangalore, and
// posts each to that PM Store's own city channel (city_slack_channels).

async function sendAuditNotDoneAlertIfMissing() {
  const todayIst = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const dateLabel = istDateLabel();

  const pmStores = await pool.query(`SELECT id, code, name, city FROM warehouses WHERE warehouse_type = 'PM_STORE' AND is_active`);
  const channelMap = await getCityChannelMap();

  for (const pm of pmStores.rows) {
    const channelId = channelMap.get(pm.city);
    if (!channelId) { console.warn(`[slackReports] No Slack channel configured for city ${pm.city} — skipping audit-not-done check for ${pm.code}`); continue; }

    const todayAudit = await pool.query(
      `SELECT id FROM audit_entries WHERE warehouse_id = $1 AND audit_date::text = $2 LIMIT 1`,
      [pm.id, todayIst]
    );
    if (todayAudit.rows.length === 0) {
      await postSlackToChannel(`⚠️ *PM Audit — ${pm.code}*  |  ${dateLabel}\n*Audit not done today.* Zero-sum report will fire as soon as today's audit is logged.`, channelId);
    }
  }
}

// ── Report 5: CC/FC Inventory vs Prior-Week Avg Consumption (21:10 IST) ─────
// City-wise (2026-12-09): was BLR_FACILITIES-only; now groups every active
// CC/FC facility by its own city and sends each city's report to that city's
// channel, skipping cities with no channel configured.

async function sendInventoryVsAvgConsumption() {
  const nowIst = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
  const todayIst = nowIst.toISOString().slice(0, 10);
  const dateLabel = istDateLabel();
  const dow = nowIst.getUTCDay(); // 0=Sun..6=Sat
  const mondayOffset = dow === 0 ? 6 : dow - 1; // days since this week's Monday
  const numDays = mondayOffset + 1;

  const rangeStart = new Date(nowIst);
  rangeStart.setUTCDate(rangeStart.getUTCDate() - mondayOffset - 7);
  const rangeEnd = new Date(nowIst);
  rangeEnd.setUTCDate(rangeEnd.getUTCDate() - 7);
  const rangeStartStr = rangeStart.toISOString().slice(0, 10);
  const rangeEndStr = rangeEnd.toISOString().slice(0, 10);

  const { rows } = await pool.query(`
    SELECT
      w.city, w.name AS warehouse_name, w.code AS warehouse_code,
      m.code AS material_code, m.unit, m.meters_per_unit, m.stickers_per_roll,
      COALESCE(cs.on_hand_qty, 0) AS today_inventory,
      COALESCE(cons.total_consumed, 0) AS week_consumed
    FROM warehouses w
    CROSS JOIN materials m
    LEFT JOIN v_current_stock cs ON cs.warehouse_id = w.id AND cs.material_id = m.id
    LEFT JOIN (
      SELECT warehouse_id, material_id, SUM(-qty_delta) AS total_consumed
      FROM stock_ledger
      WHERE movement_type = 'CONSUMPTION' AND movement_date BETWEEN $1 AND $2
      GROUP BY warehouse_id, material_id
    ) cons ON cons.warehouse_id = w.id AND cons.material_id = m.id
    WHERE w.warehouse_type IN ('CC','FC') AND w.is_active AND m.is_active = true
      AND (cs.on_hand_qty IS NOT NULL OR cons.total_consumed IS NOT NULL)
    ORDER BY w.city, w.name, m.code
  `, [rangeStartStr, rangeEndStr]);

  if (rows.length === 0) return;

  const channelMap = await getCityChannelMap();
  const byCity = new Map();
  for (const r of rows) {
    if (!byCity.has(r.city)) byCity.set(r.city, []);
    byCity.get(r.city).push(r);
  }

  const dateSlug = todayIst.replace(/-/g, '');

  for (const [city, cityRows] of byCity) {
    const channelId = channelMap.get(city);
    if (!channelId) { console.warn(`[slackReports] No Slack channel configured for city ${city} — skipping inventory-vs-consumption report`); continue; }

    const byWh = new Map();
    for (const r of cityRows) {
      const key = r.warehouse_code;
      if (!byWh.has(key)) byWh.set(key, { name: r.warehouse_name, code: r.warehouse_code, lines: [] });
      const avgConsumption = Number(r.week_consumed) / numDays;
      const flag = avgConsumption > 0 ? Number(r.today_inventory) >= 2 * avgConsumption : null;
      byWh.get(key).lines.push({ ...r, avgConsumption, flag });
    }

    const flaggedCount = [...byWh.values()].reduce((n, f) => n + f.lines.filter((l) => l.flag === true).length, 0);

    let text = `📊 *CC/FC Inventory vs Avg Weekly Consumption — ${city}*  |  ${dateLabel}\n`;
    text += `Window: avg consumption ${rangeStartStr} → ${rangeEndStr} (${numDays}d) vs today's inventory\n`;
    text += `⚠️ ${flaggedCount} material/facility combos flagged as overstocked (≥2x avg consumption)\n`;
    text += `\nFull detail attached as CSV.`;

    let csv = 'Facility,Material,Unit,Today Inventory,Avg Weekly Consumption,Overstocked (2x+)\n';
    for (const { name, code, lines } of byWh.values()) {
      for (const l of lines) {
        const u = displayUnit(l);
        const flagStr = l.flag === null ? 'N/A' : l.flag ? 'TRUE' : 'FALSE';
        csv += `"${name} (${code})","${l.material_code}","${u}",${l.today_inventory},${l.avgConsumption.toFixed(2)},${flagStr}\n`;
      }
    }

    await sendReport(text, csv, `inventory-vs-consumption-${city.toLowerCase()}-${dateSlug}.csv`, `Inventory vs Avg Consumption — ${city} — ${dateLabel}`, channelId);
  }
}

// On boot, mark any consumption_runs row still stuck in RUNNING as FAILED —
// it means the process died mid-run (e.g. the pg crash on 2026-10-20) before
// writing any lines. Marking it FAILED lets runAndAcceptConsumption's cleanup
// step delete and retry it if a future run ever targets the same run_date.
pool.query(`UPDATE consumption_runs SET status = 'FAILED' WHERE status = 'RUNNING'`)
  .then((r) => { if (r.rowCount) console.log(`[slackReports] Marked ${r.rowCount} orphaned RUNNING run(s) as FAILED on boot`); })
  .catch((e) => console.error('[slackReports] Failed to clean up orphaned runs on boot:', e.message));

// ── Cron jobs (timezone: Asia/Kolkata / IST) ──────────────────────────────────

// 21:00 IST — CC consumption run and auto-accept (CC_FACILITIES only)
cron.schedule('0 21 * * *', () => {
  console.log('[slackReports] 21:00 IST — starting CC consumption run');
  runAndAcceptConsumption(CC_FACILITIES).catch((e) => console.error('[slackReports] CC consumption run failed:', e.message));
}, { timezone: 'Asia/Kolkata' });

// 00:00 IST — FC consumption run and auto-accept (FC_FACILITIES only)
cron.schedule('0 0 * * *', () => {
  console.log('[slackReports] 00:00 IST — starting FC consumption run');
  runAndAcceptConsumption(FC_FACILITIES).catch((e) => console.error('[slackReports] FC consumption run failed:', e.message));
}, { timezone: 'Asia/Kolkata' });

// 21:05 IST — Audit-not-done alert (CS-001); the zero-sum report itself fires
// dynamically from POST /api/v1/audits as soon as the audit is closed.
cron.schedule('5 21 * * *', () => {
  console.log('[slackReports] 21:05 IST — audit-done check (CS-001)');
  sendAuditNotDoneAlertIfMissing().catch((e) => console.error('[slackReports] Audit-not-done check failed:', e.message));
}, { timezone: 'Asia/Kolkata' });

// 21:10 IST — CC/FC inventory vs prior-week avg consumption
cron.schedule('10 21 * * *', () => {
  console.log('[slackReports] 21:10 IST — inventory vs avg consumption report');
  sendInventoryVsAvgConsumption().catch((e) => console.error('[slackReports] Inventory vs consumption report failed:', e.message));
}, { timezone: 'Asia/Kolkata' });

// Disabled 2026-10-15 pending new report formats — functions kept below/exported
// so they can be re-wired once the new formats are ready.
//
// // 09:00 IST — Indents Uploaded (date & facility-wise)
// cron.schedule('0 9 * * *', () => {
//   console.log('[slackReports] 09:00 IST — sending indents uploaded report');
//   sendIndentsUploadedReport().catch((e) => console.error('[slackReports] Indents uploaded report failed:', e.message));
// }, { timezone: 'Asia/Kolkata' });
//
// // 15:00 IST — Indent Fulfillment Status
// cron.schedule('0 15 * * *', () => {
//   console.log('[slackReports] 15:00 IST — sending indent fulfillment report');
//   sendIndentFulfillmentReport().catch((e) => console.error('[slackReports] Indent fulfillment report failed:', e.message));
// }, { timezone: 'Asia/Kolkata' });
//
// // 21:00 IST — FC Dispatch vs CC GRN
// cron.schedule('0 21 * * *', () => {
//   console.log('[slackReports] 21:00 IST — sending FC dispatch vs CC GRN report');
//   sendFCDispatchVsCCGRN().catch((e) => console.error('[slackReports] FC vs CC report failed:', e.message));
// }, { timezone: 'Asia/Kolkata' });

module.exports = {
  sendFCDispatchVsCCGRN,
  sendDailyConsumption,
  sendCCBalanceVsAudit,
  sendIndentsUploadedReport,
  sendIndentFulfillmentReport,
  sendPmZeroSumForEntry,
  sendAuditNotDoneAlertIfMissing,
  sendInventoryVsAvgConsumption,
  runAndAcceptConsumption,
  sendXlsxReport,
  sendFilesToSlack,
  getCityChannelMap,
};
