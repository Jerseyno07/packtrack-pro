// Colored PNG rendering of the same summary tables shown in the email HTML —
// Slack can't render HTML tables/cell colors in a message, so an image is the
// only way to keep the same colored formatting there. Takes the exact same
// {headers, rows, opts} shape as emailTemplate.js's table() (rowBg/cellBg/
// cellText/bold callbacks), so callers don't need two different table specs.

const { createCanvas } = require('canvas');
const { COLOR } = require('./emailTemplate');

// "Arial" doesn't exist on Railway's container (no fonts installed at all by
// default) — Cairo/Pango silently fell back to drawing the missing-glyph
// "tofu" box for every character instead of erroring. DejaVu Sans is the
// font actually installed at runtime via RAILPACK_DEPLOY_APT_PACKAGES
// (fonts-dejavu-core), set on the Railway service — must match that package.
const FONT = '13px "DejaVu Sans"';
const HEADER_FONT = 'bold 13px "DejaVu Sans"';
const PAD_X = 12;
const ROW_H = 30;
const MAX_COL_W = 260;

function renderTableImage(headers, rows, opts = {}, title = null) {
  const measureCanvas = createCanvas(10, 10);
  const mctx = measureCanvas.getContext('2d');

  // Measured with the bold font throughout — a bold total row (common in
  // these tables) is wider than the same text in the regular font, and
  // measuring with the regular font truncated it.
  mctx.font = HEADER_FONT;
  const colWidths = headers.map((h, c) => {
    let w = mctx.measureText(String(h)).width;
    for (const row of rows) w = Math.max(w, mctx.measureText(String(row[c] ?? '')).width);
    return Math.min(MAX_COL_W, Math.ceil(w) + PAD_X * 2);
  });

  const titleH = title ? 34 : 0;
  const tableW = colWidths.reduce((a, w) => a + w, 0);
  const tableH = ROW_H * (rows.length + 1);
  const width = tableW + 2;
  const height = titleH + tableH + 2;

  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, width, height);

  let y = 0;
  if (title) {
    ctx.fillStyle = COLOR.titleBg;
    ctx.fillRect(0, 0, width, titleH);
    ctx.fillStyle = COLOR.titleText;
    ctx.font = 'bold 15px "DejaVu Sans"';
    ctx.textBaseline = 'middle';
    ctx.fillText(title, PAD_X, titleH / 2);
    y = titleH;
  }

  function drawRow(cells, rowY, { bg, textColor, bold, cellBg, cellText }) {
    let x = 0;
    ctx.font = bold ? HEADER_FONT : FONT;
    for (let c = 0; c < cells.length; c++) {
      const w = colWidths[c];
      // opts.rowBg/cellBg legitimately return null a lot (e.g. "no special
      // color on this row") — canvas's fillStyle = null renders black, where
      // CSS's background: null just falls through, so null needs an
      // explicit white fallback here that the HTML table() never needed.
      ctx.fillStyle = (cellBg && cellBg(c)) || bg || '#FFFFFF';
      ctx.fillRect(x, rowY, w, ROW_H);
      ctx.strokeStyle = COLOR.border;
      ctx.strokeRect(x, rowY, w, ROW_H);
      ctx.fillStyle = (cellText && cellText(c)) || textColor || '#000000';
      ctx.textBaseline = 'middle';
      const text = String(cells[c] ?? '');
      const maxTextW = w - PAD_X * 2;
      let drawText = text;
      while (ctx.measureText(drawText).width > maxTextW && drawText.length > 1) drawText = drawText.slice(0, -2) + '…';
      ctx.fillText(drawText, x + PAD_X, rowY + ROW_H / 2);
      x += w;
    }
  }

  drawRow(headers, y, { bg: COLOR.headerBg, textColor: COLOR.headerText, bold: true });
  rows.forEach((row, i) => {
    const rowBg = opts.rowBg ? opts.rowBg(i) : (i % 2 === 1 ? COLOR.band : '#FFFFFF');
    const bold = opts.bold ? opts.bold(i) : false;
    drawRow(row, y + ROW_H * (i + 1), {
      bg: rowBg,
      bold,
      cellBg: opts.cellBg ? (c) => opts.cellBg(i, c) : null,
      cellText: opts.cellText ? (c) => opts.cellText(i, c) : null,
    });
  });

  return canvas.toBuffer('image/png');
}

module.exports = { renderTableImage };
