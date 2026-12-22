// Holding Inventory report — a trimmed, DOI-free snapshot of what a PM
// Store's latest audit says is on hand and what it's worth. Unlike doi.js
// (SKU-wise DOI), this has no 7-day consumption window, no Status bucketing,
// no eligibility-window filter — it's just "what's on the shelf and its
// value", for every material in the latest audit. Built so it can run per
// PM Store city (warehouseCode), not hardcoded to Bangalore like doi.js is.

const { unitsPerUom, costingUom, conversionBasis, unitCostPerUom, fmtDbDate, cityPriceMap, withCityPrices } = require('./materialCost');
const { fmtDMon, fmtMoney, fmtNum, table, textTable, sectionTitle, wrapEmail, COLOR, GUIDE_URL } = require('./emailTemplate');
const { renderTableImage } = require('./tableImage');
const { PM_STORE_CODE } = require('../config/pmStoreFacilities');

async function getData(pool, { asOfDate, warehouseCode = PM_STORE_CODE }) {
  const whRes = await pool.query('SELECT id, code, name, city FROM warehouses WHERE code = $1', [warehouseCode]);
  const warehouse = whRes.rows[0] || null;
  if (!warehouse) return { asOfDate, warehouse: null, warehouseCode, audit: null, rows: [], grandTotal: { count: 0, value: 0 } };

  // Latest audit dated on/after asOfDate (an audit posted the morning after
  // close) — same "no audit posted yet -> most recent overall" fallback as
  // doi.js, but scoped to this warehouse instead of PM_STORE_CODE.
  const auditRes = await pool.query(
    `SELECT id, audit_ref, audit_date::text AS audit_date, created_at
       FROM audit_entries
      WHERE warehouse_id = $1 AND audit_date > $2
      ORDER BY audit_date ASC, created_at ASC LIMIT 1`,
    [warehouse.id, asOfDate]
  );
  let audit = auditRes.rows[0] || null;
  if (!audit) {
    const fallbackRes = await pool.query(
      `SELECT id, audit_ref, audit_date::text AS audit_date, created_at
         FROM audit_entries WHERE warehouse_id = $1
        ORDER BY audit_date DESC, created_at DESC LIMIT 1`,
      [warehouse.id]
    );
    audit = fallbackRes.rows[0] || null;
  }
  if (!audit) return { asOfDate, warehouse, warehouseCode, audit: null, rows: [], grandTotal: { count: 0, value: 0 } };

  const matRes = await pool.query(
    `SELECT m.code, m.name, m.category, m.unit, m.master_price,
            m.meters_per_unit, m.stickers_per_roll, m.pieces_per_kg,
            ael.physical_qty AS physical_qty
       FROM audit_entry_lines ael
       JOIN materials m ON m.id = ael.material_id
      WHERE ael.audit_entry_id = $1 AND m.is_active
      ORDER BY m.code`,
    [audit.id]
  );

  const cityPrices = await cityPriceMap(pool, warehouse.city);
  const rows = withCityPrices(matRes.rows, cityPrices)
    // Zero-stock materials don't belong in a *holding* inventory snapshot —
    // nothing to hold, nothing to value — per direct instruction. Dropped
    // before the Grand Total is computed too, so it never counts them.
    .filter((m) => Number(m.physical_qty) !== 0)
    .map((m) => {
      const upu = unitsPerUom(m);
      const inventoryQty = Number(m.physical_qty) / upu;
      const unitCost = unitCostPerUom(m);
      const inventoryValue = inventoryQty * unitCost;
      return {
        skuCode: m.code, skuName: m.name, category: m.category,
        uom: costingUom(m), inventoryQty, unitCost, inventoryValue,
        unitsPerUom: upu, conversionBasis: conversionBasis(m),
      };
    });
  // Highest-value items first — the point of a holding-inventory snapshot is
  // seeing where the money is sitting, at a glance.
  rows.sort((a, b) => b.inventoryValue - a.inventoryValue);

  const grandTotal = rows.reduce((acc, r) => ({ count: acc.count + 1, value: acc.value + r.inventoryValue }), { count: 0, value: 0 });

  return { asOfDate, warehouse, warehouseCode, audit, rows, grandTotal };
}

// First 6 columns only, per direct instruction — identifies the item and its
// current value, no DOI/consumption-derived columns at all.
const DETAIL_HEADERS = ['SKU Name', 'Category', 'UoM', 'Audit Inventory Qty', 'Unit cost incl. GST (Rs.)', 'Inventory value (Rs.)'];
function detailRow(r) {
  return [r.skuName, r.category, r.uom, fmtNum(r.inventoryQty, r.inventoryQty % 1 ? 1 : 0), fmtMoney(r.unitCost), fmtMoney(r.inventoryValue)];
}

function buildWorkbook(ExcelJS, data) {
  const wb = new ExcelJS.Workbook();
  buildSummarySheet(wb, data);

  const ws = wb.addWorksheet('Holding Inventory');
  ws.addRow([`PM Store Holding Inventory — ${data.warehouse ? data.warehouse.name : data.warehouseCode}`]);
  ws.addRow([`Inventory = latest audit${data.audit ? ` (${data.audit.audit_ref}, dated ${fmtDbDate(data.audit.audit_date)})` : ' (none found)'}.`]);
  ws.addRow([]);
  ws.addRow(DETAIL_HEADERS);
  for (const r of data.rows) {
    ws.addRow([r.skuName, r.category, r.uom, round3(r.inventoryQty), r.unitCost, round2(r.inventoryValue)]);
  }
  return wb;
}

function round2(n) { return Math.round(n * 100) / 100; }
function round3(n) { return Math.round(n * 1000) / 1000; }

// Grand-total-only Summary sheet — no per-status breakdown, since this
// report carries no status/DOI concept at all.
function buildSummarySheet(wb, data) {
  const ws = wb.addWorksheet('Summary');
  const ncols = 2;
  const thinBorder = { style: 'thin', color: { argb: 'FFBFBFBF' } };

  ws.mergeCells(1, 1, 1, ncols);
  const titleCell = ws.getCell(1, 1);
  titleCell.value = `Holding Inventory — ${data.warehouse ? data.warehouse.name : data.warehouseCode} (audit of ${data.audit ? fmtDbDate(data.audit.audit_date) : 'n/a'})`;
  titleCell.font = { bold: true, size: 14, color: { argb: 'FFFFFFFF' } };
  titleCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F4E78' } };
  titleCell.alignment = { vertical: 'middle' };
  ws.getRow(1).height = 26;
  ws.addRow([]);

  const headerRow = ws.addRow(['Grand Total', '']);
  headerRow.getCell(1).value = 'Count of SKU Code';
  headerRow.getCell(2).value = 'Sum of Inventory value (Rs.)';
  headerRow.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2E75B6' } };
    cell.border = { top: thinBorder, bottom: thinBorder, left: thinBorder, right: thinBorder };
  });

  const totalRow = ws.addRow([data.grandTotal.count, Number(data.grandTotal.value.toFixed(2))]);
  totalRow.eachCell((cell, colNum) => {
    cell.font = { bold: true };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9E1F2' } };
    cell.border = { top: thinBorder, bottom: thinBorder, left: thinBorder, right: thinBorder };
    if (colNum === 2) cell.numFmt = '#,##0.00';
  });

  ws.getColumn(1).width = 20;
  ws.getColumn(2).width = 28;
}

function summarySpec(data) {
  return {
    headers: ['Count of SKU Code', 'Sum of Inventory value (Rs.)'],
    rows: [[fmtNum(data.grandTotal.count), fmtMoney(data.grandTotal.value)]],
    opts: { bold: () => true, rowBg: () => COLOR.totalBg },
  };
}

function buildSummaryHtml(data) {
  const { headers, rows, opts } = summarySpec(data);
  const summaryTable = table(headers, rows, opts);

  const detailTable = table(DETAIL_HEADERS, data.rows.map(detailRow));

  const cityLabel = data.warehouse ? data.warehouse.city : data.warehouseCode;
  const introLines = [
    `PFB the daily Holding Inventory report for the Central PM Store in ${cityLabel}.`,
    'This report tracks the current PM Store inventory value by SKU, as of the latest audit.',
  ];

  const bodyHtml = `
  ${sectionTitle('Summary')}
  ${summaryTable}
  ${sectionTitle('Detail')}
  ${detailTable}`;

  return wrapEmail({ introLines, bodyHtml, guideUrl: GUIDE_URL });
}

function buildSlackText(data) {
  const { headers, rows } = summarySpec(data);
  const cityLabel = data.warehouse ? data.warehouse.city : data.warehouseCode;
  const txt = textTable(headers, rows);
  return `PFB the daily Holding Inventory report for the Central PM Store in ${cityLabel}.\n\n*Summary*\n\`\`\`${txt}\`\`\`\n(Full SKU-wise detail in the attached file.)`;
}

function buildSlackImages(data) {
  const { headers, rows, opts } = summarySpec(data);
  return [renderTableImage(headers, rows, opts, 'Holding Inventory — Summary')];
}

module.exports = { getData, buildWorkbook, buildSummaryHtml, buildSlackText, buildSlackImages };
