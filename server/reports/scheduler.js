// Cron registration for the PM Store reports engine. Gated by
// REPORT_CRON_ENABLED (default false) so nothing fires until explicitly
// turned on — mirrors the existing 5am consumption cron's node-cron +
// Asia/Kolkata pattern, but adds the env-flag gate that one lacks.

const cron = require('node-cron');
const { runReport } = require('./runner');
const recipients = require('../config/reportRecipients.json');

function registerReportCrons(pool, mailer) {
  if (process.env.REPORT_CRON_ENABLED !== 'true') {
    console.log('[reports/scheduler] REPORT_CRON_ENABLED not set to true — report crons not registered.');
    return;
  }

  // Variance (report 1) still has open data-correctness findings from the
  // 2026-11-20 vetting doc (STOCK_BELOW_ZERO handling, FC/CC double-counting,
  // unmapped PM rates) — mail stays gated off until those are resolved, but
  // Slack posting is allowed regardless (per direct instruction, 2026-12-10)
  // since the findings are a mail-recipient-trust concern, not a Slack one.
  const mailEnabled = process.env.VARIANCE_CRON_ENABLED === 'true';
  cron.schedule('0 12 * * *', () => {
    runReport(pool, mailer, 'variance', { recipients: recipients.variance, mailEnabled }).catch((e) => console.error('[reports/scheduler] variance run failed:', e.message));
  }, { timezone: 'Asia/Kolkata' });

  cron.schedule('0 12 * * *', () => {
    runReport(pool, mailer, 'doi', { recipients: recipients.doi }).catch((e) => console.error('[reports/scheduler] doi run failed:', e.message));
  }, { timezone: 'Asia/Kolkata' });

  cron.schedule('0 12 * * 5', () => {
    runReport(pool, mailer, 'auditLoss', { recipients: recipients.auditLoss }).catch((e) => console.error('[reports/scheduler] auditLoss run failed:', e.message));
  }, { timezone: 'Asia/Kolkata' });

  // Holding Inventory — runs once per active PM Store city except Bangalore
  // (BLR already gets the full DOI report, which carries its own inventory
  // value numbers; per direct instruction, Holding Inventory is for every
  // other city instead of duplicating BLR). City list is looked up live, not
  // hardcoded, so a new PM Store city picks this up automatically.
  cron.schedule('0 12 * * *', async () => {
    try {
      const whRes = await pool.query(
        `SELECT code FROM warehouses WHERE warehouse_type = 'PM_STORE' AND is_active AND city != 'Bangalore' AND city != 'Test'`
      );
      for (const { code } of whRes.rows) {
        runReport(pool, mailer, 'holdingInventory', { recipients: recipients.holdingInventory, warehouseCode: code })
          .catch((e) => console.error(`[reports/scheduler] holdingInventory run failed for ${code}:`, e.message));
      }
    } catch (e) {
      console.error('[reports/scheduler] holdingInventory city lookup failed:', e.message);
    }
  }, { timezone: 'Asia/Kolkata' });

  console.log(`[reports/scheduler] Report crons registered (12:00 IST daily: doi, variance [${mailEnabled ? 'mail+Slack' : 'Slack-only'}], holdingInventory [all PM Store cities except Bangalore]; Fri 12:00 IST: auditLoss).`);
}

module.exports = { registerReportCrons };
