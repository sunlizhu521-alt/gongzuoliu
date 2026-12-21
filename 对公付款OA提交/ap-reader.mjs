import XLSX from 'xlsx';

const label = text => text.replace(/\s+/gu, '').replace(/：/gu, ':');
const isTitle = cell => /^(?:标准)?应付单$/u.test(label(cell.text));
const isGross = cell => label(cell.text) === '价税合计';

function* sections(rows) {
  const titles = rows[0].filter(isTitle);
  if (titles.length < 2) {
    yield rows;
    return;
  }
  // Some print layouts place complete forms side by side on the same page.
  for (const [i, title] of titles.entries()) {
    const start = i ? title.c : 0;
    const end = titles[i + 1]?.c ?? Infinity;
    yield rows.map(row => row.filter(cell => cell.c >= start && cell.c < end)).filter(row => row.length);
  }
}

function* blocks(buffer) {
  let book;
  try {
    const magic = Buffer.from(buffer.subarray(0, 4)).toString('hex');
    if (!['d0cf11e0', '504b0304'].includes(magic)) throw new Error();
    book = XLSX.read(buffer, { type: 'buffer', cellFormula: true, cellHTML: false, cellDates: true });
  } catch {
    throw new Error('无法读取应付单，请检查 XLS 或 XLSX 文件。');
  }
  // Sparse rows preserve the original column positions across merged cells.
  for (const name of book.SheetNames) {
    const rows = new Map();
    for (const [address, cell] of Object.entries(book.Sheets[name])) {
      if (!/^[A-Z]+\d+$/.test(address)) continue;
      if (cell.f || cell.F || cell.t === 'e') throw new Error('应付单含公式或错误值，请核对原件。');
      const text = String(cell.v ?? '').trim();
      if (!text) continue;
      const { r, c } = XLSX.utils.decode_cell(address);
      if (!rows.has(r)) rows.set(r, []);
      rows.get(r).push({ c, text, type: cell.t, printed: cell.w });
    }
    if (!rows.size) continue;
    let block = [];
    for (const [, row] of [...rows].sort(([a], [b]) => a - b)) {
      if (row.some(isTitle) && block.length) {
        yield* sections(block);
        block = [];
      }
      block.push(row.sort((a, b) => a.c - b.c));
    }
    yield* sections(block);
  }
}

function identifiers(rows) {
  const numbers = new Set();
  const suppliers = new Set();
  for (const row of rows) {
    for (const [i, cell] of row.entries()) {
      const field = label(cell.text);
      if (!/^(?:单据编[号码]|供应商):?$/u.test(field)) continue;
      const value = row[i + 1]?.text;
      if (!value || /[:：]$/.test(value)) throw new Error('应付单单据编号或供应商缺失。');
      if (field.startsWith('供应商')) {
        suppliers.add(value);
        continue;
      }
      // Only consume AP values immediately next to the header label. Source
      // document numbers in the material rows may have the very same prefix.
      for (let j = i + 1; j < row.length && (j === i + 1 || /^AP/i.test(row[j].text)); j++) {
        for (const id of row[j].text.split(/\s*(?:[/／、,，;；]|\s+)\s*/u)) {
          if (!/^AP\d+$/.test(id)) throw new Error('应付单单据编号应为 AP 加数字。');
          numbers.add(id);
        }
      }
    }
  }
  if (!numbers.size) throw new Error('应付单缺少单据编号。');
  const [supplier] = suppliers;
  if (suppliers.size !== 1 || !/\p{L}/u.test(supplier) || /^(?:AP\d+|无|暂无|未知|待定|null|N\/A)$/i.test(supplier)) {
    throw new Error('应付单供应商缺失、异常或不唯一。');
  }
  return { number: [...numbers].join('/'), supplier };
}

function cents(text) {
  const parts = /^(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d{1,2}))?$/.exec(text);
  if (!parts) throw new Error('应付单价税合计为空或格式异常。');
  const value = Number(parts[1].replaceAll(',', '') + (parts[2] || '').padEnd(2, '0'));
  if (!Number.isSafeInteger(value)) throw new Error('应付单价税合计超出可核验范围。');
  return value;
}

function materialCode(cell) {
  if (!cell || !/[\p{L}\d]/u.test(cell.text)) return '';
  if (cell.type === 's') return cell.text;
  if (cell.type !== 'n' || !/^\d{1,15}$/.test(cell.text)) return '';
  // Retain leading zeros from an integer mask, never an abbreviated display.
  if (/^0\d+$/.test(cell.printed) && Number(cell.printed) === Number(cell.text)) return cell.printed;
  return cell.text;
}

export function readPayables(buffer) {
  const result = new Map();
  let pending = null;
  for (const rows of blocks(buffer)) {
    const start = rows.findIndex(row => row.some(isGross));
    if (!rows[0].some(isTitle) || start < 1) throw new Error('应付单标题或价税合计表头缺失。');
    const { number, supplier } = identifiers(rows.slice(0, start));
    if (pending && (pending.number !== number || pending.supplier !== supplier)) {
      throw new Error('上一应付单缺少合计或跨页单据不一致。');
    }
    pending ??= { number, supplier, sum: 0, count: 0, rows: [] };
    let column, items, codeColumn, quantityColumn;
    for (const row of rows.slice(start)) {
      const gross = row.filter(isGross);
      if (gross.length) {
        items = row.filter(cell => /^物料(?:编码|名称)$/u.test(label(cell.text))).map(cell => cell.c);
        if (!pending || gross.length !== 1 || !items.length) throw new Error('应付单明细表头缺失或重复。');
        column = gross[0].c;
        const codes = row.filter(cell => label(cell.text) === '物料编码');
        const quantities = row.filter(cell => /^(?:计价)?数量$/u.test(label(cell.text)));
        if (codes.length !== 1 || quantities.length !== 1) pending.rows = null;
        codeColumn = codes[0]?.c;
        quantityColumn = quantities[0]?.c;
        continue;
      }
      const amount = row.find(cell => cell.c === column)?.text;
      if (!amount && row.some(cell => /^(?:制单人|审核人|采购员|采购部门):$/u.test(label(cell.text)))) continue;
      if (!pending) throw new Error('应付单合计后有未核对的内容。');
      // The printed total can have no “合计” label, but it has no item.
      const item = row.some(cell => items.includes(cell.c) && !/^合计:?$/u.test(label(cell.text)));
      const grossCents = cents(amount);
      if (item) {
        pending.sum += grossCents;
        pending.count++;
        // Never compare a partial set of lines to a contract.
        if (pending.rows) {
          const code = materialCode(row.find(cell => cell.c === codeColumn));
          const quantity = row.find(cell => cell.c === quantityColumn)?.text || '';
          if (!code || !/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(quantity) || !/[1-9]/.test(quantity)) pending.rows = null;
          else pending.rows.push({ code, quantity: quantity.replaceAll(',', ''), amountCents: grossCents });
        }
        continue;
      }
      if (!pending.count || pending.sum !== grossCents) throw new Error('应付单价税合计与逐行金额之和不一致。');
      // Keep conflicting copies for supplier, amount and detail checks in matchPayables.
      const key = JSON.stringify([number.split('/').sort(), supplier, grossCents, pending.rows]);
      if (!result.has(key)) result.set(key, { number, supplier, grossCents, ...(pending.rows && { rows: pending.rows }) });
      pending = null;
    }
  }
  if (pending || !result.size) throw new Error('应付单明细或合计行缺失。');
  return [...result.values()];
}
