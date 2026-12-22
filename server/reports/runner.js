// Idempotent run wrapper: generates a report, sends it via the given mailer,
// and logs the attempt in report_runs (report_key, report_date, dry_run) so a
// cron overlap or a manual re-run can't double-send the same day's report.

const { generate } = require('./reportService');
const { previousOpsDay, PM_STORE_CODE } = require('../config/pmStoreFacilities');
const { sendFilesToSlack, getCityChannelMap } = require('../cron/slackReports');

async function runReport(pool, mailer, reportKey, { asOfDate, dryRun = false, recipients, mailEnabled = true, channelIdOverride = null, warehouseCode = null } = {}) {
  const date = asOfDate || previousOpsDay();
  const start = Date.now();
  // A report that runs once per city (e.g. holdingInventory) needs its own
  // report_runs row per city, not one shared row that the second city's run
  // would collide with under the (report_key, report_date, dry_run) unique
  // constraint — fold warehouseCode into the key used for that check.
  const runKey = warehouseCode ? `${reportKey}:${warehouseCode}` : reportKey;

  let runId;
  try {
    const ins = await pool.query(
      `INSERT INTO report_runs (report_key, report_date, status, dry_run) VALUES ($1,$2,'RUNNING',$3) RETURNING id`,
      [runKey, date, dryRun]
    );
    runId = ins.rows[0].id;
  } catch (e) {
    if (e.code === '23505') { // unique_violation — already run for this report/date/dryRun
      return { skipped: true, reason: 'already run', reportKey, date, dryRun };
    }
    throw e;
  }

  try {
    const { subject, html, slackImages, attachments } = await generate(pool, reportKey, { asOfDate: date, warehouseCode });
    const to = recipients?.to;
    const cc = recipients?.cc;
    if (mailEnabled) {
      await mailer.send({ to, cc, subject, html, attachments });
    } else {
      console.log(`[reports/runner] mailEnabled=false for ${reportKey} — skipping mail, Slack-only`);
    }

    // Same xlsx + colored PNGs of the summary tables (Slack can't render the
    // HTML email's cell colors — an image is the only way to keep them),
    // posted to Slack too — routed to whichever city the report's underlying
    // PM Store actually belongs to (looked up live, not a hardcoded city
    // name), so this stays correct if that PM Store's city ever changes and
    // naturally stays a no-op for every other city's channel, since this
    // report's data isn't theirs. Never let a Slack failure fail the run —
    // the email already went out, which is the part that matters.
    try {
      let channelId = channelIdOverride;
      let city = null;
      if (!channelId) {
        const whRes = await pool.query('SELECT city FROM warehouses WHERE code = $1', [warehouseCode || PM_STORE_CODE]);
        city = whRes.rows[0]?.city;
        const channelMap = await getCityChannelMap();
        channelId = city && channelMap.get(city);
      }
      if (channelId) {
        const files = [
          { buffer: attachments[0].buffer, filename: attachments[0].filename, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
          ...slackImages.map((buf, i) => ({ buffer: buf, filename: `summary-${i + 1}.png`, contentType: 'image/png' })),
        ];
        await sendFilesToSlack(files, subject, channelId);
      } else {
        console.warn(`[reports/runner] No active Slack channel configured for ${city || 'unknown city'} — skipping Slack post for`, reportKey);
      }
    } catch (e) {
      console.error('[reports/runner] Slack post failed for', reportKey, ':', e.message);
    }

    await pool.query(
      `UPDATE report_runs SET status='SUCCESS', duration_ms=$1, completed_at=now() WHERE id=$2`,
      [Date.now() - start, runId]
    );
    return { skipped: false, reportKey, date, dryRun, subject };
  } catch (e) {
    await pool.query(
      `UPDATE report_runs SET status='FAILED', duration_ms=$1, error=$2, completed_at=now() WHERE id=$3`,
      [Date.now() - start, e.message, runId]
    );
    throw e;
  }
}

module.exports = { runReport };
