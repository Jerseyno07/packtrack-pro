const ExcelJS = require('exceljs');
const { previousOpsDay } = require('../config/pmStoreFacilities');
const { fmtMonDOrdinal } = require('./emailTemplate');

const REPORTS = {
  variance: { module: require('./variance'), subject: (d) => `PM Issued vs Consumption — Variance — ${d}`, reportLabel: 'Variance Report' },
  doi: { module: require('./doi'), subject: (d) => `PM Store SKU DOI — ${d}`, reportLabel: 'DOI Report' },
  auditLoss: { module: require('./auditLoss'), subject: (d) => `Central PM Store Audit-wise Loss — ${d}`, reportLabel: 'Audit Loss Report' },
  holdingInventory: { module: require('./holdingInventory'), subject: (d, data) => `PM Store Holding Inventory — ${data.warehouse ? data.warehouse.city : ''} — ${d}`, reportLabel: 'Holding Inventory Report' },
};

async function generate(pool, reportKey, { asOfDate, warehouseCode } = {}) {
  const entry = REPORTS[reportKey];
  if (!entry) throw new Error(`Unknown report key: ${reportKey}`);
  const date = asOfDate || previousOpsDay();

  const data = await entry.module.getData(pool, { asOfDate: date, ...(warehouseCode ? { warehouseCode } : {}) });
  const wb = entry.module.buildWorkbook(ExcelJS, data);
  const buffer = await wb.xlsx.writeBuffer();
  const html = entry.module.buildSummaryHtml(data);
  const slackText = entry.module.buildSlackText(data);
  const slackImages = entry.module.buildSlackImages(data);

  // Filename = <date generated, ordinal> - <report type>, e.g.
  // "Nov 20th - Audit Loss Report.xlsx" — per direct instruction. Holding
  // Inventory's filename also gets its city, since it runs once per city.
  const filename = data.warehouse
    ? `${fmtMonDOrdinal(date)} - ${data.warehouse.city} - ${entry.reportLabel}.xlsx`
    : `${fmtMonDOrdinal(date)} - ${entry.reportLabel}.xlsx`;

  return {
    subject: entry.subject(date, data),
    html,
    slackText,
    slackImages,
    attachments: [{ filename, buffer: Buffer.from(buffer) }],
  };
}

module.exports = { generate, REPORTS };
