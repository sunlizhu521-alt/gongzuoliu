import assert from 'node:assert/strict';
import test from 'node:test';
import { zipSync, strToU8 } from 'fflate';
import { parseInvoiceRows, previewInvoice, scannedInvoiceDate } from './invoice.mjs';

const xml = value => previewInvoice(strToU8(value), '示例.XML');
const box = (text, x, y = 0.1) => ({ text, x, y, h: 0.02 });
const empty = { number: '', date: '', grossCents: null, seller: '', buyer: '' };

test('扫描件按同一行识别开票日期，不使用其他日期，不推断无效或冲突日期', () => {
  const line = [box('2024年2月29日', 0.8, 0.101), box(' 开 票 日 期：', 0.6)];
  assert.equal(scannedInvoiceDate([[...line, box('交付日期：2024年2月13日', 0.1, 0.31)]]), '2024-02-29');
  assert.equal(scannedInvoiceDate([[box('开票日期：２０２４.０３.０１', 0.3)]]), '2024-03-01');
  assert.equal(scannedInvoiceDate([[box('原开票日期：2024年2月29日', 0.1)]]), '');
  assert.equal(parseInvoiceRows(['原发票开票日期：2024年2月29日']).date, '');
  assert.equal(scannedInvoiceDate([[box('开票日期：', 0.1), box('2024年1月1日', 0.2, 0.5)]]), '');
  assert.equal(scannedInvoiceDate([[box('开票日期:2025-02-29', 0.1)]]), '');
  assert.equal(scannedInvoiceDate([line, [box('开票日期:2024/3/1', 0.5)]]), '');
});

test('结构化发票只读明确开票字段，保留本地日历日和原有空字段', async () => {
  const invoice = '<EInvoice><TaxSupervisionInfo><IssueTime>2026-03-01T00:10:00+08:00</IssueTime></TaxSupervisionInfo>' +
    '<PaymentDate>2026-07-20</PaymentDate><OriginalInvoice><InvoiceDate>2025-02-03</InvoiceDate></OriginalInvoice></EInvoice>';
  assert.deepEqual(await xml(invoice), { ...empty, date: '2026-03-01' });
  assert.equal((await xml('<票><KPRQ>20240229</KPRQ></票>')).date, '2024-02-29');
  assert.equal((await xml('<Invoice><IssueDate>2024-10-09</IssueDate></Invoice>')).date, '2024-10-09');
  for (const input of [
    '<Invoice><InvoiceDate>2023-02-29</InvoiceDate></Invoice>',
    '<Invoice><InvoiceDate>2024-01-01</InvoiceDate><开票日期>2024-01-02</开票日期></Invoice>',
    '<Invoice><Certificate><IssueDate>2024-01-01</IssueDate></Certificate><Date>2024-01-06</Date></Invoice>',
    '<Document><IssueDate>2024-12-25</IssueDate><Note>开票日期：2024年2月29日</Note></Document>',
    '<Invoice><KPRQ>20240301</KPRQ>',
    '<!DOCTYPE Invoice><Invoice><InvoiceDate>2024-01-01</InvoiceDate></Invoice>',
  ]) assert.deepEqual(await xml(input), empty);
});

test('OFD 只读结构化开票数据，不取生成时间、页面文本或冲突附件', async () => {
  const files = {
    'OFD.xml': strToU8('<ofd:OFD><ofd:CreationDate>2024-03-30</ofd:CreationDate></ofd:OFD>'),
    'Doc_0/Pages/Page_0/Content.xml': strToU8('<TextCode>开票日期：2024年3月20日</TextCode>'),
  };
  const read = () => previewInvoice(zipSync(files), '示例.ofd');
  assert.deepEqual(await read(), empty);
  files['Doc_0/Attachs/invoice.xml'] = strToU8('<inv:Invoice><inv:InvoiceDate>2024-02-29</inv:InvoiceDate></inv:Invoice>');
  assert.deepEqual(await read(), { ...empty, date: '2024-02-29' });
  files['Doc_0/Custom.xml'] = strToU8('<ofd:CustomData Name="InvoiceDate">2024-02-28</ofd:CustomData>');
  assert.deepEqual(await read(), empty);
  assert.deepEqual(await previewInvoice(strToU8('invalid'), '示例.ofd'), empty);
});
