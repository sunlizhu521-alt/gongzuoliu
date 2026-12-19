import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { completeInvoiceScan, resolveInvoiceLabel, validateExistingInvoices } from './invoice-picker.mjs';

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
        if (${!!options.clearOnSearch}) selected.clear();
        const table = document.querySelector('.el-table');
        if (search.value && !all.some(row => row.number === search.value)) {
          table.setAttribute('aria-busy', 'true');
          setTimeout(() => { show(); table.removeAttribute('aria-busy'); }, 300);
        } else show();
      };
      show();
      window.upload = () => { dialog.hidden = false; };
      dialog.querySelector('button').onclick = () => {
        window.steps.push('recognition'); dialog.hidden = true;
        all.push(${JSON.stringify(second)}); search.value = '';
        for (const number of ${JSON.stringify(options.autoSelected || [])}) selected.add(number);
        show();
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
    existingInvoicesOnly: options.existingInvoicesOnly,
    checkPicker() {}, checkForm() {}, progress() {}, payee: first.seller,
    async upload(files) { uploads.push(files); await frame.evaluate(() => window.upload()); },
  });
  return { run, uploads, frame, steps: () => frame.evaluate(() => window.steps) };
}

// The live OA result is a card. The success counters and invoice list arrive separately.
async function cardFixture(t, { amount = '6.50', delayed = false, badCount = false, failure = false,
  list = [other], hidden = false, autoSelected = [], clearOnSearch = false } = {}) {
  const f = await fixture(t, list, [second], { hidden, autoSelected, clearOnSearch });
  await f.frame.evaluate(({ bill, amount, delayed, badCount, failure }) => {
    const dialog = document.querySelector('[role=dialog]');
    const ok = dialog.querySelector('button');
    dialog.innerHTML = '<p></p><div></div><button>编辑</button>';
    dialog.append(ok);
    dialog.insertAdjacentHTML('beforeend', '<button>取消</button>');
    const update = (added, verified) => {
      dialog.querySelector('p').innerText = '成功录入 ' + added + ' 张发票，失败 ' + Number(failure) +
        ' 张，查验成功 ' + verified + ' 张，异常 0 张';
      dialog.querySelector('div').innerText = added ? '发票类型：电子发票（增值税专用发票）\n发票代码：-\n发票号码：' +
        bill.number + '\n发票金额：' + amount + '\n识别成功' : '';
    };
    const accept = ok.onclick;
    ok.onclick = () => {
      if (!dialog.innerText.includes('查验成功 1 张')) window.steps.push('premature');
      if (!delayed) return accept();
      setTimeout(() => {
        accept();
        const summary = document.querySelector('#summary');
        for (const box of document.querySelectorAll('.el-table__fixed-body-wrapper input')) {
          const change = box.onchange;
          box.onchange = () => {
            change();
            summary.textContent = '已选1条 总金额 ￥0.00';
            setTimeout(change, 450);
          };
        }
      }, 900);
    };
    window.upload = () => {
      dialog.hidden = false;
      if (!delayed) return update(badCount ? 2 : 1, 1);
      update(0, 0);
      setTimeout(() => update(1, 0), 450);
      setTimeout(() => update(1, 1), 950);
    };
  }, { bill: second, amount, delayed, badCount, failure });
  return f;
}

test('先显示录入0张，再完成查验和金额更新，两个确定各点一次，原票只上传一次', async t => {
  const f = await cardFixture(t, { delayed: true });
  assert.deepEqual(await f.run(), new Map([[second.number, second.grossCents]]));
  assert.deepEqual(f.uploads, [['0.pdf']]);
  assert.deepEqual((await f.steps()).filter(s => !s.startsWith('search:')), ['recognition', 'picker']);
});

for (const list of [[], [other]]) test('识别后自动勾选新票且列表不显示票号，原有行数 ' + list.length, async t => {
  const f = await cardFixture(t, { list, hidden: true, autoSelected: [second.number] });
  assert.deepEqual(await f.run(), new Map([[second.number, second.grossCents]]));
  assert.deepEqual(f.uploads, [['0.pdf']]);
  assert.deepEqual((await f.steps()).filter(s => !s.startsWith('search:')), ['recognition', 'picker']);
});

for (const autoSelected of [[other.number], [other.number, second.number]]) {
  test('自动勾选含同金额其他票时不确认，已选 ' + autoSelected.length + ' 张', async t => {
    const f = await cardFixture(t, { list: [{ ...other, grossCents: second.grossCents }], hidden: true, autoSelected });
    await assert.rejects(f.run(), /选中|勾选|核对/);
    assert.deepEqual((await f.steps()).filter(s => !s.startsWith('search:')), ['recognition']);
    assert.deepEqual(f.uploads, [['0.pdf']]);
  });
}

for (const [label, options, expected] of [
  ['金额冲突', { amount: '7.50' }, /金额与本地发票不一致/],
  ['数量超出', { badCount: true }, /数量/],
  ['失败张数非零', { failure: true }, /识别失败/],
]) test('卡片' + label + '时不点确定', async t => {
  const f = await cardFixture(t, options);
  await assert.rejects(f.run(), expected);
  assert.deepEqual((await f.steps()).filter(s => !s.startsWith('search:')), []);
  assert.deepEqual(f.uploads, [['0.pdf']]);
});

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
  ['unavailable row, not a tab', [{ ...first, used: '不可报销' }], /状态异常/],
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

test('重跑复用已有发票，票号隐藏且只有一张时验证搜索生效后自动选中', async t => {
  const f = await fixture(t, [first], [first], { hidden: true });
  assert.deepEqual(await f.run(), new Map([[first.number, first.grossCents]]));
  assert.deepEqual(f.uploads, []);
  assert.deepEqual((await f.steps()).filter(s => !s.startsWith('search:')), ['picker']);
});

for (const list of [[], [{ ...other, date: '2026-08-04', grossCents: 20000 }]]) {
  test('缺票录入后搜索清空自动勾选，重新选中并确定引用，原有行数 ' + list.length, async t => {
    const f = await cardFixture(t, { list, hidden: true, autoSelected: [second.number], clearOnSearch: true });
    assert.deepEqual(await f.run(), new Map([[second.number, second.grossCents]]));
    assert.deepEqual(f.uploads, [['0.pdf']]);
    assert.deepEqual((await f.steps()).filter(s => !s.startsWith('search:')), ['recognition', 'picker']);
  });
}

test('同一家供应商有其他金额的旧票，查无本单时只录入并引用新票', async t => {
  const f = await cardFixture(t, { list: [{ ...other, date: '2026-08-04', grossCents: 20000 }], hidden: true });
  assert.deepEqual(await f.run(), new Map([[second.number, second.grossCents]]));
  assert.deepEqual(f.uploads, [['0.pdf']]);
  assert.deepEqual(await f.steps(), ['search:' + second.number, 'search:', 'recognition', 'search:' + second.number, 'picker']);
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

test('无关行的不可报销状态不阻止查找本单正常票', async t => {
  const f = await fixture(t, [{ ...other, used: '不可报销' }, first]);
  assert.deepEqual(await f.run(), new Map([[first.number, first.grossCents]]));
  assert.deepEqual(f.uploads, []);
});

test('只引用时预检所有票号和金额，保留精确的零和负数', () => {
  for (const bad of [[], [null], [{ ...first, number: '1' }], [{ ...first, grossCents: null }],
    [{ ...first, grossCents: 0.1 }], [{ ...first, grossCents: Number.MAX_SAFE_INTEGER + 1 }]]) {
    assert.throws(() => validateExistingInvoices(['票.pdf'], bad), /完整 20 位票号/);
  }
  assert.throws(() => validateExistingInvoices(['票.pdf', '重复.pdf'], [first, first]), /重复/);
  validateExistingInvoices(['零.pdf', '负.pdf'], [{ ...first, grossCents: 0 }, { ...second, grossCents: -1 }]);
});

test('OA 票号仅在截短前后缀与完整提示一致时采用提示', () => {
  const n = first.number;
  for (const visible of ['', n, n.slice(0, 6) + '…', '...' + n.slice(-5), '123…890']) {
    assert.equal(resolveInvoiceLabel(visible, n), n);
  }
  for (const text of ['999…', '123…999', other.number, '1234']) {
    assert.throws(() => resolveInvoiceLabel(text, n), /不一致/);
  }
});

test('普通浮层与背景票夹同时显示时只点识别结果的确定，然后引用', async t => {
  const f = await cardFixture(t);
  await f.frame.evaluate(() => {
    const box = document.querySelector('[role=dialog]');
    box.removeAttribute('role');
    box.style.cssText = 'position:fixed;inset:0;background:white;z-index:40';
  });
  assert.deepEqual(await f.run(), new Map([[second.number, second.grossCents]]));
  assert.deepEqual((await f.steps()).filter(s => !s.startsWith('search:')), ['recognition', 'picker']);
  assert.equal(f.uploads.length, 1);
});

test('两个识别结果重叠时不确认', async t => {
  const f = await cardFixture(t);
  await f.frame.evaluate(() => {
    const original = window.upload;
    window.upload = () => { original(); dialog.after(dialog.cloneNode(true)); };
  });
  await assert.rejects(f.run(), /多个识别结果/);
  assert.deepEqual((await f.steps()).filter(s => !s.startsWith('search:')), []);
});

test('发票录入比搜索框先显示，等到列表加载后复用原票', async t => {
  const f = await fixture(t, [first]);
  await f.frame.evaluate(() => {
    const controls = document.querySelectorAll('input[placeholder],.el-table,#summary');
    controls.forEach(el => el.hidden = true);
    setTimeout(() => controls.forEach(el => el.hidden = false), 1250);
  });
  assert.deepEqual(await f.run(), new Map([[first.number, first.grossCents]]));
  assert.deepEqual(f.uploads, []);
});

for (const delay of [0, 1600]) test('没有加载标记的空结果不能触发录入，迟到毫秒 ' + delay, async t => {
  const f = await fixture(t, [other]);
  await f.frame.evaluate(delay => {
    search.onkeydown = e => {
      if (e.key !== 'Enter') return;
      show();
      if (delay) setTimeout(() => {
        all.push({ ...all[0], number: search.value, used: '已使用' });
        show();
      }, delay);
    };
  }, delay);
  await assert.rejects(f.run(), delay ? /状态异常/ : /未能确认/);
  assert.deepEqual(f.uploads, []);
  assert.deepEqual(await f.steps(), []);
});

for (const state of ['已使用', '无票', '未显示票号']) {
  test('录入前查不可报销标签：' + state, async t => {
    const f = await cardFixture(t);
    await f.frame.evaluate(({ bill, state }) => {
      const tabs = document.createElement('div');
      tabs.innerHTML = '<button role="tab" aria-selected="true">可报销</button>' +
        '<button role="tab" aria-selected="false">不可报销</button>';
      document.body.prepend(tabs);
      const initial = all.slice();
      const denied = state === '无票' ? [] : [{ ...bill, used: '已使用', disabled: true }];
      const filter = search.onkeydown;
      [...tabs.children].forEach((tab, i) => tab.onclick = () => {
        window.steps.push(tab.textContent);
        [...tabs.children].forEach(btn => btn.setAttribute('aria-selected', String(tab === btn)));
        all.splice(0, all.length, ...(i ? denied : initial));
        search.value = '';
        show();
        search.onkeydown = e => {
          filter(e);
          if (i && state === '未显示票号') {
            document.querySelectorAll('tbody tr td:nth-child(2)').forEach(td => td.textContent = '');
          }
        };
      });
    }, { bill: second, state });
    if (state === '无票') {
      assert.deepEqual(await f.run(), new Map([[second.number, second.grossCents]]));
      assert.equal(f.uploads.length, 1);
      assert.deepEqual((await f.steps()).filter(s => !s.startsWith('search:')),
        ['不可报销', '可报销', 'recognition', 'picker']);
    } else {
      await assert.rejects(f.run(), /不可报销/);
      assert.deepEqual(f.uploads, []);
      assert.deepEqual((await f.steps()).filter(s => !s.startsWith('search:')), ['不可报销']);
    }
  });
}
