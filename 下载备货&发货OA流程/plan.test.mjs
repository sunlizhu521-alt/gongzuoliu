import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planExports } from './plan.mjs';

const operator = '采购负责人';
const form = {
  number: 'EXAMPLE-100',
  applicant: '申请人甲',
  applicationDate: '2026-10-31',
  attachments: [{ name: '计划.xlsx' }],
};

test('备货仅在指定人员以采购执行人批准后纳入，月份与文件名日期分别取值', () => {
  const stock = {
    ...form,
    type: 'stock',
    title: '新品备货',
    stockType: '新品/加急备货',
    events: [
      { actor: '其他人员', node: '采购执行人', action: '批准', date: '2026-11-02' },
      { actor: operator, node: '采购执行人', action: '抄送', date: '2026-11-04' },
      { actor: operator, node: '其他节点', action: '批准', date: '2026-11-06' },
    ],
  };
  assert.deepEqual(planExports(stock, { operator }), []);
  stock.events.push({ actor: operator, node: '采购执行人', action: '批准', date: '2026-11-23 11:26:39' });
  assert.deepEqual(planExports(stock, { operator }), [{
    category: '备货',
    date: '2026-11-23',
    directory: ['11月份', '备货文件夹'],
    files: [{ name: 'EXAMPLE-100+申请人甲+2026-10-31+新品备货+新品／加急备货.xlsx' }],
  }]);
});

test('跨境发货分别保留转办和归档，同月多条转办只规划一次', () => {
  const shipment = {
    ...form,
    type: 'shipment',
    events: [
      { actor: '用户甲', node: '任意节点', action: '转办', date: '2026-11-29' },
      { actor: '用户乙', node: '另一节点', action: '转办', date: '2026-11-08' },
      { actor: operator, node: '任意节点', action: '批准', date: '2026-10-30' },
    ],
    archiveDate: '2026-12-02',
  };
  const files = [{ name: 'EXAMPLE-100+申请人甲+2026-10-31+计划.xlsx', attachmentIndex: 0 }];
  const transfer = { category: '转办', date: '2026-11-08', directory: ['11月份', '发货文件夹', '转办'], files };
  const archive = { category: '归档', date: '2026-12-02', directory: ['12月份', 'OA发货流程', '归档'], files };
  assert.deepEqual(planExports(shipment), [transfer, archive]);
  assert.deepEqual(planExports(shipment, { month: '2026-12' }), [archive]);
  assert.deepEqual(planExports(shipment, { month: '2025-12' }), []);
});

test('2B 仅按指定转办认定备货，归档可独立输出相同的原附件', () => {
  const order = {
    ...form,
    type: 'order2b',
    events: [
      { actor: '其他人员', node: '计划履约执行人审批节点', action: '转办', date: '2026-11-02' },
      { actor: operator, node: '其他节点', action: '转办', date: '2026-11-12' },
      { actor: operator, node: '计划履约执行人审批节点', action: '批准', date: '2026-11-20' },
    ],
    archiveDate: '2026-12-03',
  };
  const [shipped] = planExports(order, { operator });
  assert.equal(shipped.category, '2B发货');
  assert.deepEqual(shipped.directory, ['12月份', '2B发货']);
  order.events.push({ actor: operator, node: '计划履约执行人审批节点', action: '转办', date: '2026-11-25' });
  const [stock, archive] = planExports(order, { operator });
  assert.deepEqual(stock.directory, ['11月份', '2B备货']);
  assert.equal(stock.date, '2026-11-25');
  assert.deepEqual(stock.files, archive.files);
});

test('非法日期或月份会报错，附件路径字符不会生成额外目录', () => {
  const shipment = { ...form, type: 'shipment', archiveDate: '2028-02-29' };
  assert.throws(() => planExports(shipment, { month: '2028-13' }), /YYYY-MM/u);
  assert.throws(() => planExports({ ...shipment, archiveDate: '2026-02-29' }), /归档日期/u);
  assert.throws(() => planExports({ ...shipment, applicationDate: '' }), /申请日期/u);
  shipment.attachments = [{ name: '../较强:文件.xlsx' }, { name: '..／较强：文件.xlsx' }];
  assert.deepEqual(planExports(shipment)[0].files, [
    { name: 'EXAMPLE-100+申请人甲+2026-10-31+..／较强：文件.xlsx', attachmentIndex: 0 },
    { name: 'EXAMPLE-100+申请人甲+2026-10-31+..／较强：文件.xlsx', attachmentIndex: 1 },
  ]);
});
