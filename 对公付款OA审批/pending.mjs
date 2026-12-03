import { isWorkflowPage } from '../下载备货&发货OA流程/oa-reader.mjs';

const TIMEOUT = 12000;
const PATH = '/spa/workflow/static/index.html';
const ROUTE = '/main/workflow/queryFlowResult';
const FILTER = 'fromwhere=jsonFilter&eid=3&tabid=1&synergyRequestid=-1&formData=&synergyWorkflowid=1&tabTitle=5b6F5Yqe5LqL5a6c';
const NUMBER_INPUT = 'input[name="workcode"]';
const ROW = 'tr.ant-table-row';
const WORKFLOW = '对公付款申请流程';
const OPEN_REQUEST = /^\s*(?:javascript:\s*)?openSPA4Single\(\s*(['"])\/main\/workflow\/req\?requestid=([1-9]\d*)\1\s*,\s*\2\s*\)\s*;?\s*$/iu;

export function pendingUrl(origin) {
  return new URL(`${PATH}#${ROUTE}?${FILTER}`, origin).href;
}

function assertPendingPage(page, origin) {
  const current = new URL(page.url());
  const [route, query] = current.hash.slice(1).split('?');
  const params = new URLSearchParams(query);
  if (current.origin !== new URL(origin).origin || current.pathname !== PATH ||
      route !== ROUTE || params.get('eid') !== '3' || params.get('tabid') !== '1') {
    throw new Error('请登录公司 OA，并确认有权访问「待办事宜」。');
  }
}

function exactText(value) {
  return new RegExp(`^\\s*${value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}\\s*$`, 'u');
}

// Serialized into the page so the spinner and table are checked in the same browser frame.
function resultTable({ input, row, phase }) {
  const visible = element => Boolean(element?.getClientRects().length);
  const table = [...document.querySelectorAll('.wea-new-table')].filter(element =>
    visible(element) && [...element.querySelectorAll('th')].some(cell => visible(cell) && cell.innerText.trim() === '流程编号'));
  if (table.length !== 1) return false;

  const root = table[0];
  const busy = () => [...root.querySelectorAll('.ant-spin-spinning')].some(visible);
  const columns = [...root.querySelectorAll('th')].filter(visible);
  const required = ['流程编号', '所属路径', '流程标题'];
  const fields = required.map(label => columns.filter(cell => cell.innerText.trim() === label));
  if (fields.some(cells => cells.length !== 1)) return false;
  const [numberIndex, workflowIndex, titleIndex] = fields.map(([cell]) => cell.cellIndex);
  const rows = [...root.querySelectorAll(row)].filter(visible);
  const totalText = [...root.querySelectorAll('.ant-pagination-total-text')].filter(visible);
  const totalMatch = totalText.length === 1 && /^共\s*(\d+)\s*条$/u.exec(totalText[0].innerText.trim());
  if (!totalMatch) return false;

  const total = Number(totalMatch[1]);
  const empty = [...root.querySelectorAll('.ant-table-placeholder')].some(element =>
    visible(element) && element.innerText.trim() === '暂无数据');
  const records = rows.map(entry => ({
    number: entry.cells[numberIndex]?.innerText.trim(),
    workflow: entry.cells[workflowIndex]?.innerText.trim(),
  }));
  const signature = JSON.stringify([total, records]);
  const stable = !busy() && (total === 0 ? empty && !rows.length : rows.length > 0 && !empty);
  if (phase === 'initial') return stable;
  if (phase === 'arm') {
    const state = { signature, loading: false };
    const observer = new MutationObserver(records => {
      state.loading ||= busy() || records.some(record =>
        record.oldValue?.split(' ').includes('ant-spin-spinning') ||
        [...record.addedNodes].some(node => node.nodeType === Node.ELEMENT_NODE &&
          (node.matches('.ant-spin-spinning') || node.querySelector('.ant-spin-spinning'))));
    });
    observer.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'], attributeOldValue: true });
    window.__paymentPendingResult = { state, observer };
    return true;
  }
  const state = window.__paymentPendingResult?.state;
  if (!stable || !state || (!state.loading && state.signature === signature) ||
      [...document.querySelectorAll(input)].some(visible)) return false;
  return { total, records, numberIndex, titleIndex, workflowIndex };
}

export async function searchPending(page, origin, number) {
  if (typeof number !== 'string' || !number.trim()) throw new Error('缺少要搜索的 OA 流程编号。');
  const destination = pendingUrl(origin);
  const options = { waitUntil: 'domcontentloaded', timeout: TIMEOUT };
  if (page.url().split('&_key=')[0] === destination) await page.reload(options);
  else await page.goto(destination, options);

  const advanced = page.getByRole('button', { name: '高级搜索', exact: true }).filter({ visible: true });
  await advanced.first().waitFor({ timeout: TIMEOUT }).catch(() => {
    throw new Error('未看到待办事宜高级搜索，请检查 OA 登录状态。');
  });
  assertPendingPage(page, origin);
  const probe = { input: NUMBER_INPUT, row: ROW };
  await page.waitForFunction(resultTable, { ...probe, phase: 'initial' }, { timeout: TIMEOUT }).catch(() => {
    throw new Error('待办事宜列表未加载完成，请在 OA 检查。');
  });
  if (await advanced.count() !== 1) throw new Error('无法定位唯一的高级搜索入口。');
  await advanced.click({ timeout: TIMEOUT });
  const field = page.locator(NUMBER_INPUT).filter({ visible: true });
  const button = page.getByRole('button', { name: /^搜\s*索$/u }).filter({ visible: true });
  await field.fill(number, { timeout: TIMEOUT });
  if (await field.inputValue({ timeout: TIMEOUT }) !== number) throw new Error('OA 搜索框未接受完整流程编号。');
  if (!await page.evaluate(resultTable, { ...probe, phase: 'arm' })) throw new Error('待办事宜列表发生变化。');

  let results;
  try {
    await button.click({ timeout: TIMEOUT });
    const handle = await page.waitForFunction(resultTable, { ...probe, phase: 'result' }, { timeout: TIMEOUT });
    results = await handle.jsonValue();
    await handle.dispose();
  } catch {
    throw new Error('无法确认 OA 流程编号搜索结果已刷新，请在 OA 检查。');
  } finally {
    await page.evaluate(() => {
      window.__paymentPendingResult?.observer.disconnect();
      delete window.__paymentPendingResult;
    }).catch(() => {});
  }
  assertPendingPage(page, origin);
  if (await page.locator('.ant-message-error, .ant-notification-notice-error').filter({ visible: true }).count()) {
    throw new Error('OA 显示搜索错误，请在 OA 检查。');
  }
  if (results.total !== results.records.length || results.records.some(record => !record.number || !record.workflow)) {
    throw new Error('待办搜索结果未完整显示，请在 OA 核对。');
  }
  const matches = results.records.filter(record => record.number === number);
  if (!matches.length) return null;
  if (matches.length !== 1) throw new Error('待办列表中有多个同编号流程，请人工核对。');
  if (matches[0].workflow !== WORKFLOW) throw new Error('匹配的待办不属于对公付款申请流程。');

  const row = page.locator(ROW).filter({ visible: true, has: page.locator(`td:nth-child(${results.numberIndex + 1})`)
    .filter({ hasText: exactText(number) }) }).filter({ has: page.locator(`td:nth-child(${results.workflowIndex + 1})`)
    .filter({ hasText: exactText(WORKFLOW) }) });
  const link = row.locator(`td:nth-child(${results.titleIndex + 1}) a`).filter({ visible: true });
  if (await link.count() !== 1) throw new Error('无法定位唯一的付款申请表单入口。');
  const requestId = OPEN_REQUEST.exec(await link.getAttribute('onclick') ?? '')?.[2];
  if (!requestId) throw new Error('付款申请表单入口缺少可核对的请求 ID。');
  return { number, requestId, link };
}

export async function openPending(page, origin, match) {
  assertPendingPage(page, origin);
  if (await match.link.count() !== 1 ||
      OPEN_REQUEST.exec(await match.link.getAttribute('onclick') ?? '')?.[2] !== match.requestId) {
    throw new Error('待办申请表单入口发生变化，请重新搜索。');
  }
  const [form] = await Promise.all([
    page.waitForEvent('popup', { timeout: TIMEOUT }),
    match.link.click({ timeout: TIMEOUT }),
  ]).catch(() => { throw new Error('未能打开待办付款申请表单。'); });
  try {
    await form.waitForURL(url => isWorkflowPage(url.href, origin), { timeout: TIMEOUT }).catch(() => {
      throw new Error('待办弹窗没有进入当前 OA 的已发起流程。');
    });
    const params = new URLSearchParams(new URL(form.url()).hash.split('?')[1]);
    if (params.has('iscreate') || params.getAll('requestid').length !== 1 || params.get('requestid') !== match.requestId) {
      throw new Error('待办弹窗的请求 ID 与搜索结果不一致。');
    }
  } catch (error) {
    await form.close().catch(() => {});
    throw error;
  }
  return form;
}
