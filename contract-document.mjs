import { unzipSync } from 'fflate';
import { SaxesParser } from 'saxes';

export const MAX_CONTRACT_BYTES = 24 * 1024 * 1024;
const XML_LIMIT = 6 * 1024 * 1024;
const SHEET_XML = /^xl\/worksheets\/sheet\d+\.xml$/;
const INVOICE_DAYS = new Set(['7', '10', '15', '20', '30', '45', '60', '90', '120', '150']);
const FULL_ADVANCE = '预付款100%（款到发货）';

function officeXml(bytes, accept) {
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > MAX_CONTRACT_BYTES) {
    throw new Error('请提供不超过 24 MiB 的 Word 或 Excel 合同。');
  }

  let size = 0;
  try {
    return unzipSync(bytes, { filter(entry) {
      if (!accept(entry.name)) return false;
      size += entry.originalSize;
      if (entry.originalSize > XML_LIMIT || size > MAX_CONTRACT_BYTES) {
        throw new Error('工作表或合同正文超出读取上限。');
      }
      return true;
    } });
  } catch (error) {
    if (error.message === '工作表或合同正文超出读取上限。') throw error;
    throw new Error('无法读取合同，请检查文件是否完整或已加密。');
  }
}

function parseXml(bytes, { open, text, close }) {
  const parser = new SaxesParser();
  const local = name => name.slice(name.lastIndexOf(':') + 1);
  const utf16le = bytes[0] === 0xff && bytes[1] === 0xfe;
  const utf16be = bytes[0] === 0xfe && bytes[1] === 0xff;
  const decoder = new TextDecoder(utf16le ? 'utf-16le' : utf16be ? 'utf-16be' : 'utf-8', { fatal: true });
  parser.on('doctype', () => { throw new Error('合同的 XML 格式不受支持。'); });
  parser.on('opentag', tag => open(local(tag.name), tag.attributes));
  parser.on('text', text);
  parser.on('cdata', text);
  parser.on('closetag', tag => close(local(tag.name)));
  parser.write(decoder.decode(bytes)).close();
}

function wordRows(bytes) {
  const rows = [];
  let row, cell, paragraph, insideText = false;
  parseXml(bytes, {
    open(tag) {
      if (tag === 'tr') row = [];
      if (tag === 'tc') cell = [];
      if (tag === 'p') paragraph = '';
      if (tag === 't') insideText = true;
      if (paragraph != null && (tag === 'br' || tag === 'tab')) paragraph += ' ';
    },
    text(chunk) { if (insideText && paragraph != null) paragraph += chunk; },
    close(tag) {
      if (tag === 't') insideText = false;
      if (tag === 'p' && paragraph != null) {
        if (cell) cell.push(paragraph.trim());
        else if (paragraph.trim()) rows.push([paragraph.trim()]);
        paragraph = undefined;
      }
      if (tag === 'tc' && row && cell) {
        row.push(cell.join('\n').trim());
        cell = undefined;
      }
      if (tag === 'tr' && row) {
        rows.push(row);
        row = undefined;
      }
    },
  });
  return rows;
}

function sharedStrings(bytes) {
  if (!bytes) return [];
  const strings = [];
  let value = '', insideText = false, phonetic = false;
  parseXml(bytes, {
    open(tag) {
      if (tag === 'si') value = '';
      if (tag === 'rPh') phonetic = true;
      if (tag === 't' && !phonetic) insideText = true;
    },
    text(chunk) { if (insideText) value += chunk; },
    close(tag) {
      if (tag === 't') insideText = false;
      if (tag === 'rPh') phonetic = false;
      if (tag === 'si') strings.push(value.trim());
    },
  });
  return strings;
}

function percentageStyles(bytes) {
  const builtIn = new Set(['9', '10']);
  const formats = new Set();
  const styles = new Set();
  if (!bytes) return styles;
  let cellStyles = false, index = 0;
  parseXml(bytes, {
    open(tag, attributes) {
      if (tag === 'numFmt' && (attributes.formatCode || '').replace(/"[^"]*"|\\./g, '').includes('%')) {
        formats.add(attributes.numFmtId);
      }
      if (tag === 'cellXfs') cellStyles = true;
      if (tag === 'xf' && cellStyles) {
        if (builtIn.has(attributes.numFmtId) || formats.has(attributes.numFmtId)) styles.add(String(index));
        index++;
      }
    },
    text() {},
    close(tag) { if (tag === 'cellXfs') cellStyles = false; },
  });
  return styles;
}

function displayPercentage(raw) {
  const parts = raw.match(/^(\d+)(?:\.(\d+))?$/);
  if (!parts) return raw;
  const decimals = parts[2] || '';
  const whole = (parts[1] + decimals.padEnd(2, '0').slice(0, 2)).replace(/^0+(?=\d)/, '');
  const rest = decimals.slice(2).replace(/0+$/, '');
  return `${whole}${rest ? `.${rest}` : ''}%`;
}

function sheetRows(bytes, strings, percentages) {
  const rows = [];
  let row, cell, insideText = false, phonetic = false;
  parseXml(bytes, {
    open(tag, attributes) {
      if (tag === 'row') row = [];
      if (tag === 'c' && row) {
        const column = attributes.r?.match(/^([A-Z]{1,3})\d+$/)?.[1];
        const index = column ? [...column].reduce((value, letter) => value * 26 + letter.charCodeAt(0) - 64, 0) - 1 : row.length;
        if (index < 16384) cell = { index, type: attributes.t, style: attributes.s, value: '' };
      }
      if (tag === 'rPh') phonetic = true;
      if (cell && !phonetic && (tag === 'v' || tag === 't')) insideText = true;
    },
    text(chunk) { if (insideText && cell) cell.value += chunk; },
    close(tag) {
      if (tag === 'v' || tag === 't') insideText = false;
      if (tag === 'rPh') phonetic = false;
      if (tag === 'c' && cell) {
        const { index, type, style, value } = cell;
        const raw = value.trim();
        if (raw && type !== 'e' && type !== 'b') {
          if (type === 's') row[index] = strings[raw];
          else if ((!type || type === 'n') && percentages.has(style)) row[index] = displayPercentage(raw);
          else row[index] = raw;
        }
        cell = undefined;
      }
      if (tag === 'row' && row) {
        if (row.length) rows.push(row);
        row = undefined;
      }
    },
  });
  return rows;
}

const labelKey = value => value.normalize('NFKC').replace(/\s/g, '');
const BUYER = /^(?:采购方\(甲方\)|买方\(甲方\)|甲方|采购方|买方)$/;
const SELLER = /^(?:供应方\(乙方\)|供货方\(乙方\)|卖方\(乙方\)|乙方|供应方|供货方|卖方)$/;
const TOTAL = /^(?:(?:含税运?)?合计|合同(?:合计|总金额|总价)|价税合计)(?:\((?:人民币|元|小写)\))*$/;
const STOCK_OA_LABEL = /(?:(?:关联\s*(?:的\s*)?)?(?:OA\s*)?(?:采购\s*)?备货(?:\s*OA)?(?:\s*(?:需求\s*)?流程)?(?:\s*(?:编号|单号|号))?|OA\s*(?:流程\s*)?(?:编号|单号|号))/.source;
const STOCK_OA_NUMBER = /MDST-(?:WCBH|DZZPPJ)\d{11}(?![A-Z0-9_-]|\.\d)/.source;
const STOCK_OA_LIST = STOCK_OA_NUMBER + '(?:\\s*[,、;/]\\s*' + STOCK_OA_NUMBER + ')*';
const STOCK_OA_CELL = new RegExp('^(?:流程编号\\s*:\\s*)?[("「]?\\s*(' + STOCK_OA_LIST + ')\\s*[)"」]?$', 'iu');
const STOCK_OA_INLINE = new RegExp('(?:^|[\\s,;。(])(?:(?:本合同)?(?:对应|依据|根据|参照|参见|按)\\s*)?' +
  STOCK_OA_LABEL + '\\s*(?:\\(\\s*(?:流程编号|编号|单号)\\s*)?(?:[:=]|为|是)?\\s*[("「]?\\s*(' + STOCK_OA_LIST + ')', 'giu');
const STOCK_OA_HEADER = new RegExp('^' + STOCK_OA_LABEL + ':?$', 'iu');
const STOCK_OA_IN_REMARK = new RegExp('(?<![A-Z0-9_-])' + STOCK_OA_NUMBER, 'giu');

function valuesFor(rows, label, accepts = value => Boolean(value)) {
  const values = [];
  for (const row of rows) {
    row.forEach((cell, index) => {
      if (!cell) return;
      const split = cell.search(/[:：]/);
      const key = labelKey(split < 0 ? cell : cell.slice(0, split));
      if (!label.test(key)) return;
      const inline = split < 0 ? '' : cell.slice(split + 1).trim();
      const value = inline || row.slice(index + 1).find(Boolean);
      if (value && accepts(value)) values.push(value);
    });
  }
  return [...new Set(values)];
}

function stockOaReferences(rows, remarks) {
  const candidates = new Set();
  function collect(list) {
    for (const number of list.split(/[,、;/]/u)) candidates.add(number.trim().toUpperCase());
  }
  function cellList(value) {
    return value?.trim().normalize('NFKC').match(STOCK_OA_CELL)?.[1];
  }
  rows.forEach((row, index) => {
    row.forEach((cell, column) => {
      if (!cell) return;
      const source = cell.trim().normalize('NFKC');
      for (const match of source.matchAll(STOCK_OA_INLINE)) collect(match[1]);
      if (!STOCK_OA_HEADER.test(source)) return;

      const adjacent = cellList(row.slice(column + 1).find(Boolean));
      if (adjacent) collect(adjacent);
      else {
        for (let next = index + 1; next < rows.length; next++) {
          const underLabel = cellList(rows[next][column]);
          if (!underLabel) break;
          collect(underLabel);
        }
      }
    });
  });
  for (const remark of remarks) {
    for (const match of remark.normalize('NFKC').matchAll(STOCK_OA_IN_REMARK)) collect(match[0]);
  }
  return [...candidates];
}

function amountFrom(value) {
  const match = value.normalize('NFKC').match(/^(?:人民币|RMB|CNY|美元|USD|[¥$])?\s*(?:小写\s*:\s*)?([\d,]+)(?:\.(\d{1,2})0*)?\s*(?:人民币|元|美元|USD)?$/i);
  if (!match || !/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(match[1])) return '';
  const whole = match[1].replaceAll(',', '').replace(/^0+(?=\d)/, '');
  return `${whole}.${(match[2] || '').padEnd(2, '0')}`;
}

function materialTable(rows) {
  const header = rows.findIndex(row => row.some(cell => cell && /^(?:物料|产品|货物)名称$/.test(labelKey(cell))));
  const items = [];
  const remarks = [];
  if (header < 0) return { items, remarks };
  const column = pattern => rows[header].findIndex(value => value && pattern.test(labelKey(value)));
  const serial = column(/^序号$/);
  const code = column(/^(?:物料|产品)(?:编码|编号)$/);
  const name = column(/^(?:物料|产品|货物)名称$/);
  const quantity = column(/^(?:采购)?数量$/);
  const unit = column(/^单位$/);
  const remark = column(/^备注[:：]?$/);
  for (const row of rows.slice(header + 1)) {
    if (!row[name] || (serial >= 0 && !/^\d+$/.test(row[serial] || ''))) break;
    if (quantity >= 0 && !/^\d+(?:\.\d+)?$/.test(row[quantity] || '')) break;
    const count = row[quantity] ? `${row[quantity]}${row[unit] || ''}` : '';
    items.push([row[code], row[name], count].filter(Boolean).join(' '));
    if (row[remark]) remarks.push(row[remark]);
  }
  return { items, remarks };
}

function deliveryDate(rows) {
  const dates = valuesFor(rows, /^(?:交货时间|交货日期|交付日期)$/).map(value => {
    const date = value.normalize('NFKC').match(/^(\d{4})[年.\/-](\d{1,2})[月.\/-](\d{1,2})日?$/);
    if (!date) return '';
    const iso = `${date[1]}-${date[2].padStart(2, '0')}-${date[3].padStart(2, '0')}`;
    const parsed = new Date(`${iso}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(iso) ? iso : '';
  });
  return dates.length && dates.every(date => date && date === dates[0]) ? dates[0] : '';
}

function advanceOption(rows, payment) {
  const rowValues = valuesFor(rows, /^(?:预付款比例|预付比例|定金比例)$/).filter(value => !/^[-—/／]+$/.test(value));
  const amounts = [];
  const noAdvance = /^(?:不涉及|不适用|无|零|0(?:\.0*)?%?)$|(?:无需|不需|不设|不存在|无)(?:支付|收取)?(?:任何)?(?:预付(?:款)?|定金)/;
  for (const raw of rowValues) {
    const value = raw.normalize('NFKC');
    if (noAdvance.test(value)) amounts.push(0);
    else {
      const match = value.match(/^(-?\d+(?:\.\d+)?)\s*%(?:\s*\([^%]+\))?$/);
      if (match) amounts.push(Number(match[1]));
    }
  }
  const paymentText = payment.join(' ').normalize('NFKC');
  const advanceWords = /预付款?|预先付款|定金/;
  if (noAdvance.test(paymentText)) amounts.push(0);
  const before = /(?:预付款(?:比例)?|预付(?:款项)?|定金(?:比例)?)\s*(?:为|比例为|项目总额的|总价的|总额的|合同金额的|货款的|[:：])?\s*(-?\d+(?:\.\d+)?)\s*%/g;
  const after = /(-?\d+(?:\.\d+)?)\s*%\s*(?:的|作为|为)?\s*(?:预付款|定金)/g;
  for (const match of [...paymentText.matchAll(before), ...paymentText.matchAll(after)]) amounts.push(Number(match[1]));

  const unique = [...new Set(amounts)];
  if (!rowValues.length && !advanceWords.test(paymentText)) return undefined;
  if (unique.length !== 1 || unique[0] < 0 || unique[0] > 100) return '';
  const [percent] = unique;
  if (percent === 0) return '预付款0%（货到付款）';
  if (percent <= 30) return '预付款小于等于30%';
  if (percent < 50) return '预付款大于30%，小于50%';
  if (percent < 100) return '预付款大于等于50%';
  return FULL_ADVANCE;
}

function extractFields(rows, { includeMaterialRemarks = false } = {}) {
  const fields = {};
  const notices = [];
  const { items, remarks } = materialTable(rows);
  const stockOrders = stockOaReferences(rows, includeMaterialRemarks ? remarks : []);
  if (stockOrders.length === 1) fields.关联采购备货流程 = stockOrders[0];
  if (stockOrders.length > 1) notices.push('合同中识别到多个备货 OA 编号，请核对后手动填写「关联采购备货流程」。');
  const company = value => value.length <= 120 && /[\p{Script=Han}A-Za-z]/u.test(value) &&
    !/^(?:供应方|采购方|甲方|乙方|买方|卖方|地址|联系人)(?:[（(：:]|$)/.test(value);
  for (const [name, pattern] of [['我司合同签订主体', BUYER], ['客户/供应商', SELLER]]) {
    const values = valuesFor(rows, pattern, company);
    if (values.length === 1) fields[name] = values[0];
    else notices.push(`请核对「${name}」。`);
  }

  const totals = valuesFor(rows, TOTAL, value => Boolean(amountFrom(value)));
  const amounts = [...new Set(totals.map(amountFrom))];
  if (amounts.length === 1) fields.合计金额 = amounts[0];
  else notices.push('请核对合同合计金额。');

  const currency = [...totals, ...valuesFor(rows, /^币种$/)].join(' ');
  const rmb = /人民币|\b(?:RMB|CNY)\b|[¥￥]/i.test(currency);
  const usd = /美元|\bUSD\b/i.test(currency);
  if (rmb && !usd) fields.币种 = '人民币';
  if (usd && !rmb) fields.币种 = '美元';
  if (!rmb && !usd && rows.some(row => row.some(cell => cell && /^(?:含税运?)?(?:单价|总金额)\(元\)$/.test(labelKey(cell))))) {
    fields.币种 = '人民币';
    notices.push('金额列以「元」计价，预填人民币，请核对。');
  }
  if (!fields.币种) notices.push('请核对合同币种。');

  const purchaseTitle = rows.some(row => row.some(cell => cell && /^(?:产品|物料|货物)?采购合同$/.test(labelKey(cell))));
  if (purchaseTitle && items.length && fields.合计金额) {
    fields.合同类型 = '普通合同';
    fields.合同性质 = '原材料/成品采购合同';
  }

  const payment = valuesFor(rows, /^(?:付款方式|付款条件|支付方式|结算方式)$/);
  const term = valuesFor(rows, /^(?:采购合同账期|账期)$/).join(' ');
  const noTerm = /^(?:无账期)$|[☑✓√■]\s*无账期/.test(term.trim());
  const withTerm = /^(?:有账期)$|[☑✓√■]\s*有账期/.test(term.trim());
  const paymentText = payment.length === 1 ? payment[0].normalize('NFKC') : '';
  const invoiceReceipt = /(?:(?:收到|收取|取得|签收|收讫)(?:[^，。；,;\d]{0,18})?发票|收票|票到|发票(?:到达|收到|送达))(?:之日(?:起)?|日起)?[\s后自:：]*(\d{1,3})\s*(?:个\s*)?(?:工作日|天|日)/g;
  const invoiceMatch = [...paymentText.matchAll(invoiceReceipt)];
  const calendarDates = /(?:每月|(?:\d{4}\s*年\s*)?\d{1,2}\s*月)\s*(?:\d{1,2}\s*[日号]?\s*[-—–~至到]\s*)?\d{1,2}\s*[日号]/g;
  const singleDeadline = [...paymentText.replace(calendarDates, '').matchAll(/\d+\s*(?:个\s*)?(?:工作日|天|日)/g)].length === 1;
  const days = singleDeadline && invoiceMatch.length === 1 && invoiceMatch[0][1];
  const advance = advanceOption(rows, payment);
  const chosenPayment = paymentText.replace(/[□☐▢]\s*(?:先款后货|款到(?:发货|交货|交付)|先货后款|货到付款)/g, '');
  const paidBeforeDelivery = /先款后货|款到(?:发货|交货|交付)|(?:付清(?:全部|全额)?(?:货款|合同款|全款)|(?:全款|全部货款)到账|(?:全额|一次性)[^。;]{0,22}(?:付款|支付)[^。;]{0,18}(?:付款|到账))(?:后|方可|才)[^。;]{0,24}(?:发货|交货|交付|送至|送货)/.test(chosenPayment);
  const laterPayment = /先货后款|货到付款|分期|分批付款|尾款|余款|(?:到货|收货|验收|发货|交货|交付)后[^。;]{0,18}(?:付款|结算)/.test(chosenPayment);
  const conditionalAdvance = /(?:并非|非|不(?:是|采用|执行|适用|实行|要求)?|不得(?:要求)?|如需|若需)\s*(?:先款后货|款到(?:发货|交货|交付))/.test(chosenPayment);
  const fullBeforeDelivery = paidBeforeDelivery && !laterPayment && !conditionalAdvance && !withTerm && !invoiceMatch.length &&
    (advance === undefined || advance === FULL_ADVANCE);
  if (days && INVOICE_DAYS.has(days) && !noTerm && !/分期|月结/.test(paymentText)) {
    fields.采购合同账期 = '有账期';
    fields.有账期 = `票到${days}天`;
  } else if ((noTerm && !withTerm && !days) || fullBeforeDelivery) {
    fields.采购合同账期 = '无账期';
  } else {
    notices.push('请按合同原文核对采购合同账期和付款档位。');
  }
  if (advance !== undefined) fields.预付款比例 = advance;
  else if (fullBeforeDelivery) fields.预付款比例 = FULL_ADVANCE;
  if (advance === '') notices.push('合同提及预付款或定金，请核对并选择「预付款比例」。');

  const details = [];
  if (items.length) details.push(`采购物料\n${items.join('\n')}`);
  const delivery = deliveryDate(rows);
  if (delivery) details.push(`交货日期 ${delivery}`);
  if (payment.length) details.push(`付款方式\n${payment.join('\n')}`);
  const invoice = valuesFor(rows, /^发票类型$/);
  if (invoice.length === 1) details.push(`发票类型\n${invoice[0]}`);
  if (details.length) fields.合同详情 = details.join('\n\n');
  return { fields, notices };
}

export function readPurchaseContract(fileName, bytes) {
  const extension = typeof fileName === 'string' ? fileName.toLowerCase().match(/\.[^.]+$/)?.[0] : '';
  if (extension === '.docx') {
    const [document] = Object.values(officeXml(bytes, name => name === 'word/document.xml'));
    if (!document) throw new Error('未找到 Word 合同正文。');
    return extractFields(wordRows(document));
  }
  if (extension === '.xlsx') {
    const entries = officeXml(bytes, name => name === 'xl/sharedStrings.xml' || name === 'xl/styles.xml' || SHEET_XML.test(name));
    const strings = sharedStrings(entries['xl/sharedStrings.xml']);
    const percentages = percentageStyles(entries['xl/styles.xml']);
    const sheets = Object.keys(entries).filter(name => SHEET_XML.test(name)).map(name => sheetRows(entries[name], strings, percentages));
    if (!sheets.length) throw new Error('未找到 Excel 合同工作表。');
    const contracts = sheets.filter(rows => valuesFor(rows, BUYER).length && valuesFor(rows, SELLER).length);
    if (sheets.length > 1 && contracts.length !== 1) {
      return { fields: {}, notices: ['有多张工作表，无法唯一识别合同。请手工核对并填写。'] };
    }
    return extractFields(contracts[0] || sheets[0], { includeMaterialRemarks: true });
  }
  throw new Error('请选择 .docx 或 .xlsx 合同。');
}
