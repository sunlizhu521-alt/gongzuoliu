import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { isWorkflowPage, readWorkflow } from './oa-reader.mjs';

let browser;
before(async () => {
  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
});
after(async () => { await browser?.close(); });

test('只识别当前 OA 的已存在流程表单', () => {
  const origin = 'https://oa.example.invalid';
  const url = `${origin}/spa/workflow/static4form/index.html?_rdm=123#/main/workflow/req?requestid=82&other=1`;
  assert.equal(isWorkflowPage(url, origin), true);
  assert.equal(isWorkflowPage(url, 'https://different.example.invalid'), false);
  assert.equal(isWorkflowPage(url.replace('requestid=82', 'iscreate=1'), origin), false);
  assert.equal(isWorkflowPage('about:blank', origin), false);
});

test('2B 流程读取延迟分页和归档节点日期，保留业务附件链接', async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.setContent(`<!doctype html><html><head><title>2B订单流程-测试申请人</title></head><body>
    <button role="tab" aria-selected="true" id="form-tab">流程表单</button>
    <button role="tab" aria-selected="false" id="status-tab">流程状态</button>
    <div id="form"><table>
      <tr><td>流程编号</td><td>TEST-2B001</td><td>申请人</td><td><a>测试申请人</a></td></tr>
      <tr><td>申请日期</td><td>2026-10-29</td></tr>
      <tr><td>附件上传</td><td><a class="wea-field-link" title="订单.xlsx">订单.xlsx</a><a title="文档模板">模板</a></td></tr>
    </table>
    <section class="wf-req-sign"><div class="wf-req-sign-list"></div>
      <ul class="ant-pagination"><li title="第一页" id="first">|&lt;</li>
        <li id="first-number">1</li><li id="second-number">2</li>
        <li title="下一页" class="ant-pagination-next" id="next">&gt;</li></ul>
    </section></div>
    <table id="status" hidden><thead><tr><th scope="col">节点</th><th scope="col">操作情况统计</th></tr></thead><tbody>
      <tr><td>15</td><td>财务终审</td><td>操作者总计: 1</td></tr>
      <tr><td></td><td>操作人</td><td>操作状态</td><td>接收时间</td><td>操作时间</td><td>操作耗时</td></tr>
      <tr><td></td><td>财务</td><td>已提交</td><td>2026-11-30 09:00:00</td><td>2026-12-02 09:00:00</td><td></td></tr>
      <tr><td>16</td><td>归档</td><td>操作者总计: 2</td></tr>
      <tr><td></td><td>操作人</td><td>操作状态</td><td>接收时间</td><td>操作时间</td><td>操作耗时</td></tr>
      <tr><td></td><td>测试申请人</td><td>已查看</td><td>2026-12-02 09:00:00</td><td>2027-01-01 09:00:00</td><td></td></tr>
      <tr><td></td><td>其他用户</td><td>未查看</td><td>2026-12-02 09:00:00</td><td></td><td></td></tr>
    </tbody></table>
    <script>
      const $ = selector => document.querySelector(selector);
      function loadLog(number, asynchronous) {
        $('#first-number').className = number === 1 ? 'ant-pagination-item-active' : '';
        $('#second-number').className = number === 2 ? 'ant-pagination-item-active' : '';
        $('#next').classList.toggle('ant-pagination-disabled', number === 2);
        const show = () => {
          const [actor, stamp] = number === 1
            ? ['财务', '2026-12-02 09:00:00 [财务终审 / 批准]']
            : ['测试履约人', '2026-11-23 11:26:39 [计划履约执行人审批节点 / 转办]'];
          $('.wf-req-sign-list').innerHTML = '<div class="wf-req-sign-list-content"><div class="content-left">'
            + '<a>' + actor + '</a></div><div class="content-right"><a>不同名字</a><p class="loglist-item-operatedate">'
            + stamp + '</p></div></div>';
        };
        if (asynchronous) setTimeout(show, 110);
        else show();
      }
      $('#first').onclick = () => loadLog(1, true);
      $('#next').onclick = () => loadLog(2, true);
      loadLog(2, false);
      for (const [selector, isForm] of [['#form-tab', true], ['#status-tab', false]]) {
        $(selector).onclick = () => {
          $('#form-tab').setAttribute('aria-selected', isForm);
          $('#status-tab').setAttribute('aria-selected', !isForm);
          $('#form').hidden = !isForm;
          $('#status').hidden = isForm;
        };
      }
    </script></body></html>`);

  const result = await readWorkflow(page);
  assert.equal(result.type, 'order2b');
  assert.equal(result.number, 'TEST-2B001');
  assert.equal(result.applicant, '测试申请人');
  assert.equal(result.applicationDate, '2026-10-29');
  assert.deepEqual(result.events, [
    { actor: '财务', action: '批准', node: '财务终审', date: '2026-12-02' },
    { actor: '测试履约人', action: '转办', node: '计划履约执行人审批节点', date: '2026-11-23' },
  ]);
  assert.equal(result.archiveDate, '2026-12-02');
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.attachments.map(file => file.name), ['订单.xlsx']);
  assert.equal(await result.attachments[0].locator.isVisible(), true);
  assert.equal(await page.locator('.ant-pagination-item-active').innerText(), '1');
});

test('备货表按表头重排 6 列，保留重复、零数量和备货原因', async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  const header = '<tr><td>序号</td><td>sku</td><td>品名</td><td>识别码</td><td>数量</td><td>要求货好时间</td><td>sku备注</td></tr>';
  await page.setContent(`<!doctype html><html><head><title>备货需求流程-测试申请人</title></head><body>
    <button role="tab" aria-selected="true">流程表单</button>
    <table><tr><td>流程编号</td><td>TEST-BH001</td><td>申请人</td><td>测试申请人</td></tr>
      <tr><td>申请日期</td><td>2026-11-17</td><td>标题自定义字段</td><td>测试备货</td><td>备货类型</td><td>新品/加急备货</td></tr>
      <tr><td>备货原因</td><td>测试原因<br>第二行</td></tr></table>
    <table id="oTable2_head">${header}</table>
    <table id="oTable2">${header}
      <tr><td>1</td><td>TEST/1</td><td>测试品</td><td>00001</td><td>0</td><td>2026-12-02</td><td></td></tr>
      <tr><td>2</td><td>TEST/1</td><td>测试品</td><td>00001</td><td>1.25</td><td></td><td>测试用途</td></tr>
      <tr><td></td><td></td><td></td><td>数量(合计)</td><td>1.25</td><td></td><td></td></tr>
    </table>
    <div class="wf-req-sign-list-content"><div class="content-left"><a>测试履约人</a></div>
      <div class="content-right"><p class="loglist-item-operatedate">2026-11-23 11:26:39 [采购执行人 / 批准]</p></div>
    </div></body></html>`);

  const result = await readWorkflow(page);
  assert.equal(result.type, 'stock');
  assert.equal(result.stockType, '新品/加急备货');
  assert.equal(result.reason, '测试原因\n第二行');
  assert.deepEqual(result.details, [
    ['00001', 'TEST/1', '测试品', '0', '2026-12-02', ''],
    ['00001', 'TEST/1', '测试品', '1.25', '', '测试用途'],
  ]);
  assert.deepEqual(result.events, [{ actor: '测试履约人', action: '批准', node: '采购执行人', date: '2026-11-23' }]);
});
