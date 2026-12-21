import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { rowTotal } from './contract-notes.mjs';

const pdfPackage = import.meta.resolve('pdfjs-dist/package.json');
const ocrSource = fileURLToPath(new URL('./contract-ocr.swift', import.meta.url));
const clean = value => value.normalize('NFKC').replace(/[\s\u0000]/gu, '');
const unique = values => [...new Set(values)];
const totalLabel = /^(?:(?:[含合]税运?|价税|合同)?合计|合同(?:总金额|金额|总价))(?:\(|:|$)/u;
const numberLabel = /合同[编編](?:[号码][:,]?|[:，])/u;

async function textPages(bytes) {
  const task = getDocument({
    data: Uint8Array.from(bytes), verbosity: 0, isEvalSupported: false, useWasm: false,
    cMapUrl: fileURLToPath(new URL('./cmaps/', pdfPackage)),
    standardFontDataUrl: fileURLToPath(new URL('./standard_fonts/', pdfPackage)),
  });
  try {
    const pdf = await task.promise;
    const pages = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const { items } = await page.getTextContent();
      const view = page.getViewport({ scale: 1 });
      const boxes = [];
      for (const item of items) {
        if (!item.str?.trim()) continue;
        const [x, y] = view.convertToViewportPoint(item.transform[4], item.transform[5]);
        boxes.push({
          text: item.str, x: (x + item.width / 2) / view.width, w: item.width / view.width,
          y: (y - item.height / 2) / view.height, h: item.height / view.height,
        });
      }
      pages.push(boxes);
      page.cleanup();
    }
    return pages;
  } finally {
    await task.destroy();
  }
}

export async function scan(bytes, { contract = false } = {}) {
  if (process.platform !== 'darwin') throw new Error('扫描件需在 Mac 上使用本机文字识别。');
  const output = await new Promise((resolve, reject) => {
    const args = ['-module-cache-path', join(tmpdir(), 'oa-contract-swift-modules'), ocrSource];
    if (contract) args.push('--contract');
    const child = execFile('/usr/bin/swift', args, { timeout: 120_000, maxBuffer: 12 * 1024 * 1024 },
      (error, result) => error ? reject(new Error('本机识别失败，请核实文件清晰度和 Swift 环境。')) : resolve(result));
    // The process may have exited before it could consume all input.
    child.stdin.on('error', () => {});
    child.stdin.end(bytes);
  });
  return JSON.parse(output);
}

function decimal(text) {
  const digits = /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/u;
  return digits.test(text) ? text.replaceAll(',', '') : '';
}

function cents(text) {
  const value = decimal(text.replace(/^(?:人民币)?(?:小写:?)?¥?/u, '').replace(/元$/u, ''));
  if (!value || !/^\d+(?:\.\d{1,2}0*)?$/u.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  const result = Number(whole + fraction.padEnd(2, '0').slice(0, 2));
  return Number.isSafeInteger(result) ? result : null;
}

function sameLine(a, b) {
  return Math.abs(a.y - b.y) <= 0.8 * Math.max(a.h, b.h, 0.003);
}

function dateMonth(year, month, day = '1') {
  const iso = year + '-' + month.padStart(2, '0') + '-' + day.padStart(2, '0');
  const parsed = new Date(iso + 'T00:00:00Z');
  return Number.isFinite(parsed.valueOf()) && parsed.toISOString().startsWith(iso) ? iso.slice(0, 7) : '';
}

function numberMonth(number) {
  const match = /(20\d{2})(\d{2})(\d{2})\d{4}$/u.exec(number);
  return match ? dateMonth(match[1], match[2], match[3]) : '';
}

function readTotals(boxes) {
  const totals = [];
  for (const label of boxes.filter(b => totalLabel.test(b.text) && !b.text.includes('(大'))) {
    const inline = label.text.split(':').at(-1);
    const amount = cents(inline);
    if (amount !== null) totals.push(amount);
    else {
      const values = boxes.filter(b => b.x > label.x && sameLine(label, b))
        .map(b => cents(b.text)).filter(value => value !== null);
      totals.push(...values);
    }
  }
  return totals;
}

function readNumbers(boxes) {
  const numbers = [];
  for (const label of boxes) {
    const recovered = label.confidence != null && /^合[编編][号码碼]/u.test(label.text)
      && label.alternatives?.some(text => numberLabel.test(clean(text)));
    if (!numberLabel.test(label.text) && !recovered) continue;
    const next = boxes.filter(b => b.x > label.x && sameLine(b, label)).sort((a, b) => a.x - b.x)[0];
    const raw = label.text.split(numberLabel).at(-1) || next?.text || '';
    // Keep the exact number from the page. Only accept a complete recognized
    // pattern on scans, never reconstruct a handwritten ID from its filename.
    if (label.confidence == null) {
      if (/^[A-Za-z0-9][A-Za-z0-9._/-]{2,63}$/u.test(raw)) numbers.push(raw);
    } else {
      for (const value of [raw, ...(label.alternatives || []), ...(next?.alternatives || [])]) {
        const match = /(?:^|[^A-Z0-9])(ZJMDST\d{2}20\d{10})(?![A-Z0-9])/u.exec(clean(value));
        if (match && numberMonth(match[1])) numbers.push(match[1]);
      }
    }
  }
  return numbers;
}

// Restrict the fallback payee to the labelled supplier cell. Neither the
// filename, the purchaser nor the bank details in the PDF are lookups.
function readSuppliers(boxes) {
  const suppliers = [];
  const label = /^(?:(?:供[应應货]?方|卖方)(?:\(乙方\))?|供成方\(乙方\)|乙方(?:\(供应方\))?):?(.*)$/u;
  for (const box of boxes) {
    const match = label.exec(box.text);
    if (!match) continue;
    const name = match[1] || boxes.filter(b => b.x > box.x && sameLine(b, box))
      .sort((a, b) => a.x - b.x)[0]?.text;
    if (/^[\p{Script=Han}A-Za-z0-9()·&-]{2,80}(?:公司|工厂|制造厂|经营部|商行)$/u.test(name || '')) suppliers.push(name);
  }
  return suppliers;
}

function pageLines(boxes) {
  const lines = [];
  for (const box of boxes) {
    if (!lines.length || !sameLine(lines.at(-1)[0], box)) lines.push([]);
    lines.at(-1).push(box);
  }
  return lines.map(line => line.sort((a, b) => a.x - b.x));
}

// An account is only evidence for comparison with the bank table. Never
// infer it from an unlabelled number, the buyer's details or OCR alternatives.
function readBankAccount(pages) {
  const accounts = new Set();
  for (const boxes of pages) {
    let sellerSection = false;
    for (const line of pageLines(boxes)) {
      const text = line.map(b => b.original ?? b.text).join('').replace(/\s+/gu, '')
        .replace(/[！-～]+/gu, s => s.normalize('NFKC'));
      const section = /^(?:乙方|供[应货]?方|卖方)(?:收款|银行|开户|账户)(?:信息|资料):?/u.exec(text);
      if (section) sellerSection = true;
      const field = text.slice(section?.[0].length ?? 0);
      if (!field) continue;
      const label = /^(?:(乙方|供[应货]?方|卖方):?)?(?:收款)?(?:银行|开户)?(?:[账帐]户?号|户号):?(.*)$/u.exec(field);
      if (label && (label[1] || sellerSection)) {
        if (!/^\d{8,32}$/u.test(label[2]) || !/[1-9]/u.test(label[2])) {
          return { bankAccount: '', bankAccountIssue: '合同乙方收款账号不完整或无法辨认，请核对原件。' };
        }
        accounts.add(label[2]);
      } else if (!/^(?:开户名|开户行|开户银行|户名|账户名称|银行名称|联行号|银行行号)/u.test(field)) {
        sellerSection = false;
      }
    }
  }
  if (accounts.size > 1) return { bankAccount: '', bankAccountIssue: '合同乙方收款账号存在冲突，请核对原件。' };
  return { bankAccount: [...accounts][0] ?? '', bankAccountIssue: '' };
}

function readMonths(boxes) {
  const months = [];
  for (const label of boxes.filter(b => /签(?:署|订|约)(?:日期|时间)/u.test(b.text))) {
    const line = [label, ...boxes.filter(b => b.x > label.x && sameLine(b, label)).sort((a, b) => a.x - b.x)];
    const match = /签(?:署|订|约)(?:日期|时间):?(20\d{2})[年.\/-](\d{1,2})(?:[月.\/-](\d{1,2})?(?!\d)|$)/u
      .exec(line.map(b => b.text).join(''));
    if (match) months.push(dateMonth(match[1], match[2], match[3]));
  }
  return months.filter(Boolean);
}

// Join fragments of the same printed row before looking for a deadline.
// The checkboxes for 有账期 / 无账期 alone do not establish any number of days.
function paymentTerm(pages) {
  const terms = new Map();
  for (const boxes of pages) {
    const lines = pageLines(boxes);
    const rows = lines.map(line => line.map(b => b.text).join(''));
    for (let i = 0; i < rows.length; i++) {
      let text = rows[i];
      if (lines[i].some(b => b.confidence != null) && /收到发票后\d+个?工作日内/u.test(text)) {
        text = text.replace(/^付[數数]方式(?=.*甲方.*乙方付)/u, '付款方式')
          .replace(/甲方一次任向乙方付[款畝]/u, '甲方一次性向乙方付款');
      }
      if (!/付款方式|付款条件|结算方式|支付方式|账期|票到|收票|发票|开票|收到发景/.test(text)) continue;
      if (/(?:方式|条件|账期|发[票景]|票到|收票|开票)(?:之日起|日起|后)?[:，,]?$/.test(text) &&
          /^(?:\d|双方|收到|验收|开票|票到|收票|发票)/.test(rows[i + 1] || '')) text += rows[i + 1];
      // One common scan error changes 票 to 景 within the printed invoice clause.
      text = text.replace(/收到发景后(?=\d+个?工作日内)/g, '收到发票后');
      if (/分期|分批付|首款|尾款|余款|质保金|月结|次月|月底|月末|预付(?:款)?(?:比例)?[:：]?[1-9]\d*%/.test(text)
          && /付|结算|账期/.test(text)) return null;
      const due = /(?:发票(?:到达|送达|开具|收到)?|票到|收票|开票|账期|付款方式|付款条件|结算方式|支付方式)(?:之日起|日起|后起|后)?(?:为|:|,|在)*(\d{1,3})个?(工作日|自然日|天|日)(?![历期])/gu;
      const matches = [...text.matchAll(due)];
      if (!matches.length) continue;
      if (!/付[款清]|支付|付全|结算|账期|票到|^收票|^开票|^收到.*发票|^发票/.test(text)) continue;
      if (/违约|赔偿|退换|异议|开具发票期限|逾期|补开|不得|延期|或在/.test(text)) continue;
      if (matches.length !== 1 || [...text.matchAll(/\d+个?(?:工作日|自然日|天|日)/gu)].length !== 1) return null;
      const [, value, unit] = matches[0];
      const days = Number(value);
      const workdays = unit === '工作日';
      terms.set(`${days}/${workdays}`, { days, workdays, source: text.slice(0, 180) });
    }
  }
  return terms.size === 1 ? [...terms.values()][0] : null;
}

function prepaymentFlag(pages) {
  const percentages = new Set();
  for (const boxes of pages) {
    for (const box of boxes) {
      const label = /^预付(?:款)?比例(?:为|:)?(.*)$/u.exec(box.text);
      if (!label) continue;
      const rest = boxes.filter(b => b.x > box.x && sameLine(b, box)).sort((a, b) => a.x - b.x);
      const value = label[1] || rest[0]?.text || '';
      if (rest.slice(label[1] ? 0 : 1).some(b => b.text.includes('%'))) return '';
      const percent = /^(\d{1,3}(?:\.\d{1,6})?)%$/u.exec(value);
      if (!percent || Number(percent[1]) > 100) return '';
      percentages.add(Number(percent[1]));
    }
  }
  return percentages.size === 1 ? (percentages.has(0) ? '否' : '是') : '';
}

function tableHeader(boxes, quantity) {
  const nearby = boxes.filter(b => Math.abs(b.y - quantity.y) <= 1.3 * Math.max(quantity.h, b.h));
  const at = pattern => nearby.find(b => pattern.test(b.text))?.x;
  const unit = at(/^单?位$/u);
  const priceLabel = nearby.find(b => /单价/u.test(b.text));
  const price = priceLabel?.x;
  const taxIncluded = /^含税/u.test(priceLabel?.text || '') ||
    (!!priceLabel?.alternatives && /^[含合][积税]单价$/u.test(priceLabel.text) &&
      priceLabel.alternatives.some(text => clean(text) === '含税单价'));
  const amount = at(/总金|^金额/u);
  const code = at(/^(?:(?:物料|产品).|[编編])[码號号碼]$/u) ??
    nearby.find(b => b.confidence != null && /^.料.[码碼]$/u.test(b.text) &&
      b.alternatives?.some(text => clean(text) === '物料编码'))?.x;
  if (!(unit < quantity.x && quantity.x < amount && code < unit)) return null;
  const name = at(/^(?:.料名称|产品名称|商品名称|品名)$/u);
  const right = at(/^(?:规格|型号|SKU)/iu) || unit;
  const nameGap = Math.min(name - code, right - name);
  return { code, unit, quantity: quantity.x, price, amount, taxIncluded, name, nameGap };
}

// The name cell is the only place where a model prefix can be corrected.
// Keep the printed digits and require a majority of the local contrast reads.
function materialName(box) {
  const original = box.original || box.text;
  if (box.confidence == null) return original;
  const readings = (box.alternatives || []).map(clean);
  if (box.confidence < 0.5 && readings.filter(s => s === box.text).length < 2) {
    // Recover only a closely matching Chinese line. Keep ambiguous model
    // numbers and orientation suffixes out of the payment description.
    const winner = readings.find(s => readings.filter(v => v === s).length > Math.max(2, readings.length / 2));
    if (!winner || winner.length !== box.text.length || !/^[一-龥]+$/u.test(winner + box.text)) return '';
    const changes = [...winner].filter((c, i) => c !== box.text[i]);
    if (changes.length > Math.min(2, winner.length / 2) ||
        winner.replace(/[^上下左右]/gu, '') !== box.text.replace(/[^上下左右]/gu, '')) return '';
    return winner;
  }
  let text = original;
  const model = /^([A-Z]+)(\d+)(\p{Script=Han}{2})/u;
  const prefix = model.exec(text);
  if (prefix && box.confidence < 0.8) {
    const votes = readings.map(s => model.exec(s)).filter(m => m && m[2] === prefix[2] &&
      m[3] === prefix[3] && m[1].length === prefix[1].length);
    const winner = votes.find(m => votes.filter(v => v[1] === m[1]).length > Math.max(2, readings.length / 2));
    if (winner) text = winner[1] + text.slice(prefix[1].length);
  }
  // Vision can confuse 壳 with 売 and split off the final character of 手控器.
  text = text.replace(/外売/gu, '外壳');
  if (readings.some(s => s.includes('手控器外'))) {
    text = text.replace(/手控[黑界噐]?外壳/gu, '手控器外壳');
  }
  return text;
}

// Anchor rows on the quantity column. Names, models and notes often wrap
// onto two or three baselines that must not be counted as separate items.
function readTable(pages, warnings) {
  const rows = [];
  let columns;
  for (const boxes of pages) {
    const anchors = [];
    for (const box of boxes) {
      if (/^[数數]量$/u.test(box.text)) {
        columns = tableHeader(boxes, box);
        continue;
      }
      if (totalLabel.test(box.text) || /^交货(?:地点|时间)/u.test(box.text)) columns = null;
      if (!columns || Math.abs(box.x - columns.quantity) > 0.42 * (columns.quantity - columns.unit)) continue;
      const quantity = decimal(box.text);
      if (!quantity) continue;
      const peers = boxes.filter(b => b !== box && sameLine(b, box));
      const cell = (x, gap = columns.quantity - columns.unit) =>
        peers.find(b => Math.abs(b.x - x) < 0.46 * gap)?.text || '';
      const code = cell(columns.code);
      // In scans a slash in the adjacent SKU cell can be merged into the unit.
      const unitText = cell(columns.unit) || peers.find(b =>
        /^\/[\p{Script=Han}]+$/u.test(b.text) && Math.abs(b.x - columns.unit) < 0.03)?.text || '';
      const unit = unitText === '↑' && box.confidence != null ? '个' : unitText.replace(/^\/(?=.)/u, '');
      const amountCents = cents(cell(columns.amount, columns.amount - (columns.price ?? columns.quantity)));
      const price = decimal(cell(columns.price));
      const mismatch = price && amountCents !== null && rowTotal(quantity, price) !== amountCents;
      if (mismatch) warnings.push('单价乘数量与行金额不符，请核对明细数量。');
      const row = { code, quantity: mismatch ? '' : quantity, unit, amountCents, price,
        taxIncluded: columns.taxIncluded, name: '' };
      rows.push(row);
      anchors.push({ row, box, columns });
    }
    // A name can wrap onto several lines. Stop at the midpoint between
    // adjacent quantity cells and discard low-confidence OCR fragments.
    for (const [i, { row, box, columns: col }] of anchors.entries()) {
      if (!(col.nameGap > 0)) continue;
      const top = i ? (anchors[i - 1].box.y + box.y) / 2 : 0;
      const bottom = i + 1 < anchors.length ? (anchors[i + 1].box.y + box.y) / 2 : 1;
      row.name = boxes.filter(b => b.y > top && b.y < bottom && Math.abs(b.x - col.name) < col.nameGap * 0.4 &&
        Math.abs(b.y - box.y) <= 2 * Math.max(b.h, box.h) &&
        !/名称$|^品名$|^\/$/u.test(b.text)).map(materialName).join('');
    }
  }
  return rows;
}

// Scans and searchable PDFs can merge adjacent headers into the same text box.
function splitHeaders(box) {
  let text = clean(box.text);
  if (box.confidence != null && /^[数數][^量]$/u.test(text) &&
      box.alternatives?.filter(value => /^[数數]量$/u.test(clean(value))).length >= 2) text = '数量';
  if (box.confidence != null && /^付[数數敷]方式$/u.test(text) &&
      box.alternatives?.some(value => clean(value) === '付款方式')) text = '付款方式';
  const parts = text.split(/(?<=单价)(?=(?:含税运?)?总金)|(?<=单位)(?=数量)/u);
  if (parts.length !== 2 || !box.w) return [{ ...box, text, original: box.text.trim().replace(/\s+/gu, ' ') }];
  return parts.map((part, i) => ({ ...box, text: part, x: box.x + (i ? 1 : -1) * box.w / 4 }));
}

export function parseContractPages(pages) {
  const normalized = pages.map(page => page.flatMap(splitHeaders).sort((a, b) => a.y - b.y));
  const warnings = [];
  const boxes = normalized.flat();
  const isContract = boxes.some(b => /^(?:[采釆]购|购销|销售)合同$/u.test(b.text) || numberLabel.test(b.text));
  const suppliers = isContract ? unique(normalized.flatMap(readSuppliers)) : [];
  if (suppliers.length > 1) warnings.push('合同内供应方不一致，请核对收款单位。');
  const numbers = unique(normalized.flatMap(readNumbers));
  const number = numbers.length === 1 ? numbers[0] : '';
  const months = unique(normalized.flatMap(readMonths));
  const month = months.length > 1 ? '' : months[0] || numberMonth(number);
  const totals = unique(normalized.flatMap(readTotals));
  const totalCents = totals.length === 1 ? totals[0] : null;
  const rows = readTable(normalized, warnings);
  if (!number) warnings.push('合同编号缺失、手写或存在多个结果，请按原件核对。');
  if (!month) warnings.push('无法确认合同签署月份。');
  if (totalCents === null) warnings.push('无法确认唯一的合同合计金额。');
  if (!rows.length || rows.some(r => !r.unit || !r.quantity || r.amountCents === null)) {
    warnings.push('合同明细的单位、数量或行金额不完整。');
  } else if (totalCents !== null && rows.reduce((sum, row) => sum + row.amountCents, 0) !== totalCents) {
    warnings.push('合同明细与合计金额不一致，请按原件核对。');
  }
  return { isContract, ...(suppliers.length === 1 ? { supplier: suppliers[0] } : {}),
    ...(suppliers.length > 1 ? { supplierConflict: true } : {}),
    ...readBankAccount(isContract ? normalized : []), number, month, totalCents, rows, term: paymentTerm(normalized),
    prepayment: prepaymentFlag(normalized), warnings: unique(warnings) };
}

export async function readContract(bytes, filename) {
  let pages = [];
  if (/\.pdf$/iu.test(filename) || bytes.subarray(0, 5).toString() === '%PDF-') {
    pages = await textPages(bytes).catch(() => []);
    if (pages.length && pages.every(page => page.length > 1)) {
      const result = parseContractPages(pages);
      if (result.isContract && !result.warnings.length && result.term) return result;
    }
  }
  try {
    const scanned = await scan(bytes, { contract: true });
    return parseContractPages(scanned.map((page, i) => {
      const original = pages[i];
      if (!original?.length) return page;
      const text = parseContractPages([original]);
      const ocr = parseContractPages([page]);
      const useText = text.warnings.length < ocr.warnings.length || (!ocr.isContract && text.isContract)
        || (text.warnings.length === ocr.warnings.length && text.term && !ocr.term);
      return useText ? original : page;
    }));
  } catch (error) {
    const result = parseContractPages(pages);
    result.warnings.unshift(error.message);
    return result;
  }
}
