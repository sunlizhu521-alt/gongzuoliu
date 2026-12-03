import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { openPending, pendingUrl, searchPending } from './pending.mjs';

const origin = 'https://oa-pending.test';
const number = 'TEST-PAY.001';
const workflow = '对公付款申请流程';
let browser;

before(async () => {
  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
});
after(() => browser?.close());

function resultRow(code, id, type = workflow) {
  return `<tr class="ant-table-row"><td>${type}</td><td><a href="javascript:void(0)"
    onclick="javaScript:openSPA4Single('/main/workflow/req?requestid=${id}',${id})">付款申请</a></td><td>${code}</td></tr>`;
}

async function pendingPage(t, fixtures, { wrongUrl = false } = {}) {
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  const content = `<!doctype html><meta charset="utf-8"><title>待办事宜</title>
    <button type="button" id="advanced">高级搜索</button>
    <div id="filters" hidden>
      <button type="button">高级搜索</button><input name="workcode"><button id="search">搜 索</button>
    </div>
    <div class="wea-new-table"><div id="loader"></div>
      <table><thead><tr><th>所属路径</th><th>流程标题</th><th>流程编号</th></tr></thead>
      <tbody>${resultRow(number, '810')}</tbody></table>
      <div class="ant-table-placeholder" hidden>暂无数据</div>
      <div class="ant-pagination-total-text">共1条</div>
    </div>
    <script>
      const $ = selector => document.querySelector(selector);
      const rows = ${JSON.stringify(fixtures)};
      $('#advanced').onclick = () => { $('#filters').hidden = false; };
      $('#search').onclick = () => {
        const searched = $('input').value;
        $('#filters').hidden = true;
        $('#loader').className = 'ant-spin-spinning';
        $('#loader').textContent = '加载中';
        setTimeout(() => {
          const results = searched === ${JSON.stringify(number)} ? rows : [];
          $('tbody').innerHTML = results.join('');
          $('.ant-table-placeholder').hidden = results.length > 0;
          $('.ant-pagination-total-text').textContent = '共' + results.length + '条';
          $('#loader').className = '';
          $('#loader').textContent = '';
        }, 100);
      };
      function openSPA4Single(path) {
        window.open('/spa/workflow/static4form/index.html#' + (${wrongUrl} ? '/main/workflow/req?requestid=999' : path));
      }
    </script>`;
  await context.route(`${origin}/**`, route => {
    const url = new URL(route.request().url());
    return route.fulfill({
      contentType: 'text/html',
      body: url.pathname.endsWith('/static/index.html') ? content : '<title>对公付款申请流程</title>',
    });
  });
  return page;
}

test('待刷新完成后仅选择完整匹配的编号，并核对弹窗请求 ID', async t => {
  const page = await pendingPage(t, [resultRow('TEST-PAYX001', 812), resultRow(number, 813)]);
  const match = await searchPending(page, origin, number);
  assert.equal(match.requestId, '813');
  assert.equal(match.number, number);
  assert.ok(page.url().startsWith(pendingUrl(origin)));
  const form = await openPending(page, origin, match);
  assert.match(form.url(), /requestid=813$/);
});

test('等待明确的空结果，不打开搜索前显示的同号旧行', async t => {
  const page = await pendingPage(t, []);
  assert.equal(await searchPending(page, origin, number), null);
});

test('重复编号以及流程类型不符均要求人工核对', async t => {
  const duplicate = await pendingPage(t, [resultRow(number, 811), resultRow(number, 812)]);
  await assert.rejects(searchPending(duplicate, origin, number), /多个同编号/);
  const different = await pendingPage(t, [resultRow(number, 811, '备货需求流程')]);
  await assert.rejects(searchPending(different, origin, number), /不属于对公付款申请流程/);
});

test('弹窗请求 ID 与搜索结果不同则停止', async t => {
  const page = await pendingPage(t, [resultRow(number, 811)], { wrongUrl: true });
  const match = await searchPending(page, origin, number);
  await assert.rejects(openPending(page, origin, match), /请求 ID 与搜索结果不一致/);
});
