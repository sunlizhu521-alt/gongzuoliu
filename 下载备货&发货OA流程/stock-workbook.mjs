import { strToU8, zipSync } from 'fflate';

const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const relationships = 'http://schemas.openxmlformats.org/package/2006/relationships';
const content = 'http://schemas.openxmlformats.org/package/2006/content-types';
const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
const headers = ['识别码', 'sku', '品名', '数量', '要求货好时间', 'sku备注'];
const widths = [16, 24, 50, 14, 19, 28];
const dayInMs = 86_400_000;

const styles = `<styleSheet xmlns="${main}">
  <numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/></numFmts>
  <fonts count="2"><font><sz val="11"/><name val="Arial"/></font><font><b/><sz val="11"/><name val="Arial"/></font></fonts>
  <fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFFFFFFF"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE6EEF6"/></patternFill></fill></fills>
  <borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border>${['left', 'right', 'top', 'bottom'].map(side => `<${side} style="thin"><color rgb="FFD6DEE7"/></${side}>`).join('')}<diagonal/></border></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="5"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>${[
    [0, 2, 0], [1, 3, 0], [0, 2, 2], [0, 2, 164],
  ].map(([fontId, fillId, numFmtId]) => `<xf numFmtId="${numFmtId}" fontId="${fontId}" fillId="${fillId}" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>`).join('')}</cellXfs>
  <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;

function xmlText(value) {
  return String(value ?? '').replace(/_x(?=[a-f\d]{4}_)/gi, match => `_x005F_${match[1]}`)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, char => (
      `_x${char.charCodeAt(0).toString(16).padStart(4, '0')}_`
    ))
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('\r', '&#13;');
}

function textCell(ref, value, style = 1) {
  return `<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${xmlText(value)}</t></is></c>`;
}

function numericCell(ref, value, style) {
  return value === '' ? `<c r="${ref}" s="${style}"/>` : `<c r="${ref}" s="${style}"><v>${value}</v></c>`;
}

function quantityValue(value, row) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  const decimal = text.replaceAll(',', '');
  if (!/^[+-]?(?:(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?|\.\d+)$/.test(text) || !Number.isFinite(Number(decimal))) {
    throw new Error(`第 ${row} 条备货明细的数量无法识别。`);
  }
  return decimal;
}

function dateValue(value, row) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  const date = new Date(`${text}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || text < '1900-01-01' || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== text) {
    throw new Error(`第 ${row} 条备货明细的要求货好时间无法识别。`);
  }
  const serial = (date.getTime() - Date.UTC(1899, 11, 31)) / dayInMs;
  // Excel's default calendar reserves serial 60 for 1900-02-29.
  return serial >= 60 ? serial + 1 : serial;
}

function rowXml(number, values, height) {
  return `<row r="${number}" ht="${height}" customHeight="1">${values.join('')}</row>`;
}

function textHeight(value, width) {
  const lines = String(value ?? '').split(/\r\n|\r|\n/).reduce((total, line) => {
    const units = [...line].reduce((length, char) => length + (char.charCodeAt(0) > 127 ? 2 : 1), 0);
    return total + Math.max(1, Math.ceil(units / (width - 2)));
  }, 0);
  return Math.min(409, Math.max(24, lines * 15 + 8));
}

function worksheet(rows, columnWidths, filter = '') {
  const pane = filter ? '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/>' : '';
  const columns = columnWidths.map((width, index) => `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`);
  return `<worksheet xmlns="${main}"><sheetViews><sheetView showGridLines="0" workbookViewId="0">${pane}</sheetView></sheetViews><sheetFormatPr defaultRowHeight="24"/><cols>${columns.join('')}</cols><sheetData>${rows.join('')}</sheetData>${filter ? `<autoFilter ref="${filter}"/>` : ''}</worksheet>`;
}

export function createStockWorkbook({ details, reason }) {
  if (!Array.isArray(details)) throw new Error('无法读取备货明细。');
  if (details.length > 1_048_575) throw new Error('备货明细超过 Excel 的最大行数。');
  const detailRows = [rowXml(1, headers.map((header, index) => textCell(`${'ABCDEF'[index]}1`, header, 2)), 29)];
  for (const [index, row] of details.entries()) {
    if (!Array.isArray(row) || row.length !== headers.length) throw new Error(`第 ${index + 1} 条备货明细列数不正确。`);
    const [code, sku, name, quantity, date, note] = row;
    const number = index + 2;
    detailRows.push(rowXml(number, [
      textCell(`A${number}`, code), textCell(`B${number}`, sku), textCell(`C${number}`, name),
      numericCell(`D${number}`, quantityValue(quantity, index + 1), 3),
      numericCell(`E${number}`, dateValue(date, index + 1), 4),
      textCell(`F${number}`, note),
    ], Math.max(...row.map((value, column) => textHeight(value, widths[column])))));
  }
  const reasonWidth = 98;
  const reasonRows = [rowXml(1, [textCell('A1', '备货原因', 2)], 29), rowXml(2, [textCell('A2', reason)], textHeight(reason, reasonWidth))];
  const documents = {
    '[Content_Types].xml': `<Types xmlns="${content}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${mime}.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="${mime}.styles+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="${mime}.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="${mime}.worksheet+xml"/></Types>`,
    '_rels/.rels': `<Relationships xmlns="${relationships}"><Relationship Id="rId1" Type="${office}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `<workbook xmlns="${main}" xmlns:r="${office}"><bookViews><workbookView/></bookViews><sheets><sheet name="备货明细" sheetId="1" r:id="rId1"/><sheet name="备货原因" sheetId="2" r:id="rId2"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="${relationships}"><Relationship Id="rId1" Type="${office}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${office}/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="${office}/styles" Target="styles.xml"/></Relationships>`,
    'xl/styles.xml': styles,
    'xl/worksheets/sheet1.xml': worksheet(detailRows, widths, `A1:F${detailRows.length}`),
    'xl/worksheets/sheet2.xml': worksheet(reasonRows, [reasonWidth]),
  };
  const files = Object.fromEntries(Object.entries(documents).map(([name, xml]) => [name, strToU8(`<?xml version="1.0" encoding="UTF-8"?>${xml}`)]));
  return zipSync(files, { mtime: new Date(2000, 0, 1) });
}
