// ADMIN-only endpoints for the PM Store reports engine. Registered from
// index.js with a single `registerReportRoutes(app, { pool, authenticate,
// requireRole, asyncHandler })` call — kept in its own module so index.js
// itself doesn't grow a new report-specific block per report added.

const { generate } = require('./reportService');
const { runReport } = require('./runner');
const { LogMailer } = require('./mailer');

const defaultMailer = new LogMailer();

function registerReportRoutes(app, { pool, authenticate, requireRole, asyncHandler }) {
  app.get('/api/reports/:key/download', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
    const { key } = req.params;
    const { date } = req.query;
    const { attachments } = await generate(pool, key, { asOfDate: date });
    const file = attachments[0];
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
    res.send(file.buffer);
  }));

  app.post('/api/reports/:key/run', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
    const { key } = req.params;
    const dryRun = req.query.dryRun === 'true';
    const { date, channel_id: channelIdOverride, warehouse_code: warehouseCode } = req.query;
    // channel_id lets ADMIN redirect the Slack post to any channel for
    // manual testing (e.g. verifying a rendering fix) without touching the
    // report's real city routing — mailer stays LogMailer regardless either way.
    // warehouse_code lets ADMIN manually fire a per-city report (e.g.
    // holdingInventory) for a specific PM Store instead of the default one.
    const result = await runReport(pool, defaultMailer, key, { asOfDate: date, dryRun, channelIdOverride, warehouseCode });
    res.json(result);
  }));
}

module.exports = { registerReportRoutes };
