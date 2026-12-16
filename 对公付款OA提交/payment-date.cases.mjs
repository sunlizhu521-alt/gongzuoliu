import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseContractPages } from './contract-reader.mjs';
import { suggestPaymentDate } from './payment-date.mjs';

const term = (days, workdays = true) => ({ term: { days, workdays } });
const date = (issued, days, workdays) => suggestPaymentDate([{ date: issued }], [term(days, workdays)]).date;
const box = (text, x = 0.1, y = 0.25) => ({ text, x, y, h: 0.02 });
const read = (...boxes) => parseContractPages([boxes]).term;

test('识别合同付款期限，拼接断行，不使用交货期限或其他数字', () => {
  const rows = [box('30 个工作日内，甲方向乙方支付全款。', 0.6, 0.26),
    box('双方验收完成并收到发票后', 0.35), box('付款方式'), box('交货时间：3天内', 0.2, 0.12)];
  const result = read(...rows);
  assert.equal(result.days, 30);
  assert.equal(result.workdays, true);
  assert.equal(read(box('收到发景后30个工作日内支付全款')).days, 30);
  assert.equal(read(box('收到发票后'), box('7个工作日内一次性付款', 0.35, 0.28)).days, 7);
  for (const text of ['付款方式：票到30天', '账期：30自然日', '收到发票之日起30日内付款', '开票后30天内支付']) {
    assert.deepEqual(read(box(text)), { days: 30, workdays: false, source: text.replace('：', ':') });
  }
  assert.equal(read(box('账期：0天')).days, 0);
});

test('无账期、分期、履约节点或多种期限不推定单一账期', () => {
  for (const text of ['无账期，有账期', '预付款比例100%', '付款方式：验收后10天内付款', '票到30天付一半，60天付尾款',
    '付款方式：月结30天', '交付后7个工作日内开票', '收到发票后3日内如有异议请提出', '票到1.5天', '票到-1天']) {
    assert.equal(read(box(text)), null, text);
  }
  assert.equal(read(box('票到7天'), box('开票后15日付款', 0.3, 0.56)), null);
});

test('自然日跨闰年、跨年和周末，零天保留开票日', () => {
  assert.equal(date('2024-02-28', 1, false), '2024-02-29');
  assert.equal(date('2026-12-09', 30, false), '2027-01-08');
  assert.equal(date('2026-12-11', 1, false), '2026-12-12');
  assert.equal(date('2026-12-12', 0), '2026-12-12');
  for (const invalid of ['2026-02-29', '', '2026-2-1', '2026-01-32']) assert.equal(date(invalid, 30), '');
});

test('工作日从次日起，跳过放假日，计入调休上班日', () => {
  assert.equal(date('2026-12-09', 30), '2027-01-21');
  assert.equal(date('2026-10-25', 7), '2026-11-03');
  assert.equal(date('2025-12-31', 1), '2026-01-04');
  assert.equal(date('2026-09-30', 3), '2026-10-10');
  assert.equal(date('2026-02-13', 2), '2026-02-24');
  assert.equal(date('2027-02-04', 1), '2027-02-14');
  assert.equal(date('2027-12-31', 1), '');
});

test('多份发票和合同全部一致才预填；缺失或冲突不取第一项', () => {
  const invoice = { date: '2026-11-24' };
  assert.equal(suggestPaymentDate([invoice, invoice], [term(30), term(30)]).date, '2027-01-06');
  for (const invoices of [[], [null], [invoice, {}], [invoice, { date: '2026-11-25' }]]) {
    assert.equal(suggestPaymentDate(invoices, [term(7)]).date, '');
  }
  for (const contracts of [[], [term(7), null], [term(30), term(7)], [term(7), term(7, false)], [term(-1)], [term(1.5)]]) {
    assert.equal(suggestPaymentDate([invoice], contracts).date, '');
  }
});
