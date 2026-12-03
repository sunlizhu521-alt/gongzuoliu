import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';
import { paymentOpinion } from './approval.mjs';
import { reviewBatch } from './review.mjs';

const origin = 'https://oa-queue.example.invalid';
const workflow = '对公付款申请流程';
const payments = [1, 2, 3].map(id => ({
  id: String(id), row: id + 1, number: `DGFK-MOCK-00${id}`, supplier: '示例供应商', amount: '12.30',
}));

function row(payment) {
  const { id, number } = payment;
  return `<tr class="ant-table-row"><td>${workflow}</td><td><a href="javascript:void(0)"
    onclick="openSPA4Single('/main/workflow/req?requestid=${id}',${id})">示例付款</a></td><td>${number}</td></tr>`;
}

function pendingPage(active) {
  return `<!doctype html><title>待办事宜</title><button id="advanced">高级搜索</button>
    <div id="filters" hidden><input name="workcode"><button id="search">搜 索</button></div>
    <div class="wea-new-table"><div id="spinner"></div>
      <table><thead><tr><th>所属路径</th><th>流程标题</th><th>流程编号</th></tr></thead>
      <tbody>${active.map(row).join('')}</tbody></table>
      <div class="ant-table-placeholder" ${active.length ? 'hidden' : ''}>暂无数据</div>
      <div class="ant-pagination-total-text">共${active.length}条</div>
    </div><script>
      const $ = selector => document.querySelector(selector);
      $('#advanced').onclick = () => { $('#filters').hidden = false; };
      $('#search').onclick = async () => {
        $('#filters').hidden = true;
        $('#spinner').className = 'ant-spin-spinning';
        $('#spinner').textContent = '正在加载';
        const response = await fetch('/fixture/search?number=' + encodeURIComponent($('input').value));
        const { markup, count } = await response.json();
        $('tbody').innerHTML = markup;
        $('.ant-table-placeholder').hidden = count > 0;
        $('.ant-pagination-total-text').textContent = '共' + count + '条';
        $('#spinner').textContent = '';
        $('#spinner').className = '';
      };
      function openSPA4Single(path, id) {
        window.open('/spa/workflow/static4form/index.html?fixture=' + id + '#' + path);
      }
    </script>`;
}

function formPage({ id, number, supplier, amount }) {
  const files = id === '2' ? ['发票', '合同'] : ['发票', '入库单', '合同'];
  const field = (label, mark, value) => `<tr><td>${label}</td><td><span data-fieldmark="${mark}">${value}</span></td></tr>`;
  const attachments = files.map(name => `<a class="wea-field-link" href="#" title="${name}.pdf">${name}.pdf</a>`).join('');
  return `<!doctype html><title>${workflow}-示例</title><button title="批准">批 准</button>
    <button role="tab" aria-selected="true">流程表单</button>
    <section class="wf-req-form-content"><table>
      ${field('流程编号', 'field6714', number)}${field('收款单位', 'field6744', supplier)}
      ${field('付款金额', 'field6739', amount)}${field('币种', 'field6736', '人民币')}
      ${field('附件', 'field6748', attachments)}
    </table></section>
    <div class="wf-req-sign-input"><span>签字意见</span></div>
    <div id="cke_wea_rich_text_remark" hidden>
      <iframe class="cke_wysiwyg_frame" srcdoc='<body contenteditable="true"><p><br></p></body>'></iframe>
    </div><script>
      document.querySelector('.wf-req-sign-input').onclick = () => { document.querySelector('#cke_wea_rich_text_remark').hidden = false; };
      document.querySelector('[title="批准"]').onclick = () => {
        const opinion = document.querySelector('iframe').contentDocument.body.innerText.trim();
        const request = new XMLHttpRequest();
        request.open('POST', '/fixture/approve?id=${id}', false);
        request.send(opinion);
      };
    </script>`;
}

test('缺附件时停在当前付款单，确认人工处理后才查下一笔', { timeout: 20000 }, async t => {
  const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const list = await context.newPage();
  const active = new Map(payments.map(payment => [payment.id, payment]));
  const log = [];
  const opinions = [];
  const [first, second, third] = payments;
  await context.route(`${origin}/**`, route => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    if (pathname === '/fixture/search') {
      const number = searchParams.get('number');
      const matches = [...active.values()].filter(payment => payment.number === number);
      log.push(number);
      return route.fulfill({ json: { markup: matches.map(row).join(''), count: matches.length } });
    }
    if (pathname === '/fixture/approve' && request.method() === 'POST') {
      const id = searchParams.get('id');
      log.push(`approved ${id}`);
      opinions.push(request.postData());
      active.delete(id);
      return route.fulfill({ status: 204 });
    }
    const markup = searchParams.has('fixture') ? formPage(active.get(searchParams.get('fixture'))) : pendingPage([...active.values()]);
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: markup });
  });
  let paused;
  const totals = await reviewBatch(list, origin, payments, '--approve', { question: async () => {
    const current = context.pages().find(page => page.url().endsWith(`requestid=${second.id}`));
    paused = await current?.frameLocator('.cke_wysiwyg_frame').locator('body').innerText();
    log.push('manual confirmation');
    active.delete(second.id);
    return '已处理';
  } });

  assert.deepEqual(totals, { approved: 2, manual: 1, skipped: 0, ready: 0, issues: 0 });
  assert.equal(paused?.trim(), paymentOpinion());
  assert.deepEqual(opinions, [paymentOpinion(), paymentOpinion()]);
  assert.deepEqual(log, [first.number, 'approved 1', first.number, second.number, 'manual confirmation', second.number, third.number, 'approved 3', third.number]);
});
