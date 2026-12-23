// ═══════════════════════════════════════════════════════════════════════════
// PackTrack Production API — Node.js + Express + Postgres
// Modules: Indent Upload (CSV/Excel) | PO Upload (CSV/Excel)
//          | PM Store Inward (GRN vs uploaded PO) | Issue vs Indent
//          | CC/FC Receipt Confirmation | PM Store Exec Dashboard
//
//   npm install express pg multer csv-parse xlsx zod dotenv helmet cors bcrypt
//
// DB: any Postgres works. Free-tier hosted options: Neon (neon.tech),
// Supabase (supabase.com), or Railway — all give you a DATABASE_URL for free.
// Run 001_schema.sql (in correct table order) before starting this server.
// ═══════════════════════════════════════════════════════════════════════════

require('dotenv').config();

// BetterStack — patch console so all existing logs stream via HTTP API.
// If BETTERSTACK_SOURCE_TOKEN is not set (local dev), this is a no-op.
if (process.env.BETTERSTACK_SOURCE_TOKEN) {
  const LOGTAIL_ENDPOINT = process.env.BETTERSTACK_ENDPOINT || 'https://in.logs.betterstack.com';
  const LOGTAIL_HEADERS = {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${process.env.BETTERSTACK_SOURCE_TOKEN}`,
  };
  const ship = (level, args) => {
    const message = args.map((a) => {
      if (a instanceof Error) return `${a.message}\n${a.stack}`;
      if (typeof a === 'object' && a !== null) return JSON.stringify(a);
      return String(a);
    }).join(' ');
    fetch(LOGTAIL_ENDPOINT, {
      method: 'POST',
      headers: LOGTAIL_HEADERS,
      body: JSON.stringify({ dt: new Date().toISOString(), level, message }),
    }).then((r) => {
      if (!r.ok) process.stderr.write(`[BetterStack] HTTP ${r.status}\n`);
    }).catch((e) => process.stderr.write(`[BetterStack] fetch error: ${e.message}\n`));
  };
  const _log = console.log.bind(console);
  const _warn = console.warn.bind(console);
  const _error = console.error.bind(console);
  console.log   = (...a) => { _log(...a);   ship('info',  a); };
  console.warn  = (...a) => { _warn(...a);  ship('warn',  a); };
  console.error = (...a) => { _error(...a); ship('error', a); };
}

const Sentry = require('@sentry/node');
Sentry.init({
  dsn: process.env.SENTRY_DSN,
  environment: process.env.NODE_ENV || 'production',
  tracesSampleRate: 0.2,
});

const express = require('express');
const { Pool } = require('pg');
const multer = require('multer');
const { parse: parseCsv } = require('csv-parse/sync');
const XLSX = require('xlsx');
const { z } = require('zod');
const path = require('path');
const { existsSync } = require('fs');
const crypto = require('crypto');
const bcrypt = require('bcrypt');
const helmet = require('helmet');
const cors = require('cors');
const { OAuth2Client } = require('google-auth-library');
const { sendInviteEmail, sendAdhocGrnApprovalEmail } = require('./lib/mailer');
const { S3Client, PutObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

// ── Cloudflare R2 client ──────────────────────────────────────────────────────
const r2 = new S3Client({
  region: 'auto',
  endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  },
});

async function uploadToR2(key, buffer, contentType) {
  await r2.send(new PutObjectCommand({
    Bucket: process.env.R2_BUCKET_NAME,
    Key: key,
    Body: buffer,
    ContentType: contentType,
  }));
}

async function presignR2(key, filename) {
  return getSignedUrl(r2, new GetObjectCommand({
    Bucket: process.env.R2_BUCKET_NAME,
    Key: key,
    ResponseContentDisposition: `attachment; filename="${filename}"`,
  }), { expiresIn: 3600 });
}

// /pmconfig scan photos go to a separate, publicly-readable bucket — not
// R2_BUCKET_NAME, which also holds indent/PO CSVs, DICE payloads, and GRN
// invoice images that must stay private. Same account, so the same S3
// client works, just pointed at a different bucket. Returns the permanent
// public URL so it can be stored directly on the row — no presigned link,
// no expiry, no auth needed to open it (e.g. from an exported spreadsheet).
async function uploadPmconfigPhoto(key, buffer, contentType) {
  await r2.send(new PutObjectCommand({
    Bucket: process.env.R2_PMCONFIG_BUCKET_NAME,
    Key: key,
    Body: buffer,
    ContentType: contentType,
  }));
  return `${process.env.R2_PMCONFIG_PUBLIC_URL}/${key}`;
}

const app = express();
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      ...helmet.contentSecurityPolicy.getDefaultDirectives(),
      // 'unsafe-inline' needed for inline scripts in index.html (PWA manifest switcher, Clarity tag)
      // *.clarity.ms needed because Clarity dynamically loads a second script from c.clarity.ms
      // accounts.google.com needed for Google Identity Services (Sign in with Google, /ops + admin portal only)
      'script-src': ["'self'", "'unsafe-inline'", 'https://*.clarity.ms', 'https://accounts.google.com'],
      // Clarity spins up a blob: web worker for off-thread data processing
      'worker-src': ["'self'", 'blob:'],
      // Clarity sends session data to e.clarity.ms; Sentry sends error reports to ingest.sentry.io;
      // accounts.google.com is Google Identity Services' token/prompt endpoint
      'connect-src': ["'self'", 'https://*.clarity.ms', 'https://*.sentry.io', 'https://accounts.google.com'],
      // Google Identity Services renders its One Tap/button UI in an iframe
      'frame-src':   ["'self'", 'https://accounts.google.com'],
      'img-src':     ["'self'", 'data:', 'https://*.clarity.ms'],
    },
  },
  // helmet's default 'same-origin' severs window.opener between this page and any
  // popup it opens — including Google Identity Services' Sign-In popup. Without
  // this override, the popup completes but can't call back to report the
  // credential or close itself, leaving a permanently blank page on Google's
  // internal completion URL (accounts.google.com/gsi/transform). This value still
  // isolates us from cross-origin popups opening *us*, it only allows the
  // popups *we* open to talk back.
  crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
}));
// Fail closed in production if FRONTEND_ORIGIN isn't set — the old fallback
// (`|| true`) reflected any Origin header back as allowed, which combined
// with `credentials: true` meant an unset env var silently opened CORS to
// every origin in prod. Local dev (NODE_ENV !== 'production') keeps the
// permissive default so it still works without extra setup.
const corsOrigin = process.env.FRONTEND_ORIGIN || (process.env.NODE_ENV === 'production' ? false : true);
app.use(cors({ credentials: true, origin: corsOrigin }));
app.use(express.json({ limit: '2mb' }));

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 20 });
// Neon periodically kills idle connections ("terminating connection due to
// administrator command"); without this handler that error is uncaught and
// crashes the whole process (seen 2026-10-20, orphaned consumption_runs id 103).
pool.on('error', (err) => console.error('[pool] error (connection dropped, pool recovers):', err.message));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });


// Public health endpoint — no auth required, used by Railway healthcheck
app.get('/health', (req, res) => res.json({
  ok: true,
  consumption_env: {
    CONSUMPTION_DASHBOARD_URL: process.env.CONSUMPTION_DASHBOARD_URL ? 'SET' : 'MISSING',
    CONSUMPTION_DASHBOARD_API_KEY: process.env.CONSUMPTION_DASHBOARD_API_KEY ? 'SET' : 'MISSING',
    CONSUMPTION_CC_DASHBOARD_API_KEY: process.env.CONSUMPTION_CC_DASHBOARD_API_KEY ? 'SET' : 'MISSING',
    CONSUMPTION_QUERY_ID: process.env.CONSUMPTION_QUERY_ID ? 'SET' : 'MISSING',
    CONSUMPTION_CC_QUERY_ID: process.env.CONSUMPTION_CC_QUERY_ID ? 'SET' : 'MISSING',
  },
}));

// ─────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────

function genRef(prefix) {
  const year = new Date().getFullYear();
  const rand = crypto.randomBytes(4).toString('hex').toUpperCase();
  return `${prefix}-${year}-${rand}`;
}

class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status; this.code = code; this.details = details;
  }
}

const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

async function writeAudit(client, { userId, action, entityTable, entityId, detail }) {
  await client.query(
    `INSERT INTO audit_log (user_id, action, entity_table, entity_id, detail) VALUES ($1,$2,$3,$4,$5)`,
    [userId || null, action, entityTable || null, entityId || null, detail ? JSON.stringify(detail) : null]
  );
}

// ── Flash integration — notify when a facility clears all open receiving ──────
// Push model: whenever a receipt/force-complete closes out the last open dispatch
// to a facility, tell Flash so they can cache the "clear to GRN" state on their side
// instead of calling us synchronously on every SKU-GRN attempt.
// Endpoint contract (POST {facilityId, deliveryDate, keyParam: 'GRN_ALLOWED', valueParam: '1'},
// HTTP Basic auth) confirmed by the Flash team 2026-08-21 — see FLASH_OUTBOUND_URL /
// FLASH_OUTBOUND_USERNAME / FLASH_OUTBOUND_PASSWORD in .env.example.
//
// Every call attempt is logged to audit_log (action FLASH_NOTIFY_CALLED) with the
// response status/body or error — this is data leaving PackTrack, so every call
// and its outcome must be traceable, not just fire-and-forget. Logging itself uses
// `pool` (not the caller's transaction `client`), since this runs detached from the
// request/transaction lifecycle and must never affect the API response either way.
async function notifyFlashFacilityCleared(facilityCode, warehouseId) {
  if (!process.env.FLASH_OUTBOUND_URL) return;
  // Flash's contract: facilityId is numeric (their Flipkart facility id, same value as our
  // warehouses.code for these facilities), deliveryDate is the IST calendar date (server runs
  // in UTC — see CLAUDE.md's IST-offset rule), keyParam/valueParam are a fixed pair per Flash's spec.
  const nowIst = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
  const payload = {
    facilityId: Number(facilityCode),
    deliveryDate: nowIst.toISOString().slice(0, 10),
    keyParam: 'GRN_ALLOWED',
    valueParam: '1',
  };
  let responseStatus = null, responseBody = null, errorMessage = null;
  try {
    const res = await fetch(process.env.FLASH_OUTBOUND_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(process.env.FLASH_OUTBOUND_USERNAME && process.env.FLASH_OUTBOUND_PASSWORD
          ? { 'Authorization': `Basic ${Buffer.from(`${process.env.FLASH_OUTBOUND_USERNAME}:${process.env.FLASH_OUTBOUND_PASSWORD}`).toString('base64')}` }
          : {}),
      },
      body: JSON.stringify(payload),
    });
    responseStatus = res.status;
    responseBody = (await res.text().catch(() => '')).slice(0, 2000);
  } catch (e) {
    errorMessage = e.message;
  }
  pool.query(
    `INSERT INTO audit_log (user_id, action, entity_table, entity_id, detail) VALUES (NULL, $1, $2, $3, $4)`,
    ['FLASH_NOTIFY_CALLED', 'warehouses', warehouseId || null, JSON.stringify({
      url: process.env.FLASH_OUTBOUND_URL, payload, response_status: responseStatus, response_body: responseBody, error: errorMessage,
    })]
  ).catch(() => {});
}

// Checks whether `warehouseId` now has zero open dispatches (DISPATCHED/PARTIALLY_RECEIVED)
// and, if so, fires the Flash notification. Call after COMMIT, with the same client
// (still open until the caller's `finally` releases it) — errors here must never affect
// the API response, since the underlying receipt/force-complete already succeeded.
async function checkAndNotifyFlashIfFacilityClear(client, warehouseId) {
  try {
    const r = await client.query(
      `SELECT w.code,
              (SELECT COUNT(*) FROM stock_issues si WHERE si.to_warehouse_id = w.id AND si.status IN ('DISPATCHED','PARTIALLY_RECEIVED')) AS open_count
       FROM warehouses w WHERE w.id = $1`,
      [warehouseId]
    );
    if (r.rows.length && Number(r.rows[0].open_count) === 0) {
      notifyFlashFacilityCleared(r.rows[0].code, warehouseId);
    }
  } catch (_) { /* never block the response on this check */ }
}

async function postLedgerEntry(client, { warehouseId, materialId, movementType, qtyDelta, unitCost, refTable, refId, movementDate }) {
  await client.query(
    `INSERT INTO stock_ledger (warehouse_id, material_id, movement_type, qty_delta, unit_cost, ref_table, ref_id, movement_date)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (warehouse_id, material_id, ref_table, ref_id, movement_type) DO NOTHING`,
    [warehouseId, materialId, movementType, qtyDelta, unitCost, refTable, refId, movementDate]
  );
}

// Auto-receiving for CC destinations: every PM Store dispatch to a CC facility
// (indent-based or adhoc transfer) is immediately and fully inwarded on arrival,
// same-day, with no separate CC-side acknowledgement step. This mirrors a normal
// stock_receipts row (received_qty = full issued_qty, 0 shortage/damage) so the
// existing fn_sync_issue_receipt_status trigger flips stock_issues.status straight
// to RECEIVED and v_current_stock reflects the CC's new on-hand immediately.
// FC destinations are untouched — FC_EXEC still receives manually.
// Call this inside the same transaction as the issue insert, right after its
// ISSUE_OUT ledger entry, before COMMIT.
async function autoReceiveIfEligible(client, { issueId, toWarehouseId, materialId, issuedQty, unitCost, issueDate, dispatchedByUserId }) {
  const whRes = await client.query('SELECT warehouse_type FROM warehouses WHERE id=$1', [toWarehouseId]);
  // Auto-receive for CC and FC — FC was added 2026-10-23 after 154 issues to
  // FC Bengaluru (9382) sat unreceived in DISPATCHED for 14+ days, since FC
  // has no manual-acknowledgment step in practice either.
  if (!['CC', 'FC'].includes(whRes.rows[0]?.warehouse_type)) return null;

  const receiptRef = genRef('RCV');
  const receiptIns = await client.query(
    `INSERT INTO stock_receipts (receipt_ref, stock_issue_id, received_qty, shortage_qty, damage_qty, shortage_reason, received_by_user_id, receipt_date, expected_qty)
     VALUES ($1,$2,$3,0,0,NULL,$4,$5,$3) RETURNING id`,
    [receiptRef, issueId, issuedQty, dispatchedByUserId || null, issueDate]
  );
  const receiptId = receiptIns.rows[0].id;

  await postLedgerEntry(client, { warehouseId: toWarehouseId, materialId, movementType: 'RECEIPT_IN', qtyDelta: issuedQty, unitCost, refTable: 'stock_receipts', refId: receiptId, movementDate: issueDate });
  await writeAudit(client, { userId: dispatchedByUserId || null, action: 'STOCK_RECEIPT_CONFIRMED', entityTable: 'stock_receipts', entityId: receiptId, detail: { receiptRef, issue_id: issueId, received_qty: issuedQty, shortage_qty: 0, damage_qty: 0, receipt_date: issueDate, auto: true } });
  return receiptId;
}

async function getOnHandQty(client, warehouseId, materialId) {
  const r = await client.query(`SELECT COALESCE(SUM(qty_delta),0) AS qty FROM stock_ledger WHERE warehouse_id=$1 AND material_id=$2`, [warehouseId, materialId]);
  return Number(r.rows[0].qty);
}

// Which PM Store warehouse an indent/issue action should act against. A
// PM_STORE_EXEC is mapped to exactly their own PM store via user_warehouses —
// use that, never "whichever PM store has the lowest id" (that was always
// Bangalore/CS-001, silently wrong for every action taken by Chennai's
// CS-002 exec once a second PM store went live). ADMIN has no single "own"
// PM store (warehouse_ids defaults to all active ones), so it falls back to
// an explicit from_warehouse_id, else the historical first-by-id default.
async function resolvePmStoreWarehouseId(client, req, explicitWhId) {
  if (explicitWhId) return Number(explicitWhId);
  if (req.user.role === 'PM_STORE_EXEC' && req.user.warehouse_ids.length) return Number(req.user.warehouse_ids[0]);
  const r = await client.query("SELECT id FROM warehouses WHERE warehouse_type='PM_STORE' AND is_active ORDER BY id LIMIT 1");
  return r.rows[0]?.id || null;
}

// Authorization check mirroring resolvePmStoreWarehouseId's scope: can this
// PM store exec act on this facility? Same-city, or (facility's city has no
// PM store of its own) and this is Bangalore's exec. ADMIN is unrestricted.
async function isFacilityInPmStoreScope(client, req, facilityWarehouseId) {
  if (req.user.role === 'ADMIN') return true;
  const pmWhId = await resolvePmStoreWarehouseId(client, req);
  if (!pmWhId) return false;
  const [pmCityRes, facCityRes, pmCitiesRes] = await Promise.all([
    client.query('SELECT city FROM warehouses WHERE id = $1', [pmWhId]),
    client.query('SELECT city FROM warehouses WHERE id = $1', [facilityWarehouseId]),
    client.query("SELECT DISTINCT city FROM warehouses WHERE warehouse_type='PM_STORE' AND is_active"),
  ]);
  const pmCity = pmCityRes.rows[0]?.city;
  const facCity = facCityRes.rows[0]?.city;
  const pmCities = pmCitiesRes.rows.map((r) => r.city);
  if (facCity === pmCity) return true;
  return pmCity === 'Bangalore' && !pmCities.includes(facCity);
}

// ─────────────────────────────────────────────────────────────────────────
// AUTH — real sessions, bcrypt-hashed passwords, httpOnly cookie or bearer token
// ─────────────────────────────────────────────────────────────────────────

const SESSION_TTL_HOURS = 12;

// Business Unit scoping: a user's usable warehouse set is their directly
// assigned warehouses (user_warehouses), further restricted to only those whose
// BU is one the user belongs to (user_business_units) — an additional filter on
// top of the existing assignment, not a replacement for it. PM_STORE_EXEC is
// exempt: a Central PM Store must reach every BU in its city.
async function filterWarehousesByBu(userId, role, warehouseIds) {
  if (role === 'PM_STORE_EXEC' || !warehouseIds.length) return warehouseIds;
  const [whRes, buRes] = await Promise.all([
    pool.query('SELECT id, business_unit_id FROM warehouses WHERE id = ANY($1)', [warehouseIds]),
    pool.query('SELECT business_unit_id FROM user_business_units WHERE user_id = $1', [userId]),
  ]);
  const buByWarehouse = new Map(whRes.rows.map((r) => [Number(r.id), Number(r.business_unit_id)]));
  const userBuIds = new Set(buRes.rows.map((r) => Number(r.business_unit_id)));
  return warehouseIds.filter((id) => userBuIds.has(buByWarehouse.get(id)));
}

// Shared by /auth/login and /auth/google — mints our own session for an already-
// authenticated `users` row, regardless of how that authentication happened.
async function issueSession(user) {
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + SESSION_TTL_HOURS * 3600 * 1000);
  await pool.query('INSERT INTO sessions (token, user_id, expires_at) VALUES ($1,$2,$3)', [token, user.id, expiresAt]);
  await pool.query('UPDATE users SET last_login_at = now() WHERE id = $1', [user.id]);

  let whRes = await pool.query(
    'SELECT warehouse_id FROM user_warehouses WHERE user_id = $1 ORDER BY warehouse_id',
    [user.id]
  );
  // Admins have no user_warehouses rows — default to all active PM Store warehouses
  if (!whRes.rows.length) {
    whRes = await pool.query(
      "SELECT id AS warehouse_id FROM warehouses WHERE is_active AND warehouse_type = 'PM_STORE' ORDER BY id"
    );
  }
  const warehouse_ids = await filterWarehousesByBu(user.id, user.role, whRes.rows.map((r) => Number(r.warehouse_id)));

  // Names/cities for the facility selector shown in the UI — just the id
  // list isn't enough for a user to tell which city/facility they're on
  // (confused one PM Store exec, 2026-12-10, since "all POs" and "only my
  // city's POs" look identical when you don't know which city you're in).
  const warehouses = warehouse_ids.length
    ? (await pool.query('SELECT id, code, name, city FROM warehouses WHERE id = ANY($1) ORDER BY city, name', [warehouse_ids])).rows
    : [];

  return {
    token,
    expires_at: expiresAt,
    user: { id: user.id, name: user.name, email: user.email, role: user.role, warehouse_ids, warehouses },
  };
}

app.post('/api/v1/auth/login', asyncHandler(async (req, res) => {
  const schema = z.object({ email: z.string().email(), password: z.string().min(1) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, 'VALIDATION_ERROR', 'email and password are required');

  const userRes = await pool.query('SELECT * FROM users WHERE email = $1 AND is_active', [parsed.data.email.toLowerCase()]);
  if (!userRes.rows.length) throw new ApiError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
  const user = userRes.rows[0];

  if (!user.password_hash) throw new ApiError(401, 'GOOGLE_AUTH_REQUIRED', 'This account signs in with Google, not a password');
  const ok = await bcrypt.compare(parsed.data.password, user.password_hash);
  if (!ok) throw new ApiError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');

  res.json(await issueSession(user));
}));

// Google Identity Services ID-token login — Admin Portal, PM Store Ops, and
// the Procurement view (phase 1). Google only proves who the person is;
// PackTrack's own `users` table (email -> role) still decides whether
// they're allowed in and what they can do.
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const GOOGLE_WORKSPACE_DOMAIN = process.env.GOOGLE_WORKSPACE_DOMAIN;
const googleClient = GOOGLE_CLIENT_ID ? new OAuth2Client(GOOGLE_CLIENT_ID) : null;
const GOOGLE_AUTH_ROLES = ['ADMIN', 'PM_STORE_EXEC', 'PROCUREMENT', 'PM_CONFIG', 'CC_EXEC', 'FC_EXEC', 'FAC_INDENT', 'QC']; // phase-1 scope only

app.post('/api/v1/auth/google', asyncHandler(async (req, res) => {
  if (!googleClient) throw new ApiError(503, 'GOOGLE_AUTH_NOT_CONFIGURED', 'Google sign-in is not configured on this server');
  const schema = z.object({ id_token: z.string().min(1) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, 'VALIDATION_ERROR', 'id_token is required');

  let payload;
  try {
    const ticket = await googleClient.verifyIdToken({ idToken: parsed.data.id_token, audience: GOOGLE_CLIENT_ID });
    payload = ticket.getPayload();
  } catch (e) {
    throw new ApiError(401, 'INVALID_GOOGLE_TOKEN', 'Could not verify Google sign-in');
  }
  if (!payload?.email || !payload.email_verified) throw new ApiError(401, 'INVALID_GOOGLE_TOKEN', 'Google account email is not verified');
  // Never trust a client-side domain restriction alone — re-check the hosted-domain
  // claim server-side, since the token itself (not the requesting client) is the
  // only thing we can't tamper-check.
  if (GOOGLE_WORKSPACE_DOMAIN && payload.hd !== GOOGLE_WORKSPACE_DOMAIN) {
    throw new ApiError(403, 'DOMAIN_NOT_ALLOWED', `Google account must belong to ${GOOGLE_WORKSPACE_DOMAIN}`);
  }

  const userRes = await pool.query('SELECT * FROM users WHERE email = $1 AND is_active', [payload.email.toLowerCase()]);
  if (!userRes.rows.length) throw new ApiError(403, 'NOT_PROVISIONED', 'This Google account isn\'t registered in PackTrack — contact an admin');
  const user = userRes.rows[0];
  if (!GOOGLE_AUTH_ROLES.includes(user.role)) throw new ApiError(403, 'FORBIDDEN', 'Google sign-in isn\'t available for this account\'s role yet');

  if (!user.google_sub || user.google_sub !== payload.sub) {
    // First real sign-in: bind the stable Google subject id and pull in their
    // real name (invite-time name was just a placeholder from the email).
    await pool.query('UPDATE users SET google_sub = $1, auth_provider = $2, name = COALESCE($3, name) WHERE id = $4', [payload.sub, 'GOOGLE', payload.name || null, user.id]);
    user.name = payload.name || user.name;
  }

  res.json(await issueSession(user));
}));

app.post('/api/v1/auth/logout', asyncHandler(async (req, res) => {
  const token = (req.header('Authorization') || '').replace('Bearer ', '');
  if (token) await pool.query('DELETE FROM sessions WHERE token = $1', [token]);
  res.json({ ok: true });
}));

const authenticate = asyncHandler(async (req, res, next) => {
  const token = (req.header('Authorization') || '').replace('Bearer ', '');
  if (!token) throw new ApiError(401, 'UNAUTHENTICATED', 'Missing bearer token');

  const sessRes = await pool.query(
    `SELECT s.user_id, u.role, u.name, u.email,
            COALESCE(array_agg(uw.warehouse_id) FILTER (WHERE uw.warehouse_id IS NOT NULL), '{}') AS warehouse_ids
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     LEFT JOIN user_warehouses uw ON uw.user_id = u.id
     WHERE s.token = $1 AND s.expires_at > now() AND u.is_active
     GROUP BY s.user_id, u.role, u.name, u.email`,
    [token]
  );
  if (!sessRes.rows.length) throw new ApiError(401, 'UNAUTHENTICATED', 'Session expired or invalid');
  const row = sessRes.rows[0];
  const warehouse_ids = await filterWarehousesByBu(row.user_id, row.role, row.warehouse_ids.map(Number));
  req.user = { id: row.user_id, ...row, warehouse_ids };
  next();
});

function requireRole(...roles) {
  return (req, res, next) => {
    if (!roles.includes(req.user.role)) return next(new ApiError(403, 'FORBIDDEN', `Role ${req.user.role} cannot perform this action`));
    next();
  };
}

// Service-to-service auth for external integrations (e.g. DICE) — a static
// shared key, not a user session, since the caller has no PackTrack account.
// No DB lookup, deliberately generic rejection message either way (missing
// or wrong key) so a probing caller can't tell how close they got.
function authenticateService(envVarName) {
  return (req, res, next) => {
    const expected = process.env[envVarName];
    const provided = req.header('X-API-KEY');
    if (!expected || !provided || provided !== expected) {
      return next(new ApiError(401, 'UNAUTHENTICATED', 'Missing or invalid X-API-KEY'));
    }
    next();
  };
}

// Convenience for initial setup: create the first admin user if none exists.
// In production, gate this behind a setup token or remove after first run.
app.post('/api/v1/auth/bootstrap-admin', asyncHandler(async (req, res) => {
  const existing = await pool.query("SELECT id FROM users WHERE role = 'ADMIN' LIMIT 1");
  if (existing.rows.length) throw new ApiError(409, 'ADMIN_EXISTS', 'An admin user already exists');
  const schema = z.object({ name: z.string().min(1), email: z.string().email(), password: z.string().min(8) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, 'VALIDATION_ERROR', 'name, email, password (min 8 chars) required');
  const hash = await bcrypt.hash(parsed.data.password, 10);
  const r = await pool.query(
    `INSERT INTO users (name, email, password_hash, role) VALUES ($1,$2,$3,'ADMIN') RETURNING id, name, email, role`,
    [parsed.data.name, parsed.data.email.toLowerCase(), hash]
  );
  res.status(201).json({ user: r.rows[0] });
}));

// Admin creates other users (PM Store exec, CC/FC exec)
app.post('/api/v1/users', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const schema = z.object({
    name: z.string().min(1).optional(),
    email: z.string().email(),
    password: z.string().min(8).optional(),
    role: z.enum(['ADMIN', 'PM_STORE_EXEC', 'CC_EXEC', 'FC_EXEC', 'CC_DP', 'FC_DP', 'PROCUREMENT', 'PM_CONFIG', 'FAC_INDENT', 'QC']),
    warehouse_ids: z.array(z.coerce.number().int().positive()).optional().default([]),
    business_unit_ids: z.array(z.coerce.number().int().positive()).optional().default([]),
    auth_provider: z.enum(['LOCAL', 'GOOGLE']).optional().default('LOCAL'),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid user payload', parsed.error.issues);
  const d = parsed.data;
  const isGoogle = d.auth_provider === 'GOOGLE';
  // Google sign-in is phase-1 scoped to ADMIN/PM_STORE_EXEC/PROCUREMENT — enforced here, not just in the UI.
  if (isGoogle && !GOOGLE_AUTH_ROLES.includes(d.role)) {
    throw new ApiError(422, 'GOOGLE_AUTH_ROLE_RESTRICTED', `Google sign-in is only available for ${GOOGLE_AUTH_ROLES.join('/')} roles in this phase`);
  }
  if (!isGoogle && !d.password) throw new ApiError(400, 'VALIDATION_ERROR', 'password (min 8 chars) is required for password-based accounts');
  if (!isGoogle && !d.name) throw new ApiError(400, 'VALIDATION_ERROR', 'name is required for password-based accounts');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const hash = isGoogle ? null : await bcrypt.hash(d.password, 10);
    // Google invites: no name is collected upfront — the real name arrives from
    // their Google profile and overwrites this on first sign-in (see /auth/google).
    const name = d.name?.trim() || d.email.split('@')[0];
    const userIns = await client.query(
      `INSERT INTO users (name, email, password_hash, role, auth_provider) VALUES ($1,$2,$3,$4,$5) RETURNING id, name, email, role, auth_provider`,
      [name, d.email.toLowerCase(), hash, d.role, d.auth_provider]
    );
    const userId = userIns.rows[0].id;
    for (const whId of d.warehouse_ids) {
      await client.query('INSERT INTO user_warehouses (user_id, warehouse_id) VALUES ($1,$2)', [userId, whId]);
    }
    // ADMINs default to every active BU if none given, so a new admin's effective
    // access isn't accidentally narrowed by the BU filter.
    let buIds = d.business_unit_ids;
    if (!buIds.length && d.role === 'ADMIN') {
      const allBu = await client.query('SELECT id FROM business_units WHERE is_active');
      buIds = allBu.rows.map((r) => Number(r.id));
    }
    for (const buId of buIds) {
      await client.query('INSERT INTO user_business_units (user_id, business_unit_id) VALUES ($1,$2)', [userId, buId]);
    }
    await writeAudit(client, { userId: req.user.id, action: isGoogle ? 'USER_INVITED' : 'USER_CREATED', entityTable: 'users', entityId: userId, detail: { email: d.email, role: d.role, auth_provider: d.auth_provider } });
    await client.query('COMMIT');
    res.status(201).json({ user: userIns.rows[0] });
    if (isGoogle) {
      sendInviteEmail({ toEmail: d.email, role: d.role, invitedUserId: userId, writeAudit, pool }).catch(() => {});
    }
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

app.patch('/api/v1/admin/users/:id', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const schema = z.object({
    role: z.enum(['ADMIN', 'PM_STORE_EXEC', 'CC_EXEC', 'FC_EXEC', 'CC_DP', 'FC_DP', 'PROCUREMENT', 'PM_CONFIG', 'FAC_INDENT', 'QC']).optional(),
    warehouse_ids: z.array(z.coerce.number().int().positive()).optional(),
    business_unit_ids: z.array(z.coerce.number().int().positive()).optional(),
    is_active: z.boolean().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid payload', parsed.error.issues);
  const d = parsed.data;
  if (d.role === undefined && d.warehouse_ids === undefined && d.business_unit_ids === undefined && d.is_active === undefined) {
    throw new ApiError(400, 'NO_FIELDS', 'No editable fields provided');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const prevRes = await client.query('SELECT * FROM users WHERE id=$1 FOR UPDATE', [req.params.id]);
    if (!prevRes.rows.length) throw new ApiError(404, 'NOT_FOUND', 'User not found');
    const prev = prevRes.rows[0];
    if (prev.auth_provider === 'GOOGLE' && d.role && !GOOGLE_AUTH_ROLES.includes(d.role)) {
      throw new ApiError(422, 'GOOGLE_AUTH_ROLE_RESTRICTED', `Google-authed accounts can only hold ${GOOGLE_AUTH_ROLES.join('/')} in this phase`);
    }
    const sets = []; const vals = [];
    if (d.role !== undefined) { vals.push(d.role); sets.push(`role=$${vals.length}`); }
    if (d.is_active !== undefined) { vals.push(d.is_active); sets.push(`is_active=$${vals.length}`); }
    if (sets.length) {
      vals.push(req.params.id);
      await client.query(`UPDATE users SET ${sets.join(',')} WHERE id=$${vals.length}`, vals);
    }
    if (d.warehouse_ids !== undefined) {
      await client.query('DELETE FROM user_warehouses WHERE user_id=$1', [req.params.id]);
      for (const whId of d.warehouse_ids) {
        await client.query('INSERT INTO user_warehouses (user_id, warehouse_id) VALUES ($1,$2)', [req.params.id, whId]);
      }
    }
    if (d.business_unit_ids !== undefined) {
      await client.query('DELETE FROM user_business_units WHERE user_id=$1', [req.params.id]);
      for (const buId of d.business_unit_ids) {
        await client.query('INSERT INTO user_business_units (user_id, business_unit_id) VALUES ($1,$2)', [req.params.id, buId]);
      }
    }
    const action = d.is_active === false ? 'USER_DEACTIVATED' : (d.role !== undefined ? 'USER_ROLE_CHANGED' : 'USER_UPDATED');
    await writeAudit(client, { userId: req.user.id, action, entityTable: 'users', entityId: Number(req.params.id), detail: { changes: d, previous: { role: prev.role, is_active: prev.is_active } } });
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

// ─────────────────────────────────────────────────────────────────────────
// Shared CSV/Excel parsing helper
// ─────────────────────────────────────────────────────────────────────────

const COLUMN_LABELS = {
  po_no: 'PO Number', vendor_name: 'Vendor Name', sku_code: 'SKU Code',
  pm_store_code: 'PM Store Code', po_qty: 'PO Qty', no_of_rolls: 'No. of Rolls',
  unit_price: 'Unit Price',
  po_date: 'PO Date', expected_delivery: 'Expected Delivery',
  facility_code: 'Facility Code', requested_qty: 'Requested Qty', remarks: 'Remarks',
};

function formatZodErrors(issues) {
  return issues.map((e) => {
    const col = e.path[0];
    const label = col ? (COLUMN_LABELS[col] || col) : null;
    const msg = e.message === 'Required' ? 'is required' : e.message.toLowerCase();
    return label ? `"${label}" ${msg}` : msg;
  }).join('; ');
}

function parseUploadedFile(file) {
  let rows;
  try {
    if (file.originalname.toLowerCase().endsWith('.csv')) {
      rows = parseCsv(file.buffer.toString('utf8'), { columns: true, skip_empty_lines: true, trim: true });
    } else {
      const wb = XLSX.read(file.buffer, { type: 'buffer' });
      rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '' });
    }
  } catch (e) {
    throw new ApiError(400, 'FILE_PARSE_ERROR',
      `Could not read "${file.originalname}" — make sure it's a valid, uncorrupted CSV or Excel (.xlsx) file (not password-protected). If it was exported from Excel, try re-saving it and uploading again. (${e.message})`);
  }
  return rows.map((row) => {
    const out = {};
    for (const [k, v] of Object.entries(row)) out[k.trim().toLowerCase().replace(/\s+/g, '_')] = typeof v === 'string' ? (v.trim() || undefined) : v;
    return out;
  });
}

function toIsoDateOrNull(val) {
  if (!val) return null;
  if (val instanceof Date) return isNaN(val.getTime()) ? undefined : val.toISOString().slice(0, 10);
  // Excel serial date number (e.g. 46123) — days since 1899-12-30
  if (typeof val === 'number' || (typeof val === 'string' && /^\d{4,6}$/.test(val.trim()) && Number(val) > 40000)) {
    const d = new Date(Math.round((Number(val) - 25569) * 86400 * 1000));
    return isNaN(d.getTime()) ? undefined : d.toISOString().slice(0, 10);
  }
  // Strip time component if present (e.g. "24/07/2026 10:30:00")
  const s = String(val).trim().split(/[\sT]/)[0];
  // DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY (Indian formats)
  const dmy4 = s.match(/^(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{4})$/);
  if (dmy4) {
    const d = new Date(`${dmy4[3]}-${dmy4[2].padStart(2, '0')}-${dmy4[1].padStart(2, '0')}`);
    return isNaN(d.getTime()) ? undefined : d.toISOString().slice(0, 10);
  }
  // DD/MM/YY, DD-MM-YY, DD.MM.YY (2-digit year → 2000s)
  const dmy2 = s.match(/^(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{2})$/);
  if (dmy2) {
    const d = new Date(`${2000 + parseInt(dmy2[3], 10)}-${dmy2[2].padStart(2, '0')}-${dmy2[1].padStart(2, '0')}`);
    return isNaN(d.getTime()) ? undefined : d.toISOString().slice(0, 10);
  }
  // YYYY/MM/DD
  const ymd = s.match(/^(\d{4})[\/\.](\d{1,2})[\/\.](\d{1,2})$/);
  if (ymd) {
    const d = new Date(`${ymd[1]}-${ymd[2].padStart(2, '0')}-${ymd[3].padStart(2, '0')}`);
    return isNaN(d.getTime()) ? undefined : d.toISOString().slice(0, 10);
  }
  // ISO YYYY-MM-DD and other formats native Date handles
  const d = new Date(s);
  return isNaN(d.getTime()) ? undefined : d.toISOString().slice(0, 10);
}

// Converts a raw po_qty/no_of_rolls input into the base quantity PackTrack
// stores, per material type — shared by the CSV PO upload and the DICE push
// endpoint so a future change to the conversion rules only happens once.
// Throws a plain Error with a human-readable reason; callers turn that into
// either a row-level upload error or a per-line REJECTED result.
function resolveMaterialQty(mat, { po_qty, no_of_rolls }) {
  if (mat.stickers_per_roll) {
    if (!no_of_rolls) throw new Error(`"No. of Rolls" is required for sticker roll material '${mat.code}'`);
    return no_of_rolls * mat.stickers_per_roll;
  }
  if (mat.unit === 'Roll') {
    if (!no_of_rolls) throw new Error(`Roll material '${mat.code}' requires no_of_rolls`);
    if (!mat.meters_per_unit) throw new Error(`Material '${mat.code}' is missing its meters_per_unit configuration — set it on the Materials tab first`);
    return no_of_rolls * Number(mat.meters_per_unit);
  }
  if (mat.pieces_per_kg) {
    if (!po_qty) throw new Error(`'${mat.code}' requires po_qty (enter quantity in Kg)`);
    return po_qty * Number(mat.pieces_per_kg);
  }
  if (!po_qty) throw new Error(`Non-roll material '${mat.code}' requires po_qty`);
  return po_qty;
}

// CSV uploads parse everything as the JS type Excel infers — codes like "3202" often
// arrive as numbers. Empty/null cells become undefined (skipped); non-empty values
// are coerced to a trimmed string regardless of whether they arrived as string or number.
const csvStr = z.preprocess(
  (v) => (v == null || String(v).trim() === '' ? undefined : String(v).trim()),
  z.string().optional()
);

// ═══════════════════════════════════════════════════════════════════════════
// MODULE 1: INDENT UPLOAD — facility-wise, SKU-wise, for a given date
// Expected columns: facility_code, sku_code, requested_qty, remarks (optional)
// ═══════════════════════════════════════════════════════════════════════════

const indentRowSchema = z.object({
  facility_code: csvStr,
  sku_code: csvStr,
  requested_qty: z.coerce.number().int('Must be a whole number').positive('Must be greater than 0').optional(),
  no_of_rolls: z.coerce.number().int('Must be a whole number').positive('Must be greater than 0').optional(),
  remarks: z.string().optional(),
});

app.post('/api/v1/indents/upload', authenticate, requireRole('CC_EXEC', 'FC_EXEC', 'CC_DP', 'FC_DP', 'FAC_INDENT', 'ADMIN'), upload.single('file'),
  asyncHandler(async (req, res) => {
    if (!req.file) throw new ApiError(400, 'FILE_REQUIRED', 'No file uploaded under field "file"');
    const indentDate = req.body.indent_date; // the date this whole batch is "for" — required per request
    if (!indentDate || isNaN(new Date(indentDate).getTime())) {
      throw new ApiError(400, 'INDENT_DATE_REQUIRED', 'indent_date (YYYY-MM-DD) is required as a form field alongside the file');
    }

    const rawRows = parseUploadedFile(req.file);
    if (!rawRows.length) throw new ApiError(400, 'EMPTY_FILE', 'File contains no data rows');

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const batchRef = genRef('INDB');

      const whMap = new Map((await client.query('SELECT id, code FROM warehouses WHERE is_active')).rows.map((r) => [r.code, r.id]));
      const matMap = new Map((await client.query('SELECT id, code, unit, stickers_per_roll, meters_per_unit, pieces_per_kg FROM materials WHERE is_active')).rows.map((r) => [r.code, r]));

      // Pass 1: validate all rows — if any fail, reject the entire upload
      const errors = [];
      const validatedRows = [];
      const seenFacilitySku = new Set();

      for (let i = 0; i < rawRows.length; i++) {
        const rowNum = i + 2;
        const row = rawRows[i];
        const parsed = indentRowSchema.safeParse(row);
        if (!parsed.success) { errors.push({ row: rowNum, error: formatZodErrors(parsed.error.issues) }); continue; }
        const { facility_code, sku_code, requested_qty, no_of_rolls, remarks } = parsed.data;
        const warehouseId = whMap.get(facility_code);
        const mat = matMap.get(sku_code);
        if (!warehouseId) { errors.push({ row: rowNum, error: `Unknown facility_code '${facility_code}'` }); continue; }
        if (!mat) { errors.push({ row: rowNum, error: `Unknown sku_code '${sku_code}'` }); continue; }
        const dedupKey = `${facility_code}::${sku_code}`;
        if (seenFacilitySku.has(dedupKey)) { errors.push({ row: rowNum, error: `Duplicate: facility '${facility_code}' + SKU '${sku_code}' already appears earlier in this file` }); continue; }
        seenFacilitySku.add(dedupKey);

        let finalQty;
        if (mat.stickers_per_roll) {
          if (!no_of_rolls) { errors.push({ row: rowNum, error: `"No. of Rolls" is required for sticker roll material '${sku_code}'` }); continue; }
          finalQty = no_of_rolls * mat.stickers_per_roll;
        } else if (mat.unit === 'Roll') {
          if (!no_of_rolls) { errors.push({ row: rowNum, error: `Roll material '${sku_code}' requires no_of_rolls column` }); continue; }
          finalQty = no_of_rolls * Number(mat.meters_per_unit);
        } else if (mat.pieces_per_kg) {
          if (!requested_qty) { errors.push({ row: rowNum, error: `Butter paper '${sku_code}' requires requested_qty in Kg` }); continue; }
          finalQty = requested_qty * Number(mat.pieces_per_kg);
        } else {
          if (!requested_qty) { errors.push({ row: rowNum, error: `Non-roll material '${sku_code}' requires requested_qty column` }); continue; }
          finalQty = requested_qty;
        }
        validatedRows.push({ rowNum, warehouseId, matId: mat.id, finalQty, remarks, facility_code, sku_code });
      }

      // Reject any row whose (facility, material) already has an indent line for this
      // indent_date from a prior upload — the whole file is rejected (same all-or-nothing
      // path as other validation errors below), so the uploader has to remove those exact
      // lines from the file and re-upload rather than silently re-creating duplicates.
      if (validatedRows.length > 0) {
        const pairs = [...new Set(validatedRows.map((r) => `${r.warehouseId}::${r.matId}`))]
          .map((k) => k.split('::').map(Number));
        const existingRes = await client.query(
          `SELECT DISTINCT il.warehouse_id, il.material_id
           FROM indent_lines il
           WHERE il.indent_date = $1
             AND (il.warehouse_id, il.material_id) IN (SELECT * FROM unnest($2::bigint[], $3::bigint[]))`,
          [indentDate, pairs.map((p) => p[0]), pairs.map((p) => p[1])]
        );
        const existingSet = new Set(existingRes.rows.map((r) => `${r.warehouse_id}::${r.material_id}`));
        for (const r of validatedRows) {
          if (existingSet.has(`${r.warehouseId}::${r.matId}`)) {
            errors.push({
              row: r.rowNum,
              error: `Already uploaded: facility '${r.facility_code}' + SKU '${r.sku_code}' already has an indent for ${indentDate}. Remove this line from the file and re-upload.`,
            });
          }
        }
      }

      // If any row failed validation, reject the entire upload — nothing is inserted
      if (errors.length > 0) {
        await client.query('ROLLBACK');
        return res.status(422).json({ status: 'REJECTED', total_rows: rawRows.length, valid_rows: validatedRows.length, error_rows: errors.length, errors: errors.slice(0, 200) });
      }

      // All rows valid — upload source file to R2, then insert everything
      const r2Key = `indents/${batchRef}/${req.file.originalname}`;
      await uploadToR2(r2Key, req.file.buffer, req.file.mimetype || 'application/octet-stream');

      const batchIns = await client.query(
        `INSERT INTO indent_batches (batch_ref, source_filename, uploaded_by_user_id, indent_date, status, total_rows, source_file_key)
         VALUES ($1,$2,$3,$4,'UPLOADED',$5,$6) RETURNING id`,
        [batchRef, req.file.originalname, req.user.id, indentDate, rawRows.length, r2Key]
      );
      const batchId = batchIns.rows[0].id;

      // Pass 2: insert all validated rows
      for (const { rowNum, warehouseId, matId, finalQty, remarks } of validatedRows) {
        const indentRef = genRef('IND');
        await client.query(
          `INSERT INTO indent_lines (indent_ref, batch_id, row_number_in_file, warehouse_id, material_id, indent_date, requested_qty, remarks)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [indentRef, batchId, rowNum, warehouseId, matId, indentDate, finalQty, remarks || null]
        );
      }

      await client.query(
        `UPDATE indent_batches SET status='VALIDATED', valid_rows=$1, error_rows=0, error_detail='[]' WHERE id=$2`,
        [validatedRows.length, batchId]
      );
      await writeAudit(client, { userId: req.user.id, action: 'INDENT_BATCH_UPLOADED', entityTable: 'indent_batches', entityId: batchId, detail: { batchRef, validCount: validatedRows.length, errorCount: 0 } });
      await client.query('COMMIT');

      res.status(201).json({ batch_id: batchId, batch_ref: batchRef, status: 'VALIDATED', total_rows: rawRows.length, valid_rows: validatedRows.length, error_rows: 0, errors: [] });
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
  })
);

app.get('/api/v1/indents/batches/:ref/download', authenticate, requireRole('CC_EXEC', 'FC_EXEC', 'CC_DP', 'FC_DP', 'FAC_INDENT', 'ADMIN'), asyncHandler(async (req, res) => {
  const { rows } = await pool.query('SELECT source_file_key, source_filename FROM indent_batches WHERE batch_ref = $1', [req.params.ref]);
  if (!rows.length) throw new ApiError(404, 'NOT_FOUND', 'Batch not found');
  const { source_file_key, source_filename } = rows[0];
  if (!source_file_key) throw new ApiError(404, 'NO_FILE', 'No source file stored for this batch');
  const url = await presignR2(source_file_key, source_filename);
  res.json({ url });
}));

app.get('/api/v1/indents/uploaded-facilities', authenticate, requireRole('CC_EXEC', 'FC_EXEC', 'CC_DP', 'FC_DP', 'FAC_INDENT', 'ADMIN'), asyncHandler(async (req, res) => {
  const { date } = req.query;
  if (!date) throw new ApiError(400, 'DATE_REQUIRED', 'date query param (YYYY-MM-DD) is required');
  const rows = await pool.query(
    `SELECT w.code AS facility_code, w.name AS facility_name,
            COUNT(il.id)::int AS line_count,
            COUNT(DISTINCT ib.id)::int AS batch_count,
            MIN(ib.batch_ref) AS batch_ref
     FROM indent_lines il
     JOIN warehouses w ON w.id = il.warehouse_id
     JOIN indent_batches ib ON ib.id = il.batch_id
     WHERE il.indent_date = $1
     GROUP BY w.code, w.name
     ORDER BY w.name`,
    [date]
  );
  res.json(rows.rows);
}));

app.get('/api/v1/indents/pending-by-facility', authenticate, requireRole('PM_STORE_EXEC', 'ADMIN'), asyncHandler(async (req, res) => {
  const params = [];
  // PM_STORE_EXEC sees every pending line indented for today (IST), regardless of which
  // batch/upload it came from — so multiple indents placed for the same date all show up.
  // ADMIN sees everything pending, optionally narrowed by ?date=YYYY-MM-DD.
  let extraWhere = '';
  if (req.user.role !== 'ADMIN') {
    const nowIst = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
    params.push(nowIst.toISOString().slice(0, 10));
    extraWhere = `AND il.indent_date = $${params.length}`;
  } else if (req.query.date) {
    params.push(req.query.date);
    extraWhere = `AND il.indent_date = $${params.length}`;
  }
  const pmWhId = await resolvePmStoreWarehouseId(pool, req);
  params.push(pmWhId);
  const pmWhParamIdx = params.length;

  // City scoping: a facility is only visible to a PM store exec if it's in
  // their own city, or — since most CC/FC facilities have no local PM store
  // at all and are already served cross-city by Bangalore — it has no PM
  // store in its own city and this is Bangalore's exec. ADMIN sees everything.
  let cityWhere = '';
  if (req.user.role !== 'ADMIN' && pmWhId) {
    const pmCityRes = await pool.query('SELECT city FROM warehouses WHERE id = $1', [pmWhId]);
    const pmCity = pmCityRes.rows[0]?.city;
    const pmCitiesRes = await pool.query("SELECT DISTINCT city FROM warehouses WHERE warehouse_type='PM_STORE' AND is_active");
    const pmCities = pmCitiesRes.rows.map((r) => r.city);
    params.push(pmCity, pmCities, pmCity === 'Bangalore');
    cityWhere = `AND (w.city = $${params.length - 2} OR (NOT (w.city = ANY($${params.length - 1})) AND $${params.length}))`;
  }

  const result = await pool.query(`
    SELECT il.id, il.indent_ref, il.indent_date,
           il.requested_qty::numeric, il.issued_qty::numeric,
           (il.requested_qty - il.issued_qty) AS pending_qty,
           il.warehouse_id, w.name AS warehouse_name, w.code AS warehouse_code,
           il.material_id, m.code AS material_code, m.name AS material_name, m.unit,
           m.meters_per_unit, m.stickers_per_roll, m.pieces_per_kg,
           COALESCE(pm_cs.on_hand_qty, 0) AS pm_on_hand_qty,
           COALESCE(fac_cs.on_hand_qty, 0) AS facility_on_hand_qty
    FROM indent_lines il
    JOIN warehouses w ON w.id = il.warehouse_id
    JOIN materials m ON m.id = il.material_id
    LEFT JOIN v_current_stock pm_cs ON pm_cs.warehouse_id = $${pmWhParamIdx} AND pm_cs.material_id = il.material_id
    LEFT JOIN v_current_stock fac_cs ON fac_cs.warehouse_id = il.warehouse_id AND fac_cs.material_id = il.material_id
    WHERE il.status IN ('PENDING', 'PARTIALLY_ISSUED') ${extraWhere} ${cityWhere}
    ORDER BY w.name, m.name
  `, params);
  res.json(result.rows);
}));

app.get('/api/v1/indents', authenticate, asyncHandler(async (req, res) => {
  const { warehouse_id, material_id, status, date_from, date_to, page = 1, page_size = 50 } = req.query;
  const conditions = []; const params = [];
  if (warehouse_id) { params.push(warehouse_id); conditions.push(`il.warehouse_id = $${params.length}`); }
  if (material_id) { params.push(material_id); conditions.push(`il.material_id = $${params.length}`); }
  if (status) { params.push(status); conditions.push(`il.status = $${params.length}`); }
  if (date_from) { params.push(date_from); conditions.push(`il.indent_date >= $${params.length}`); }
  if (date_to) { params.push(date_to); conditions.push(`il.indent_date <= $${params.length}`); }
  if (['CC_EXEC', 'FC_EXEC', 'CC_DP', 'FC_DP'].includes(req.user.role)) {
    params.push(req.user.warehouse_ids.length ? req.user.warehouse_ids : [-1]);
    conditions.push(`il.warehouse_id = ANY($${params.length})`);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const limit = Math.min(Number(page_size), 200);
  const offset = (Number(page) - 1) * limit;
  const result = await pool.query(
    `SELECT il.*, w.name AS warehouse_name, w.code AS warehouse_code, m.code AS material_code, m.name AS material_name, m.unit
     FROM indent_lines il JOIN warehouses w ON w.id = il.warehouse_id JOIN materials m ON m.id = il.material_id
     ${where} ORDER BY il.indent_date DESC, il.created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, offset]
  );
  res.json({ data: result.rows, page: Number(page), page_size: limit });
}));

// ═══════════════════════════════════════════════════════════════════════════
// MODULE 2: PO UPLOAD — CSV/Excel, free-text vendor name, for PM Store inward
// Expected columns: po_no, vendor_name, sku_code, pm_store_code, po_qty,
//                   unit_price, po_date, expected_delivery (optional)
//
// A po_no may repeat across multiple rows — one row per material — to
// represent a single PO covering several packaging materials. Uniqueness
// is enforced on (po_no, material_id), not po_no alone.
// ═══════════════════════════════════════════════════════════════════════════

const poRowSchema = z.object({
  po_no: csvStr,
  vendor_name: csvStr,
  sku_code: csvStr,
  pm_store_code: csvStr,
  po_qty: z.coerce.number().positive().optional(),
  no_of_rolls: z.coerce.number().positive().optional(),
  unit_price: z.coerce.number().nonnegative(),
  po_date: z.coerce.string().min(1),
  expected_delivery: z.coerce.string().optional(),
});

app.post('/api/v1/purchase-orders/upload', authenticate, requireRole('PM_STORE_EXEC', 'ADMIN'), upload.single('file'),
  asyncHandler(async (req, res) => {
    if (!req.file) throw new ApiError(400, 'FILE_REQUIRED', 'No file uploaded under field "file"');
    const rawRows = parseUploadedFile(req.file);
    if (!rawRows.length) throw new ApiError(400, 'EMPTY_FILE', 'File contains no data rows');

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const batchRef = genRef('POB');

      const matMap = new Map((await client.query('SELECT id, code, unit, stickers_per_roll, meters_per_unit, pieces_per_kg FROM materials WHERE is_active')).rows.map((r) => [r.code, r]));
      const whMap = new Map((await client.query("SELECT id, code FROM warehouses WHERE is_active AND warehouse_type='PM_STORE'")).rows.map((r) => [r.code, r.id]));

      const errors = [];
      const validRows = [];
      const seenPoMaterialKeys = new Set();

      // Pass 1: validate all rows, no inserts yet
      for (let i = 0; i < rawRows.length; i++) {
        const rowNum = i + 2;
        const row = rawRows[i];
        const parsed = poRowSchema.safeParse(row);
        if (!parsed.success) { errors.push({ row: rowNum, error: formatZodErrors(parsed.error.issues) }); continue; }
        const d = parsed.data;

        const mat = matMap.get(d.sku_code);
        const warehouseId = whMap.get(d.pm_store_code);
        if (!mat) { errors.push({ row: rowNum, error: `Unknown sku_code '${d.sku_code}'` }); continue; }
        if (!warehouseId) { errors.push({ row: rowNum, error: `Unknown or non-PM-Store pm_store_code '${d.pm_store_code}'` }); continue; }

        let finalQty;
        try {
          finalQty = resolveMaterialQty(mat, { po_qty: d.po_qty, no_of_rolls: d.no_of_rolls });
        } catch (e) {
          errors.push({ row: rowNum, error: e.message });
          continue;
        }

        const poDate = toIsoDateOrNull(d.po_date);
        if (poDate === undefined) { errors.push({ row: rowNum, error: `Invalid po_date '${d.po_date}'` }); continue; }
        let expDelivery = null;
        if (d.expected_delivery) {
          expDelivery = toIsoDateOrNull(d.expected_delivery);
          if (expDelivery === undefined) { errors.push({ row: rowNum, error: `Invalid expected_delivery '${d.expected_delivery}'` }); continue; }
        }

        const dupKey = `${d.po_no}::${mat.id}`;
        if (seenPoMaterialKeys.has(dupKey)) { errors.push({ row: rowNum, error: `PO '${d.po_no}' already has a line for material '${d.sku_code}' earlier in this file` }); continue; }
        seenPoMaterialKeys.add(dupKey);

        validRows.push({ rowNum, d, mat, warehouseId, finalQty, poDate, expDelivery });
      }

      // Reject any row whose (po_no, material) already exists in purchase_orders —
      // one batched query instead of one round-trip per row (avoids the same slow
      // per-row-query pattern that caused a proxy timeout in SKU master upload).
      if (validRows.length > 0) {
        const poNos = [...new Set(validRows.map((r) => r.d.po_no))];
        const existingRes = await client.query(
          'SELECT po_no, material_id FROM purchase_orders WHERE po_no = ANY($1)',
          [poNos]
        );
        const existingSet = new Set(existingRes.rows.map((r) => `${r.po_no}::${r.material_id}`));
        for (const r of validRows) {
          if (existingSet.has(`${r.d.po_no}::${r.mat.id}`)) {
            errors.push({
              row: r.rowNum,
              error: `PO '${r.d.po_no}' already has a line for material '${r.d.sku_code}'. Remove this line from the file and re-upload.`,
            });
          }
        }
      }

      // If any row failed, reject the entire upload
      if (errors.length > 0) {
        await client.query('ROLLBACK');
        return res.status(422).json({ status: 'FAILED', total_rows: rawRows.length, valid_rows: validRows.length, error_rows: errors.length, errors: errors.slice(0, 200) });
      }

      // All rows valid — upload source file to R2, then insert everything
      const r2Key = `po/${batchRef}/${req.file.originalname}`;
      await uploadToR2(r2Key, req.file.buffer, req.file.mimetype || 'application/octet-stream');

      const batchIns = await client.query(
        `INSERT INTO po_batches (batch_ref, source_filename, uploaded_by_user_id, status, total_rows, source_file_key) VALUES ($1,$2,$3,'UPLOADED',$4,$5) RETURNING id`,
        [batchRef, req.file.originalname, req.user.id, rawRows.length, r2Key]
      );
      const batchId = batchIns.rows[0].id;

      // Pass 2: insert all validated rows
      for (const { rowNum, d, mat, warehouseId, finalQty, poDate, expDelivery } of validRows) {
        await client.query(
          `INSERT INTO purchase_orders (po_no, batch_id, row_number_in_file, vendor_name, material_id, pm_store_warehouse_id, po_qty, unit_price, po_date, expected_delivery)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [d.po_no, batchId, rowNum, d.vendor_name, mat.id, warehouseId, finalQty, d.unit_price, poDate, expDelivery]
        );
      }

      await client.query(`UPDATE po_batches SET status='VALIDATED', valid_rows=$1, error_rows=0, error_detail='[]' WHERE id=$2`,
        [validRows.length, batchId]);
      await writeAudit(client, { userId: req.user.id, action: 'PO_BATCH_UPLOADED', entityTable: 'po_batches', entityId: batchId, detail: { batchRef, validCount: validRows.length, errorCount: 0 } });
      await client.query('COMMIT');

      res.status(201).json({ batch_id: batchId, batch_ref: batchRef, status: 'VALIDATED', total_rows: rawRows.length, valid_rows: validRows.length, error_rows: 0, errors: [] });
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
  })
);

// ── External: DICE PO Posting API ──────────────────────────────────────────
// Inbound push from DICE/Zaggle — see the shared spec doc (Obsidian note 21)
// for the full contract. Deliberately per-line results, not all-or-nothing
// like the CSV upload above: a machine batch shouldn't need a full retry of
// 49 good lines because 1 was bad. Idempotency key is (po_no, material_id),
// same composite uniqueness the CSV upload already relies on.
const MAX_DICE_BATCH_ITEMS = 500;
const DICE_PACKAGING_SERVICE = 'Packaging_material';

// DICE sends qty + a uom tag (PCS/ROLLS/KG) instead of po_qty/no_of_rolls —
// they shouldn't need to know PackTrack's internal material-type quirks
// just to post a PO. This resolves which uom a material expects and
// translates into the existing resolveMaterialQty() call, so the actual
// conversion math (stickers_per_roll, meters_per_unit, pieces_per_kg)
// still lives in one place, shared with the CSV upload.
function resolveMaterialQtyFromUom(mat, { qty, uom }) {
  const expected = (mat.stickers_per_roll || mat.unit === 'Roll') ? 'ROLLS'
    : mat.pieces_per_kg ? 'KG' : 'PCS';
  if (uom !== expected) throw new Error(`Material '${mat.code}' expects uom '${expected}', got '${uom}'`);
  return expected === 'ROLLS'
    ? resolveMaterialQty(mat, { no_of_rolls: qty })
    : resolveMaterialQty(mat, { po_qty: qty });
}

// Resolves a single flattened (po + item) line against the current
// materials/warehouses/existing-PO lookups, without touching the DB —
// shared by the batch endpoint (called once per line) and the retry
// endpoint (called once for a stored pending row). Returns a typed result;
// callers decide what to do with a 'RESOLVED' one (insert it).
function resolveDiceLine(line, { matMap, whMap, existingMap, batchDupKeys }) {
  if (line.services !== DICE_PACKAGING_SERVICE) {
    return { status: 'IGNORED', reason: `services is not '${DICE_PACKAGING_SERVICE}' — not a PackTrack-managed item` };
  }
  const mat = matMap.get(line.item_code);
  if (!mat) {
    return { status: 'PENDING_MAPPING', reason: 'Unknown item_code — flagged for a PackTrack admin to map; resolves automatically once mapped' };
  }
  const warehouseId = whMap.get(line.pm_store_code);
  if (!warehouseId) {
    return { status: 'REJECTED', reason: `Unknown or non-PM-Store pm_store_code '${line.pm_store_code}'` };
  }
  let finalQty;
  try {
    finalQty = resolveMaterialQtyFromUom(mat, { qty: line.qty, uom: line.uom });
  } catch (e) {
    return { status: 'REJECTED', reason: e.message };
  }
  const poDate = toIsoDateOrNull(line.po_date);
  if (poDate === undefined) return { status: 'REJECTED', reason: `Invalid po_date '${line.po_date}'` };
  let expDelivery = null;
  if (line.expected_delivery) {
    expDelivery = toIsoDateOrNull(line.expected_delivery);
    if (expDelivery === undefined) return { status: 'REJECTED', reason: `Invalid expected_delivery '${line.expected_delivery}'` };
  }
  const dupKey = `${line.po_no}::${mat.id}`;
  const existingId = existingMap.get(dupKey);
  if (existingId) return { status: 'DUPLICATE', purchase_order_id: Number(existingId) };
  if (batchDupKeys && batchDupKeys.has(dupKey)) {
    return { status: 'REJECTED', reason: `PO '${line.po_no}' already has a line for this material earlier in this batch` };
  }
  return { status: 'RESOLVED', mat, warehouseId, finalQty, poDate, expDelivery, dupKey };
}

const diceUomEnum = z.enum(['PCS', 'ROLLS', 'KG']);
const dicePoItemSchema = z.object({
  item_code: z.string().min(1),
  services: z.string().min(1),
  qty: z.coerce.number().positive(),
  uom: diceUomEnum,
  unit_price: z.coerce.number().nonnegative(),
});
const dicePoSchema = z.object({
  po_no: z.string().min(1),
  vendor_name: z.string().min(1),
  po_date: z.string().min(1),
  expected_delivery: z.string().optional(),
  pm_store_code: z.string().min(1),
  items: z.array(dicePoItemSchema).min(1),
});
const diceBatchSchema = z.object({
  purchase_orders: z.array(dicePoSchema).min(1),
});

app.post('/api/v1/external/dice/purchase-orders', authenticateService('DICE_INBOUND_API_KEY'),
  asyncHandler(async (req, res) => {
    const parsed = diceBatchSchema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid request body', parsed.error.issues);
    const { purchase_orders } = parsed.data;

    const totalItems = purchase_orders.reduce((sum, po) => sum + po.items.length, 0);
    if (totalItems > MAX_DICE_BATCH_ITEMS) {
      throw new ApiError(400, 'BATCH_TOO_LARGE', `Batch has ${totalItems} line items — max ${MAX_DICE_BATCH_ITEMS} per call. Split into multiple calls.`);
    }

    // Raw-payload archive — fire-and-log, never blocks real processing.
    // Full forensic copy of exactly what DICE sent, independent of how the
    // operational tables below end up interpreting it.
    const r2Key = `dice-po-calls/${new Date().toISOString()}-${crypto.randomBytes(4).toString('hex')}.json`;
    uploadToR2(r2Key, Buffer.from(JSON.stringify(req.body)), 'application/json').catch(() => {});

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const matMap = new Map((await client.query(
        "SELECT id, code, unit, stickers_per_roll, meters_per_unit, pieces_per_kg, dice_item_code FROM materials WHERE is_active AND dice_item_code IS NOT NULL"
      )).rows.map((r) => [r.dice_item_code, r]));
      const whMap = new Map((await client.query(
        "SELECT id, code FROM warehouses WHERE is_active AND warehouse_type='PM_STORE'"
      )).rows.map((r) => [r.code, r.id]));

      // Flatten to one entry per (po, item) for uniform per-line processing.
      const lines = [];
      for (const po of purchase_orders) {
        for (const item of po.items) {
          lines.push({
            po_no: po.po_no, vendor_name: po.vendor_name, po_date: po.po_date,
            expected_delivery: po.expected_delivery, pm_store_code: po.pm_store_code,
            item_code: item.item_code, services: item.services, qty: item.qty,
            uom: item.uom, unit_price: item.unit_price,
          });
        }
      }

      const poNos = [...new Set(purchase_orders.map((po) => po.po_no))];
      const existingRes = await client.query(
        'SELECT po_no, material_id, id FROM purchase_orders WHERE po_no = ANY($1)',
        [poNos]
      );
      const existingMap = new Map(existingRes.rows.map((r) => [`${r.po_no}::${r.material_id}`, r.id]));

      const batchRef = genRef('POB');
      const results = [];
      const toInsert = [];
      const batchDupKeys = new Set();
      const counts = { CREATED: 0, DUPLICATE: 0, REJECTED: 0, PENDING_MAPPING: 0, IGNORED: 0 };

      for (const line of lines) {
        const r = resolveDiceLine(line, { matMap, whMap, existingMap, batchDupKeys });

        if (r.status === 'PENDING_MAPPING') {
          const pendingIns = await client.query(
            `INSERT INTO dice_po_push_pending (po_no, vendor_name, po_date, expected_delivery, pm_store_code, item_code, qty, uom, unit_price)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
            [line.po_no, line.vendor_name, toIsoDateOrNull(line.po_date) || null, line.expected_delivery ? toIsoDateOrNull(line.expected_delivery) : null, line.pm_store_code, line.item_code, line.qty, line.uom, line.unit_price]
          );
          const pendingId = pendingIns.rows[0].id;
          await writeAudit(client, { userId: null, action: 'DICE_PO_LINE_PENDING_MAPPING', entityTable: 'dice_po_push_pending', entityId: pendingId, detail: { po_no: line.po_no, item_code: line.item_code } });
          results.push({ po_no: line.po_no, item_code: line.item_code, status: 'PENDING_MAPPING', pending_id: Number(pendingId), reason: r.reason });
          counts.PENDING_MAPPING++;
          continue;
        }
        if (r.status === 'IGNORED') {
          results.push({ po_no: line.po_no, item_code: line.item_code, status: 'IGNORED', reason: r.reason });
          counts.IGNORED++;
          continue;
        }
        if (r.status === 'REJECTED') {
          await writeAudit(client, { userId: null, action: 'DICE_PO_PUSH_REJECTED', entityTable: 'purchase_orders', entityId: null, detail: { po_no: line.po_no, item_code: line.item_code, reason: r.reason } });
          results.push({ po_no: line.po_no, item_code: line.item_code, status: 'REJECTED', reason: r.reason });
          counts.REJECTED++;
          continue;
        }
        if (r.status === 'DUPLICATE') {
          results.push({ po_no: line.po_no, item_code: line.item_code, status: 'DUPLICATE', purchase_order_id: r.purchase_order_id });
          counts.DUPLICATE++;
          continue;
        }

        batchDupKeys.add(r.dupKey);
        toInsert.push({ line, r });
      }

      if (toInsert.length > 0) {
        const batchIns = await client.query(
          `INSERT INTO po_batches (batch_ref, source_filename, uploaded_by_user_id, status, total_rows, valid_rows) VALUES ($1,$2,NULL,'VALIDATED',$3,$3) RETURNING id`,
          [batchRef, `DICE_PUSH:${new Date().toISOString()}`, toInsert.length]
        );
        const batchId = batchIns.rows[0].id;

        for (const { line, r } of toInsert) {
          const ins = await client.query(
            `INSERT INTO purchase_orders (po_no, batch_id, vendor_name, material_id, pm_store_warehouse_id, po_qty, unit_price, po_date, expected_delivery, source)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'DICE_PUSH') RETURNING id`,
            [line.po_no, batchId, line.vendor_name, r.mat.id, r.warehouseId, r.finalQty, line.unit_price, r.poDate, r.expDelivery]
          );
          const poId = ins.rows[0].id;
          results.push({ po_no: line.po_no, item_code: line.item_code, status: 'CREATED', purchase_order_id: Number(poId) });
          counts.CREATED++;
          await writeAudit(client, { userId: null, action: 'DICE_PO_PUSHED', entityTable: 'purchase_orders', entityId: poId, detail: { po_no: line.po_no, item_code: line.item_code, qty: r.finalQty } });
        }
      }

      await client.query('COMMIT');
      res.status(200).json({ results });

      // Summary row for the raw-payload archive — after response, never
      // blocks or fails the caller's request.
      pool.query(
        `INSERT INTO dice_po_push_calls (r2_key, po_count, item_count, created_count, duplicate_count, rejected_count, pending_count, ignored_count)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [r2Key, purchase_orders.length, lines.length, counts.CREATED, counts.DUPLICATE, counts.REJECTED, counts.PENDING_MAPPING, counts.IGNORED]
      ).catch(() => {});
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
  })
);

app.get('/api/v1/dice-po-pending', authenticate, requireRole('ADMIN', 'PROCUREMENT'), asyncHandler(async (req, res) => {
  const status = req.query.status === 'RESOLVED' ? 'RESOLVED' : 'PENDING';
  const rows = await pool.query('SELECT * FROM dice_po_push_pending WHERE status = $1 ORDER BY created_at DESC', [status]);
  res.json({ items: rows.rows });
}));

app.post('/api/v1/dice-po-pending/:id/retry', authenticate, requireRole('ADMIN', 'PROCUREMENT'), asyncHandler(async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Cast dates to ::text in SQL, not .toISOString() on the returned Date —
    // pg returns DATE columns at local-midnight, so toISOString() shifts to
    // the previous day on any non-UTC machine (see CLAUDE.md's IST/UTC note;
    // caught live here during testing: 2026-09-16 became 2026-09-15).
    const pendingRes = await client.query(
      "SELECT *, po_date::text AS po_date_text, expected_delivery::text AS expected_delivery_text FROM dice_po_push_pending WHERE id = $1 FOR UPDATE",
      [req.params.id]
    );
    if (!pendingRes.rows.length) throw new ApiError(404, 'NOT_FOUND', 'Pending line not found');
    const p = pendingRes.rows[0];
    if (p.status === 'RESOLVED') {
      await client.query('COMMIT');
      return res.json({ status: 'RESOLVED', purchase_order_id: p.resolved_purchase_order_id ? Number(p.resolved_purchase_order_id) : null });
    }

    const matRes = await client.query(
      "SELECT id, code, unit, stickers_per_roll, meters_per_unit, pieces_per_kg FROM materials WHERE is_active AND dice_item_code = $1",
      [p.item_code]
    );
    const matMap = new Map(matRes.rows.length ? [[p.item_code, matRes.rows[0]]] : []);
    const whRes = await client.query(
      "SELECT id FROM warehouses WHERE is_active AND warehouse_type='PM_STORE' AND code = $1",
      [p.pm_store_code]
    );
    const whMap = new Map(whRes.rows.length ? [[p.pm_store_code, whRes.rows[0].id]] : []);
    const existingRes = await client.query('SELECT material_id, id FROM purchase_orders WHERE po_no = $1', [p.po_no]);
    const existingMap = new Map(existingRes.rows.map((r) => [`${p.po_no}::${r.material_id}`, r.id]));

    const line = {
      po_no: p.po_no, vendor_name: p.vendor_name,
      po_date: p.po_date_text,
      expected_delivery: p.expected_delivery_text || undefined,
      pm_store_code: p.pm_store_code, item_code: p.item_code, services: DICE_PACKAGING_SERVICE,
      qty: Number(p.qty), uom: p.uom, unit_price: Number(p.unit_price),
    };
    const r = resolveDiceLine(line, { matMap, whMap, existingMap });

    if (r.status === 'DUPLICATE') {
      await client.query(
        `UPDATE dice_po_push_pending SET status='RESOLVED', resolved_purchase_order_id=$1, retry_count=retry_count+1, last_retried_at=now(), last_retried_by=$2, last_error=NULL WHERE id=$3`,
        [r.purchase_order_id, req.user.id, p.id]
      );
      await client.query('COMMIT');
      return res.json({ status: 'RESOLVED', purchase_order_id: r.purchase_order_id, note: 'A PO for this line already existed' });
    }
    if (r.status !== 'RESOLVED') {
      await client.query(
        `UPDATE dice_po_push_pending SET retry_count=retry_count+1, last_error=$1, last_retried_at=now(), last_retried_by=$2 WHERE id=$3`,
        [r.reason || r.status, req.user.id, p.id]
      );
      await client.query('COMMIT');
      return res.json({ status: 'PENDING', reason: r.reason || r.status });
    }

    const batchRef = genRef('POB');
    const batchIns = await client.query(
      `INSERT INTO po_batches (batch_ref, source_filename, uploaded_by_user_id, status, total_rows, valid_rows) VALUES ($1,$2,NULL,'VALIDATED',1,1) RETURNING id`,
      [batchRef, `DICE_PUSH_RETRY:${new Date().toISOString()}`]
    );
    const batchId = batchIns.rows[0].id;
    const ins = await client.query(
      `INSERT INTO purchase_orders (po_no, batch_id, vendor_name, material_id, pm_store_warehouse_id, po_qty, unit_price, po_date, expected_delivery, source)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'DICE_PUSH') RETURNING id`,
      [line.po_no, batchId, line.vendor_name, r.mat.id, r.warehouseId, r.finalQty, line.unit_price, r.poDate, r.expDelivery]
    );
    const poId = ins.rows[0].id;
    await writeAudit(client, { userId: req.user.id, action: 'DICE_PO_PUSHED', entityTable: 'purchase_orders', entityId: poId, detail: { po_no: line.po_no, item_code: line.item_code, qty: r.finalQty, via_retry: true, pending_id: p.id } });
    await client.query(
      `UPDATE dice_po_push_pending SET status='RESOLVED', resolved_purchase_order_id=$1, retry_count=retry_count+1, last_retried_at=now(), last_retried_by=$2, last_error=NULL WHERE id=$3`,
      [poId, req.user.id, p.id]
    );
    await client.query('COMMIT');
    res.json({ status: 'RESOLVED', purchase_order_id: Number(poId) });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

app.patch('/api/v1/materials/:id', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const schema = z.object({ dice_item_code: z.string().trim().min(1).nullable().optional() });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid material update payload', parsed.error.issues);
  if (parsed.data.dice_item_code === undefined) throw new ApiError(400, 'VALIDATION_ERROR', 'Nothing to update');

  const existing = await pool.query('SELECT id FROM materials WHERE id = $1', [req.params.id]);
  if (!existing.rows.length) throw new ApiError(404, 'NOT_FOUND', 'Material not found');

  try {
    const result = await pool.query(
      'UPDATE materials SET dice_item_code = $1 WHERE id = $2 RETURNING id, code, dice_item_code',
      [parsed.data.dice_item_code, req.params.id]
    );
    await writeAudit(pool, { userId: req.user.id, action: 'MATERIAL_UPDATED', entityTable: 'materials', entityId: req.params.id, detail: { dice_item_code: parsed.data.dice_item_code } });
    res.json(result.rows[0]);
  } catch (e) {
    if (e.code === '23505') throw new ApiError(409, 'DUPLICATE_DICE_CODE', `dice_item_code '${parsed.data.dice_item_code}' is already mapped to another material`);
    throw e;
  }
}));

app.get('/api/v1/purchase-orders/batches/:ref/download', authenticate, requireRole('PM_STORE_EXEC', 'ADMIN'), asyncHandler(async (req, res) => {
  const { rows } = await pool.query('SELECT source_file_key, source_filename FROM po_batches WHERE batch_ref = $1', [req.params.ref]);
  if (!rows.length) throw new ApiError(404, 'NOT_FOUND', 'Batch not found');
  const { source_file_key, source_filename } = rows[0];
  if (!source_file_key) throw new ApiError(404, 'NO_FILE', 'No source file stored for this batch');
  const url = await presignR2(source_file_key, source_filename);
  res.json({ url });
}));

app.get('/api/v1/purchase-orders', authenticate, asyncHandler(async (req, res) => {
  const { status, warehouse_id, material_id } = req.query;
  const conditions = []; const params = [];
  if (status) {
    const statuses = status.split(',').map(s => s.trim()).filter(Boolean);
    const placeholders = statuses.map((s) => { params.push(s); return `$${params.length}`; }).join(',');
    conditions.push(`po.status IN (${placeholders})`);
  }
  if (warehouse_id) { params.push(warehouse_id); conditions.push(`po.pm_store_warehouse_id = $${params.length}`); }
  if (material_id) { params.push(material_id); conditions.push(`po.material_id = $${params.length}`); }
  // A PO is inbound to one specific PM store — unlike GRN/stock-issue, there's
  // no cross-city PM_STORE_EXEC exemption here. Always scope non-ADMINs to
  // their own assigned warehouse(s), regardless of what the client passed.
  if (req.user.role !== 'ADMIN') {
    params.push(req.user.warehouse_ids.length ? req.user.warehouse_ids : [-1]);
    conditions.push(`po.pm_store_warehouse_id = ANY($${params.length})`);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const result = await pool.query(
    `SELECT po.*, m.code AS material_code, m.name AS material_name, m.unit,
            m.meters_per_unit, m.stickers_per_roll, m.pieces_per_kg,
            w.name AS warehouse_name,
            (po.po_qty - po.received_qty_cache) AS remaining_qty
     FROM purchase_orders po JOIN materials m ON m.id = po.material_id JOIN warehouses w ON w.id = po.pm_store_warehouse_id
     ${where} ORDER BY po.po_date DESC`, params
  );
  res.json({ data: result.rows });
}));

// Procurement's "PO Uploaded" status view — same PO-line grain as the route
// above, plus each line's GRNs (for the GRN-posted/total qty + invoice
// links). Batched in one extra query rather than N+1, same pattern as the
// CSV upload's duplicate check (server/index.js, PO upload route) — that
// N+1 shape caused a real proxy timeout before.
app.get('/api/v1/procurement/purchase-orders', authenticate, requireRole('PROCUREMENT', 'ADMIN'), asyncHandler(async (req, res) => {
  const poRes = await pool.query(
    `SELECT po.id, po.po_no, po.vendor_name, po.po_qty, po.received_qty_cache, po.status, po.source, po.po_date,
            m.code AS material_code, m.unit, w.name AS warehouse_name
     FROM purchase_orders po JOIN materials m ON m.id = po.material_id JOIN warehouses w ON w.id = po.pm_store_warehouse_id
     ORDER BY po.po_date DESC`
  );
  const poIds = poRes.rows.map((r) => r.id);
  const grnRes = poIds.length
    ? await pool.query(
        `SELECT id, po_id, grn_ref, grn_date, grn_qty, invoice_no, (invoice_image_path IS NOT NULL) AS has_invoice
         FROM goods_receipts WHERE po_id = ANY($1) ORDER BY grn_date`,
        [poIds]
      )
    : { rows: [] };
  const grnsByPo = new Map();
  for (const g of grnRes.rows) {
    if (!grnsByPo.has(g.po_id)) grnsByPo.set(g.po_id, []);
    grnsByPo.get(g.po_id).push(g);
  }
  const data = poRes.rows.map((po) => ({ ...po, grns: grnsByPo.get(po.id) || [] }));
  res.json({ data });
}));

// ═══════════════════════════════════════════════════════════════════════════
// MODULE 3: PM STORE INWARD / GRN — against an uploaded PO
// ═══════════════════════════════════════════════════════════════════════════

const grnSchema = z.object({
  po_id: z.coerce.number().int().positive(),
  grn_qty: z.coerce.number().positive(),
  grn_date: z.string(),
  invoice_no: z.string().optional(),
  invoice_date: z.string().optional(),
  notes: z.string().optional(),
  has_invoice_attachment: z.boolean(),
  force_complete_reason: z.string().optional(),
});

app.post('/api/v1/goods-receipts', authenticate, requireRole('PM_STORE_EXEC', 'ADMIN'), asyncHandler(async (req, res) => {
  const parsed = grnSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid GRN payload', parsed.error.issues);
  const d = parsed.data;
  if (!d.has_invoice_attachment) throw new ApiError(422, 'INVOICE_REQUIRED', 'Invoice copy attachment is mandatory for GRN posting');
  // GRN date is fixed to today for PM Store users — server-side enforced (not
  // just a locked UI field) since the client payload can't be trusted as the
  // only guard. ADMIN keeps the client-supplied date for testing/backdating.
  if (req.user.role === 'PM_STORE_EXEC') {
    d.grn_date = new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const poRes = await client.query('SELECT * FROM purchase_orders WHERE id = $1 FOR UPDATE', [d.po_id]);
    if (!poRes.rows.length) throw new ApiError(404, 'PO_NOT_FOUND', `PO ${d.po_id} not found`);
    const po = poRes.rows[0];
    if (['CLOSED', 'CANCELLED', 'FORCE_COMPLETED'].includes(po.status)) throw new ApiError(409, 'PO_NOT_OPEN', `PO ${po.po_no} is ${po.status}, cannot post GRN`);

    const remaining = Number(po.po_qty) - Number(po.received_qty_cache);

    const grnRef = genRef('GRN');
    const grnIns = await client.query(
      `INSERT INTO goods_receipts (grn_ref, po_id, warehouse_id, material_id, grn_qty, unit_price, grn_date, invoice_no, invoice_date, received_by_user_id, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
      [grnRef, po.id, po.pm_store_warehouse_id, po.material_id, d.grn_qty, po.unit_price, d.grn_date, d.invoice_no || null, d.invoice_date || null, req.user.id, d.notes || null]
    );
    const grnId = grnIns.rows[0].id;

    await postLedgerEntry(client, { warehouseId: po.pm_store_warehouse_id, materialId: po.material_id, movementType: 'GRN_INWARD', qtyDelta: d.grn_qty, unitCost: po.unit_price, refTable: 'goods_receipts', refId: grnId, movementDate: d.grn_date });
    await writeAudit(client, { userId: req.user.id, action: 'GRN_POSTED', entityTable: 'goods_receipts', entityId: grnId, detail: { grnRef, po_id: po.id, qty: d.grn_qty } });
    if (d.force_complete_reason) {
      await client.query(
        `UPDATE purchase_orders SET status='FORCE_COMPLETED', force_completed_by=$1, force_completed_at=now(), force_complete_reason=$2, updated_at=now() WHERE id=$3`,
        [req.user.id, d.force_complete_reason, po.id]
      );
      await writeAudit(client, { userId: req.user.id, action: 'PO_FORCE_COMPLETED', entityTable: 'purchase_orders', entityId: po.id, detail: { reason: d.force_complete_reason, via_grn: grnRef } });
    }
    await client.query('COMMIT');
    res.status(201).json({ grn_id: grnId, grn_ref: grnRef, po_id: po.id, status: d.force_complete_reason ? 'FORCE_COMPLETED' : 'POSTED' });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

// ── GRN Invoice Image Upload ──────────────────────────────────────────────
// R2-backed, same pattern as the CSV/PO source-file storage — local disk
// (the original implementation here) is wiped on every Railway redeploy and
// had no serving route at all, so nothing uploaded before this fix is
// recoverable. Memory storage so req.file.buffer is available for uploadToR2.
const grnImageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!file.mimetype.startsWith('image/')) return cb(new ApiError(400, 'INVALID_FILE', 'Only image files are allowed'));
    cb(null, true);
  },
});

app.post('/api/v1/goods-receipts/:id/invoice-image', authenticate, requireRole('PM_STORE_EXEC', 'ADMIN'),
  grnImageUpload.single('invoice_image'),
  asyncHandler(async (req, res) => {
    if (!req.file) throw new ApiError(400, 'FILE_REQUIRED', 'No image file uploaded under field "invoice_image"');
    const r2Key = `grn-invoices/${req.params.id}-${Date.now()}${path.extname(req.file.originalname)}`;
    await uploadToR2(r2Key, req.file.buffer, req.file.mimetype);
    const r = await pool.query('UPDATE goods_receipts SET invoice_image_path=$1 WHERE id=$2 RETURNING id', [r2Key, req.params.id]);
    if (!r.rows.length) throw new ApiError(404, 'NOT_FOUND', `GRN ${req.params.id} not found`);
    res.json({ ok: true, invoice_image_path: r2Key });
  })
);

app.get('/api/v1/goods-receipts/:id/invoice-image', authenticate, requireRole('PM_STORE_EXEC', 'ADMIN', 'PROCUREMENT'),
  asyncHandler(async (req, res) => {
    const r = await pool.query('SELECT invoice_image_path FROM goods_receipts WHERE id = $1', [req.params.id]);
    if (!r.rows.length) throw new ApiError(404, 'NOT_FOUND', `GRN ${req.params.id} not found`);
    const key = r.rows[0].invoice_image_path;
    if (!key) throw new ApiError(404, 'NO_IMAGE', 'No invoice image attached to this GRN');
    const url = await presignR2(key, `invoice-${req.params.id}${path.extname(key)}`);
    res.json({ url });
  })
);

// ── Adhoc GRN — a receipt with no PO yet ──────────────────────────────────
// PM Store sometimes physically receives stock before the matching PO is
// uploaded (invoice without a PO number, a delivery challan, a petty-cash
// purchase). This posts the real goods_receipts row and stock_ledger entry
// immediately (po_id NULL — db/039_adhoc_grn.sql made that nullable) so
// on-hand stock stays accurate; a Procurement user attaches the real PO
// later via POST /procurement/unmapped-grns/:id/map, which is a plain
// UPDATE ... SET po_id — the existing trg_grn_sync_po trigger does the
// received_qty_cache/status sync from there with no further code needed.
const adhocGrnSchema = z.object({
  warehouse_id: z.coerce.number().int().positive(),
  vendor_name: z.string().min(1),
  grn_type: z.enum(['NO_PO_INVOICE', 'DELIVERY_CHALLAN', 'PETTY_CASH', 'PO_NOT_UPLOADED', 'STO_NOT_FOUND', 'OTHERS']),
  // Mandatory only for grn_type='OTHERS' — enforced below, not here, since it
  // depends on another field's value.
  remarks: z.string().optional(),
  // multipart/form-data carries no native arrays — the client JSON-stringifies
  // items into this one field (same convention as other multipart endpoints
  // with array fields in this file).
  items: z.string().min(1).transform((s, ctx) => {
    try { return JSON.parse(s); } catch { ctx.addIssue({ code: 'custom', message: 'items must be valid JSON' }); return z.NEVER; }
  }).pipe(z.array(z.object({
    material_id: z.coerce.number().int().positive(),
    grn_qty: z.coerce.number().positive(),
    // Required for every grn_type except STO_NOT_FOUND — enforced below via
    // .refine(), since it depends on another field's value. STO_NOT_FOUND
    // keeps using materials.master_price, same as before this approval flow.
    unit_price: z.coerce.number().positive().optional(),
  })).min(1)),
  grn_date: z.string().min(1),
}).refine((d) => d.grn_type !== 'OTHERS' || !!d.remarks?.trim(), {
  message: 'Remarks are mandatory when Type of GRN is "Others"',
  path: ['remarks'],
}).refine((d) => d.grn_type === 'STO_NOT_FOUND' || d.items.every((i) => i.unit_price != null), {
  message: 'Price per unit is mandatory for every material line unless Type of GRN is "STO not found"',
  path: ['items'],
});

// Shared by the immediate-commit path (STO_NOT_FOUND) and the approval-decide
// endpoint below — same goods_receipts + stock_ledger + audit posting either way.
async function commitAdhocGrnItems(client, { warehouseId, items, grnDate, vendorName, grnType, remarks, receivedByUserId, invoiceImagePath }) {
  const grnRefs = [];
  for (const item of items) {
    const grnRef = genRef('GRN');
    const grnIns = await client.query(
      `INSERT INTO goods_receipts (grn_ref, po_id, warehouse_id, material_id, grn_qty, unit_price, grn_date, vendor_name, grn_type, received_by_user_id, invoice_image_path, notes)
       VALUES ($1,NULL,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
      [grnRef, warehouseId, item.material_id, item.grn_qty, item.unit_price, grnDate, vendorName, grnType, receivedByUserId, invoiceImagePath, remarks || null]
    );
    const grnId = grnIns.rows[0].id;

    await postLedgerEntry(client, { warehouseId, materialId: item.material_id, movementType: 'GRN_INWARD', qtyDelta: item.grn_qty, unitCost: item.unit_price, refTable: 'goods_receipts', refId: grnId, movementDate: grnDate });
    await writeAudit(client, { userId: receivedByUserId, action: 'ADHOC_GRN_CREATED', entityTable: 'goods_receipts', entityId: grnId, detail: { grnRef, vendor_name: vendorName, grn_type: grnType, material_id: item.material_id, qty: item.grn_qty, unit_price: item.unit_price, remarks: remarks || null } });
    grnRefs.push(grnRef);
  }
  return grnRefs;
}

app.post('/api/v1/goods-receipts/adhoc', authenticate, requireRole('PM_STORE_EXEC', 'ADMIN'),
  grnImageUpload.single('invoice_image'),
  asyncHandler(async (req, res) => {
    const parsed = adhocGrnSchema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid adhoc GRN payload', parsed.error.issues);
    const d = parsed.data;
    if (!req.file) throw new ApiError(422, 'INVOICE_REQUIRED', 'An invoice/challan photo is mandatory for Adhoc GRN');
    // GRN date is fixed to today for PM Store users — server-side enforced,
    // same as the regular GRN endpoint above. ADMIN keeps the client-supplied date.
    if (req.user.role === 'PM_STORE_EXEC') {
      d.grn_date = new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
    }

    // Client sends its own warehouse (from the login response's warehouse_ids,
    // same as TransferSendScreen's sourceWarehouseId) rather than this trusting
    // req.user.warehouse_ids — that's recomputed per-request straight from
    // user_warehouses with no ADMIN default, unlike the one-time login response
    // (see issueSession()), so it's empty for the ADMIN test account. Same
    // ownership-bypass-for-ADMIN pattern as the stock-issues/transfer endpoint.
    const warehouseId = d.warehouse_id;
    if (req.user.role !== 'ADMIN' && !req.user.warehouse_ids.map(String).includes(String(warehouseId))) {
      throw new ApiError(403, 'FORBIDDEN', 'You are not mapped to this warehouse');
    }

    const materialIds = d.items.map((i) => i.material_id);
    const matRes = await pool.query('SELECT id, master_price, code FROM materials WHERE id = ANY($1) AND is_active', [materialIds]);
    const matMap = new Map(matRes.rows.map((r) => [Number(r.id), r]));
    for (const item of d.items) {
      if (!matMap.get(item.material_id)) throw new ApiError(404, 'MATERIAL_NOT_FOUND', `Material ${item.material_id} not found`);
    }

    // One invoice/challan photo covers every material line in this GRN —
    // upload once, reuse the same R2 key for every goods_receipts row below.
    const r2Key = `grn-invoices/${warehouseId}-${Date.now()}${path.extname(req.file.originalname)}`;
    await uploadToR2(r2Key, req.file.buffer, req.file.mimetype);

    if (d.grn_type === 'STO_NOT_FOUND') {
      // No PO to snapshot a price from, and no operator-entered price for this
      // type — master_price is the best available reference cost so this
      // receipt doesn't drag the material's weighted-average cost to zero.
      // Prefers this warehouse's city-specific price override, if one exists.
      const grnWhRes = await pool.query('SELECT city FROM warehouses WHERE id = $1', [warehouseId]);
      const grnCity = grnWhRes.rows[0]?.city;
      let cityPriceByMatId = new Map();
      if (grnCity) {
        const cityPriceRows = (await pool.query(
          'SELECT material_id, price FROM material_city_prices WHERE city = $1 AND material_id = ANY($2)',
          [grnCity, materialIds]
        )).rows;
        cityPriceByMatId = new Map(cityPriceRows.map((r) => [Number(r.material_id), Number(r.price)]));
      }
      const items = d.items.map((item) => ({
        ...item,
        unit_price: cityPriceByMatId.get(item.material_id) ?? (Number(matMap.get(item.material_id).master_price) || 0),
      }));
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const grnRefs = await commitAdhocGrnItems(client, {
          warehouseId, items, grnDate: d.grn_date, vendorName: d.vendor_name, grnType: d.grn_type,
          remarks: d.remarks?.trim(), receivedByUserId: req.user.id, invoiceImagePath: r2Key,
        });
        await client.query('COMMIT');
        res.status(201).json({ status: 'POSTED', grn_refs: grnRefs, grn_ref: grnRefs[0] });
      } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
      return;
    }

    // Every other grn_type: operator entered a price, which needs sign-off
    // before it posts to stock_ledger — stage it in adhoc_grn_approvals instead
    // of committing immediately. See Obsidian note 22.
    const whRes = await pool.query('SELECT name, approver_user_id FROM warehouses WHERE id = $1', [warehouseId]);
    const warehouse = whRes.rows[0];
    if (!warehouse?.approver_user_id) {
      // No approver assigned ("None" on the Facilities tab) — per direct
      // instruction, that means no sign-off is required, not a hard stop.
      // Post immediately with the operator-entered price, same as
      // STO_NOT_FOUND, just keeping that type's own master_price fallback.
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const grnRefs = await commitAdhocGrnItems(client, {
          warehouseId, items: d.items, grnDate: d.grn_date, vendorName: d.vendor_name, grnType: d.grn_type,
          remarks: d.remarks?.trim(), receivedByUserId: req.user.id, invoiceImagePath: r2Key,
        });
        await client.query('COMMIT');
        res.status(201).json({ status: 'POSTED', grn_refs: grnRefs, grn_ref: grnRefs[0] });
      } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
      return;
    }
    const approverRes = await pool.query('SELECT id, email, name FROM users WHERE id = $1', [warehouse.approver_user_id]);
    const approver = approverRes.rows[0];

    const token = crypto.randomBytes(32).toString('hex');
    const client = await pool.connect();
    let approvalId;
    try {
      await client.query('BEGIN');
      const insRes = await client.query(
        `INSERT INTO adhoc_grn_approvals (warehouse_id, vendor_name, grn_type, remarks, grn_date, invoice_image_path, submitted_by, approve_token, token_expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now() + interval '7 days') RETURNING id`,
        [warehouseId, d.vendor_name, d.grn_type, d.remarks?.trim() || null, d.grn_date, r2Key, req.user.id, token]
      );
      approvalId = insRes.rows[0].id;
      for (const item of d.items) {
        await client.query(
          `INSERT INTO adhoc_grn_approval_lines (approval_id, material_id, grn_qty, unit_price) VALUES ($1,$2,$3,$4)`,
          [approvalId, item.material_id, item.grn_qty, item.unit_price]
        );
      }
      await writeAudit(client, { userId: req.user.id, action: 'ADHOC_GRN_APPROVAL_SUBMITTED', entityTable: 'adhoc_grn_approvals', entityId: approvalId, detail: { vendor_name: d.vendor_name, grn_type: d.grn_type, line_count: d.items.length, approver_user_id: approver?.id } });
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }

    if (approver?.email) {
      sendAdhocGrnApprovalEmail({
        toEmail: approver.email,
        approvalId,
        facilityName: warehouse.name,
        vendorName: d.vendor_name,
        grnType: d.grn_type,
        lineCount: d.items.length,
        approveUrl: `${process.env.FRONTEND_ORIGIN || ''}/approve/${token}`,
        writeAudit,
        pool,
      }).catch(() => {});
    }

    res.status(202).json({ status: 'PENDING_APPROVAL', approval_id: approvalId, approver_name: approver?.name || null });
  })
);

// ── Adhoc GRN approvals ───────────────────────────────────────────────────────

async function decideAdhocGrnApproval({ approvalId, decision, note, decidedByUserId }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const appRes = await client.query('SELECT * FROM adhoc_grn_approvals WHERE id = $1 FOR UPDATE', [approvalId]);
    const approval = appRes.rows[0];
    if (!approval) throw new ApiError(404, 'NOT_FOUND', 'Approval not found');
    if (approval.status !== 'PENDING') throw new ApiError(409, 'ALREADY_DECIDED', `This GRN was already ${approval.status.toLowerCase()}`);
    if (new Date(approval.token_expires_at) < new Date()) throw new ApiError(410, 'EXPIRED', 'This approval link has expired');

    if (decision === 'APPROVE') {
      const linesRes = await client.query('SELECT material_id, grn_qty, unit_price FROM adhoc_grn_approval_lines WHERE approval_id = $1', [approvalId]);
      await commitAdhocGrnItems(client, {
        warehouseId: approval.warehouse_id,
        items: linesRes.rows,
        grnDate: approval.grn_date,
        vendorName: approval.vendor_name,
        grnType: approval.grn_type,
        remarks: approval.remarks,
        receivedByUserId: approval.submitted_by,
        invoiceImagePath: approval.invoice_image_path,
      });
    }

    await client.query(
      `UPDATE adhoc_grn_approvals SET status = $1, decided_by = $2, decided_at = now(), decision_note = $3 WHERE id = $4`,
      [decision === 'APPROVE' ? 'APPROVED' : 'REJECTED', decidedByUserId, note || null, approvalId]
    );
    await writeAudit(client, { userId: decidedByUserId, action: decision === 'APPROVE' ? 'ADHOC_GRN_APPROVED' : 'ADHOC_GRN_REJECTED', entityTable: 'adhoc_grn_approvals', entityId: approvalId, detail: { note: note || null } });
    await client.query('COMMIT');
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}

const decideSchema = z.object({
  decision: z.enum(['APPROVE', 'REJECT']),
  note: z.string().optional(),
});

async function fetchApprovalDetail(whereClause, params) {
  const { rows } = await pool.query(`
    SELECT a.*, w.name AS warehouse_name, w.code AS warehouse_code, u.name AS submitted_by_name
    FROM adhoc_grn_approvals a
    JOIN warehouses w ON w.id = a.warehouse_id
    JOIN users u ON u.id = a.submitted_by
    WHERE ${whereClause}
  `, params);
  const approval = rows[0];
  if (!approval) return null;
  const lines = await pool.query(`
    SELECT l.material_id, l.grn_qty, l.unit_price, m.code AS material_code
    FROM adhoc_grn_approval_lines l JOIN materials m ON m.id = l.material_id
    WHERE l.approval_id = $1 ORDER BY m.code
  `, [approval.id]);
  return { ...approval, lines: lines.rows };
}

// Admin/approver list — ADMIN sees everything, others see only warehouses they're the assigned approver for.
app.get('/api/v1/admin/adhoc-grn-approvals', authenticate, requireRole('ADMIN', 'PM_STORE_EXEC', 'PROCUREMENT'), asyncHandler(async (req, res) => {
  const { rows } = await pool.query(`
    SELECT a.id, a.warehouse_id, w.name AS warehouse_name, a.vendor_name, a.grn_type, a.status,
           a.submitted_at, u.name AS submitted_by_name,
           (SELECT COUNT(*) FROM adhoc_grn_approval_lines l WHERE l.approval_id = a.id)::int AS line_count
    FROM adhoc_grn_approvals a
    JOIN warehouses w ON w.id = a.warehouse_id
    JOIN users u ON u.id = a.submitted_by
    WHERE $1 = 'ADMIN' OR w.approver_user_id = $2
    ORDER BY (a.status = 'PENDING') DESC, a.submitted_at DESC
    LIMIT 200
  `, [req.user.role, req.user.id]);
  res.json({ data: rows });
}));

app.get('/api/v1/admin/adhoc-grn-approvals/:id', authenticate, requireRole('ADMIN', 'PM_STORE_EXEC', 'PROCUREMENT'), asyncHandler(async (req, res) => {
  const approval = await fetchApprovalDetail('a.id = $1', [req.params.id]);
  if (!approval) throw new ApiError(404, 'NOT_FOUND', 'Approval not found');
  if (req.user.role !== 'ADMIN') {
    const wh = await pool.query('SELECT approver_user_id FROM warehouses WHERE id = $1', [approval.warehouse_id]);
    if (wh.rows[0]?.approver_user_id !== req.user.id) throw new ApiError(403, 'FORBIDDEN', 'You are not the assigned approver for this facility');
  }
  res.json(approval);
}));

app.post('/api/v1/admin/adhoc-grn-approvals/:id/decide', authenticate, requireRole('ADMIN', 'PM_STORE_EXEC', 'PROCUREMENT'), asyncHandler(async (req, res) => {
  const parsed = decideSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid decision payload', parsed.error.issues);
  if (req.user.role !== 'ADMIN') {
    const wh = await pool.query(`SELECT w.approver_user_id FROM adhoc_grn_approvals a JOIN warehouses w ON w.id = a.warehouse_id WHERE a.id = $1`, [req.params.id]);
    if (wh.rows[0]?.approver_user_id !== req.user.id) throw new ApiError(403, 'FORBIDDEN', 'You are not the assigned approver for this facility');
  }
  await decideAdhocGrnApproval({ approvalId: req.params.id, decision: parsed.data.decision, note: parsed.data.note?.trim(), decidedByUserId: req.user.id });
  res.json({ ok: true });
}));

// Public, no-login token endpoints — for the emailed (and future WhatsApp) link.
// GET is side-effect-free on purpose (safe for email-client link prescanning);
// the decision only happens on the POST, from a button click on that page.
app.get('/api/v1/adhoc-grn-approvals/token/:token', asyncHandler(async (req, res) => {
  const approval = await fetchApprovalDetail('a.approve_token = $1', [req.params.token]);
  if (!approval) throw new ApiError(404, 'NOT_FOUND', 'Invalid or unknown approval link');
  if (approval.status !== 'PENDING') return res.json({ ...approval, already_decided: true });
  if (new Date(approval.token_expires_at) < new Date()) return res.json({ ...approval, expired: true });
  res.json(approval);
}));

app.post('/api/v1/adhoc-grn-approvals/token/:token/decide', asyncHandler(async (req, res) => {
  const parsed = decideSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid decision payload', parsed.error.issues);
  const found = await pool.query('SELECT id FROM adhoc_grn_approvals WHERE approve_token = $1', [req.params.token]);
  if (!found.rows.length) throw new ApiError(404, 'NOT_FOUND', 'Invalid or unknown approval link');
  await decideAdhocGrnApproval({ approvalId: found.rows[0].id, decision: parsed.data.decision, note: parsed.data.note?.trim(), decidedByUserId: null });
  res.json({ ok: true });
}));

app.get('/api/v1/procurement/unmapped-grns', authenticate, requireRole('PROCUREMENT', 'ADMIN'), asyncHandler(async (req, res) => {
  const r = await pool.query(
    `SELECT gr.id, gr.grn_ref, gr.vendor_name, gr.grn_type, gr.grn_qty, gr.grn_date, gr.notes,
            gr.material_id, m.code AS material_code, m.name AS material_name, m.unit,
            gr.warehouse_id, w.name AS warehouse_name, w.code AS warehouse_code,
            (gr.invoice_image_path IS NOT NULL) AS has_invoice, u.name AS received_by_name,
            gr.created_at
     FROM goods_receipts gr
     JOIN materials m ON m.id = gr.material_id
     JOIN warehouses w ON w.id = gr.warehouse_id
     LEFT JOIN users u ON u.id = gr.received_by_user_id
     WHERE gr.po_id IS NULL
     ORDER BY gr.created_at DESC`
  );
  res.json({ data: r.rows });
}));

app.post('/api/v1/procurement/unmapped-grns/:id/map', authenticate, requireRole('PROCUREMENT', 'ADMIN'), asyncHandler(async (req, res) => {
  const { po_id } = z.object({ po_id: z.coerce.number().int().positive() }).parse(req.body);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const grnRes = await client.query('SELECT * FROM goods_receipts WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!grnRes.rows.length) throw new ApiError(404, 'NOT_FOUND', `GRN ${req.params.id} not found`);
    const grn = grnRes.rows[0];
    if (grn.po_id !== null) throw new ApiError(409, 'ALREADY_MAPPED', `GRN ${grn.grn_ref} is already mapped to a PO`);

    const poRes = await client.query('SELECT * FROM purchase_orders WHERE id = $1 FOR UPDATE', [po_id]);
    if (!poRes.rows.length) throw new ApiError(404, 'PO_NOT_FOUND', `PO ${po_id} not found`);
    const po = poRes.rows[0];
    if (['CLOSED', 'CANCELLED', 'FORCE_COMPLETED'].includes(po.status)) throw new ApiError(409, 'PO_NOT_OPEN', `PO ${po.po_no} is ${po.status}, cannot map a GRN to it`);
    if (Number(po.material_id) !== Number(grn.material_id)) throw new ApiError(422, 'MATERIAL_MISMATCH', `This GRN is for a different material than PO ${po.po_no}`);

    await client.query('UPDATE goods_receipts SET po_id = $1 WHERE id = $2', [po_id, grn.id]);
    await writeAudit(client, { userId: req.user.id, action: 'ADHOC_GRN_MAPPED_TO_PO', entityTable: 'goods_receipts', entityId: grn.id, detail: { grnRef: grn.grn_ref, po_id, po_no: po.po_no } });
    await client.query('COMMIT');
    res.json({ ok: true, grn_id: grn.id, po_id, po_no: po.po_no });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

// ═══════════════════════════════════════════════════════════════════════════
// MODULE 4: ISSUE STOCK FROM PM STORE AGAINST INDENT
// ═══════════════════════════════════════════════════════════════════════════

const issueSchema = z.object({
  indent_line_id: z.coerce.number().int().positive(),
  issued_qty: z.coerce.number().positive(),
  issue_date: z.string(),
  from_warehouse_id: z.coerce.number().int().positive().optional(),
  vehicle_no: z.string().optional(),
  notes: z.string().optional(),
});

app.get('/api/v1/indent-lines/:id/issue-defaults', authenticate, requireRole('PM_STORE_EXEC', 'ADMIN'), asyncHandler(async (req, res) => {
  const lineRes = await pool.query('SELECT * FROM indent_lines WHERE id = $1', [req.params.id]);
  if (!lineRes.rows.length) throw new ApiError(404, 'NOT_FOUND', `Indent line ${req.params.id} not found`);
  const line = lineRes.rows[0];
  if (!(await isFacilityInPmStoreScope(pool, req, line.warehouse_id))) {
    throw new ApiError(403, 'FORBIDDEN', 'This facility is not served by your PM Store');
  }
  const expectedQty = Number(line.requested_qty) - Number(line.issued_qty);
  const pmWhId = await resolvePmStoreWarehouseId(pool, req);
  const onHandQty = pmWhId ? await getOnHandQty(pool, pmWhId, line.material_id) : 0;
  const facilityOnHandQty = await getOnHandQty(pool, line.warehouse_id, line.material_id);
  const suggestedActualQty = Math.min(expectedQty, onHandQty);
  res.json({ expected_qty: expectedQty, on_hand_qty: onHandQty, facility_on_hand_qty: facilityOnHandQty, suggested_actual_qty: suggestedActualQty });
}));

app.post('/api/v1/stock-issues', authenticate, requireRole('PM_STORE_EXEC', 'ADMIN'), asyncHandler(async (req, res) => {
  const parsed = issueSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid issue payload', parsed.error.issues);
  const d = parsed.data;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const lineRes = await client.query('SELECT * FROM indent_lines WHERE id = $1 FOR UPDATE', [d.indent_line_id]);
    if (!lineRes.rows.length) throw new ApiError(404, 'INDENT_LINE_NOT_FOUND', `Indent line ${d.indent_line_id} not found`);
    const line = lineRes.rows[0];
    if (['CANCELLED', 'FORCE_COMPLETED'].includes(line.status)) throw new ApiError(409, 'INDENT_LINE_CLOSED', `Indent line ${line.indent_ref} is ${line.status}`);
    if (!(await isFacilityInPmStoreScope(client, req, line.warehouse_id))) {
      throw new ApiError(403, 'FORBIDDEN', 'This facility is not served by your PM Store');
    }

    const remainingOnIndent = Number(line.requested_qty) - Number(line.issued_qty);
    if (d.issued_qty > remainingOnIndent) throw new ApiError(422, 'ISSUE_EXCEEDS_INDENT', `Issue qty ${d.issued_qty} exceeds remaining indent qty ${remainingOnIndent}`, { remainingOnIndent });

    const fromWhId = await resolvePmStoreWarehouseId(client, req, d.from_warehouse_id);
    if (!fromWhId) throw new ApiError(422, 'NO_PM_STORE', 'No active PM Store warehouse configured');

    const onHand = await getOnHandQty(client, fromWhId, line.material_id);
    if (d.issued_qty > onHand) throw new ApiError(422, 'INSUFFICIENT_STOCK', `Insufficient stock at PM Store: available ${onHand}, requested ${d.issued_qty}`, { onHand });

    const costRes = await client.query(
      `SELECT COALESCE(SUM(qty_delta*unit_cost),0) / NULLIF(SUM(CASE WHEN qty_delta>0 THEN qty_delta ELSE 0 END),0) AS avg_cost FROM stock_ledger WHERE warehouse_id=$1 AND material_id=$2`,
      [fromWhId, line.material_id]
    );
    const unitCost = Number(costRes.rows[0].avg_cost || 0);

    const expectedQty = remainingOnIndent;
    const issueRef = genRef('ISS');
    const issueIns = await client.query(
      `INSERT INTO stock_issues (issue_ref, indent_line_id, from_warehouse_id, to_warehouse_id, material_id, issued_qty, expected_qty, unit_cost_snapshot, issue_date, dispatched_by_user_id, vehicle_no, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
      [issueRef, line.id, fromWhId, line.warehouse_id, line.material_id, d.issued_qty, expectedQty, unitCost, d.issue_date, req.user.id, d.vehicle_no || null, d.notes || null]
    );
    const issueId = issueIns.rows[0].id;

    await postLedgerEntry(client, { warehouseId: fromWhId, materialId: line.material_id, movementType: 'ISSUE_OUT', qtyDelta: -d.issued_qty, unitCost, refTable: 'stock_issues', refId: issueId, movementDate: d.issue_date });
    await writeAudit(client, { userId: req.user.id, action: 'STOCK_ISSUED', entityTable: 'stock_issues', entityId: issueId, detail: { issueRef, indent_line_id: line.id, qty: d.issued_qty } });
    const autoReceiptId = await autoReceiveIfEligible(client, { issueId, toWarehouseId: line.warehouse_id, materialId: line.material_id, issuedQty: d.issued_qty, unitCost, issueDate: d.issue_date, dispatchedByUserId: req.user.id });
    await client.query('COMMIT');
    if (autoReceiptId) await checkAndNotifyFlashIfFacilityClear(client, line.warehouse_id);
    res.status(201).json({ issue_id: issueId, issue_ref: issueRef, status: autoReceiptId ? 'RECEIVED' : 'DISPATCHED', unit_cost_snapshot: unitCost });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

app.post('/api/v1/stock-issues/batch', authenticate, requireRole('PM_STORE_EXEC', 'ADMIN'), asyncHandler(async (req, res) => {
  const batchSchema = z.object({
    issue_date: z.string().min(1),
    vehicle_no: z.string().optional(),
    // Shared reason applied to whichever line(s) this batch force-completes —
    // per-item force_complete below decides *which* lines that is, not this.
    force_complete_reason: z.string().optional(),
    items: z.array(z.object({
      indent_line_id: z.coerce.number().int().positive(),
      // 0 is valid here specifically for force_complete-only lines (nothing
      // dispatched, indent just closed) — the stock_issues CHECK (issued_qty > 0)
      // constraint means a 0-qty line must never reach the insert below.
      issued_qty: z.coerce.number().nonnegative().default(0),
      force_complete: z.boolean().optional().default(false),
    })).min(1),
  });
  const parsed = batchSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid batch issue payload', parsed.error.issues);
  const { issue_date, vehicle_no, items, force_complete_reason } = parsed.data;
  if (items.some((i) => i.issued_qty <= 0 && !i.force_complete)) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Each item needs a positive issued_qty, force_complete, or both');
  }
  if (items.some((i) => i.force_complete) && !force_complete_reason?.trim()) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'force_complete_reason is required when any item has force_complete set');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const fromWhId = await resolvePmStoreWarehouseId(client, req);
    if (!fromWhId) throw new ApiError(422, 'NO_PM_STORE', 'No active PM Store warehouse configured');

    const lineIds = items.map((i) => i.indent_line_id);
    const linesRes = await client.query(
      `SELECT il.*, m.meters_per_unit, m.stickers_per_roll, m.pieces_per_kg, m.unit AS mat_unit, m.code AS mat_code
       FROM indent_lines il JOIN materials m ON m.id = il.material_id
       WHERE il.id = ANY($1) FOR UPDATE OF il`,
      [lineIds]
    );
    const lineMap = new Map(linesRes.rows.map((r) => [Number(r.id), r]));

    const fmtDispQty = (qty, line) => {
      if (line.meters_per_unit) return `${(qty / Number(line.meters_per_unit)).toFixed(2)} rolls`;
      if (line.stickers_per_roll) return `${Math.round(qty / Number(line.stickers_per_roll))} units`;
      if (line.pieces_per_kg) return `${(qty / Number(line.pieces_per_kg)).toFixed(3)} Kg`;
      return `${qty} ${line.mat_unit}`;
    };

    // Validate all lines and accumulate per-material totals for stock check
    const materialTotals = new Map();
    const lineDataList = [];
    for (const item of items) {
      const line = lineMap.get(item.indent_line_id);
      if (!line) throw new ApiError(404, 'INDENT_LINE_NOT_FOUND', `Indent line ${item.indent_line_id} not found`);
      if (['CANCELLED', 'FORCE_COMPLETED'].includes(line.status)) throw new ApiError(409, 'INDENT_LINE_CLOSED', `Indent line ${line.indent_ref} is ${line.status}`);
      if (!(await isFacilityInPmStoreScope(client, req, line.warehouse_id))) {
        throw new ApiError(403, 'FORBIDDEN', `Indent line ${line.indent_ref}'s facility is not served by your PM Store`);
      }
      const remaining = Number(line.requested_qty) - Number(line.issued_qty);
      if (item.issued_qty > remaining) throw new ApiError(422, 'ISSUE_EXCEEDS_INDENT', `Issue qty ${item.issued_qty} exceeds remaining indent qty ${remaining} for ${line.indent_ref}`, { remaining, indent_line_id: line.id });
      materialTotals.set(line.material_id, (materialTotals.get(line.material_id) || 0) + item.issued_qty);
      lineDataList.push({ item, line, remaining });
    }

    // Validate stock per material (cumulative across all items). Always
    // enforced, even when force_complete_reason is set on the batch — that
    // flag closes out an indent line's status, it does not exempt the qty
    // actually being dispatched from a stock-sufficiency check. (Previously
    // force_complete_reason waived this check for the whole batch, which let
    // non-force-complete items in the same request bypass it too — fixed
    // 2026-10-13.)
    for (const [materialId, totalQty] of materialTotals) {
      const onHand = await getOnHandQty(client, fromWhId, materialId);
      if (totalQty > onHand) {
        const sampleLine = lineDataList.find((ld) => ld.line.material_id === materialId)?.line;
        throw new ApiError(422, 'INSUFFICIENT_STOCK', `Insufficient stock for ${sampleLine?.mat_code ?? materialId}: need ${fmtDispQty(totalQty, sampleLine ?? {})}, have ${fmtDispQty(onHand, sampleLine ?? {})}`, { onHand, totalQty });
      }
    }

    // Pre-fetch average costs per material
    const avgCosts = new Map();
    for (const materialId of materialTotals.keys()) {
      const costRes = await client.query(
        `SELECT COALESCE(SUM(qty_delta*unit_cost),0) / NULLIF(SUM(CASE WHEN qty_delta>0 THEN qty_delta ELSE 0 END),0) AS avg_cost FROM stock_ledger WHERE warehouse_id=$1 AND material_id=$2`,
        [fromWhId, materialId]
      );
      avgCosts.set(materialId, Number(costRes.rows[0].avg_cost || 0));
    }

    // Insert stock_issues rows and post ledger entries — skip entirely for
    // qty=0 items (force-complete-only lines, nothing physically dispatched;
    // stock_issues.issued_qty has a CHECK (issued_qty > 0), a 0-qty row would
    // fail the insert anyway).
    const issueRefs = [];
    const clearedCcWarehouseIds = new Set();
    for (const { item, line, remaining } of lineDataList) {
      if (item.issued_qty <= 0) continue;
      const unitCost = avgCosts.get(line.material_id);
      const issueRef = genRef('ISS');
      const issueIns = await client.query(
        `INSERT INTO stock_issues (issue_ref, indent_line_id, from_warehouse_id, to_warehouse_id, material_id, issued_qty, expected_qty, unit_cost_snapshot, issue_date, dispatched_by_user_id, vehicle_no)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
        [issueRef, line.id, fromWhId, line.warehouse_id, line.material_id, item.issued_qty, remaining, unitCost, issue_date, req.user.id, vehicle_no || null]
      );
      const issueId = issueIns.rows[0].id;
      await postLedgerEntry(client, { warehouseId: fromWhId, materialId: line.material_id, movementType: 'ISSUE_OUT', qtyDelta: -item.issued_qty, unitCost, refTable: 'stock_issues', refId: issueId, movementDate: issue_date });
      // indent_lines.issued_qty and .status are kept in sync automatically by
      // trg_issue_sync_indent (fn_sync_indent_issued_qty, db/001_schema.sql) —
      // it recomputes issued_qty as SUM(stock_issues.issued_qty) on every insert
      // here and sets PENDING/PARTIALLY_ISSUED/FULLY_ISSUED accordingly. A manual
      // UPDATE here used to double-count on top of the trigger (found live,
      // 2026-09-15) — do not add one back; force-complete below is the only
      // status the trigger doesn't own.
      await writeAudit(client, { userId: req.user.id, action: 'STOCK_ISSUED', entityTable: 'stock_issues', entityId: issueId, detail: { issueRef, indent_line_id: line.id, qty: item.issued_qty } });
      const autoReceiptId = await autoReceiveIfEligible(client, { issueId, toWarehouseId: line.warehouse_id, materialId: line.material_id, issuedQty: item.issued_qty, unitCost, issueDate: issue_date, dispatchedByUserId: req.user.id });
      if (autoReceiptId) clearedCcWarehouseIds.add(line.warehouse_id);
      issueRefs.push(issueRef);
    }

    // Force-complete only the specific lines the caller flagged — not every
    // line in the batch. A line can be force-completed after dispatching a
    // partial qty above (close the remainder) or with issued_qty=0 (nothing
    // sent, just close the request) — both go through this same per-item path.
    for (const { item, line } of lineDataList) {
      if (!item.force_complete) continue;
      const freshLine = await client.query('SELECT * FROM indent_lines WHERE id = $1', [line.id]);
      const fl = freshLine.rows[0];
      if (fl && !['FULLY_ISSUED', 'CANCELLED', 'FORCE_COMPLETED'].includes(fl.status)) {
        await client.query(
          `UPDATE indent_lines SET status='FORCE_COMPLETED', force_completed_by=$1, force_completed_at=now(), force_complete_reason=$2, updated_at=now() WHERE id=$3`,
          [req.user.id, force_complete_reason, fl.id]
        );
        await writeAudit(client, { userId: req.user.id, action: 'INDENT_LINE_FORCE_COMPLETED', entityTable: 'indent_lines', entityId: fl.id, detail: { reason: force_complete_reason, via_dispatch: true, dispatched_qty: item.issued_qty } });
      }
    }

    await client.query('COMMIT');
    for (const whId of clearedCcWarehouseIds) await checkAndNotifyFlashIfFacilityClear(client, whId);
    res.status(201).json({ count: issueRefs.length, issue_refs: issueRefs, status: force_complete_reason ? 'FORCE_COMPLETED' : 'POSTED' });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

// Stock Transfer: direct facility-to-facility movement with no indent —
// PM<->PM, CC/FC<->CC/FC, CC/FC<->PM Store, and PM->CC/FC all go through
// this one route. (Previously PM->CC/FC had its own separate "Adhoc" route
// with its own destination restriction, kept apart from this one on the
// theory that indent-vs-no-indent was the meaningful split. It isn't: the
// PnL-relevant split is purely from.warehouse_type='PM_STORE' AND
// to.warehouse_type!='PM_STORE' vs not, which doesn't care which route a
// PM->CC/FC movement came through. The old Adhoc route was retired in
// favor of one unified endpoint.)
app.post('/api/v1/stock-issues/transfer', authenticate, requireRole('PM_STORE_EXEC', 'CC_EXEC', 'FC_EXEC', 'ADMIN'), asyncHandler(async (req, res) => {
  const transferSchema = z.object({
    from_warehouse_id: z.coerce.number().int().positive(),
    to_warehouse_id: z.coerce.number().int().positive(),
    issue_date: z.string().min(1),
    vehicle_no: z.string().optional(),
    items: z.array(z.object({
      material_id: z.coerce.number().int().positive(),
      issued_qty: z.coerce.number().positive(),
    })).min(1),
  });
  const parsed = transferSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid transfer payload', parsed.error.issues);
  const { from_warehouse_id, to_warehouse_id, issue_date, vehicle_no, items } = parsed.data;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Source-facility ownership: a non-ADMIN can only transfer from a facility
    // they're mapped to. Note ADMIN must be bypassed explicitly here, not
    // relied on via warehouse_ids — at login (see the /auth/login handler)
    // an ADMIN with no user_warehouses rows gets warehouse_ids defaulted to
    // all active PM_STORE ids only, not "all warehouses". Without this
    // explicit bypass an ADMIN transferring from a CC/FC would be wrongly
    // rejected.
    if (req.user.role !== 'ADMIN') {
      const allowedIds = req.user.warehouse_ids.map(String);
      if (!allowedIds.includes(String(from_warehouse_id))) {
        throw new ApiError(403, 'FORBIDDEN', 'You are not mapped to the source warehouse for this transfer');
      }
    }

    const whRes = await client.query('SELECT id, warehouse_type FROM warehouses WHERE id = ANY($1)', [[from_warehouse_id, to_warehouse_id]]);
    const whMap = new Map(whRes.rows.map((r) => [Number(r.id), r]));
    const fromWh = whMap.get(from_warehouse_id);
    const toWh = whMap.get(to_warehouse_id);
    if (!fromWh) throw new ApiError(404, 'WAREHOUSE_NOT_FOUND', `Warehouse ${from_warehouse_id} not found`);
    if (!toWh) throw new ApiError(404, 'WAREHOUSE_NOT_FOUND', `Warehouse ${to_warehouse_id} not found`);
    if (from_warehouse_id === to_warehouse_id) throw new ApiError(422, 'INVALID_DEST', 'Source and destination warehouse cannot be the same');

    const materialIds = items.map((i) => i.material_id);
    const matsRes = await client.query('SELECT id, code, unit FROM materials WHERE id = ANY($1)', [materialIds]);
    const matMap = new Map(matsRes.rows.map((r) => [Number(r.id), r]));
    for (const item of items) {
      if (!matMap.get(item.material_id)) throw new ApiError(404, 'MATERIAL_NOT_FOUND', `Material ${item.material_id} not found`);
    }

    const materialTotals = new Map();
    for (const item of items) materialTotals.set(item.material_id, (materialTotals.get(item.material_id) || 0) + item.issued_qty);

    // Re-enabled (2026-10-13, per user request) for PM Store adhoc transfers
    // too — every source facility, including PM Store, must have on-hand
    // stock to cover the transfer.
    for (const [materialId, totalQty] of materialTotals) {
      const onHand = await getOnHandQty(client, from_warehouse_id, materialId);
      if (totalQty > onHand) {
        const mat = matMap.get(materialId);
        throw new ApiError(422, 'INSUFFICIENT_STOCK', `Insufficient stock for ${mat.code}: need ${totalQty}, have ${onHand}`, { onHand, totalQty });
      }
    }

    const avgCosts = new Map();
    for (const materialId of materialTotals.keys()) {
      const costRes = await client.query(
        `SELECT COALESCE(SUM(qty_delta*unit_cost),0) / NULLIF(SUM(CASE WHEN qty_delta>0 THEN qty_delta ELSE 0 END),0) AS avg_cost FROM stock_ledger WHERE warehouse_id=$1 AND material_id=$2`,
        [from_warehouse_id, materialId]
      );
      avgCosts.set(materialId, Number(costRes.rows[0].avg_cost || 0));
    }

    const issueRefs = [];
    let autoReceived = false;
    for (const item of items) {
      const unitCost = avgCosts.get(item.material_id);
      const issueRef = genRef('ISS');
      const issueIns = await client.query(
        `INSERT INTO stock_issues (issue_ref, indent_line_id, from_warehouse_id, to_warehouse_id, material_id, issued_qty, expected_qty, unit_cost_snapshot, issue_date, dispatched_by_user_id, vehicle_no)
         VALUES ($1,NULL,$2,$3,$4,$5,$5,$6,$7,$8,$9) RETURNING id`,
        [issueRef, from_warehouse_id, to_warehouse_id, item.material_id, item.issued_qty, unitCost, issue_date, req.user.id, vehicle_no || null]
      );
      const issueId = issueIns.rows[0].id;
      await postLedgerEntry(client, { warehouseId: from_warehouse_id, materialId: item.material_id, movementType: 'ISSUE_OUT', qtyDelta: -item.issued_qty, unitCost, refTable: 'stock_issues', refId: issueId, movementDate: issue_date });
      await writeAudit(client, { userId: req.user.id, action: 'STOCK_TRANSFER_DISPATCHED', entityTable: 'stock_issues', entityId: issueId, detail: { issueRef, material_id: item.material_id, qty: item.issued_qty, from_warehouse_id, to_warehouse_id } });
      // Auto-receive for PM Store -> CC/FC adhoc transfers (autoReceiveIfEligible
      // checks destination type) — this endpoint also carries CC<->FC, FC<->PM,
      // etc. transfers, which must still go through manual receiving.
      if (fromWh.warehouse_type === 'PM_STORE') {
        const autoReceiptId = await autoReceiveIfEligible(client, { issueId, toWarehouseId: to_warehouse_id, materialId: item.material_id, issuedQty: item.issued_qty, unitCost, issueDate: issue_date, dispatchedByUserId: req.user.id });
        if (autoReceiptId) autoReceived = true;
      }
      issueRefs.push(issueRef);
    }

    await client.query('COMMIT');
    if (autoReceived) await checkAndNotifyFlashIfFacilityClear(client, to_warehouse_id);
    res.status(201).json({ count: issueRefs.length, issue_refs: issueRefs, status: autoReceived ? 'RECEIVED' : 'POSTED' });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

app.get('/api/v1/stock-issues', authenticate, asyncHandler(async (req, res) => {
  const { to_warehouse_id, status, date_from, date_to } = req.query;
  const conditions = []; const params = [];
  if (to_warehouse_id) { params.push(to_warehouse_id); conditions.push(`si.to_warehouse_id = $${params.length}`); }
  if (status) {
    // Accept a comma-separated list of statuses (e.g. "DISPATCHED,PARTIALLY_RECEIVED")
    // as well as a single value -- was previously `si.status = $N` with the raw
    // string, which threw a Postgres enum-cast error for any comma-separated value.
    // Bug pre-dates Stock Transfer but was only ever exercised once
    // IncomingTransfersScreen started calling listPendingIssues() with a real
    // comma-separated status filter.
    const statuses = status.split(',').map((s) => s.trim()).filter(Boolean);
    const placeholders = statuses.map((s) => { params.push(s); return `$${params.length}`; }).join(',');
    conditions.push(`si.status IN (${placeholders})`);
  }
  if (date_from) { params.push(date_from); conditions.push(`si.issue_date >= $${params.length}`); }
  if (date_to) { params.push(date_to); conditions.push(`si.issue_date <= $${params.length}`); }
  if (['CC_EXEC', 'FC_EXEC', 'CC_DP', 'FC_DP'].includes(req.user.role)) {
    params.push(req.user.warehouse_ids.length ? req.user.warehouse_ids : [-1]);
    conditions.push(`si.to_warehouse_id = ANY($${params.length})`);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const result = await pool.query(
    `SELECT si.*, m.code AS material_code, m.name AS material_name, m.unit, m.meters_per_unit, m.stickers_per_roll, m.pieces_per_kg,
            fw.name AS from_warehouse_name, fw.warehouse_type AS from_warehouse_type,
            tw.name AS to_warehouse_name, tw.warehouse_type AS to_warehouse_type, il.indent_ref, il.requested_qty,
            u.name AS dispatched_by_name,
            COALESCE((SELECT SUM(received_qty) FROM stock_receipts sr WHERE sr.stock_issue_id = si.id),0) AS received_qty_sum,
            (si.issued_qty - COALESCE((SELECT SUM(received_qty+shortage_qty+damage_qty) FROM stock_receipts sr WHERE sr.stock_issue_id = si.id),0)) AS pending_qty
     FROM stock_issues si JOIN materials m ON m.id = si.material_id JOIN warehouses fw ON fw.id = si.from_warehouse_id
     JOIN warehouses tw ON tw.id = si.to_warehouse_id LEFT JOIN indent_lines il ON il.id = si.indent_line_id
     LEFT JOIN users u ON u.id = si.dispatched_by_user_id
     ${where} ORDER BY si.issue_date DESC`, params
  );
  res.json({ data: result.rows });
}));

// Discrepancy report: dispatches that finished (RECEIVED or FORCE_COMPLETED) with a
// nonzero gap between what was issued and what was actually accounted for at the
// destination (received + shortage + damage). Open dispatches (DISPATCHED /
// PARTIALLY_RECEIVED) are excluded on purpose — the gap there isn't final yet, it may
// still be topped up by a later receipt.
app.get('/api/v1/admin/transit-differences', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const { to_warehouse_id, date_from, date_to } = req.query;
  const conditions = [`si.status IN ('RECEIVED','FORCE_COMPLETED')`, `(si.issued_qty - COALESCE(r.accounted_qty,0)) != 0`];
  const params = [];
  if (to_warehouse_id) { params.push(to_warehouse_id); conditions.push(`si.to_warehouse_id = $${params.length}`); }
  if (date_from) { params.push(date_from); conditions.push(`si.issue_date >= $${params.length}`); }
  if (date_to) { params.push(date_to); conditions.push(`si.issue_date <= $${params.length}`); }
  const where = `WHERE ${conditions.join(' AND ')}`;
  const result = await pool.query(
    `SELECT si.*, m.code AS material_code, m.name AS material_name, m.unit, m.meters_per_unit, m.stickers_per_roll, m.pieces_per_kg,
            fw.name AS from_warehouse_name, tw.name AS to_warehouse_name, il.indent_ref, il.requested_qty,
            COALESCE(r.received_qty_sum,0) AS received_qty_sum, COALESCE(r.shortage_qty_sum,0) AS shortage_qty_sum,
            COALESCE(r.damage_qty_sum,0) AS damage_qty_sum, COALESCE(r.accounted_qty,0) AS accounted_qty,
            (si.issued_qty - COALESCE(r.accounted_qty,0)) AS delta_qty
     FROM stock_issues si
     JOIN materials m ON m.id = si.material_id
     JOIN warehouses fw ON fw.id = si.from_warehouse_id
     JOIN warehouses tw ON tw.id = si.to_warehouse_id
     LEFT JOIN indent_lines il ON il.id = si.indent_line_id
     LEFT JOIN LATERAL (
       SELECT SUM(sr.received_qty) AS received_qty_sum, SUM(sr.shortage_qty) AS shortage_qty_sum,
              SUM(sr.damage_qty) AS damage_qty_sum, SUM(sr.received_qty + sr.shortage_qty + sr.damage_qty) AS accounted_qty
       FROM stock_receipts sr WHERE sr.stock_issue_id = si.id
     ) r ON true
     ${where} ORDER BY si.issue_date DESC`, params
  );
  res.json({ data: result.rows });
}));

// ═══════════════════════════════════════════════════════════════════════════
// MODULE 5: RECEIVE ISSUED STOCK AT CC/FC
// ═══════════════════════════════════════════════════════════════════════════

const receiptSchema = z.object({
  stock_issue_id: z.coerce.number().int().positive(),
  received_qty: z.coerce.number().nonnegative(),
  shortage_qty: z.coerce.number().nonnegative().default(0),
  damage_qty: z.coerce.number().nonnegative().default(0),
  shortage_reason: z.string().optional(),
  receipt_date: z.string(),
  force_complete_reason: z.string().optional(),
});

app.get('/api/v1/stock-issues/:id/receipt-defaults', authenticate, asyncHandler(async (req, res) => {
  const r = await pool.query('SELECT * FROM stock_issues WHERE id = $1', [req.params.id]);
  if (!r.rows.length) throw new ApiError(404, 'NOT_FOUND', `Stock issue ${req.params.id} not found`);
  const issue = r.rows[0];
  const accountedRes = await pool.query(`SELECT COALESCE(SUM(received_qty+shortage_qty+damage_qty),0) AS total FROM stock_receipts WHERE stock_issue_id=$1`, [issue.id]);
  const alreadyAccounted = Number(accountedRes.rows[0].total);
  const expectedQty = Number(issue.issued_qty) - alreadyAccounted;
  res.json({ expected_qty: expectedQty, suggested_received_qty: expectedQty });
}));

app.post('/api/v1/stock-receipts', authenticate, requireRole('CC_EXEC', 'FC_EXEC', 'CC_DP', 'FC_DP', 'PM_STORE_EXEC', 'ADMIN'), asyncHandler(async (req, res) => {
  const parsed = receiptSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid receipt payload', parsed.error.issues);
  const d = parsed.data;
  if ((d.shortage_qty > 0 || d.damage_qty > 0) && !d.shortage_reason) throw new ApiError(422, 'REASON_REQUIRED', 'shortage_reason is mandatory when shortage_qty or damage_qty > 0');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const issueRes = await client.query('SELECT * FROM stock_issues WHERE id = $1 FOR UPDATE', [d.stock_issue_id]);
    if (!issueRes.rows.length) throw new ApiError(404, 'ISSUE_NOT_FOUND', `Stock issue ${d.stock_issue_id} not found`);
    const issue = issueRes.rows[0];

    if (!['ADMIN', 'PM_STORE_EXEC'].includes(req.user.role) && !req.user.warehouse_ids.map(String).includes(String(issue.to_warehouse_id))) {
      throw new ApiError(403, 'FORBIDDEN', 'You are not mapped to the destination warehouse for this issue');
    }
    if (['RECEIVED', 'CANCELLED', 'FORCE_COMPLETED'].includes(issue.status)) throw new ApiError(409, 'ISSUE_CLOSED', `Issue ${issue.issue_ref} is already ${issue.status}`);

    const accountedRes = await client.query(`SELECT COALESCE(SUM(received_qty+shortage_qty+damage_qty),0) AS total FROM stock_receipts WHERE stock_issue_id=$1`, [issue.id]);
    const alreadyAccounted = Number(accountedRes.rows[0].total);
    const thisTotal = d.received_qty + d.shortage_qty + d.damage_qty;
    const remaining = Number(issue.issued_qty) - alreadyAccounted;
    const expectedQtyForReceipt = remaining;
    const receiptRef = genRef('RCV');
    const receiptIns = await client.query(
      `INSERT INTO stock_receipts (receipt_ref, stock_issue_id, received_qty, shortage_qty, damage_qty, shortage_reason, received_by_user_id, receipt_date, expected_qty)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [receiptRef, issue.id, d.received_qty, d.shortage_qty, d.damage_qty, d.shortage_reason || null, req.user.id, d.receipt_date, expectedQtyForReceipt]
    );
    const receiptId = receiptIns.rows[0].id;

    if (d.received_qty > 0) {
      await postLedgerEntry(client, { warehouseId: issue.to_warehouse_id, materialId: issue.material_id, movementType: 'RECEIPT_IN', qtyDelta: d.received_qty, unitCost: issue.unit_cost_snapshot, refTable: 'stock_receipts', refId: receiptId, movementDate: d.receipt_date });
    }
    if (d.shortage_qty + d.damage_qty > 0) {
      await postLedgerEntry(client, { warehouseId: issue.to_warehouse_id, materialId: issue.material_id, movementType: 'RECEIPT_SHORTAGE_WRITE_OFF', qtyDelta: 0, unitCost: issue.unit_cost_snapshot, refTable: 'stock_receipts', refId: receiptId, movementDate: d.receipt_date });
    }

    await writeAudit(client, { userId: req.user.id, action: 'STOCK_RECEIPT_CONFIRMED', entityTable: 'stock_receipts', entityId: receiptId, detail: { receiptRef, issue_id: issue.id, ...d } });
    if (d.force_complete_reason) {
      await client.query(
        `UPDATE stock_issues SET status='FORCE_COMPLETED', force_completed_by=$1, force_completed_at=now(), force_complete_reason=$2, updated_at=now() WHERE id=$3`,
        [req.user.id, d.force_complete_reason, issue.id]
      );
      await writeAudit(client, { userId: req.user.id, action: 'STOCK_ISSUE_FORCE_COMPLETED', entityTable: 'stock_issues', entityId: issue.id, detail: { reason: d.force_complete_reason, via_receipt: receiptRef } });
    }
    await client.query('COMMIT');
    await checkAndNotifyFlashIfFacilityClear(client, issue.to_warehouse_id);
    res.status(201).json({ receipt_id: receiptId, receipt_ref: receiptRef, status: d.force_complete_reason ? 'FORCE_COMPLETED' : 'POSTED' });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

// ═══════════════════════════════════════════════════════════════════════════
// ═══════════════════════════════════════════════════════════════════════════
// FORCE COMPLETE endpoints
// ═══════════════════════════════════════════════════════════════════════════

const forceCompleteSchema = z.object({ reason: z.string().min(1, 'reason is required') });

app.post('/api/v1/purchase-orders/:id/force-complete', authenticate, requireRole('PM_STORE_EXEC', 'ADMIN'), asyncHandler(async (req, res) => {
  const parsed = forceCompleteSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, 'VALIDATION_ERROR', 'reason is required', parsed.error.issues);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query('SELECT * FROM purchase_orders WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!r.rows.length) throw new ApiError(404, 'NOT_FOUND', `PO ${req.params.id} not found`);
    const po = r.rows[0];
    if (['CLOSED', 'CANCELLED', 'FORCE_COMPLETED'].includes(po.status))
      throw new ApiError(409, 'ALREADY_TERMINAL', `PO is already ${po.status}`);
    await client.query(
      `UPDATE purchase_orders SET status='FORCE_COMPLETED', force_completed_by=$1, force_completed_at=now(), force_complete_reason=$2, updated_at=now() WHERE id=$3`,
      [req.user.id, parsed.data.reason, po.id]
    );
    await writeAudit(client, { userId: req.user.id, action: 'PO_FORCE_COMPLETED', entityTable: 'purchase_orders', entityId: po.id, detail: { reason: parsed.data.reason } });
    await client.query('COMMIT');
    res.json({ ok: true, po_id: po.id, status: 'FORCE_COMPLETED' });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

app.post('/api/v1/indent-lines/:id/force-complete', authenticate, requireRole('PM_STORE_EXEC', 'ADMIN'), asyncHandler(async (req, res) => {
  const parsed = forceCompleteSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, 'VALIDATION_ERROR', 'reason is required', parsed.error.issues);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query('SELECT * FROM indent_lines WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!r.rows.length) throw new ApiError(404, 'NOT_FOUND', `Indent line ${req.params.id} not found`);
    const line = r.rows[0];
    if (['FULLY_ISSUED', 'CANCELLED', 'FORCE_COMPLETED'].includes(line.status))
      throw new ApiError(409, 'ALREADY_TERMINAL', `Indent line is already ${line.status}`);
    await client.query(
      `UPDATE indent_lines SET status='FORCE_COMPLETED', force_completed_by=$1, force_completed_at=now(), force_complete_reason=$2, updated_at=now() WHERE id=$3`,
      [req.user.id, parsed.data.reason, line.id]
    );
    await writeAudit(client, { userId: req.user.id, action: 'INDENT_LINE_FORCE_COMPLETED', entityTable: 'indent_lines', entityId: line.id, detail: { reason: parsed.data.reason } });
    await client.query('COMMIT');
    res.json({ ok: true, indent_line_id: line.id, status: 'FORCE_COMPLETED' });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

app.post('/api/v1/stock-issues/:id/force-complete', authenticate, requireRole('CC_EXEC', 'FC_EXEC', 'CC_DP', 'FC_DP', 'PM_STORE_EXEC', 'ADMIN'), asyncHandler(async (req, res) => {
  const parsed = forceCompleteSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, 'VALIDATION_ERROR', 'reason is required', parsed.error.issues);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query('SELECT * FROM stock_issues WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!r.rows.length) throw new ApiError(404, 'NOT_FOUND', `Stock issue ${req.params.id} not found`);
    const issue = r.rows[0];
    if (['RECEIVED', 'CANCELLED', 'FORCE_COMPLETED'].includes(issue.status))
      throw new ApiError(409, 'ALREADY_TERMINAL', `Stock issue is already ${issue.status}`);
    if (!['ADMIN', 'PM_STORE_EXEC'].includes(req.user.role) && !req.user.warehouse_ids.map(String).includes(String(issue.to_warehouse_id)))
      throw new ApiError(403, 'FORBIDDEN', 'You are not mapped to the destination warehouse for this issue');
    await client.query(
      `UPDATE stock_issues SET status='FORCE_COMPLETED', force_completed_by=$1, force_completed_at=now(), force_complete_reason=$2, updated_at=now() WHERE id=$3`,
      [req.user.id, parsed.data.reason, issue.id]
    );
    await writeAudit(client, { userId: req.user.id, action: 'STOCK_ISSUE_FORCE_COMPLETED', entityTable: 'stock_issues', entityId: issue.id, detail: { reason: parsed.data.reason } });
    await client.query('COMMIT');
    await checkAndNotifyFlashIfFacilityClear(client, issue.to_warehouse_id);
    res.json({ ok: true, issue_id: issue.id, status: 'FORCE_COMPLETED' });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

// ═══════════════════════════════════════════════════════════════════════════
// ADMIN OVERRIDE ENDPOINTS
// ═══════════════════════════════════════════════════════════════════════════

async function snapshotAndLog(client, { adminUserId, entityTable, entityId, action, reason, previousState }) {
  await client.query(
    `INSERT INTO admin_reversals (admin_user_id, entity_table, entity_id, action, reason, previous_state) VALUES ($1,$2,$3,$4,$5,$6)`,
    [adminUserId, entityTable, entityId, action, reason, JSON.stringify(previousState)]
  );
}

// ── Goods Receipts ────────────────────────────────────────────────────────
app.patch('/api/v1/admin/goods-receipts/:id', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const { reason, ...fields } = req.body;
  if (!reason) throw new ApiError(400, 'REASON_REQUIRED', 'reason is required');
  const allowed = ['grn_qty', 'grn_date', 'invoice_no', 'invoice_date', 'notes'];
  const sets = []; const vals = [];
  for (const [k, v] of Object.entries(fields)) {
    if (allowed.includes(k)) { vals.push(v); sets.push(`${k}=$${vals.length}`); }
  }
  if (!sets.length) throw new ApiError(400, 'NO_FIELDS', 'No editable fields provided');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query('SELECT * FROM goods_receipts WHERE id=$1 FOR UPDATE', [req.params.id]);
    if (!r.rows.length) throw new ApiError(404, 'NOT_FOUND', `GRN ${req.params.id} not found`);
    const grn = r.rows[0];
    await snapshotAndLog(client, { adminUserId: req.user.id, entityTable: 'goods_receipts', entityId: grn.id, action: 'EDIT', reason, previousState: grn });
    vals.push(req.params.id);
    await client.query(`UPDATE goods_receipts SET ${sets.join(',')} WHERE id=$${vals.length}`, vals);
    // Re-run PO sync trigger fires automatically; also re-sync ledger if grn_qty changed
    if (fields.grn_qty !== undefined) {
      await client.query(`UPDATE stock_ledger SET qty_delta=$1 WHERE ref_table='goods_receipts' AND ref_id=$2 AND movement_type='GRN_INWARD'`, [fields.grn_qty, grn.id]);
    }
    await writeAudit(client, { userId: req.user.id, action: 'ADMIN_GRN_EDITED', entityTable: 'goods_receipts', entityId: grn.id, detail: { reason, fields } });
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

app.post('/api/v1/admin/goods-receipts/:id/cancel', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const { reason } = req.body;
  if (!reason) throw new ApiError(400, 'REASON_REQUIRED', 'reason is required');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query('SELECT * FROM goods_receipts WHERE id=$1 FOR UPDATE', [req.params.id]);
    if (!r.rows.length) throw new ApiError(404, 'NOT_FOUND', `GRN ${req.params.id} not found`);
    const grn = r.rows[0];
    if (grn.status === 'REVERSED') throw new ApiError(409, 'ALREADY_REVERSED', 'GRN is already reversed');
    await snapshotAndLog(client, { adminUserId: req.user.id, entityTable: 'goods_receipts', entityId: grn.id, action: 'REVERSE', reason, previousState: grn });
    await client.query(`UPDATE goods_receipts SET status='REVERSED' WHERE id=$1`, [grn.id]);
    await postLedgerEntry(client, { warehouseId: grn.warehouse_id, materialId: grn.material_id, movementType: 'REVERSAL', qtyDelta: -Number(grn.grn_qty), unitCost: grn.unit_price, refTable: 'goods_receipts', refId: grn.id, movementDate: new Date().toISOString().slice(0, 10) });
    await writeAudit(client, { userId: req.user.id, action: 'ADMIN_GRN_REVERSED', entityTable: 'goods_receipts', entityId: grn.id, detail: { reason } });
    await client.query('COMMIT');
    res.json({ ok: true, status: 'REVERSED' });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

// ── Purchase Orders (admin cancel) ───────────────────────────────────────
app.post('/api/v1/admin/purchase-orders/:id/cancel', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const { reason } = req.body;
  if (!reason?.trim()) throw new ApiError(400, 'REASON_REQUIRED', 'reason is required');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query('SELECT * FROM purchase_orders WHERE id=$1 FOR UPDATE', [req.params.id]);
    if (!r.rows.length) throw new ApiError(404, 'NOT_FOUND', `PO ${req.params.id} not found`);
    const po = r.rows[0];
    if (['CANCELLED', 'CLOSED', 'FORCE_COMPLETED'].includes(po.status))
      throw new ApiError(409, 'ALREADY_TERMINAL', `PO is already ${po.status}`);
    await snapshotAndLog(client, { adminUserId: req.user.id, entityTable: 'purchase_orders', entityId: po.id, action: 'CANCEL', reason: reason.trim(), previousState: po });
    await client.query(`UPDATE purchase_orders SET status='CANCELLED', updated_at=now() WHERE id=$1`, [po.id]);
    await writeAudit(client, { userId: req.user.id, action: 'ADMIN_PO_CANCELLED', entityTable: 'purchase_orders', entityId: po.id, detail: { reason: reason.trim() } });
    await client.query('COMMIT');
    res.json({ ok: true, id: po.id, status: 'CANCELLED' });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

// ── Purchase Orders (super-admin: reverse an accidental Force Complete) ────
// Recomputes the correct status from received_qty_cache (mirrors the logic in
// fn_sync_po_received_qty) rather than blindly resetting to OPEN, so a PO that
// had already received partial stock before being force-completed lands back
// in PARTIALLY_RECEIVED, not OPEN.
app.post('/api/v1/admin/purchase-orders/:id/reverse-force-complete', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const { reason } = req.body;
  if (!reason?.trim()) throw new ApiError(400, 'REASON_REQUIRED', 'reason is required');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query('SELECT * FROM purchase_orders WHERE id=$1 FOR UPDATE', [req.params.id]);
    if (!r.rows.length) throw new ApiError(404, 'NOT_FOUND', `PO ${req.params.id} not found`);
    const po = r.rows[0];
    if (po.status !== 'FORCE_COMPLETED') throw new ApiError(409, 'NOT_FORCE_COMPLETED', `PO is ${po.status}, not FORCE_COMPLETED — nothing to reverse`);

    const received = Number(po.received_qty_cache);
    const restoredStatus = received >= Number(po.po_qty) ? 'CLOSED' : received > 0 ? 'PARTIALLY_RECEIVED' : 'OPEN';

    await snapshotAndLog(client, { adminUserId: req.user.id, entityTable: 'purchase_orders', entityId: po.id, action: 'REVERSE_FORCE_COMPLETE', reason: reason.trim(), previousState: po });
    await client.query(
      `UPDATE purchase_orders SET status=$1, force_completed_by=NULL, force_completed_at=NULL, force_complete_reason=NULL, updated_at=now() WHERE id=$2`,
      [restoredStatus, po.id]
    );
    await writeAudit(client, { userId: req.user.id, action: 'ADMIN_PO_FORCE_COMPLETE_REVERSED', entityTable: 'purchase_orders', entityId: po.id, detail: { reason: reason.trim(), restoredStatus } });
    await client.query('COMMIT');
    res.json({ ok: true, id: po.id, status: restoredStatus });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

// ── Stock Issues ──────────────────────────────────────────────────────────
app.patch('/api/v1/admin/stock-issues/:id', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const { reason, ...fields } = req.body;
  if (!reason) throw new ApiError(400, 'REASON_REQUIRED', 'reason is required');
  const allowed = ['issued_qty', 'issue_date', 'vehicle_no', 'notes'];
  const sets = []; const vals = [];
  for (const [k, v] of Object.entries(fields)) {
    if (allowed.includes(k)) { vals.push(v); sets.push(`${k}=$${vals.length}`); }
  }
  if (!sets.length) throw new ApiError(400, 'NO_FIELDS', 'No editable fields provided');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query('SELECT * FROM stock_issues WHERE id=$1 FOR UPDATE', [req.params.id]);
    if (!r.rows.length) throw new ApiError(404, 'NOT_FOUND', `Stock issue ${req.params.id} not found`);
    const issue = r.rows[0];
    await snapshotAndLog(client, { adminUserId: req.user.id, entityTable: 'stock_issues', entityId: issue.id, action: 'EDIT', reason, previousState: issue });
    vals.push(req.params.id);
    await client.query(`UPDATE stock_issues SET ${sets.join(',')}, updated_at=now() WHERE id=$${vals.length}`, vals);
    if (fields.issued_qty !== undefined) {
      await client.query(`UPDATE stock_ledger SET qty_delta=$1 WHERE ref_table='stock_issues' AND ref_id=$2 AND movement_type='ISSUE_OUT'`, [-Number(fields.issued_qty), issue.id]);
    }
    await writeAudit(client, { userId: req.user.id, action: 'ADMIN_ISSUE_EDITED', entityTable: 'stock_issues', entityId: issue.id, detail: { reason, fields } });
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

app.post('/api/v1/admin/stock-issues/:id/cancel', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const { reason } = req.body;
  if (!reason) throw new ApiError(400, 'REASON_REQUIRED', 'reason is required');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query('SELECT * FROM stock_issues WHERE id=$1 FOR UPDATE', [req.params.id]);
    if (!r.rows.length) throw new ApiError(404, 'NOT_FOUND', `Stock issue ${req.params.id} not found`);
    const issue = r.rows[0];
    if (issue.status === 'CANCELLED') throw new ApiError(409, 'ALREADY_CANCELLED', 'Issue is already cancelled');
    await snapshotAndLog(client, { adminUserId: req.user.id, entityTable: 'stock_issues', entityId: issue.id, action: 'CANCEL', reason, previousState: issue });
    await client.query(`UPDATE stock_issues SET status='CANCELLED', updated_at=now() WHERE id=$1`, [issue.id]);
    await postLedgerEntry(client, { warehouseId: issue.from_warehouse_id, materialId: issue.material_id, movementType: 'REVERSAL', qtyDelta: Number(issue.issued_qty), unitCost: issue.unit_cost_snapshot, refTable: 'stock_issues', refId: issue.id, movementDate: new Date().toISOString().slice(0, 10) });
    await writeAudit(client, { userId: req.user.id, action: 'ADMIN_ISSUE_CANCELLED', entityTable: 'stock_issues', entityId: issue.id, detail: { reason } });
    await client.query('COMMIT');
    res.json({ ok: true, status: 'CANCELLED' });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

// ── Stock Receipts ────────────────────────────────────────────────────────
app.patch('/api/v1/admin/stock-receipts/:id', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const { reason, ...fields } = req.body;
  if (!reason) throw new ApiError(400, 'REASON_REQUIRED', 'reason is required');
  const allowed = ['received_qty', 'shortage_qty', 'damage_qty', 'shortage_reason', 'receipt_date'];
  const sets = []; const vals = [];
  for (const [k, v] of Object.entries(fields)) {
    if (allowed.includes(k)) { vals.push(v); sets.push(`${k}=$${vals.length}`); }
  }
  if (!sets.length) throw new ApiError(400, 'NO_FIELDS', 'No editable fields provided');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query('SELECT * FROM stock_receipts WHERE id=$1 FOR UPDATE', [req.params.id]);
    if (!r.rows.length) throw new ApiError(404, 'NOT_FOUND', `Stock receipt ${req.params.id} not found`);
    const receipt = r.rows[0];
    const issueRes = await client.query('SELECT * FROM stock_issues WHERE id=$1', [receipt.stock_issue_id]);
    const issue = issueRes.rows[0];
    await snapshotAndLog(client, { adminUserId: req.user.id, entityTable: 'stock_receipts', entityId: receipt.id, action: 'EDIT', reason, previousState: receipt });
    vals.push(req.params.id);
    await client.query(`UPDATE stock_receipts SET ${sets.join(',')} WHERE id=$${vals.length}`, vals);
    if (fields.received_qty !== undefined) {
      await client.query(`UPDATE stock_ledger SET qty_delta=$1 WHERE ref_table='stock_receipts' AND ref_id=$2 AND movement_type='RECEIPT_IN'`, [Number(fields.received_qty), receipt.id]);
    }
    await writeAudit(client, { userId: req.user.id, action: 'ADMIN_RECEIPT_EDITED', entityTable: 'stock_receipts', entityId: receipt.id, detail: { reason, fields } });
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

app.post('/api/v1/admin/stock-receipts/:id/cancel', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const { reason } = req.body;
  if (!reason) throw new ApiError(400, 'REASON_REQUIRED', 'reason is required');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query('SELECT * FROM stock_receipts WHERE id=$1 FOR UPDATE', [req.params.id]);
    if (!r.rows.length) throw new ApiError(404, 'NOT_FOUND', `Stock receipt ${req.params.id} not found`);
    const receipt = r.rows[0];
    const issueRes = await client.query('SELECT * FROM stock_issues WHERE id=$1', [receipt.stock_issue_id]);
    const issue = issueRes.rows[0];
    await snapshotAndLog(client, { adminUserId: req.user.id, entityTable: 'stock_receipts', entityId: receipt.id, action: 'REVERSE', reason, previousState: receipt });
    if (receipt.received_qty > 0) {
      await postLedgerEntry(client, { warehouseId: issue.to_warehouse_id, materialId: issue.material_id, movementType: 'REVERSAL', qtyDelta: -Number(receipt.received_qty), unitCost: issue.unit_cost_snapshot, refTable: 'stock_receipts', refId: receipt.id, movementDate: new Date().toISOString().slice(0, 10) });
    }
    await client.query(`DELETE FROM stock_receipts WHERE id=$1`, [receipt.id]);
    await writeAudit(client, { userId: req.user.id, action: 'ADMIN_RECEIPT_CANCELLED', entityTable: 'stock_receipts', entityId: receipt.id, detail: { reason } });
    await client.query('COMMIT');
    res.json({ ok: true, deleted: true });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

// ── Admin Audit Log ───────────────────────────────────────────────────────
app.get('/api/v1/ledger', authenticate, requireRole('PM_STORE_EXEC', 'ADMIN'), asyncHandler(async (req, res) => {
  const { warehouse_id, date_from, date_to, material_id } = req.query;
  if (!warehouse_id) throw new ApiError(400, 'MISSING_PARAM', 'warehouse_id is required');
  if (!date_from || !date_to) throw new ApiError(400, 'MISSING_PARAM', 'date_from and date_to are required');

  const params = [warehouse_id, date_from, date_to];
  let matFilter = '';
  if (material_id) { params.push(material_id); matFilter = `AND sl.material_id = $${params.length}`; }

  const { rows } = await pool.query(`
    SELECT
      sl.id,
      sl.movement_date::text AS movement_date,
      sl.movement_type,
      sl.qty_delta,
      m.code  AS material_code,
      m.name  AS material_name,
      m.unit,
      m.stickers_per_roll,
      m.meters_per_unit,
      m.pieces_per_kg,
      CASE sl.movement_type::text
        WHEN 'GRN_INWARD'       THEN 'Vendor GRN' || COALESCE(' · PO ' || po.po_no, '')
        WHEN 'ISSUE_OUT'        THEN 'Dispatched to ' || COALESCE(dest_w.name || ' (' || dest_w.code || ')', 'facility')
        WHEN 'RECEIPT_IN'       THEN 'Received from PM Store' || COALESCE(' · ' || src_iss.issue_ref, '')
        WHEN 'CONSUMPTION'      THEN 'Consumed in operations · Run #' || sl.ref_id
        WHEN 'AUDIT_ADJUSTMENT' THEN 'Audit adjustment'
        ELSE sl.movement_type::text
      END AS reason
    FROM stock_ledger sl
    JOIN materials m ON m.id = sl.material_id
    LEFT JOIN goods_receipts        gr      ON sl.ref_table = 'goods_receipts'  AND sl.ref_id = gr.id
    LEFT JOIN purchase_orders       po      ON gr.po_id = po.id
    LEFT JOIN stock_issues          iss_out ON sl.ref_table = 'stock_issues'    AND sl.ref_id = iss_out.id
    LEFT JOIN warehouses            dest_w  ON dest_w.id = iss_out.to_warehouse_id
    LEFT JOIN stock_receipts        sr      ON sl.ref_table = 'stock_receipts'  AND sl.ref_id = sr.id
    LEFT JOIN stock_issues          src_iss ON sr.stock_issue_id = src_iss.id
    WHERE sl.warehouse_id = $1
      AND sl.movement_date BETWEEN $2 AND $3
      ${matFilter}
    ORDER BY sl.movement_date DESC, sl.id DESC
  `, params);

  res.json(rows);
}));

app.get('/api/v1/admin/downloads', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const { rows } = await pool.query(`
    SELECT 'indent' AS type, ib.batch_ref, ib.source_filename, ib.created_at, ib.total_rows, ib.valid_rows, u.name AS uploaded_by_name
    FROM indent_batches ib LEFT JOIN users u ON u.id = ib.uploaded_by_user_id
    WHERE ib.source_file_key IS NOT NULL
    UNION ALL
    SELECT 'po' AS type, pb.batch_ref, pb.source_filename, pb.created_at, pb.total_rows, pb.valid_rows, u.name AS uploaded_by_name
    FROM po_batches pb LEFT JOIN users u ON u.id = pb.uploaded_by_user_id
    WHERE pb.source_file_key IS NOT NULL
    ORDER BY created_at DESC
  `);
  res.json(rows);
}));

app.get('/api/v1/admin/audit-log', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const { entity_table, entity_id, user_id, date_from, date_to, page = 1, page_size = 50 } = req.query;
  const limit = Math.min(Number(page_size), 200);
  const offset = (Number(page) - 1) * limit;

  const buildWhere = (prefix, idField = 'entity_id', userField = 'user_id') => {
    const conds = []; const params = [];
    if (entity_table) { params.push(entity_table); conds.push(`${prefix}entity_table=$${params.length}`); }
    if (entity_id) { params.push(entity_id); conds.push(`${prefix}${idField}=$${params.length}`); }
    if (user_id) { params.push(user_id); conds.push(`${prefix}${userField}=$${params.length}`); }
    if (date_from) { params.push(date_from); conds.push(`${prefix}created_at>=$${params.length}`); }
    if (date_to) { params.push(date_to); conds.push(`${prefix}created_at<=$${params.length}`); }
    return { where: conds.length ? `WHERE ${conds.join(' AND ')}` : '', params };
  };

  const aw = buildWhere('al.');
  const rw = buildWhere('ar.', 'entity_id', 'admin_user_id');

  const [auditRows, reversalRows] = await Promise.all([
    pool.query(
      `SELECT 'audit' AS source, al.id, al.user_id, u.name AS user_name, u.email AS user_email,
              al.action, al.entity_table, al.entity_id, al.detail, al.created_at
       FROM audit_log al LEFT JOIN users u ON u.id = al.user_id
       ${aw.where} ORDER BY al.created_at DESC`, aw.params),
    pool.query(
      `SELECT 'reversal' AS source, ar.id, ar.admin_user_id AS user_id, u.name AS user_name, u.email AS user_email,
              ar.action, ar.entity_table, ar.entity_id, ar.reason AS detail, ar.created_at
       FROM admin_reversals ar LEFT JOIN users u ON u.id = ar.admin_user_id
       ${rw.where} ORDER BY ar.created_at DESC`, rw.params),
  ]);

  const merged = [...auditRows.rows, ...reversalRows.rows]
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
    .slice(offset, offset + limit);

  res.json({ data: merged, page: Number(page), page_size: limit });
}));

// ── Admin Overview ────────────────────────────────────────────────────────
app.get('/api/v1/admin/overview', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const { since } = req.query;
  // Parameterized ($1), not string-interpolated — `since` is user-controlled
  // (req.query) and was previously spliced directly into the SQL text below,
  // which was a SQL injection vector reachable by any ADMIN-role account.
  const sinceParams = since ? [since] : [];
  const sinceDateClause = since ? 'AND indent_date >= $1' : '';
  const sincePoClause = since ? 'AND po_date >= $1' : '';
  const sinceIssuedClause = since ? 'AND issue_date >= $1' : '';
  const sinceReceiptClause = since ? 'AND receipt_date >= $1' : '';

  const [indents, pos, stock, issues, receipts, lowStock] = await Promise.all([
    pool.query(`SELECT il.*, w.name AS warehouse_name, m.code AS material_code, m.name AS material_name, m.unit FROM indent_lines il JOIN warehouses w ON w.id=il.warehouse_id JOIN materials m ON m.id=il.material_id WHERE 1=1 ${sinceDateClause} ORDER BY il.indent_date DESC`, sinceParams),
    pool.query(`SELECT po.*, m.code AS material_code, m.name AS material_name, m.unit, m.meters_per_unit, m.stickers_per_roll, m.pieces_per_kg, w.name AS warehouse_name FROM purchase_orders po JOIN materials m ON m.id=po.material_id JOIN warehouses w ON w.id=po.pm_store_warehouse_id WHERE 1=1 ${sincePoClause} ORDER BY po.po_date DESC`, sinceParams),
    pool.query(`SELECT cs.warehouse_id, w.name AS warehouse_name, cs.material_id, m.code AS material_code, m.name AS material_name, m.unit, m.meters_per_unit, m.stickers_per_roll, m.pieces_per_kg, cs.on_hand_qty, cs.weighted_avg_cost FROM v_current_stock cs JOIN warehouses w ON w.id=cs.warehouse_id JOIN materials m ON m.id=cs.material_id ORDER BY w.name, m.code`),
    pool.query(`SELECT si.*, m.code AS material_code, m.name AS material_name, fw.name AS from_warehouse_name, tw.name AS to_warehouse_name FROM stock_issues si JOIN materials m ON m.id=si.material_id JOIN warehouses fw ON fw.id=si.from_warehouse_id JOIN warehouses tw ON tw.id=si.to_warehouse_id WHERE 1=1 ${sinceIssuedClause} ORDER BY si.issue_date DESC`, sinceParams),
    pool.query(`SELECT sr.*, si.issue_ref, m.code AS material_code, m.name AS material_name FROM stock_receipts sr JOIN stock_issues si ON si.id=sr.stock_issue_id JOIN materials m ON m.id=si.material_id WHERE 1=1 ${sinceReceiptClause} ORDER BY sr.receipt_date DESC`, sinceParams),
    pool.query(`SELECT * FROM v_low_stock_alerts ORDER BY warehouse_name, material_code`),
  ]);

  res.json({
    indents: indents.rows,
    purchase_orders: pos.rows,
    current_stock: stock.rows,
    stock_issues: issues.rows,
    stock_receipts: receipts.rows,
    low_stock_alerts: lowStock.rows,
  });
}));

// ── Admin Dashboard — multi-city overview ──────────────────────────────────
// A facility "belongs to" a PM store under the same same-city-or-Bangalore-
// fallback rule as isFacilityInPmStoreScope (server/index.js:323), computed
// here in JS against the small, in-memory warehouse list — these grids are
// a few dozen rows at most, so this is far simpler than reproducing that
// rule as a correlated subquery for every grouping below.
app.get('/api/v1/admin/dashboard-overview', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const [warehousesRes, posRes, indentsRes, lowStockRes, consumptionRes, auditRes] = await Promise.all([
    pool.query(`SELECT id, code, name, city, warehouse_type FROM warehouses WHERE is_active ORDER BY city, name`),
    pool.query(`SELECT pm_store_warehouse_id, status FROM purchase_orders WHERE status IN ('OPEN', 'PARTIALLY_RECEIVED')`),
    pool.query(`SELECT warehouse_id, (requested_qty - issued_qty) AS pending_qty FROM indent_lines WHERE status IN ('PENDING', 'PARTIALLY_ISSUED')`),
    pool.query(`SELECT * FROM v_low_stock_alerts ORDER BY warehouse_name, material_code`),
    pool.query(`SELECT id, run_date, status, facility_filter, started_at, completed_at, last_error FROM consumption_runs WHERE started_at >= now() - interval '3 days' ORDER BY started_at DESC`),
    pool.query(`SELECT al.id, al.action, al.entity_table, al.created_at, u.email AS user_email
                FROM audit_log al LEFT JOIN users u ON u.id = al.user_id
                ORDER BY al.created_at DESC LIMIT 15`),
  ]);

  const warehouses = warehousesRes.rows;
  const pmStores = warehouses.filter((w) => w.warehouse_type === 'PM_STORE');
  const facilities = warehouses.filter((w) => w.warehouse_type !== 'PM_STORE');
  const pmCities = pmStores.map((w) => w.city);
  const bangalorePmStore = pmStores.find((w) => w.city === 'Bangalore');

  function pmStoreForFacility(facility) {
    const sameCity = pmStores.find((p) => p.city === facility.city);
    if (sameCity) return sameCity;
    if (bangalorePmStore && !pmCities.includes(facility.city)) return bangalorePmStore;
    return null;
  }

  const facilitiesByPmStore = new Map(pmStores.map((p) => [p.id, []]));
  for (const f of facilities) {
    const owner = pmStoreForFacility(f);
    if (owner) facilitiesByPmStore.get(owner.id).push(f);
  }

  const byWarehouseId = new Map(warehouses.map((w) => [w.id, w]));
  const pendingByWarehouse = new Map();
  for (const row of indentsRes.rows) {
    pendingByWarehouse.set(row.warehouse_id, (pendingByWarehouse.get(row.warehouse_id) || 0) + Number(row.pending_qty));
  }
  const openPosByPmStore = new Map();
  for (const row of posRes.rows) {
    openPosByPmStore.set(row.pm_store_warehouse_id, (openPosByPmStore.get(row.pm_store_warehouse_id) || 0) + 1);
  }
  const lowStockByWarehouse = new Map();
  for (const row of lowStockRes.rows) {
    lowStockByWarehouse.set(row.warehouse_id, (lowStockByWarehouse.get(row.warehouse_id) || 0) + 1);
  }

  // consumption_runs.facility_filter is a comma-separated list of warehouse
  // codes (see consumptionScraper.js) — map each run to the PM store(s) that
  // own those facilities' codes, to report "last run" / failures per city.
  const codeToWarehouse = new Map(warehouses.map((w) => [w.code, w]));
  function pmStoresForRun(run) {
    const codes = (run.facility_filter || '').split(',').map((c) => c.trim()).filter(Boolean);
    const owners = new Set();
    for (const code of codes) {
      const wh = codeToWarehouse.get(code);
      if (!wh) continue;
      const owner = wh.warehouse_type === 'PM_STORE' ? wh : pmStoreForFacility(wh);
      if (owner) owners.add(owner.id);
    }
    return owners;
  }
  const lastRunByPmStore = new Map();
  const failedRunsByPmStore = new Map(pmStores.map((p) => [p.id, []]));
  for (const run of consumptionRes.rows) {
    for (const pmId of pmStoresForRun(run)) {
      if (!lastRunByPmStore.has(pmId)) lastRunByPmStore.set(pmId, run); // rows are DESC by started_at
      if (run.status === 'FAILED') failedRunsByPmStore.get(pmId).push(run);
    }
  }

  const pmStoreCards = pmStores.map((p) => ({
    warehouse_id: p.id, code: p.code, name: p.name, city: p.city,
    facilities_served: facilitiesByPmStore.get(p.id).length,
    pending_indents_qty: facilitiesByPmStore.get(p.id).reduce((sum, f) => sum + (pendingByWarehouse.get(f.id) || 0), 0),
    open_pos: openPosByPmStore.get(p.id) || 0,
    low_stock_count: lowStockByWarehouse.get(p.id) || 0,
    last_consumption_run: lastRunByPmStore.get(p.id) || null,
    failed_runs_last_3_days: failedRunsByPmStore.get(p.id).length,
  }));

  const cities = [...new Set(warehouses.map((w) => w.city))];

  res.json({
    kpis: {
      cities_count: cities.length,
      pm_stores_count: pmStores.length,
      facilities_count: facilities.length,
      open_pos_count: posRes.rows.length,
      pending_indent_lines_count: indentsRes.rows.length,
      low_stock_count: lowStockRes.rows.length,
      consumption_failures_last_3_days: consumptionRes.rows.filter((r) => r.status === 'FAILED').length,
    },
    pm_store_cards: pmStoreCards,
    low_stock_alerts: lowStockRes.rows.map((r) => ({ ...r, city: byWarehouseId.get(r.warehouse_id)?.city || null })),
    consumption_failures: consumptionRes.rows.filter((r) => r.status === 'FAILED'),
    recent_activity: auditRes.rows,
  });
}));

// MODULE 6: PM STORE EXEC DASHBOARD — read-only aggregates
// ═══════════════════════════════════════════════════════════════════════════

app.get('/api/v1/dashboard/indents-to-process', authenticate, requireRole('PM_STORE_EXEC', 'ADMIN'), asyncHandler(async (req, res) => {
  const result = await pool.query(
    `SELECT il.warehouse_id, w.name AS warehouse_name, w.warehouse_type,
            il.material_id, m.code AS material_code, m.name AS material_name, m.unit,
            m.meters_per_unit, m.stickers_per_roll, m.pieces_per_kg,
            il.indent_date,
            SUM(il.requested_qty) AS total_requested,
            SUM(il.issued_qty)    AS total_issued,
            SUM(il.requested_qty - il.issued_qty) AS pending_qty,
            COUNT(*) AS line_count
     FROM indent_lines il
     JOIN warehouses w ON w.id = il.warehouse_id
     JOIN materials  m ON m.id = il.material_id
     WHERE il.status IN ('PENDING', 'PARTIALLY_ISSUED')
     GROUP BY il.warehouse_id, w.name, w.warehouse_type,
              il.material_id, m.code, m.name, m.unit, m.meters_per_unit, m.stickers_per_roll, m.pieces_per_kg, il.indent_date
     ORDER BY w.name, m.code`
  );
  res.json({ data: result.rows });
}));

app.get('/api/v1/dashboard/po-schedule', authenticate, requireRole('PM_STORE_EXEC', 'ADMIN'), asyncHandler(async (req, res) => {
  const result = await pool.query(
    `SELECT po.id, po.po_no, po.vendor_name,
            po.material_id, m.code AS material_code, m.name AS material_name,
            m.meters_per_unit, m.stickers_per_roll, m.pieces_per_kg, m.unit,
            po.pm_store_warehouse_id, w.name AS warehouse_name,
            po.po_qty, po.received_qty_cache,
            (po.po_qty - po.received_qty_cache) AS remaining_qty,
            po.po_date, po.expected_delivery, po.status, po.created_at
     FROM purchase_orders po
     JOIN materials  m ON m.id = po.material_id
     JOIN warehouses w ON w.id = po.pm_store_warehouse_id
     WHERE po.status IN ('OPEN', 'PARTIALLY_RECEIVED')
     ORDER BY po.expected_delivery NULLS LAST`
  );
  res.json({ data: result.rows });
}));

app.get('/api/v1/dashboard/low-stock-alerts', authenticate, requireRole('PM_STORE_EXEC', 'ADMIN'), asyncHandler(async (req, res) => {
  const result = await pool.query(
    `SELECT w.id AS warehouse_id, w.name AS warehouse_name, w.warehouse_type,
            m.id AS material_id, m.code AS material_code, m.name AS material_name, m.unit,
            m.meters_per_unit, m.stickers_per_roll, m.pieces_per_kg,
            COALESCE(cs.on_hand_qty, 0) AS on_hand_qty,
            COALESCE(msl.min_qty, m.low_stock_qty) AS min_qty
     FROM warehouses w
     CROSS JOIN materials m
     LEFT JOIN v_current_stock cs ON cs.warehouse_id = w.id AND cs.material_id = m.id
     LEFT JOIN min_stock_levels msl ON msl.warehouse_id = w.id AND msl.material_id = m.id
     WHERE w.is_active AND m.is_active
       AND CASE WHEN m.meters_per_unit   IS NOT NULL THEN COALESCE(cs.on_hand_qty, 0) / m.meters_per_unit
                WHEN m.stickers_per_roll IS NOT NULL THEN COALESCE(cs.on_hand_qty, 0) / m.stickers_per_roll
                WHEN m.pieces_per_kg     IS NOT NULL THEN COALESCE(cs.on_hand_qty, 0) / m.pieces_per_kg
                ELSE COALESCE(cs.on_hand_qty, 0)
           END <= COALESCE(msl.min_qty, m.low_stock_qty)
     ORDER BY w.name, m.code`
  );
  res.json({ data: result.rows });
}));

app.get('/api/v1/stock/current', authenticate, asyncHandler(async (req, res) => {
  const { warehouse_id } = req.query;
  const params = [];
  const conditions = [];
  if (warehouse_id) { params.push(warehouse_id); conditions.push(`cs.warehouse_id = $${params.length}`); }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const result = await pool.query(
    `SELECT cs.warehouse_id, w.name AS warehouse_name, w.code AS warehouse_code, cs.material_id, m.code AS material_code, m.name AS material_name, m.unit,
            m.meters_per_unit, m.stickers_per_roll, m.pieces_per_kg,
            COALESCE(cs.on_hand_qty, 0) AS on_hand_qty, cs.weighted_avg_cost,
            COALESCE(msl.min_qty, m.low_stock_qty) AS min_qty,
            CASE WHEN
              CASE WHEN m.meters_per_unit   IS NOT NULL THEN COALESCE(cs.on_hand_qty, 0) / m.meters_per_unit
                   WHEN m.stickers_per_roll IS NOT NULL THEN COALESCE(cs.on_hand_qty, 0) / m.stickers_per_roll
                   WHEN m.pieces_per_kg     IS NOT NULL THEN COALESCE(cs.on_hand_qty, 0) / m.pieces_per_kg
                   ELSE COALESCE(cs.on_hand_qty, 0)
              END <= COALESCE(msl.min_qty, m.low_stock_qty)
            THEN true ELSE false END AS is_low_stock
     FROM v_current_stock cs
     JOIN warehouses w ON w.id = cs.warehouse_id
     JOIN materials m ON m.id = cs.material_id
     LEFT JOIN min_stock_levels msl ON msl.warehouse_id = cs.warehouse_id AND msl.material_id = cs.material_id
     ${where}
     ORDER BY w.name, m.code`,
    params
  );
  res.json({ data: result.rows });
}));

// ─────────────────────────────────────────────────────────────────────────
// Reference data endpoints (for populating dropdowns in the upload UI)
// ─────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────
// Business Units + Facility (warehouse) management — admin-only
// ─────────────────────────────────────────────────────────────────────────

app.get('/api/v1/admin/business-units', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const r = await pool.query('SELECT id, code, name, is_active FROM business_units ORDER BY name');
  res.json({ data: r.rows });
}));

app.post('/api/v1/admin/business-units', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const schema = z.object({ code: z.string().min(1).max(40), name: z.string().min(1).max(120) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, 'VALIDATION_ERROR', 'code and name are required', parsed.error.issues);
  const r = await pool.query(
    'INSERT INTO business_units (code, name) VALUES ($1,$2) RETURNING id, code, name, is_active',
    [parsed.data.code.toUpperCase(), parsed.data.name]
  );
  await writeAudit(pool, { userId: req.user.id, action: 'BUSINESS_UNIT_CREATED', entityTable: 'business_units', entityId: r.rows[0].id, detail: parsed.data });
  res.status(201).json({ data: r.rows[0] });
}));

app.patch('/api/v1/admin/business-units/:id', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const schema = z.object({ name: z.string().min(1).max(120).optional(), is_active: z.boolean().optional() });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid payload', parsed.error.issues);
  const d = parsed.data;
  if (d.name === undefined && d.is_active === undefined) throw new ApiError(400, 'NO_FIELDS', 'No editable fields provided');
  const sets = []; const vals = [];
  if (d.name !== undefined) { vals.push(d.name); sets.push(`name=$${vals.length}`); }
  if (d.is_active !== undefined) { vals.push(d.is_active); sets.push(`is_active=$${vals.length}`); }
  vals.push(req.params.id);
  const r = await pool.query(`UPDATE business_units SET ${sets.join(',')} WHERE id=$${vals.length} RETURNING id, code, name, is_active`, vals);
  if (!r.rows.length) throw new ApiError(404, 'NOT_FOUND', 'Business unit not found');
  await writeAudit(pool, { userId: req.user.id, action: 'BUSINESS_UNIT_UPDATED', entityTable: 'business_units', entityId: Number(req.params.id), detail: d });
  res.json({ data: r.rows[0] });
}));

app.get('/api/v1/admin/facilities', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const r = await pool.query(
    `SELECT w.id, w.code, w.name, w.city, w.warehouse_type, w.is_active, w.business_unit_id, bu.name AS business_unit_name,
            w.approver_user_id, au.name AS approver_name
     FROM warehouses w JOIN business_units bu ON bu.id = w.business_unit_id
     LEFT JOIN users au ON au.id = w.approver_user_id ORDER BY w.name`
  );
  res.json({ data: r.rows });
}));

app.post('/api/v1/admin/facilities', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const schema = z.object({
    code: z.string().min(1).max(20),
    name: z.string().min(1).max(120),
    city: z.string().min(1).max(60),
    warehouse_type: z.enum(['PM_STORE', 'CC', 'FC']),
    business_unit_id: z.coerce.number().int().positive(),
    approver_user_id: z.coerce.number().int().positive().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid facility payload', parsed.error.issues);
  const d = parsed.data;
  const buCheck = await pool.query('SELECT id FROM business_units WHERE id=$1 AND is_active', [d.business_unit_id]);
  if (!buCheck.rows.length) throw new ApiError(422, 'INVALID_BU', 'business_unit_id does not refer to an active business unit');
  const r = await pool.query(
    `INSERT INTO warehouses (code, name, city, warehouse_type, business_unit_id, approver_user_id) VALUES ($1,$2,$3,$4,$5,$6)
     RETURNING id, code, name, city, warehouse_type, is_active, business_unit_id, approver_user_id`,
    [d.code, d.name, d.city, d.warehouse_type, d.business_unit_id, d.approver_user_id ?? null]
  );
  await writeAudit(pool, { userId: req.user.id, action: 'FACILITY_CREATED', entityTable: 'warehouses', entityId: r.rows[0].id, detail: d });
  res.status(201).json({ data: r.rows[0] });
}));

app.patch('/api/v1/admin/facilities/:id', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const schema = z.object({
    name: z.string().min(1).max(120).optional(),
    city: z.string().min(1).max(60).optional(),
    warehouse_type: z.enum(['PM_STORE', 'CC', 'FC']).optional(),
    business_unit_id: z.coerce.number().int().positive().optional(),
    approver_user_id: z.coerce.number().int().positive().nullable().optional(),
    is_active: z.boolean().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid payload', parsed.error.issues);
  const d = parsed.data;
  if (Object.keys(d).length === 0) throw new ApiError(400, 'NO_FIELDS', 'No editable fields provided');
  if (d.business_unit_id !== undefined) {
    const buCheck = await pool.query('SELECT id FROM business_units WHERE id=$1 AND is_active', [d.business_unit_id]);
    if (!buCheck.rows.length) throw new ApiError(422, 'INVALID_BU', 'business_unit_id does not refer to an active business unit');
  }
  const sets = []; const vals = [];
  for (const [col, val] of Object.entries(d)) { vals.push(val); sets.push(`${col}=$${vals.length}`); }
  vals.push(req.params.id);
  const r = await pool.query(
    `UPDATE warehouses SET ${sets.join(',')} WHERE id=$${vals.length} RETURNING id, code, name, city, warehouse_type, is_active, business_unit_id, approver_user_id`, vals
  );
  if (!r.rows.length) throw new ApiError(404, 'NOT_FOUND', 'Facility not found');
  await writeAudit(pool, { userId: req.user.id, action: 'FACILITY_UPDATED', entityTable: 'warehouses', entityId: Number(req.params.id), detail: d });
  res.json({ data: r.rows[0] });
}));

app.get('/api/v1/warehouses', authenticate, asyncHandler(async (req, res) => {
  const { type } = req.query;
  const params = [];
  // Build WHERE clause cleanly to avoid SQL fragmentation bugs
  const where = type ? (params.push(type), 'WHERE w.is_active AND w.warehouse_type = $1') : 'WHERE w.is_active';
  const r = await pool.query(
    `SELECT w.id, w.code, w.name, w.city, w.warehouse_type, w.business_unit_id, bu.name AS business_unit_name
     FROM warehouses w JOIN business_units bu ON bu.id = w.business_unit_id
     ${where} ORDER BY w.name`, params
  );
  res.json({ data: r.rows });
}));

app.get('/api/v1/materials', authenticate, asyncHandler(async (req, res) => {
  const r = await pool.query('SELECT id, code, name, category, unit, master_price, meters_per_unit, stickers_per_roll, consumption_rate, pieces_per_kg FROM materials WHERE is_active ORDER BY code');
  // ?city= overlays that city's material_city_prices override onto
  // master_price (falls back to the global price when no override exists)
  // — lets the Admin Portal show "what this city actually pays" per material.
  const { city } = req.query;
  let data = r.rows;
  if (city) {
    const overrideRes = await pool.query(
      `SELECT material_id, price FROM material_city_prices WHERE city = $1`,
      [city]
    );
    const overrideById = new Map(overrideRes.rows.map((row) => [String(row.material_id), Number(row.price)]));
    data = data.map((m) => (overrideById.has(String(m.id)) ? { ...m, master_price: overrideById.get(String(m.id)), city_price: true } : { ...m, city_price: false }));
  }
  res.json({ data });
}));

app.post('/api/v1/materials', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const { name, category, unit, master_price, low_stock_qty, meters_per_unit, stickers_per_roll, consumption_rate, pieces_per_kg } = req.body;
  if (!name || !unit) throw new ApiError(400, 'VALIDATION_ERROR', 'name and unit are required');

  // Auto-generate SKU code: first word of category (or name), up to 4 chars + sequential suffix
  const source = (category || name).trim();
  const prefix = source.split(/\s+/)[0].replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 4) || 'PM';
  const existing = await pool.query(`SELECT code FROM materials WHERE code ~ $1`, [`^${prefix}-\\d+$`]);
  const maxN = existing.rows.reduce((m, r) => { const n = parseInt(r.code.split('-').pop(), 10); return n > m ? n : m; }, 0);
  const code = `${prefix}-${String(maxN + 1).padStart(2, '0')}`;

  const r = await pool.query(
    `INSERT INTO materials (code, name, category, unit, master_price, low_stock_qty, meters_per_unit, stickers_per_roll, consumption_rate, pieces_per_kg, is_active)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,true) RETURNING *`,
    [code, name.trim(), category?.trim() || null, unit,
     master_price || null, low_stock_qty != null && low_stock_qty !== '' ? Number(low_stock_qty) : 0,
     meters_per_unit || null, stickers_per_roll || null, consumption_rate || null, pieces_per_kg || null]
  );
  await writeAudit(pool, { userId: req.user.id, action: 'MATERIAL_CREATED', entityTable: 'materials', entityId: r.rows[0].id, detail: { code, name, unit } });
  res.status(201).json({ data: r.rows[0] });
}));

// ═══════════════════════════════════════════════════════════════════════════
// MODULE: MATERIAL PRICE BULK UPLOAD + HISTORY
// ═══════════════════════════════════════════════════════════════════════════
// File format: PackTrack Code, PackTrack Name, Item, UOM, Cost per UOM
// mentioned, City Code. Only "PackTrack Code" (→ materials.code), "Cost per
// UOM mentioned" (→ material_city_prices.price), and "City Code" (→ that
// city's PM Store warehouse code, e.g. CS-002 for Chennai) are actually
// written; Name/Item/UOM are informational, for the uploader to visually
// confirm the row against the right material. City Code (not a free-text
// city name) is mandatory per row — one file can carry several cities' rows
// at once, and keying by the PM Store's own warehouse code (rather than a
// typed city name) rules out spelling/casing variance across uploads.
app.post('/api/v1/materials/price-upload', authenticate, requireRole('ADMIN'), upload.single('file'),
  asyncHandler(async (req, res) => {
    if (!req.file) throw new ApiError(400, 'FILE_REQUIRED', 'No file uploaded under field "file"');
    const rawRows = parseUploadedFile(req.file);
    if (!rawRows.length) throw new ApiError(400, 'EMPTY_FILE', 'File contains no data rows');

    const matRows = (await pool.query('SELECT id, code, master_price FROM materials')).rows;
    const matByCode = new Map(matRows.map((r) => [r.code.toLowerCase().trim(), r]));

    const pmStoreRows = (await pool.query(`SELECT code, city FROM warehouses WHERE warehouse_type = 'PM_STORE' AND is_active`)).rows;
    const cityByPmStoreCode = new Map(pmStoreRows.map((r) => [r.code.toLowerCase().trim(), r.city]));

    const cityPriceCache = new Map(); // city -> Map(material_id -> price), loaded lazily per city seen

    const updated = [];
    const unchanged = [];
    const notFound = [];
    const invalidCity = [];

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const row of rawRows) {
        const code = String(row['packtrack_code'] ?? row['pm_code'] ?? '').trim();
        const priceRaw = row['cost_per_uom_mentioned'] ?? row['cost_per_uom'];
        const pmStoreCode = String(row['city_code'] ?? '').trim();
        if (!code || priceRaw === '' || priceRaw === null || priceRaw === undefined) continue;
        const newPrice = Number(priceRaw);
        if (Number.isNaN(newPrice)) continue;

        if (!pmStoreCode) { invalidCity.push(`${code} (no City Code given)`); continue; }
        const city = cityByPmStoreCode.get(pmStoreCode.toLowerCase());
        if (!city) { invalidCity.push(`${code} (unknown City Code "${pmStoreCode}")`); continue; }

        const mat = matByCode.get(code.toLowerCase());
        if (!mat) { notFound.push(code); continue; }

        if (!cityPriceCache.has(city)) {
          const cityRows = (await client.query('SELECT material_id, price FROM material_city_prices WHERE city = $1', [city])).rows;
          cityPriceCache.set(city, new Map(cityRows.map((r) => [String(r.material_id), Number(r.price)])));
        }
        const cityPriceByMatId = cityPriceCache.get(city);
        const oldPrice = cityPriceByMatId.has(String(mat.id)) ? cityPriceByMatId.get(String(mat.id)) : null;
        if (oldPrice === newPrice) { unchanged.push(`${code} (${city})`); continue; }

        await client.query(
          `INSERT INTO material_price_history (material_id, material_code, old_price, new_price, changed_by, source_file, city) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [mat.id, mat.code, oldPrice ?? Number(mat.master_price), newPrice, req.user.id, req.file.originalname, city]
        );
        await client.query(
          `INSERT INTO material_city_prices (city, material_id, price, updated_by) VALUES ($1,$2,$3,$4)
           ON CONFLICT (city, material_id) DO UPDATE SET price = $3, updated_by = $4, updated_at = now()`,
          [city, mat.id, newPrice, req.user.id]
        );
        cityPriceByMatId.set(String(mat.id), newPrice); // keep in-memory map correct if the file repeats a code+city
        updated.push(`${code} (${city})`);
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }

    await writeAudit(pool, { userId: req.user.id, action: 'MATERIAL_PRICE_UPLOADED', entityTable: 'materials', entityId: 0, detail: { updated: updated.length, unchanged: unchanged.length, not_found: notFound.length, invalid_city: invalidCity.length, source_file: req.file.originalname } });
    res.status(201).json({ updated, unchanged, notFound, invalidCity });
  })
);

app.get('/api/v1/materials/price-history', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const { material_id, city } = req.query;
  const params = [];
  const conditions = [];
  if (material_id) { params.push(material_id); conditions.push(`h.material_id = $${params.length}`); }
  // city omitted -> every row (global + every city); city given -> that
  // city's changes only. There's no "global-only" filter value since the
  // UI always shows a City column instead of needing to isolate NULLs.
  if (city) { params.push(city); conditions.push(`h.city = $${params.length}`); }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const r = await pool.query(
    `SELECT h.id, h.material_id, h.material_code, h.old_price, h.new_price, h.source_file, h.created_at, h.city,
            u.name AS changed_by_name
       FROM material_price_history h
       LEFT JOIN users u ON u.id = h.changed_by
      ${where}
      ORDER BY h.created_at DESC
      LIMIT 500`,
    params
  );
  res.json({ data: r.rows });
}));

// ─────────────────────────────────────────────────────────────────────────
// Error handling
// ─────────────────────────────────────────────────────────────────────────

// Serve React frontend for all non-API routes (production)
const frontendDist = path.join(__dirname, '..', 'frontend', 'dist');
app.use(express.static(frontendDist));
// ═══════════════════════════════════════════════════════════════════════════
// MODULE: SKU PACKAGING MASTER UPLOAD
// ═══════════════════════════════════════════════════════════════════════════

// CSV columns (after parseUploadedFile normalisation — lowercase, spaces→underscore):
//   fsn_id           → sku_code
//   weight_lot       → sku_name (not the "SKU Name" column — the vendor's real SKU-master
//                       export carries the descriptive label under "Weight Lot" instead)
//   source           → source (stored as-is, informational)
//   ean              → ean (stored as-is, one EAN per FSN)
//   packing_type     → packing_type (stored as-is, e.g. Bag / Net / Box)
//   packing_material → primary material (looked up by name OR code, case-insensitive)
//   sec._packing_(*) → secondary / tertiary materials (any col matching this pattern,
//                       non-empty/non-zero value = material is used; name extracted
//                       from between the outer parentheses)
app.post('/api/v1/sku-packaging-master/upload', authenticate, requireRole('ADMIN'), upload.single('file'),
  asyncHandler(async (req, res) => {
    if (!req.file) throw new ApiError(400, 'FILE_REQUIRED', 'No file uploaded under field "file"');
    const rawRows = parseUploadedFile(req.file);
    if (!rawRows.length) throw new ApiError(400, 'EMPTY_FILE', 'File contains no data rows');

    // Build lookup: lowercase(name) → code  AND  lowercase(code) → code
    const matRows = (await pool.query('SELECT code, name, meters_per_unit FROM materials WHERE is_active')).rows;
    const matByName = new Map(matRows.map((r) => [r.name.toLowerCase().trim(), r.code]));
    const matByCode = new Map(matRows.map((r) => [r.code.toLowerCase().trim(), r.code]));
    const meterRollCodes = new Set(matRows.filter((r) => r.meters_per_unit).map((r) => r.code));
    function resolveMaterial(val) {
      if (!val) return null;
      const v = String(val).toLowerCase().trim();
      return matByName.get(v) ?? matByCode.get(v) ?? null;
    }
    // The PM map file's "Consumption Qty"/"Sec. packing (...)" values are in cm
    // for roll materials (DB stores roll quantities in meters — see 016_meters_
    // per_unit_fix.sql) but already in the material's own base unit (pieces) for
    // everything else, e.g. Butter Paper's 0.25 = 0.25 pieces, no conversion.
    // Confirmed directly by the user 2026-11-17. Convert once at upload time so
    // the scraper can apply the stored rate directly with no further scaling.
    function toBaseUnitRate(code, rawRate) {
      if (rawRate === null) return null;
      return meterRollCodes.has(code) ? rawRate / 100 : rawRate;
    }

    // Detect secondary packing column keys from first data row
    // Keys look like: sec._packing_(cling_wrap), sec._packing_(foam_roll), etc.
    const firstRowKeys = Object.keys(rawRows[0] ?? {});
    const secPackingCols = firstRowKeys.filter((k) => /^sec[._].*packing/i.test(k));

    const errors = [];
    const validRows = [];

    for (let i = 0; i < rawRows.length; i++) {
      const rowNum = i + 2;
      const row = rawRows[i];

      const sku_code = String(row['fsn_id'] ?? row['fsn'] ?? row['sku_code'] ?? '').trim();
      const sku_name = String(row['weight_lot'] ?? '').trim() || null;
      const source = String(row['source'] ?? '').trim() || null;
      const ean = String(row['ean'] ?? '').trim() || null;
      const packing_type = String(row['packing_type'] ?? '').trim() || null;
      const pmCodeRaw = String(row['pm_code'] ?? '').trim();
      const pmPacktrackNameRaw = String(row['pm_packtrack_name'] ?? '').trim();
      const primaryRaw = String(row['packing_material'] ?? row['primary_pm_code'] ?? '').trim();
      const parseRate = (v) => (v === '' || v === null || v === undefined || Number.isNaN(Number(v)) ? null : Number(v));
      // "Consumption Qty" (Vishal's PM map file) is the primary material's
      // per-unit rate — primary_consumption_rate/etc. kept as a fallback for
      // files that already name the column that way directly.
      const primaryRawRate = parseRate(row['consumption_qty'] ?? row['primary_consumption_rate']);

      if (!sku_code) { errors.push({ row: rowNum, error: 'FSN ID is required' }); continue; }

      // Packing Material (col H) is optional: an FSN can be uploaded with no primary
      // material mapped at all (e.g. MRP-sticker-only SKUs). MRP sticker (barcode +
      // wax ribbon) deduction only requires the FSN to have a sku_packaging_master
      // row — it does not depend on primary_pm_code resolving to anything. If a
      // value IS provided, it must still resolve to a real material.
      //
      // PM Code / PM Packtrack Name (added 2026-11-17) are the authoritative
      // PackTrack identifiers and take priority over the free-text "Packing
      // Material" column when present — found live that the vendor's own
      // "Packing Material" text can have typos (e.g. "SOOOW" vs "Soow") that
      // fail to resolve even though the row is otherwise valid.
      let primary_pm_code = null;
      if (pmCodeRaw) {
        primary_pm_code = resolveMaterial(pmCodeRaw);
        if (!primary_pm_code) {
          errors.push({ row: rowNum, error: `PM Code '${pmCodeRaw}' not found in materials` });
          continue;
        }
      } else if (pmPacktrackNameRaw) {
        primary_pm_code = resolveMaterial(pmPacktrackNameRaw);
        if (!primary_pm_code) {
          errors.push({ row: rowNum, error: `PM Packtrack Name '${pmPacktrackNameRaw}' not found in materials` });
          continue;
        }
      } else if (primaryRaw) {
        primary_pm_code = resolveMaterial(primaryRaw);
        if (!primary_pm_code) {
          errors.push({ row: rowNum, error: `Packing Material '${primaryRaw}' not found in materials (match by name or code)` });
          continue;
        }
      }
      const primary_consumption_rate = primary_pm_code ? toBaseUnitRate(primary_pm_code, primaryRawRate) : null;

      // Collect sec. packing materials — any column with a non-empty, non-zero
      // value. That value IS the per-unit consumption rate for that material
      // (e.g. "Sec. packing (Cling wrap)" = 0.42), not just a yes/no flag —
      // carried through to secondary/tertiary_consumption_rate in file order.
      const secEntries = [];
      for (const col of secPackingCols) {
        const val = row[col];
        const isEmpty = val === '' || val === null || val === undefined || Number(val) === 0;
        if (isEmpty) continue;
        // Extract material name from the column header, e.g. "sec._packing_(foam_roll)" → "Foam Roll"
        const nameMatch = col.match(/\(([^)]+)\)/);
        const matName = nameMatch ? nameMatch[1].replace(/_/g, ' ') : col;
        const code = resolveMaterial(matName);
        if (code && code !== primary_pm_code && !secEntries.some((e) => e.code === code)) {
          secEntries.push({ code, rate: toBaseUnitRate(code, parseRate(val)) });
        }
      }

      validRows.push({
        sku_code, sku_name, source, ean, packing_type, primary_pm_code,
        secondary_pm_code: secEntries[0]?.code ?? null,
        tertiary_pm_code: secEntries[1]?.code ?? null,
        primary_consumption_rate,
        secondary_consumption_rate: secEntries[0]?.rate ?? null,
        tertiary_consumption_rate: secEntries[1]?.rate ?? null,
      });
    }

    // Dedupe by sku_code within this file (last occurrence wins, matching the previous
    // sequential-upsert behavior) — a single batched INSERT can't hit the same
    // ON CONFLICT row twice in one statement.
    const bySku = new Map();
    for (const r of validRows) bySku.set(r.sku_code, r);
    const dedupedRows = [...bySku.values()];

    // Batch upserts instead of one round-trip per row — a full FSN catalog can be
    // thousands of rows, and one query per row was slow enough to trip Railway's
    // proxy timeout (surfaces to the client as a non-JSON "upstream error" body).
    const BATCH_SIZE = 1000;
    for (let i = 0; i < dedupedRows.length; i += BATCH_SIZE) {
      const chunk = dedupedRows.slice(i, i + BATCH_SIZE);
      await pool.query(
        `INSERT INTO sku_packaging_master (sku_code, sku_name, source, ean, packing_type, primary_pm_code, secondary_pm_code, tertiary_pm_code, primary_consumption_rate, secondary_consumption_rate, tertiary_consumption_rate, uploaded_by, uploaded_at)
         SELECT sku_code, sku_name, source, ean, packing_type, primary_pm_code, secondary_pm_code, tertiary_pm_code, primary_consumption_rate, secondary_consumption_rate, tertiary_consumption_rate, $12, now()
         FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::numeric[], $10::numeric[], $11::numeric[])
           AS t(sku_code, sku_name, source, ean, packing_type, primary_pm_code, secondary_pm_code, tertiary_pm_code, primary_consumption_rate, secondary_consumption_rate, tertiary_consumption_rate)
         ON CONFLICT (sku_code) DO UPDATE SET
           -- sku_name/source/ean/packing_type: a file that doesn't carry that
           -- column (or leaves it blank for this row) must not blank out a
           -- value a previous upload set — COALESCE keeps the existing value
           -- rather than nulling it. Found live 2026-09-23: a Packing-Type-only
           -- re-upload with no EAN column wiped 658 previously-mapped EANs.
           -- primary/secondary/tertiary material codes stay unconditional —
           -- blanking Packing Material is an established, intentional action
           -- (MRP-sticker-only SKUs), not a value this upload just doesn't carry.
           -- consumption rates follow the same COALESCE convention as the
           -- display-only fields: a file without rate columns must not wipe
           -- rates a previous, rate-carrying upload set.
           sku_name = COALESCE(EXCLUDED.sku_name, sku_packaging_master.sku_name),
           source = COALESCE(EXCLUDED.source, sku_packaging_master.source),
           ean = COALESCE(EXCLUDED.ean, sku_packaging_master.ean),
           packing_type = COALESCE(EXCLUDED.packing_type, sku_packaging_master.packing_type),
           primary_pm_code = EXCLUDED.primary_pm_code,
           secondary_pm_code = EXCLUDED.secondary_pm_code,
           tertiary_pm_code = EXCLUDED.tertiary_pm_code,
           primary_consumption_rate = COALESCE(EXCLUDED.primary_consumption_rate, sku_packaging_master.primary_consumption_rate),
           secondary_consumption_rate = COALESCE(EXCLUDED.secondary_consumption_rate, sku_packaging_master.secondary_consumption_rate),
           tertiary_consumption_rate = COALESCE(EXCLUDED.tertiary_consumption_rate, sku_packaging_master.tertiary_consumption_rate),
           uploaded_by = EXCLUDED.uploaded_by,
           uploaded_at = EXCLUDED.uploaded_at`,
        [
          chunk.map((r) => r.sku_code),
          chunk.map((r) => r.sku_name),
          chunk.map((r) => r.source),
          chunk.map((r) => r.ean),
          chunk.map((r) => r.packing_type),
          chunk.map((r) => r.primary_pm_code),
          chunk.map((r) => r.secondary_pm_code),
          chunk.map((r) => r.tertiary_pm_code),
          chunk.map((r) => r.primary_consumption_rate),
          chunk.map((r) => r.secondary_consumption_rate),
          chunk.map((r) => r.tertiary_consumption_rate),
          req.user.id,
        ]
      );
    }

    const upserted = dedupedRows.map((r) => r.sku_code);

    await writeAudit(pool, { userId: req.user.id, action: 'SKU_MASTER_UPLOADED', entityTable: 'sku_packaging_master', entityId: 0, detail: { upserted: upserted.length, errors: errors.length } });
    res.status(201).json({ total_rows: rawRows.length, upserted: upserted.length, error_rows: errors.length, errors: errors.slice(0, 200) });
  })
);

app.get('/api/v1/sku-packaging-master', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const { page = 1, page_size = 100 } = req.query;
  const limit = Math.min(Number(page_size), 500);
  const offset = (Number(page) - 1) * limit;
  const r = await pool.query(
    `SELECT s.*, u.name AS uploaded_by_name FROM sku_packaging_master s LEFT JOIN users u ON u.id = s.uploaded_by ORDER BY s.sku_code LIMIT $1 OFFSET $2`,
    [limit, offset]
  );
  res.json({ data: r.rows, page: Number(page), page_size: limit });
}));

// ═══════════════════════════════════════════════════════════════════════════
// MODULE: PM CONFIG — barcode-scan packing validation (/pmconfig)
// ═══════════════════════════════════════════════════════════════════════════
// Shelf/QC point flow: scan an EAN, see PackTrack's current sku_packaging_master
// mapping, either confirm it ("Same as Bizfin") or record what it actually is.
// Every submission — confirmed or corrected — lands in sku_validation_scans,
// a pure log table. Nothing here ever writes back to sku_packaging_master; that
// table stays the CSV-upload-owned source of truth, this is just a QC trail.

// Ops day: 2:00 PM IST through the next day's 5:59:59 AM IST — the batching-
// day window used to flag/restrict re-scanning the same SKU/EAN. The gap
// between 6am and 2pm IST has no active ops day; duplicate checks are
// skipped entirely there rather than guessing which day a stray scan in
// that gap should count against.
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
function currentOpsDayWindow(now = new Date()) {
  const nowIst = new Date(now.getTime() + IST_OFFSET_MS);
  const h = nowIst.getUTCHours();
  const y = nowIst.getUTCFullYear(), mo = nowIst.getUTCMonth(), da = nowIst.getUTCDate();
  let startIstMs, endIstMs;
  if (h >= 14) {
    startIstMs = Date.UTC(y, mo, da, 14, 0, 0);
    endIstMs = Date.UTC(y, mo, da + 1, 6, 0, 0);
  } else if (h < 6) {
    startIstMs = Date.UTC(y, mo, da - 1, 14, 0, 0);
    endIstMs = Date.UTC(y, mo, da, 6, 0, 0);
  } else {
    return null;
  }
  return { start: new Date(startIstMs - IST_OFFSET_MS), end: new Date(endIstMs - IST_OFFSET_MS) };
}

// Latest scan of this SKU (or bare EAN, when unmapped) within the given ops-
// day window, if any — keyed the same way pmconfigScanHistorySql /
// pmconfigScanHistoryByEanSql already are.
async function findOpsDayScan(client, { skuCode, ean, window }) {
  if (!window) return null;
  const r = await client.query(
    skuCode
      ? `SELECT v.id, v.scanned_by, v.scanned_at, u.name AS scanned_by_name, u.email AS scanned_by_email
         FROM sku_validation_scans v JOIN users u ON u.id = v.scanned_by
         WHERE v.sku_code = $1 AND v.scanned_at >= $2 AND v.scanned_at < $3
         ORDER BY v.scanned_at DESC LIMIT 1`
      : `SELECT v.id, v.scanned_by, v.scanned_at, u.name AS scanned_by_name, u.email AS scanned_by_email
         FROM sku_validation_scans v JOIN users u ON u.id = v.scanned_by
         WHERE v.sku_code IS NULL AND v.ean = $1 AND v.scanned_at >= $2 AND v.scanned_at < $3
         ORDER BY v.scanned_at DESC LIMIT 1`,
    skuCode ? [skuCode, window.start, window.end] : [ean, window.start, window.end]
  );
  return r.rows[0] || null;
}

const pmconfigScanHistorySql = `
  SELECT v.id, v.same_as_bizfin, v.primary_pm_code, v.secondary_pm_code, v.tertiary_pm_code,
         v.primary_pm_other, v.secondary_pm_other, v.tertiary_pm_other,
         v.photo_path, v.photo_url, v.scanned_at, u.name AS scanned_by_name, u.email AS scanned_by_email
  FROM sku_validation_scans v JOIN users u ON u.id = v.scanned_by
  WHERE v.sku_code = $1
  ORDER BY v.scanned_at DESC
  LIMIT 10
`;

// Scan history for an EAN that has no sku_packaging_master mapping — keyed
// by ean instead of sku_code, since there is no sku_code. Mirrors
// pmconfigScanHistorySql's shape so the frontend doesn't need to branch on it.
const pmconfigScanHistoryByEanSql = `
  SELECT v.id, v.same_as_bizfin, v.primary_pm_code, v.secondary_pm_code, v.tertiary_pm_code,
         v.primary_pm_other, v.secondary_pm_other, v.tertiary_pm_other,
         v.photo_path, v.photo_url, v.scanned_at, u.name AS scanned_by_name, u.email AS scanned_by_email
  FROM sku_validation_scans v JOIN users u ON u.id = v.scanned_by
  WHERE v.ean = $1 AND v.sku_code IS NULL
  ORDER BY v.scanned_at DESC
  LIMIT 10
`;

// Sentinel the frontend sends for a tier's code field when the physical
// material isn't in the materials list at all — the free-text companion
// field (e.g. primary_pm_other) is then required instead of a real code.
const PM_OTHER_SENTINEL = '__OTHER__';

app.get('/api/v1/pmconfig/lookup', authenticate, requireRole('PM_CONFIG', 'QC', 'ADMIN'), asyncHandler(async (req, res) => {
  const { ean } = req.query;
  if (!ean) throw new ApiError(400, 'EAN_REQUIRED', 'ean query param is required');
  const trimmedEan = String(ean).trim();

  const skuRes = await pool.query(
    `SELECT s.sku_code, s.sku_name, s.ean, s.packing_type,
            s.primary_pm_code, mp.name AS primary_pm_name,
            s.secondary_pm_code, ms.name AS secondary_pm_name,
            s.tertiary_pm_code, mt.name AS tertiary_pm_name
     FROM sku_packaging_master s
     LEFT JOIN materials mp ON mp.code = s.primary_pm_code
     LEFT JOIN materials ms ON ms.code = s.secondary_pm_code
     LEFT JOIN materials mt ON mt.code = s.tertiary_pm_code
     WHERE s.ean = $1`,
    [trimmedEan]
  );

  const opsWindow = currentOpsDayWindow();

  if (!skuRes.rows.length) {
    // No FSN mapping — still worth knowing which EANs are actually being
    // scanned in the field with no map, and what the packaging material
    // looks like on them, so return a 200 with sku: null instead of a 404.
    // The frontend lets the user log what they see against the bare EAN.
    const history = await pool.query(pmconfigScanHistoryByEanSql, [trimmedEan]);
    const dup = await findOpsDayScan(pool, { skuCode: null, ean: trimmedEan, window: opsWindow });
    return res.json({
      sku: null, ean: trimmedEan, recent_scans: history.rows,
      already_scanned_today: dup ? { scanned_by_name: dup.scanned_by_name, scanned_by_email: dup.scanned_by_email, scanned_at: dup.scanned_at, is_you: dup.scanned_by === req.user.id } : null,
    });
  }

  const sku = skuRes.rows[0];
  const history = await pool.query(pmconfigScanHistorySql, [sku.sku_code]);
  const dup = await findOpsDayScan(pool, { skuCode: sku.sku_code, ean: null, window: opsWindow });
  res.json({
    sku, recent_scans: history.rows,
    already_scanned_today: dup ? { scanned_by_name: dup.scanned_by_name, scanned_by_email: dup.scanned_by_email, scanned_at: dup.scanned_at, is_you: dup.scanned_by === req.user.id } : null,
  });
}));

const pmconfigPhotoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!file.mimetype.startsWith('image/')) return cb(new ApiError(400, 'INVALID_FILE', 'Only image files are allowed'));
    cb(null, true);
  },
});

// Shared by /pmconfig/validate and PATCH /pmconfig/scans/:id — resolves the
// submitted primary/secondary/tertiary fields (or snapshots sku_packaging_master
// when same_as_bizfin) into the actual columns to write.
async function resolvePmFields(pool, d, sku) {
  const matRows = (await pool.query('SELECT code, name FROM materials WHERE is_active')).rows;
  const matByName = new Map(matRows.map((r) => [r.name.toLowerCase().trim(), r.code]));
  const matByCode = new Map(matRows.map((r) => [r.code.toLowerCase().trim(), r.code]));
  function resolveMaterial(val) {
    if (!val) return null;
    const v = String(val).toLowerCase().trim();
    return matByName.get(v) ?? matByCode.get(v) ?? null;
  }

  let primary_pm_code, secondary_pm_code, tertiary_pm_code;
  let primary_pm_other = null, secondary_pm_other = null, tertiary_pm_other = null;
  if (d.same_as_bizfin) {
    // Never trust the client's copy of the mapping — snapshot the
    // current sku_packaging_master row server-side.
    primary_pm_code = sku.primary_pm_code;
    secondary_pm_code = sku.secondary_pm_code;
    tertiary_pm_code = sku.tertiary_pm_code;
  } else {
    if (d.primary_pm_code === PM_OTHER_SENTINEL) {
      primary_pm_other = (d.primary_pm_other || '').trim();
      if (!primary_pm_other) throw new ApiError(400, 'PRIMARY_OTHER_REQUIRED', 'Primary packing material description is required when "Others" is selected');
    } else {
      if (!d.primary_pm_code) throw new ApiError(400, 'PRIMARY_REQUIRED', 'Primary packing material is required when not "Same as Bizfin"');
      primary_pm_code = resolveMaterial(d.primary_pm_code);
      if (!primary_pm_code) throw new ApiError(400, 'MATERIAL_NOT_FOUND', `Primary packing material '${d.primary_pm_code}' not found`);
    }
    if (d.secondary_pm_code === PM_OTHER_SENTINEL) {
      secondary_pm_other = (d.secondary_pm_other || '').trim();
      if (!secondary_pm_other) throw new ApiError(400, 'SECONDARY_OTHER_REQUIRED', 'Secondary packing material description is required when "Others" is selected');
    } else if (d.secondary_pm_code) {
      secondary_pm_code = resolveMaterial(d.secondary_pm_code);
      if (!secondary_pm_code) throw new ApiError(400, 'MATERIAL_NOT_FOUND', `Secondary packing material '${d.secondary_pm_code}' not found`);
    }
    if (d.tertiary_pm_code === PM_OTHER_SENTINEL) {
      tertiary_pm_other = (d.tertiary_pm_other || '').trim();
      if (!tertiary_pm_other) throw new ApiError(400, 'TERTIARY_OTHER_REQUIRED', 'Tertiary packing material description is required when "Others" is selected');
    } else if (d.tertiary_pm_code) {
      tertiary_pm_code = resolveMaterial(d.tertiary_pm_code);
      if (!tertiary_pm_code) throw new ApiError(400, 'MATERIAL_NOT_FOUND', `Tertiary packing material '${d.tertiary_pm_code}' not found`);
    }
  }
  return { primary_pm_code, secondary_pm_code, tertiary_pm_code, primary_pm_other, secondary_pm_other, tertiary_pm_other };
}

app.post('/api/v1/pmconfig/validate', authenticate, requireRole('PM_CONFIG', 'QC', 'ADMIN'), pmconfigPhotoUpload.single('photo'),
  asyncHandler(async (req, res) => {
    const { CC_FACILITY_CODES } = require('./config/pmStoreFacilities');
    const schema = z.object({
      // sku_code is absent when the EAN scanned had no FSN mapping at all —
      // ean is required in that case, it's the only identifying data.
      sku_code: z.string().optional(),
      ean: z.string().optional(),
      // Not z.coerce.boolean() — that's Boolean(val), which is true for the
      // literal string "false" too. Multipart fields always arrive as
      // strings, so match the string explicitly.
      same_as_bizfin: z.enum(['true', 'false']).transform((v) => v === 'true'),
      primary_pm_code: z.string().optional(),
      secondary_pm_code: z.string().optional(),
      tertiary_pm_code: z.string().optional(),
      primary_pm_other: z.string().optional(),
      secondary_pm_other: z.string().optional(),
      tertiary_pm_other: z.string().optional(),
      // Present + exactly "YES" when the same user is knowingly re-submitting
      // a SKU/EAN they already scanned earlier in today's ops day.
      confirm_rescan: z.string().optional(),
      // Which CC facility this scan was physically done at — required, per
      // direct instruction, so every scan carries facility context.
      cc_facility_code: z.string(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid validate payload', parsed.error.issues);
    const d = parsed.data;
    if (!CC_FACILITY_CODES.includes(d.cc_facility_code)) {
      throw new ApiError(400, 'INVALID_CC_FACILITY', `'${d.cc_facility_code}' is not a known CC facility code`);
    }

    let sku = null;
    if (d.sku_code) {
      const skuRes = await pool.query('SELECT * FROM sku_packaging_master WHERE sku_code = $1', [d.sku_code]);
      if (!skuRes.rows.length) throw new ApiError(404, 'SKU_NOT_FOUND', `SKU '${d.sku_code}' not found`);
      sku = skuRes.rows[0];
    } else {
      if (!d.ean || !d.ean.trim()) throw new ApiError(400, 'EAN_REQUIRED', 'EAN is required when there is no FSN mapping');
      // "Same as Bizfin" compares the pack against PackTrack's own mapping —
      // meaningless with no mapping to compare against. Ignore whatever the
      // client sent and always take the "log what you see" branch below.
      d.same_as_bizfin = false;
    }

    // Ops-day duplicate guard — re-checked here server-side regardless of
    // what the lookup response already told the client, since state can
    // change between lookup and submit. A different user is a hard block,
    // no override; the same user can proceed only by sending
    // confirm_rescan: "YES" (the frontend gets there via a type-to-confirm
    // dialog, never a plain click).
    const opsWindow = currentOpsDayWindow();
    if (opsWindow) {
      const dup = await findOpsDayScan(pool, { skuCode: sku ? sku.sku_code : null, ean: sku ? null : d.ean.trim(), window: opsWindow });
      if (dup) {
        if (dup.scanned_by !== req.user.id) {
          throw new ApiError(409, 'ALREADY_SCANNED_TODAY', `Already scanned today by ${dup.scanned_by_name} at ${new Date(dup.scanned_at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', day: '2-digit', month: 'short' })} IST`, { scanned_by_name: dup.scanned_by_name, scanned_at: dup.scanned_at });
        }
        if ((d.confirm_rescan || '').trim().toUpperCase() !== 'YES') {
          throw new ApiError(409, 'RESCAN_CONFIRMATION_REQUIRED', "You already updated this once in today's batching day — type YES to confirm updating again.");
        }
      }
    }

    const { primary_pm_code, secondary_pm_code, tertiary_pm_code, primary_pm_other, secondary_pm_other, tertiary_pm_other } = await resolvePmFields(pool, d, sku);

    let photo_path = null;
    let photo_url = null;
    if (req.file) {
      photo_path = `pmconfig-scans/${d.sku_code || 'unmapped'}-${Date.now()}${path.extname(req.file.originalname)}`;
      photo_url = await uploadPmconfigPhoto(photo_path, req.file.buffer, req.file.mimetype);
    }

    const ean = d.ean || sku?.ean || null;
    const ins = await pool.query(
      `INSERT INTO sku_validation_scans (sku_code, ean, same_as_bizfin, primary_pm_code, secondary_pm_code, tertiary_pm_code, primary_pm_other, secondary_pm_other, tertiary_pm_other, photo_path, photo_url, scanned_by, cc_facility_code)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
      [d.sku_code || null, ean, d.same_as_bizfin, primary_pm_code || null, secondary_pm_code || null, tertiary_pm_code || null, primary_pm_other, secondary_pm_other, tertiary_pm_other, photo_path, photo_url, req.user.id, d.cc_facility_code]
    );
    await writeAudit(pool, { userId: req.user.id, action: 'SKU_VALIDATION_SCAN', entityTable: 'sku_validation_scans', entityId: ins.rows[0].id, detail: { sku_code: d.sku_code || null, ean, same_as_bizfin: d.same_as_bizfin, cc_facility_code: d.cc_facility_code } });

    const history = sku
      ? await pool.query(pmconfigScanHistorySql, [d.sku_code])
      : await pool.query(pmconfigScanHistoryByEanSql, [ean]);
    res.status(201).json({ id: ins.rows[0].id, recent_scans: history.rows });
  })
);

app.get('/api/v1/pmconfig/scans/:id/photo', authenticate, requireRole('PM_CONFIG', 'QC', 'ADMIN'), asyncHandler(async (req, res) => {
  const r = await pool.query('SELECT photo_path, photo_url FROM sku_validation_scans WHERE id = $1', [req.params.id]);
  if (!r.rows.length) throw new ApiError(404, 'NOT_FOUND', `Scan ${req.params.id} not found`);
  const { photo_path: key, photo_url } = r.rows[0];
  // photo_url is the permanent public link (packtrack-pmconfig-photos bucket) —
  // present on every row uploaded after that bucket went live. The presigned
  // fallback only exists for rows from before the switch that only have the
  // old private bucket's key.
  if (photo_url) return res.json({ url: photo_url });
  if (!key) throw new ApiError(404, 'NO_PHOTO', 'No photo attached to this scan');
  const url = await presignR2(key, `scan-${req.params.id}${path.extname(key)}`);
  res.json({ url });
}));

app.get('/api/v1/pmconfig/cc-facilities', authenticate, requireRole('PM_CONFIG', 'QC', 'ADMIN'), asyncHandler(async (req, res) => {
  const { CC_FACILITY_CODES } = require('./config/pmStoreFacilities');
  const r = await pool.query('SELECT code, name, city FROM warehouses WHERE code = ANY($1) ORDER BY name', [CC_FACILITY_CODES]);
  res.json({ data: r.rows });
}));

// Edit an existing scan in place — overwrites the row (no new audit row,
// unlike the rescan flow) per direct instruction, so a mis-entered scan can
// be corrected without inflating the day's scan count. PM_CONFIG/QC may
// only edit their own scans, and only within the ops day they're still in
// (same window the duplicate-scan guard uses); ADMIN can edit any scan.
app.patch('/api/v1/pmconfig/scans/:id', authenticate, requireRole('PM_CONFIG', 'QC', 'ADMIN'), pmconfigPhotoUpload.single('photo'),
  asyncHandler(async (req, res) => {
    const schema = z.object({
      same_as_bizfin: z.enum(['true', 'false']).transform((v) => v === 'true'),
      primary_pm_code: z.string().optional(),
      secondary_pm_code: z.string().optional(),
      tertiary_pm_code: z.string().optional(),
      primary_pm_other: z.string().optional(),
      secondary_pm_other: z.string().optional(),
      tertiary_pm_other: z.string().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid edit payload', parsed.error.issues);
    const d = parsed.data;

    const existingRes = await pool.query('SELECT * FROM sku_validation_scans WHERE id = $1', [req.params.id]);
    if (!existingRes.rows.length) throw new ApiError(404, 'NOT_FOUND', `Scan ${req.params.id} not found`);
    const existing = existingRes.rows[0];
    if (req.user.role !== 'ADMIN') {
      if (existing.scanned_by !== req.user.id) throw new ApiError(403, 'FORBIDDEN', 'You can only edit your own scans');
      const opsWindow = currentOpsDayWindow();
      if (!opsWindow || new Date(existing.scanned_at) < opsWindow.start || new Date(existing.scanned_at) >= opsWindow.end) {
        throw new ApiError(409, 'OPS_DAY_CLOSED', "This scan is outside today's batching day and can no longer be edited");
      }
    }

    let sku = null;
    if (existing.sku_code) {
      const skuRes = await pool.query('SELECT * FROM sku_packaging_master WHERE sku_code = $1', [existing.sku_code]);
      sku = skuRes.rows[0] || null;
    } else {
      // Unmapped EAN — same as validate's branch, nothing to compare against.
      d.same_as_bizfin = false;
    }

    const { primary_pm_code, secondary_pm_code, tertiary_pm_code, primary_pm_other, secondary_pm_other, tertiary_pm_other } = await resolvePmFields(pool, d, sku);

    let photo_path = existing.photo_path;
    let photo_url = existing.photo_url;
    if (req.file) {
      photo_path = `pmconfig-scans/${existing.sku_code || 'unmapped'}-${Date.now()}${path.extname(req.file.originalname)}`;
      photo_url = await uploadPmconfigPhoto(photo_path, req.file.buffer, req.file.mimetype);
    }

    await pool.query(
      `UPDATE sku_validation_scans SET same_as_bizfin=$1, primary_pm_code=$2, secondary_pm_code=$3, tertiary_pm_code=$4,
              primary_pm_other=$5, secondary_pm_other=$6, tertiary_pm_other=$7, photo_path=$8, photo_url=$9,
              edited_at=now(), edited_by=$10
       WHERE id=$11`,
      [d.same_as_bizfin, primary_pm_code || null, secondary_pm_code || null, tertiary_pm_code || null,
       primary_pm_other, secondary_pm_other, tertiary_pm_other, photo_path, photo_url, req.user.id, req.params.id]
    );
    await writeAudit(pool, { userId: req.user.id, action: 'SKU_VALIDATION_SCAN_EDITED', entityTable: 'sku_validation_scans', entityId: Number(req.params.id), detail: { same_as_bizfin: d.same_as_bizfin } });
    res.json({ id: Number(req.params.id) });
  })
);

// Ops-day window for the "What's been scanned today" tab — unlike
// currentOpsDayWindow() (which returns null in the 6am-2pm gap to skip the
// duplicate-scan check there), this always resolves to a window: during the
// gap it shows the ops day that just ended, rather than going blank for the
// hours staff are most likely to be reviewing the overnight batch.
function opsDayWindowForDisplay(now = new Date()) {
  const nowIst = new Date(now.getTime() + IST_OFFSET_MS);
  const h = nowIst.getUTCHours();
  const y = nowIst.getUTCFullYear(), mo = nowIst.getUTCMonth(), da = nowIst.getUTCDate();
  let startIstMs, endIstMs;
  if (h >= 14) {
    startIstMs = Date.UTC(y, mo, da, 14, 0, 0);
    endIstMs = Date.UTC(y, mo, da + 1, 6, 0, 0);
  } else {
    startIstMs = Date.UTC(y, mo, da - 1, 14, 0, 0);
    endIstMs = Date.UTC(y, mo, da, 6, 0, 0);
  }
  return { start: new Date(startIstMs - IST_OFFSET_MS), end: new Date(endIstMs - IST_OFFSET_MS) };
}

// Shared by the "today's scans" tab and its xlsx export — a non-ADMIN caller
// is always pinned to their own scans (scannedBy forced to req.user.id by the
// route handlers below); only ADMIN can pass scannedBy: null to see everyone.
async function fetchTodayScans(client, { window, scannedBy, roleFilter }) {
  const r = await client.query(
    `SELECT v.id, v.sku_code, v.ean, v.same_as_bizfin,
            v.primary_pm_code, mp.name AS primary_pm_name, v.primary_pm_other,
            v.secondary_pm_code, ms.name AS secondary_pm_name, v.secondary_pm_other,
            v.tertiary_pm_code, mt.name AS tertiary_pm_name, v.tertiary_pm_other,
            v.scanned_at, u.id AS scanned_by_id, u.name AS scanned_by_name, u.email AS scanned_by_email,
            s.sku_name, s.packing_type,
            s.primary_pm_code AS existing_primary_pm_code, emp.name AS existing_primary_pm_name,
            s.secondary_pm_code AS existing_secondary_pm_code, ems.name AS existing_secondary_pm_name,
            s.tertiary_pm_code AS existing_tertiary_pm_code, emt.name AS existing_tertiary_pm_name,
            v.cc_facility_code, cc.name AS cc_facility_name, v.photo_url
     FROM sku_validation_scans v
     JOIN users u ON u.id = v.scanned_by
     LEFT JOIN sku_packaging_master s ON s.sku_code = v.sku_code
     LEFT JOIN materials mp ON mp.code = v.primary_pm_code
     LEFT JOIN materials ms ON ms.code = v.secondary_pm_code
     LEFT JOIN materials mt ON mt.code = v.tertiary_pm_code
     LEFT JOIN materials emp ON emp.code = s.primary_pm_code
     LEFT JOIN materials ems ON ems.code = s.secondary_pm_code
     LEFT JOIN materials emt ON emt.code = s.tertiary_pm_code
     LEFT JOIN warehouses cc ON cc.code = v.cc_facility_code
     WHERE v.scanned_at >= $1 AND v.scanned_at < $2
       AND ($3::bigint IS NULL OR v.scanned_by = $3)
       AND ($4::text IS NULL OR u.role::text = $4)
     ORDER BY v.scanned_by, v.scanned_at DESC`,
    [window.start, window.end, scannedBy, roleFilter || null]
  );
  return r.rows;
}

app.get('/api/v1/pmconfig/scans/today', authenticate, requireRole('PM_CONFIG', 'QC', 'ADMIN'), asyncHandler(async (req, res) => {
  const window = opsDayWindowForDisplay();
  // ADMIN may look at anyone else's scans (and only when they ask for it via
  // user_id). QC always sees every QC user's scans today — that's the point
  // of QC's "who scanned what" view — not just their own. A plain PM_CONFIG
  // user is always pinned to their own, regardless of what they pass.
  let scannedBy = null, roleFilter = null;
  if (req.user.role === 'ADMIN') {
    scannedBy = req.query.user_id ? Number(req.query.user_id) : null;
  } else if (req.user.role === 'QC') {
    roleFilter = 'QC';
  } else {
    scannedBy = req.user.id;
  }
  const rows = await fetchTodayScans(pool, { window, scannedBy, roleFilter });
  res.json({ window, scans: rows, is_admin_view: req.user.role === 'ADMIN' && scannedBy === null, is_qc_view: req.user.role === 'QC' });
}));

app.get('/api/v1/pmconfig/scans/today/export.xlsx', authenticate, requireRole('ADMIN', 'QC'), asyncHandler(async (req, res) => {
  // Admin can pick an arbitrary date/time range from the frontend's export
  // modal (start/end as UTC ISO instants, already converted client-side from
  // whatever IST wall-clock range they picked) — falls back to the live ops
  // day when neither is given, for back-compat with any direct API caller.
  let window;
  if (req.query.start || req.query.end) {
    if (!req.query.start || !req.query.end) throw new ApiError(400, 'RANGE_INCOMPLETE', 'Both start and end are required for a custom range');
    const start = new Date(req.query.start);
    const end = new Date(req.query.end);
    if (isNaN(start) || isNaN(end)) throw new ApiError(400, 'INVALID_RANGE', 'start/end must be valid dates');
    if (start >= end) throw new ApiError(400, 'INVALID_RANGE', 'start must be before end');
    window = { start, end };
  } else {
    window = opsDayWindowForDisplay();
  }
  const scannedBy = req.query.user_id ? Number(req.query.user_id) : null;
  // QC's export is always scoped to QC scanners, same as their "today's
  // scans" tab — ADMIN's export stays unrestricted (optionally pinned via
  // user_id).
  const roleFilter = req.user.role === 'QC' ? 'QC' : null;
  const rows = await fetchTodayScans(pool, { window, scannedBy, roleFilter });

  const toIst = (d) => new Date(d).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  const sheetRows = rows.map((r) => ({
    'Scanned By': r.scanned_by_name,
    'Email': r.scanned_by_email,
    'Scanned At (IST)': toIst(r.scanned_at),
    'CC Code': r.cc_facility_code || '',
    'CC Name': r.cc_facility_name || '',
    'SKU Code': r.sku_code || '',
    'SKU Name': r.sku_name || '',
    'EAN': r.ean || '',
    'Packing Type': r.packing_type || '',
    'Same as Bizfin': r.same_as_bizfin ? 'Yes' : 'No',
    // Scanner-submitted value — blank when "Same as Bizfin" was ticked,
    // since the submission didn't carry its own primary/secondary/tertiary
    // in that case (only a correction writes those fields).
    'Primary Material': r.primary_pm_code === PM_OTHER_SENTINEL ? r.primary_pm_other : (r.primary_pm_name || ''),
    'Secondary Material': r.secondary_pm_code === PM_OTHER_SENTINEL ? r.secondary_pm_other : (r.secondary_pm_name || ''),
    'Tertiary Material': r.tertiary_pm_code === PM_OTHER_SENTINEL ? r.tertiary_pm_other : (r.tertiary_pm_name || ''),
    // The current sku_packaging_master mapping, regardless of what was
    // submitted — lets a reviewer compare "existing mapping" vs. what was
    // actually confirmed/corrected on the shelf, side by side.
    'Existing Primary Material (System)': r.existing_primary_pm_name || '',
    'Existing Secondary Material (System)': r.existing_secondary_pm_name || '',
    'Existing Tertiary Material (System)': r.existing_tertiary_pm_name || '',
    // Only populated on a correction (mismatch) — a confirmation never has
    // anything to show a photo of, matching the blank-on-confirmation
    // convention the other submitted-value columns above already use.
    'Photo Link': r.same_as_bizfin ? '' : (r.photo_url || ''),
  }));

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(sheetRows);
  XLSX.utils.book_append_sheet(wb, ws, 'Scans');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

  const startDate = new Date(window.start).toISOString().slice(0, 10);
  const endDate = new Date(window.end).toISOString().slice(0, 10);
  const fname = `pmconfig_scans_${startDate}_to_${endDate}.xlsx`;
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
  res.send(buf);
}));

// Today's soft-target progress, from the admin-defined repeating scan cycle
// (see POST /admin/pmconfig/scan-cycle below) — day_number wraps back to 1
// once past the highest day_number on file. Target/scanned counts are
// always computed live, never hardcoded.
app.get('/api/v1/pmconfig/scans/today/cycle-progress', authenticate, requireRole('PM_CONFIG', 'QC', 'ADMIN'), asyncHandler(async (req, res) => {
  const configRes = await pool.query('SELECT anchor_date::text AS anchor_date FROM pmconfig_scan_cycle_config LIMIT 1');
  const cycleRes = await pool.query('SELECT MAX(day_number) AS max_day FROM pmconfig_scan_cycle_days');
  const anchorDate = configRes.rows[0]?.anchor_date;
  const cycleLength = Number(cycleRes.rows[0]?.max_day) || 0;
  if (!anchorDate || !cycleLength) return res.json({ day_number: null, categories: [] });

  const todayIstDate = new Date(Date.now() + IST_OFFSET_MS).toISOString().slice(0, 10);
  const daysSinceAnchor = Math.floor((new Date(`${todayIstDate}T00:00:00Z`) - new Date(`${anchorDate}T00:00:00Z`)) / 86400000);
  const dayNumber = (((daysSinceAnchor % cycleLength) + cycleLength) % cycleLength) + 1;

  const catRes = await pool.query('SELECT category FROM pmconfig_scan_cycle_days WHERE day_number = $1 ORDER BY category', [dayNumber]);
  const window = opsDayWindowForDisplay();

  const categories = [];
  for (const { category } of catRes.rows) {
    let totalCount, scannedCount;
    // Scoped to CC-relevant FSNs only — sku_packaging_master.source carries
    // 'CC', 'FC', 'FC n CC', or a specific CC's name (e.g. 'Brigade CC',
    // 'Huskur CC'); 'FC'-only and NULL-source rows are excluded, since
    // someone scanning at a CC facility would never physically see them
    // there. Per direct instruction, after the first version of this
    // endpoint didn't account for CC/FC at all.
    const ccSourceFilter = `s.source ILIKE '%CC%'`;
    if (category === 'No PM mapped') {
      totalCount = (await pool.query(`SELECT COUNT(*) FROM sku_packaging_master s WHERE s.primary_pm_code IS NULL AND ${ccSourceFilter}`)).rows[0].count;
      scannedCount = (await pool.query(
        `SELECT COUNT(DISTINCT COALESCE(v.sku_code, v.ean)) AS count FROM sku_validation_scans v
         LEFT JOIN sku_packaging_master s ON s.sku_code = v.sku_code
         WHERE v.scanned_at >= $1 AND v.scanned_at < $2 AND v.sku_code IS NOT NULL AND s.primary_pm_code IS NULL AND ${ccSourceFilter}`,
        [window.start, window.end]
      )).rows[0].count;
    } else if (category === 'Pre-packed (no PM)') {
      totalCount = (await pool.query(`SELECT COUNT(*) FROM sku_packaging_master s WHERE s.packing_type LIKE 'Pre-Packed%' AND ${ccSourceFilter}`)).rows[0].count;
      scannedCount = (await pool.query(
        `SELECT COUNT(DISTINCT v.sku_code) AS count FROM sku_validation_scans v
         JOIN sku_packaging_master s ON s.sku_code = v.sku_code
         WHERE v.scanned_at >= $1 AND v.scanned_at < $2 AND s.packing_type LIKE 'Pre-Packed%' AND ${ccSourceFilter}`,
        [window.start, window.end]
      )).rows[0].count;
    } else {
      totalCount = (await pool.query(
        `SELECT COUNT(*) FROM sku_packaging_master s JOIN materials m ON m.code = s.primary_pm_code WHERE m.category = $1 AND ${ccSourceFilter}`,
        [category]
      )).rows[0].count;
      scannedCount = (await pool.query(
        `SELECT COUNT(DISTINCT v.sku_code) AS count FROM sku_validation_scans v
         JOIN sku_packaging_master s ON s.sku_code = v.sku_code
         JOIN materials m ON m.code = s.primary_pm_code
         WHERE v.scanned_at >= $1 AND v.scanned_at < $2 AND m.category = $3 AND ${ccSourceFilter}`,
        [window.start, window.end, category]
      )).rows[0].count;
    }
    categories.push({ category, scanned_count: Number(scannedCount), total_count: Number(totalCount) });
  }
  res.json({ day_number: dayNumber, categories });
}));

// FSN-level detail behind a cycle-progress category — every CC-relevant
// FSN in that category/pseudo-category, scanned ones (today) first with
// who/when, unscanned ones after. Same category rules and CC-source filter
// as cycle-progress above, kept in sync by hand since it's a short,
// one-off list per category rather than shared SQL.
app.get('/api/v1/pmconfig/scans/today/cycle-progress/fsns', authenticate, requireRole('PM_CONFIG', 'QC', 'ADMIN'), asyncHandler(async (req, res) => {
  const { category } = req.query;
  if (!category) throw new ApiError(400, 'CATEGORY_REQUIRED', 'category query param is required');
  const window = opsDayWindowForDisplay();
  const ccSourceFilter = `s.source ILIKE '%CC%'`;

  let fsnWhere;
  let fsnParams;
  if (category === 'No PM mapped') {
    fsnWhere = `s.primary_pm_code IS NULL AND ${ccSourceFilter}`;
    fsnParams = [];
  } else if (category === 'Pre-packed (no PM)') {
    fsnWhere = `s.packing_type LIKE 'Pre-Packed%' AND ${ccSourceFilter}`;
    fsnParams = [];
  } else {
    fsnWhere = `m.category = $1 AND ${ccSourceFilter}`;
    fsnParams = [category];
  }
  const joinMaterials = category === 'No PM mapped' || category === 'Pre-packed (no PM)' ? '' : 'JOIN materials m ON m.code = s.primary_pm_code';

  const fsnRes = await pool.query(
    `SELECT s.sku_code, s.sku_name FROM sku_packaging_master s ${joinMaterials} WHERE ${fsnWhere} ORDER BY s.sku_name`,
    fsnParams
  );

  const scannedRes = await pool.query(
    `SELECT v.sku_code, v.scanned_at, u.name AS scanned_by_name
       FROM sku_validation_scans v JOIN users u ON u.id = v.scanned_by
      WHERE v.scanned_at >= $1 AND v.scanned_at < $2 AND v.sku_code = ANY($3)`,
    [window.start, window.end, fsnRes.rows.map((r) => r.sku_code)]
  );
  const scannedBySkuCode = new Map(scannedRes.rows.map((r) => [r.sku_code, r]));

  const fsns = fsnRes.rows.map((r) => {
    const scan = scannedBySkuCode.get(r.sku_code);
    return { sku_code: r.sku_code, sku_name: r.sku_name, scanned: !!scan, scanned_at: scan?.scanned_at || null, scanned_by_name: scan?.scanned_by_name || null };
  });
  // Scanned first (so progress is visible at a glance), each group alphabetical.
  fsns.sort((a, b) => (a.scanned === b.scanned ? a.sku_name.localeCompare(b.sku_name) : a.scanned ? -1 : 1));

  res.json({ category, fsns });
}));

// Admin management of the repeating scan cycle — CSV with Day/Category
// columns replaces the whole cycle (delete+insert) and sets the anchor
// date ("Day 1" of the cycle) in one request.
app.post('/api/v1/admin/pmconfig/scan-cycle', authenticate, requireRole('ADMIN'), upload.single('file'),
  asyncHandler(async (req, res) => {
    if (!req.file) throw new ApiError(400, 'FILE_REQUIRED', 'No file uploaded under field "file"');
    const anchorDate = req.body.anchor_date;
    if (!anchorDate) throw new ApiError(400, 'ANCHOR_DATE_REQUIRED', 'anchor_date is required');
    const rawRows = parseUploadedFile(req.file);
    if (!rawRows.length) throw new ApiError(400, 'EMPTY_FILE', 'File contains no data rows');

    const days = [];
    for (const row of rawRows) {
      const dayNumber = Number(row['day'] ?? row['scan_day']);
      const category = String(row['category'] ?? '').trim();
      if (!Number.isInteger(dayNumber) || dayNumber < 1 || !category) continue;
      days.push([dayNumber, category]);
    }
    if (!days.length) throw new ApiError(400, 'NO_VALID_ROWS', 'No valid Day/Category rows found');

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM pmconfig_scan_cycle_days');
      for (const [dayNumber, category] of days) {
        await client.query('INSERT INTO pmconfig_scan_cycle_days (day_number, category) VALUES ($1,$2) ON CONFLICT DO NOTHING', [dayNumber, category]);
      }
      await client.query(
        `INSERT INTO pmconfig_scan_cycle_config (id, anchor_date) VALUES (true, $1)
         ON CONFLICT (id) DO UPDATE SET anchor_date = $1, updated_at = now()`,
        [anchorDate]
      );
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }

    await writeAudit(pool, { userId: req.user.id, action: 'PMCONFIG_SCAN_CYCLE_UPLOADED', entityTable: 'pmconfig_scan_cycle_days', entityId: 0, detail: { days: days.length, anchor_date: anchorDate, source_file: req.file.originalname } });
    res.status(201).json({ days: days.length, cycle_length: Math.max(...days.map((d) => d[0])) });
  })
);

app.get('/api/v1/admin/pmconfig/scan-cycle', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const daysRes = await pool.query('SELECT day_number, category FROM pmconfig_scan_cycle_days ORDER BY day_number, category');
  const configRes = await pool.query('SELECT anchor_date::text AS anchor_date FROM pmconfig_scan_cycle_config LIMIT 1');
  res.json({ days: daysRes.rows, anchor_date: configRes.rows[0]?.anchor_date || null });
}));

// ═══════════════════════════════════════════════════════════════════════════
// MODULE: PHYSICAL AUDIT
// ═══════════════════════════════════════════════════════════════════════════

app.get('/api/v1/audits/prefill', authenticate, asyncHandler(async (req, res) => {
  const { warehouse_id } = req.query;
  if (!warehouse_id) throw new ApiError(400, 'WAREHOUSE_REQUIRED', 'warehouse_id query param is required');
  if (!['ADMIN', 'PM_STORE_EXEC'].includes(req.user.role) && !req.user.warehouse_ids.map(String).includes(String(warehouse_id))) {
    throw new ApiError(403, 'FORBIDDEN', 'You are not mapped to this warehouse');
  }
  const r = await pool.query(
    `SELECT m.id AS material_id, m.code AS material_code, m.name AS material_name, m.unit,
            m.stickers_per_roll, m.meters_per_unit, m.pieces_per_kg,
            COALESCE(cs.on_hand_qty, 0) AS system_qty
     FROM materials m
     LEFT JOIN v_current_stock cs ON cs.material_id = m.id AND cs.warehouse_id = $1
     WHERE m.is_active
     ORDER BY m.code`,
    [warehouse_id]
  );
  res.json({ data: r.rows });
}));

app.post('/api/v1/audits', authenticate, requireRole('PM_STORE_EXEC', 'CC_EXEC', 'FC_EXEC', 'CC_DP', 'FC_DP', 'ADMIN'),
  asyncHandler(async (req, res) => {
    const schema = z.object({
      warehouse_id: z.coerce.number().int().positive(),
      remarks: z.string().min(1),
      audit_date: z.string().optional(),
      lines: z.array(z.object({
        material_id: z.coerce.number().int().positive(),
        physical_qty: z.coerce.number().nonnegative(),
        remark: z.string().optional(),
      })).min(1),
    });
    const d = schema.parse(req.body);

    if (!['ADMIN', 'PM_STORE_EXEC'].includes(req.user.role) && !req.user.warehouse_ids.map(String).includes(String(d.warehouse_id))) {
      throw new ApiError(403, 'FORBIDDEN', 'You are not mapped to this warehouse');
    }

    const auditDate = d.audit_date || new Date().toISOString().slice(0, 10);
    const auditRef = genRef('AUD');

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const entryRes = await client.query(
        `INSERT INTO audit_entries (audit_ref, warehouse_id, conducted_by, remarks, audit_date)
         VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [auditRef, d.warehouse_id, req.user.id, d.remarks, auditDate]
      );
      const entryId = entryRes.rows[0].id;

      const stockRes = await client.query(
        `SELECT material_id, COALESCE(on_hand_qty,0) AS on_hand_qty FROM v_current_stock WHERE warehouse_id=$1`,
        [d.warehouse_id]
      );
      const stockMap = new Map(stockRes.rows.map((r) => [String(r.material_id), Number(r.on_hand_qty)]));

      const summary = [];
      for (const line of d.lines) {
        const systemQty = stockMap.get(String(line.material_id)) ?? 0;
        const delta = line.physical_qty - systemQty;

        let ledgerId = null;
        if (delta !== 0) {
          const ledgerRes = await client.query(
            `INSERT INTO stock_ledger (warehouse_id, material_id, movement_type, qty_delta, unit_cost, ref_table, ref_id, movement_date)
             VALUES ($1,$2,'AUDIT_ADJUSTMENT',$3,0,'audit_entry_lines',0,$4) RETURNING id`,
            [d.warehouse_id, line.material_id, delta, auditDate]
          );
          ledgerId = ledgerRes.rows[0].id;
          // update ref_id now that we have the ledger row id
          await client.query(`UPDATE stock_ledger SET ref_id=$1 WHERE id=$1`, [ledgerId]);
        }

        await client.query(
          `INSERT INTO audit_entry_lines (audit_entry_id, material_id, system_qty, physical_qty, ledger_id, remark)
           VALUES ($1,$2,$3,$4,$5,$6)`,
          [entryId, line.material_id, systemQty, line.physical_qty, ledgerId, delta !== 0 ? (line.remark || null) : null]
        );
        summary.push({ material_id: line.material_id, system_qty: systemQty, physical_qty: line.physical_qty, delta });
      }

      await writeAudit(client, { userId: req.user.id, action: 'AUDIT_CONDUCTED', entityTable: 'audit_entries', entityId: entryId, detail: { auditRef, warehouse_id: d.warehouse_id, lines: d.lines.length } });
      await client.query('COMMIT');
      res.status(201).json({ audit_ref: auditRef, audit_entry_id: entryId, lines: summary });

      // PM Store audit closed — fire the zero-sum report for that PM Store's city (city-wise, 2026-12-09).
      const auditedWh = await pool.query(`SELECT warehouse_type FROM warehouses WHERE id = $1`, [d.warehouse_id]);
      if (auditedWh.rows[0]?.warehouse_type === 'PM_STORE') {
        const { sendPmZeroSumForEntry } = require('./cron/slackReports');
        sendPmZeroSumForEntry(entryId).catch((e) => console.error('[audits] PM zero-sum report failed:', e.message));
      }
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
  })
);

app.get('/api/v1/audits', authenticate, asyncHandler(async (req, res) => {
  const { warehouse_id, page = 1, page_size = 50 } = req.query;
  const conditions = []; const params = [];
  if (warehouse_id) { params.push(warehouse_id); conditions.push(`ae.warehouse_id = $${params.length}`); }
  if (!['ADMIN', 'PM_STORE_EXEC'].includes(req.user.role)) {
    params.push(req.user.warehouse_ids.length ? req.user.warehouse_ids : [-1]);
    conditions.push(`ae.warehouse_id = ANY($${params.length})`);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const limit = Math.min(Number(page_size), 200);
  const offset = (Number(page) - 1) * limit;
  const r = await pool.query(
    `SELECT ae.*, w.name AS warehouse_name, u.name AS conducted_by_name,
            json_agg(json_build_object('material_id', ael.material_id, 'material_code', m.code, 'material_name', m.name, 'unit', m.unit, 'system_qty', ael.system_qty, 'physical_qty', ael.physical_qty, 'delta', ael.delta) ORDER BY m.code) AS lines
     FROM audit_entries ae
     JOIN warehouses w ON w.id = ae.warehouse_id
     JOIN users u ON u.id = ae.conducted_by
     LEFT JOIN audit_entry_lines ael ON ael.audit_entry_id = ae.id
     LEFT JOIN materials m ON m.id = ael.material_id
     ${where}
     GROUP BY ae.id, w.name, u.name
     ORDER BY ae.audit_date DESC, ae.created_at DESC
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, offset]
  );
  res.json({ data: r.rows, page: Number(page), page_size: limit });
}));

// ═══════════════════════════════════════════════════════════════════════════
// MODULE: CONSUMPTION RUNS (admin trigger + listing)
// ═══════════════════════════════════════════════════════════════════════════

app.post('/api/v1/admin/slack/send-daily-consumption', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const { sendDailyConsumption } = require('./cron/slackReports');
  const runId = req.body?.run_id ? Number(req.body.run_id) : null;
  await sendDailyConsumption(runId);
  res.json({ ok: true, run_id: runId });
}));

app.post('/api/v1/admin/slack/send-indents-uploaded', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const { sendIndentsUploadedReport } = require('./cron/slackReports');
  await sendIndentsUploadedReport();
  res.json({ ok: true });
}));

app.post('/api/v1/admin/slack/send-indent-fulfillment', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const { sendIndentFulfillmentReport } = require('./cron/slackReports');
  await sendIndentFulfillmentReport();
  res.json({ ok: true });
}));

app.post('/api/v1/admin/consumption/run-now', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const { runConsumption } = require('./cron/consumptionScraper');
  const { warehouseIds } = req.body ?? {};
  let facilityCodes = null;
  if (warehouseIds?.length) {
    const whs = await pool.query('SELECT code FROM warehouses WHERE id = ANY($1) AND is_active', [warehouseIds]);
    if (!whs.rows.length) throw new ApiError(404, 'NOT_FOUND', 'No matching warehouses found');
    facilityCodes = whs.rows.map((r) => r.code);
  }
  // Pre-create the RUNNING row HERE (before responding) so it exists in DB even if Railway
  // kills the process between the HTTP response and the setImmediate callback executing.
  const today = new Date();
  const runDate = today.toISOString().slice(0, 10);
  const yest = new Date(today);
  yest.setDate(yest.getDate() - 1);
  const scraped_date = yest.toISOString().slice(0, 10);
  const facilityFilter = facilityCodes ? [...facilityCodes].sort().join(',') : null;

  // Delete child lines first (FK constraint), then the failed parent run
  await pool.query(
    `DELETE FROM consumption_run_lines WHERE run_id IN (
       SELECT id FROM consumption_runs WHERE run_date = $1 AND status IN ('FAILED','CANCELLED')
       AND (($2::text IS NULL AND facility_filter IS NULL) OR facility_filter = $2)
     )`,
    [runDate, facilityFilter]
  );
  await pool.query(
    `DELETE FROM consumption_runs WHERE run_date = $1 AND status IN ('FAILED','CANCELLED')
     AND (($2::text IS NULL AND facility_filter IS NULL) OR facility_filter = $2)`,
    [runDate, facilityFilter]
  );
  const runRes = await pool.query(
    `INSERT INTO consumption_runs (run_date, scraped_from, scraped_to, status, facility_filter, progress_pct, progress_msg)
     VALUES ($1,$2,$2,'RUNNING',$3,0,'Starting up…') RETURNING id`,
    [runDate, scraped_date, facilityFilter]
  );
  const runId = runRes.rows[0].id;

  res.json({ ok: true, message: 'Consumption run started in background', facilityCodes, runId });
  setImmediate(async () => {
    try {
      await runConsumption({ facilityCodes, runId });
    } catch (e) {
      console.error('[consumption] background run error:', e.message, e.stack);
      try {
        await pool.query(
          `UPDATE consumption_runs SET status='FAILED', last_error=$2, completed_at=now() WHERE id=$1`,
          [runId, e.message]
        );
      } catch { /* best-effort */ }
    }
  });
}));

app.get('/api/v1/admin/consumption/env-check', authenticate, requireRole('ADMIN'), (req, res) => {
  const vars = ['CONSUMPTION_DASHBOARD_URL', 'CONSUMPTION_DASHBOARD_API_KEY', 'CONSUMPTION_CC_DASHBOARD_API_KEY', 'CONSUMPTION_QUERY_ID', 'CONSUMPTION_CC_QUERY_ID'];
  const result = {};
  for (const k of vars) result[k] = process.env[k] ? `SET (${process.env[k].slice(0, 8)}…)` : 'MISSING';
  res.json(result);
});

// GET /api/v1/admin/consumption/runs/:id/summary — material-wise breakdown for a PENDING_REVIEW run
app.get('/api/v1/admin/consumption/runs/:id/summary', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const runId = Number(req.params.id);
  const [summary, counts] = await Promise.all([
    pool.query(`
      SELECT
        crl.material_code, m.name AS material_name, m.unit, m.meters_per_unit, m.stickers_per_roll, m.pieces_per_kg,
        SUM(crl.qty_deducted) AS total_deducted,
        COUNT(*) AS line_count,
        BOOL_OR(crl.status IN ('DEDUCTED', 'STOCK_BELOW_ZERO')) AS already_committed,
        COALESCE((
          SELECT SUM(sl.qty_delta)
          FROM stock_ledger sl
          JOIN materials mt ON mt.id = sl.material_id
          WHERE sl.warehouse_id = crl.warehouse_id AND mt.code = crl.material_code
        ), 0) AS current_stock
      FROM consumption_run_lines crl
      JOIN materials m ON m.code = crl.material_code
      WHERE crl.run_id = $1 AND crl.status IN ('PENDING', 'DEDUCTED', 'STOCK_BELOW_ZERO')
      GROUP BY crl.material_code, m.name, m.unit, m.meters_per_unit, m.stickers_per_roll, m.pieces_per_kg, crl.warehouse_id
      ORDER BY total_deducted DESC
    `, [runId]),
    pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE status = 'PENDING') AS pending,
        COUNT(*) FILTER (WHERE status = 'UNMAPPED_SKU') AS unmapped,
        COUNT(*) FILTER (WHERE status = 'SKIPPED') AS skipped
      FROM consumption_run_lines WHERE run_id = $1
    `, [runId]),
  ]);
  res.json({ data: summary.rows, counts: counts.rows[0] });
}));

// POST /api/v1/admin/consumption/runs/:id/accept — commit pending lines to stock ledger
app.post('/api/v1/admin/consumption/runs/:id/accept', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const runId = Number(req.params.id);
  const runRes = await pool.query('SELECT * FROM consumption_runs WHERE id = $1', [runId]);
  if (!runRes.rows.length) throw new ApiError(404, 'NOT_FOUND', 'Run not found');
  const run = runRes.rows[0];
  if (run.status !== 'PENDING_REVIEW') throw new ApiError(400, 'BAD_REQUEST', `Run status is ${run.status}, expected PENDING_REVIEW`);

  // Group pending lines by warehouse + material for efficient batch ledger entries
  const groups = await pool.query(`
    SELECT crl.warehouse_id, crl.material_code, m.id AS material_id,
           SUM(crl.qty_deducted) AS total_qty, ARRAY_AGG(crl.id) AS line_ids
    FROM consumption_run_lines crl
    JOIN materials m ON m.code = crl.material_code
    WHERE crl.run_id = $1 AND crl.status = 'PENDING'
    GROUP BY crl.warehouse_id, crl.material_code, m.id
  `, [runId]);

  let committed = 0;
  const movementDate = new Date(run.scraped_to).toISOString().slice(0, 10);

  for (const g of groups.rows) {
    const totalQty = Number(g.total_qty);
    const stockRes = await pool.query(
      `SELECT COALESCE(SUM(qty_delta), 0) AS qty FROM stock_ledger WHERE warehouse_id = $1 AND material_id = $2`,
      [g.warehouse_id, g.material_id]
    );
    const onHand = Number(stockRes.rows[0].qty);
    const lineStatus = onHand - totalQty < 0 ? 'STOCK_BELOW_ZERO' : 'DEDUCTED';

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const ledger = await client.query(
        `INSERT INTO stock_ledger (warehouse_id, material_id, movement_type, qty_delta, unit_cost, ref_table, ref_id, movement_date)
         VALUES ($1,$2,'CONSUMPTION',$3,0,'consumption_runs',$4,$5) RETURNING id`,
        [g.warehouse_id, g.material_id, -totalQty, runId, movementDate]
      );
      const ledgerId = ledger.rows[0].id;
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
  res.json({ ok: true, committed });
}));

// POST /api/v1/admin/consumption/runs/:id/cancel — discard pending run
app.post('/api/v1/admin/consumption/runs/:id/cancel', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const runId = Number(req.params.id);
  await pool.query('DELETE FROM consumption_run_lines WHERE run_id = $1', [runId]);
  await pool.query(`UPDATE consumption_runs SET status = 'CANCELLED', completed_at = now() WHERE id = $1`, [runId]);
  res.json({ ok: true });
}));

// GET /api/v1/consumption/history — per-facility, per-material daily consumption
// ADMIN sees all; other roles see only their assigned warehouses
app.get('/api/v1/consumption/history', authenticate, asyncHandler(async (req, res) => {
  const { from, to, warehouse_id } = req.query;
  const isAdmin = req.user.role === 'ADMIN';
  const allowedIds = isAdmin ? null : req.user.warehouse_ids.map(Number);
  const filterWh = warehouse_id ? Number(warehouse_id) : null;

  if (!isAdmin && filterWh && !allowedIds.includes(filterWh)) {
    throw new ApiError(403, 'FORBIDDEN', 'No access to this warehouse');
  }

  const rows = await pool.query(`
    SELECT
      cr.scraped_to::date          AS consumption_date,
      w.id                          AS warehouse_id,
      w.name                        AS warehouse_name,
      w.code                        AS warehouse_code,
      crl.material_code,
      m.name                        AS material_name,
      m.unit,
      m.meters_per_unit,
      m.stickers_per_roll,
      SUM(crl.qty_deducted)         AS qty_consumed
    FROM consumption_run_lines crl
    JOIN consumption_runs cr ON cr.id = crl.run_id
    JOIN warehouses w          ON w.id = crl.warehouse_id
    JOIN materials m           ON m.code = crl.material_code
    WHERE crl.status IN ('DEDUCTED', 'STOCK_BELOW_ZERO')
      AND cr.status = 'COMPLETED'
      AND ($1::date IS NULL OR cr.scraped_to::date >= $1::date)
      AND ($2::date IS NULL OR cr.scraped_to::date <= $2::date)
      AND ($3::int  IS NULL OR w.id = $3::int)
      AND ($4::int[] IS NULL OR w.id = ANY($4::int[]))
    GROUP BY cr.scraped_to::date, w.id, w.name, w.code, crl.material_code, m.name, m.unit, m.meters_per_unit, m.stickers_per_roll, m.pieces_per_kg
    ORDER BY cr.scraped_to::date DESC, w.name, crl.material_code
  `, [from || null, to || null, filterWh, allowedIds]);

  res.json({ data: rows.rows });
}));

app.get('/api/v1/admin/consumption/runs', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const r = await pool.query(
    `SELECT cr.*, COUNT(crl.id) AS total_lines
     FROM consumption_runs cr
     LEFT JOIN consumption_run_lines crl ON crl.run_id = cr.id
     GROUP BY cr.id
     ORDER BY cr.run_date DESC
     LIMIT 30`
  );
  res.json({ data: r.rows });
}));

// GET /api/v1/admin/min-stock-levels — all warehouses × materials with current thresholds
app.get('/api/v1/admin/min-stock-levels', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const [warehouses, materials, levels] = await Promise.all([
    pool.query('SELECT id, code, name, warehouse_type, city FROM warehouses WHERE is_active ORDER BY warehouse_type, name'),
    pool.query('SELECT id, code, name, unit FROM materials WHERE is_active ORDER BY category, name'),
    pool.query('SELECT warehouse_id, material_id, min_qty FROM min_stock_levels'),
  ]);
  const levelMap = {};
  for (const l of levels.rows) {
    levelMap[`${l.warehouse_id}:${l.material_id}`] = Number(l.min_qty);
  }
  res.json({ warehouses: warehouses.rows, materials: materials.rows, levels: levelMap });
}));

// PUT /api/v1/admin/min-stock-levels — upsert one or many warehouse+material thresholds
app.put('/api/v1/admin/min-stock-levels', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  // body: { updates: [{ warehouse_id, material_id, min_qty }] }
  const { updates } = req.body;
  if (!Array.isArray(updates) || updates.length === 0) {
    return res.status(400).json({ error: { code: 'INVALID_INPUT', message: 'updates must be a non-empty array' } });
  }
  for (const u of updates) {
    if (!u.warehouse_id || !u.material_id || u.min_qty == null || Number(u.min_qty) < 0) {
      return res.status(400).json({ error: { code: 'INVALID_INPUT', message: 'Each update needs warehouse_id, material_id, min_qty >= 0' } });
    }
    await pool.query(
      `INSERT INTO min_stock_levels (warehouse_id, material_id, min_qty, updated_by)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (warehouse_id, material_id)
       DO UPDATE SET min_qty=EXCLUDED.min_qty, updated_by=EXCLUDED.updated_by, updated_at=now()`,
      [u.warehouse_id, u.material_id, u.min_qty, req.user.id]
    );
  }
  res.json({ updated: updates.length });
}));

// ── Admin: User Management ────────────────────────────────────────────────
app.get('/api/v1/admin/users', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const r = await pool.query(
    `SELECT u.id, u.name, u.email, u.role, u.is_active, u.auth_provider, (u.google_sub IS NOT NULL) AS has_signed_in, u.created_at,
            COALESCE(array_agg(DISTINCT uw.warehouse_id) FILTER (WHERE uw.warehouse_id IS NOT NULL), '{}') AS warehouse_ids,
            COALESCE(array_agg(DISTINCT ubu.business_unit_id) FILTER (WHERE ubu.business_unit_id IS NOT NULL), '{}') AS business_unit_ids
     FROM users u
     LEFT JOIN user_warehouses uw ON uw.user_id = u.id
     LEFT JOIN user_business_units ubu ON ubu.user_id = u.id
     GROUP BY u.id ORDER BY u.role, u.email`
  );
  res.json({ users: r.rows });
}));

app.put('/api/v1/admin/users/:id/reset-password', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const { newPassword } = req.body;
  if (!newPassword || typeof newPassword !== 'string') throw new ApiError(400, 'VALIDATION_ERROR', 'newPassword is required');
  if (newPassword.length < 8) throw new ApiError(400, 'VALIDATION_ERROR', 'Password must be at least 8 characters');
  const userRes = await pool.query('SELECT id, email, auth_provider FROM users WHERE id = $1', [req.params.id]);
  if (!userRes.rows.length) throw new ApiError(404, 'NOT_FOUND', 'User not found');
  if (userRes.rows[0].auth_provider === 'GOOGLE') throw new ApiError(422, 'GOOGLE_AUTH_ACCOUNT', 'This account signs in with Google — there is no password to reset');
  const hash = await bcrypt.hash(newPassword, 10);
  await pool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [hash, req.params.id]);
  await writeAudit(pool, { userId: req.user.id, action: 'ADMIN_PASSWORD_RESET', entityTable: 'users', entityId: Number(req.params.id), detail: { target_email: userRes.rows[0].email } });
  res.json({ message: 'Password reset successfully' });
}));

require('./reports/routes').registerReportRoutes(app, { pool, authenticate, requireRole, asyncHandler });

app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  const index = path.join(frontendDist, 'index.html');
  existsSync(index) ? res.sendFile(index) : next();
});

app.use((req, res) => res.status(404).json({ error: { code: 'NOT_FOUND', message: `No route for ${req.method} ${req.path}` } }));
app.use(Sentry.expressErrorHandler());

app.use((err, req, res, next) => {
  if (err instanceof ApiError) return res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } });
  if (err instanceof z.ZodError) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: formatZodErrors(err.issues) } });
  if (err.code === '23505') { // Postgres unique_violation
    const message = err.constraint === 'users_email_key'
      ? 'A user with this email already exists.'
      : `Duplicate value — ${err.detail || err.message}`;
    return res.status(409).json({ error: { code: 'DUPLICATE', message } });
  }
  if (err instanceof multer.MulterError) {
    const message = err.code === 'LIMIT_FILE_SIZE'
      ? 'File is too large — max 10MB. Try removing unnecessary formatting/images from the Excel file, or split it into smaller files.'
      : `File upload error: ${err.message}`;
    return res.status(400).json({ error: { code: err.code, message } });
  }
  console.error(err);
  if (process.env.SLACK_ERROR_WEBHOOK) {
    fetch(process.env.SLACK_ERROR_WEBHOOK, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: `🚨 *PackTrack 500*\n*${req.method} ${req.path}*\n\`\`\`${err.message}\n${(err.stack || '').slice(0, 800)}\`\`\``,
      }),
    }).catch(() => {});
  }
  res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Unexpected server error' } });
});

require('./cron/consumptionScraper');
require('./cron/slackReports');
const { LogMailer, WorkflowMailer } = require('./reports/mailer');
const reportMailer = process.env.REPORT_MAILER === 'workflow' ? new WorkflowMailer() : new LogMailer();
require('./reports/scheduler').registerReportCrons(pool, reportMailer);

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`PackTrack API listening on :${PORT}`));

module.exports = app;
