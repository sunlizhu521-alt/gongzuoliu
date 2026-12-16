import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { completeInvoiceScan } from './invoice-picker.mjs';

let browser;
before(async () => { browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined }); });
after(() => browser?.close());

const first = { number: '12345678901234567890', grossCents: 180000, seller: '示例公司', date: '2026-12-09' };
const second = { ...first, number: '22345678901234567890', grossCents: 650 };
const other = { ...first, number: '32345678901234567890' };

async function fixture(t, list, invoiceDetails = [first], options = {}) {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.route('**/*', route => route.abort());
  await page.setContent('<iframe id="myIframe" style="width:920px;height:260px"></iframe><button>确定</button>');
  const frame = page.frames()[1];
  await frame.setContent(`
    <input placeholder="请输入搜索内容"><button>发票录入</button>
    <div class="el-table">
      <div class="el-table__header-wrapper"><table><thead><tr>
        <th>选择</th><th>发票号码</th><th>销方名称</th><th>开票日期</th><th>税额</th><th>价税合计</th><th>发票状态</th><th>报销状态</th>
      </tr></thead></table></div>
      <div class="el-table__body-wrapper"><table><tbody></tbody></table></div>
      <div class="el-table__fixed-body-wrapper"><table><tbody></tbody></table></div>
      <div id="empty" hidden>暂无数据</div>
    </div>
    <div id="summary"></div><button id="choose">确定</button>
    <div role="dialog" hidden>识别完成，成功1张，失败0张<button>确定</button></div>
    <script>
      const all = ${JSON.stringify(list)};
      const selected = new Set(${JSON.stringify(options.preselected || [])});
      const search = document.querySelector('input');
      const dialog = document.querySelector('[role=dialog]');
      window.steps = [];
      function recount() {
        const total = all.filter(r => selected.has(r.number)).reduce((sum, r) => sum + r.grossCents, 0);
        document.querySelector('#summary').textContent = '已选' + selected.size + '条 总金额 ￥' + (total / 100).toFixed(2);
      }
      function show() {
        const rows = all.filter(r => r.number.includes(search.value));
        document.querySelector('#empty').hidden = rows.length > 0;
        for (const body of document.querySelectorAll('tbody')) {
          body.innerHTML = '';
          for (const row of rows) {
            const tr = body.insertRow();
            const cell = tr.insertCell();
            if (body.closest('.el-table__fixed-body-wrapper')) {
              cell.innerHTML = '<label class="el-checkbox"><input type=checkbox aria-hidden=true></label>';
              const box = cell.querySelector('input');
              box.disabled = Boolean(row.disabled);
              box.checked = selected.has(row.number);
              box.onchange = () => {
                if (box.checked) selected.add(row.number); else selected.delete(row.number);
                recount();
              };
            }
            for (const value of [${!!options.hidden} ? '' : row.number, row.seller, row.date, '1.00',
               (row.grossCents / 100).toFixed(2), row.status || '正常', row.used || '未报销']) tr.insertCell().textContent = value;
          }
        }
        recount();
      }
      search.onkeydown = e => {
        if (e.key !== 'Enter') return;
        window.steps.push('search:' + search.value);
        show();
      };
      show();
      window.upload = () => { dialog.hidden = false; };
      dialog.querySelector('button').onclick = () => {
        window.steps.push('recognition'); dialog.hidden = true;
        all.push(${JSON.stringify(second)}); search.value = ''; show();
      };
      document.querySelector('#choose').onclick = () => {
        window.steps.push('picker');
        const doc = parent.document;
        doc.querySelector('iframe').hidden = true;
        const records = all.filter(r => selected.has(r.number));
        records.forEach((r,i) => {
          const detail = doc.createElement('div');
          detail.innerHTML = '<div data-fieldmark="field10270_' + i + '">' + r.number +
            '</div><div data-fieldmark="field10109_' + i + '">' + (r.grossCents / 100).toFixed(2) + '</div>';
          doc.body.append(detail);
        });
      };
    </script>`);
  const uploads = [];
  const run = () => completeInvoiceScan({
    frame, page, invoiceDetails, invoices: invoiceDetails.map((_, i) => i + '.pdf'),
    checkPicker() {}, checkForm() {}, progress() {}, payee: first.seller,
    async upload(files) { uploads.push(files); await frame.evaluate(() => window.upload()); },
  });
  return { run, uploads, steps: () => frame.evaluate(() => window.steps) };
}

for (const hidden of [false, true]) {
  test('reuses a unique full-number result with frozen checkbox and separate headers, hidden=' + hidden, async t => {
    const { run, uploads, steps } = await fixture(t, [other, first], [first], { hidden });
    assert.deepEqual(await run(), new Map([[first.number, first.grossCents]]));
    assert.deepEqual(uploads, []);
    assert.deepEqual(await steps(), ['search:' + first.number, 'picker']);
  });
}

for (const hidden of [false, true]) test('uploads only the absent ticket and verifies both, hidden=' + hidden, async t => {
  const { run, uploads, steps } = await fixture(t, [other, first], [first, second], { hidden });
  assert.deepEqual(await run(), new Map([[first.number, first.grossCents], [second.number, second.grossCents]]));
  assert.deepEqual(uploads, [['1.pdf']]);
  assert.deepEqual((await steps()).filter(s => !s.startsWith('search:')), ['recognition', 'picker']);
});

for (const [name, list, error] of [
  ['duplicate', [first, first], /重复票号/],
  ['invalid amount', [{ ...first, grossCents: 0 }], /金额不符/],
  ['different date', [{ ...first, date: '2026-11-09' }], /开票日期/],
  ['different seller', [{ ...first, seller: '另一家公司' }], /销方名称/],
  ['reimbursed', [{ ...first, used: '已报销' }], /状态异常/],
  ['void', [{ ...first, status: '作废' }], /状态异常/],
  ['disabled', [{ ...first, disabled: true }], /不可选/],
]) {
  test('blocks ' + name + ' rather than importing or confirming', async t => {
    const { run, uploads, steps } = await fixture(t, list);
    await assert.rejects(run(), error);
    assert.deepEqual(uploads, []);
    assert.deepEqual(await steps(), ['search:' + first.number]);
  });
}

test('will not hide a previously selected invoice with the full-number search', async t => {
  const { run, uploads, steps } = await fixture(t, [other, first], [first], { preselected: [other.number] });
  await assert.rejects(run(), /已有发票被选中/);
  assert.deepEqual(uploads, []);
  assert.deepEqual(await steps(), []);
});

test('duplicate local invoice numbers fail before any query or upload', async t => {
  const { run, uploads, steps } = await fixture(t, [], [first, first]);
  await assert.rejects(run(), /号码重复/);
  assert.deepEqual(uploads, []);
  assert.deepEqual(await steps(), []);
});

test('missing local amount cannot match an existing invoice', async t => {
  const { run, uploads, steps } = await fixture(t, [first], [{ ...first, grossCents: null }]);
  await assert.rejects(run(), /金额不符/);
  assert.deepEqual(uploads, []);
  assert.deepEqual(await steps(), ['search:' + first.number]);
});
