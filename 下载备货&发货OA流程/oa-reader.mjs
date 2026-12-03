const TIMEOUT = 8000;
const FLOW_TYPES = {
  备货需求流程: 'stock',
  跨境发货流程: 'shipment',
  '2B订单流程': 'order2b',
};
const LOG_SELECTOR = '.wf-req-sign-list-content';
const EVENT_PATTERN = /^(\d{4}-\d{2}-\d{2})\s+\d{2}:\d{2}:\d{2}\s*\[\s*(.*?)\s*\/\s*([^/]+?)\s*\]$/u;

export function isWorkflowPage(candidate, origin) {
  try {
    const url = new URL(candidate);
    const [route, query] = url.hash.slice(1).split('?');
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
      url.origin === new URL(origin).origin && url.pathname === '/spa/workflow/static4form/index.html' &&
      route === '/main/workflow/req' && /^\d+$/.test(new URLSearchParams(query).get('requestid') ?? '');
  } catch {
    return false;
  }
}

function fieldCell(page, label) {
  const exactLabel = new RegExp(`^\\s*${label}\\s*$`, 'u');
  return page.locator('td').filter({ hasText: exactLabel })
    .locator('xpath=following-sibling::td[1]').filter({ visible: true });
}

async function formData(page, type) {
  return page.evaluate((stock) => {
    const read = element => element?.innerText?.trim() ?? '';
    const field = label => {
      const cell = [...document.querySelectorAll('td')].find(item => item.getClientRects().length && read(item) === label);
      return read(cell?.nextElementSibling);
    };
    const data = { number: field('流程编号'), applicant: field('申请人'), applicationDate: field('申请日期') };
    if (!stock) return data;

    const columns = ['识别码', 'sku', '品名', '数量', '要求货好时间', 'sku备注'];
    const table = document.querySelector('table#oTable2');
    const rows = [...(table?.rows ?? [])];
    const headerIndex = rows.findIndex(row => columns.every(label => [...row.cells].some(cell => read(cell) === label)));
    if (headerIndex < 0) throw new Error('备货明细缺少所需表头。');
    const header = [...rows[headerIndex].cells].map(read);
    const indexes = columns.map(label => header.indexOf(label));
    const ordinal = header.indexOf('序号');
    if (ordinal < 0) throw new Error('备货明细缺少序号列。');
    const details = rows.slice(headerIndex + 1).filter(row => /^\d+$/.test(read(row.cells[ordinal])))
      .map(row => indexes.map(index => read(row.cells[index])));
    return { ...data, title: field('标题自定义字段'), stockType: field('备货类型'), reason: field('备货原因'), details };
  }, type === 'stock');
}

async function logPage(page) {
  return page.locator(LOG_SELECTOR).evaluateAll(entries => entries.map(entry => ({
    actor: entry.querySelector('.content-left a')?.innerText?.trim() ?? '',
    stamp: entry.querySelector('.loglist-item-operatedate')?.innerText?.trim() ?? '',
  })));
}

async function turnLogPage(page, button, previous) {
  await button.click({ timeout: TIMEOUT });
  await page.waitForFunction(({ selector, previousKey }) => {
    const rows = [...document.querySelectorAll(selector)].map(entry => ({
      actor: entry.querySelector('.content-left a')?.innerText?.trim() ?? '',
      stamp: entry.querySelector('.loglist-item-operatedate')?.innerText?.trim() ?? '',
    }));
    return rows.some(row => row.stamp) && JSON.stringify(rows) !== previousKey;
  }, {
    selector: LOG_SELECTOR,
    previousKey: JSON.stringify(previous),
  }, { timeout: TIMEOUT });
}

async function firstLogPage(page, pagination, rows) {
  const active = pagination.locator('.ant-pagination-item-active');
  if (await active.count() && (await active.innerText()).trim() !== '1') {
    await turnLogPage(page, pagination.locator('[title="第一页"]').first(), rows);
    return logPage(page);
  }
  return rows;
}

async function readEvents(page, warnings) {
  const pagination = page.locator('.wf-req-sign .ant-pagination');
  const next = pagination.locator('.ant-pagination-next:not(.ant-pagination-disabled):not([aria-disabled="true"])');
  const events = [];
  try {
    await page.locator(`${LOG_SELECTOR} .loglist-item-operatedate`).first().waitFor({ timeout: TIMEOUT });
    let rows = await firstLogPage(page, pagination, await logPage(page));
    while (true) {
      for (const { actor, stamp } of rows) {
        const match = EVENT_PATTERN.exec(stamp);
        if (match) {
          const [, date, node, action] = match;
          events.push({ actor, node: node.trim(), action: action.trim(), date });
        }
      }
      if (!await next.count()) break;
      await turnLogPage(page, next, rows);
      rows = await logPage(page);
    }
  } catch {
    warnings.push('流转意见部分页面未读取，请核对后重试。');
  } finally {
    try {
      await firstLogPage(page, pagination, await logPage(page));
    } catch {
      warnings.push('流转意见未返回第一页。');
    }
  }
  return events;
}

async function readArchiveDate(page, formTab, warnings) {
  const statusTab = page.getByRole('tab', { name: '流程状态', exact: true });
  try {
    await statusTab.click({ timeout: TIMEOUT });
    await page.getByRole('columnheader', { name: '操作情况统计', exact: true }).waitFor({ timeout: TIMEOUT });
    const result = await page.evaluate(() => {
      const read = element => element?.innerText?.trim() ?? '';
      const rows = [...document.querySelectorAll('tr')].filter(row => row.getClientRects().length);
      const archiveIndex = rows.findIndex(row => [...row.cells].some(cell => read(cell) === '归档'));
      if (archiveIndex < 0) return { dates: [] };
      const [summary, header, ...records] = rows.slice(archiveIndex);
      const columns = [...(header?.cells ?? [])].map(read);
      const receivedAt = columns.indexOf('接收时间');
      if (receivedAt < 0) {
        return { dates: [], missing: !/操作者总计\s*[:：]\s*0\b/u.test(read(summary)) };
      }

      const dates = new Set();
      for (const row of records) {
        const cells = [...row.cells].map(read);
        if (cells.length !== columns.length || cells.includes('操作状态') || cells.some(cell => cell.startsWith('操作者总计'))) break;
        const date = /^\d{4}-\d{2}-\d{2}(?=\s|$)/u.exec(cells[receivedAt]);
        if (date) dates.add(date[0]);
      }
      return { dates: [...dates], missing: !dates.size && !/操作者总计\s*[:：]\s*0\b/u.test(read(summary)) };
    });
    if (result.missing) warnings.push('归档节点未显示接收时间，请在 OA 核对。');
    if (result.dates.length > 1) warnings.push('归档节点显示多个接收日期，请在 OA 核对。');
    return result.dates.length === 1 ? result.dates[0] : null;
  } catch {
    warnings.push('未能核对归档节点，请在 OA 核对。');
    return null;
  } finally {
    await formTab.click({ timeout: TIMEOUT });
    await fieldCell(page, '流程编号').first().waitFor({ timeout: TIMEOUT });
  }
}

export async function readWorkflow(page) {
  const formTab = page.getByRole('tab', { name: '流程表单', exact: true });
  await formTab.waitFor({ timeout: TIMEOUT });
  if (await formTab.getAttribute('aria-selected') !== 'true') await formTab.click({ timeout: TIMEOUT });
  const pageTitle = (await page.title()).trim();
  const flowNames = Object.keys(FLOW_TYPES);
  let kind = flowNames.find(label => pageTitle.startsWith(label));
  if (!kind) {
    const headerText = await page.locator('[id^="weareqtop_"]').first().innerText({ timeout: 1200 }).catch(() => '');
    kind = flowNames.find(label => headerText.includes(label));
  }
  if (!kind) return null;

  await fieldCell(page, '流程编号').first().waitFor({ timeout: TIMEOUT });
  const type = FLOW_TYPES[kind];
  const fields = await formData(page, type);
  const warnings = [];
  const events = await readEvents(page, warnings);
  const archiveDate = type === 'stock' ? null : await readArchiveDate(page, formTab, warnings);
  const attachments = [];
  if (type !== 'stock') {
    const links = fieldCell(page, type === 'order2b' ? '附件上传' : '附件')
      .locator('a.wea-field-link[title]').filter({ visible: true });
    for (const locator of await links.all()) {
      const name = (await locator.getAttribute('title')).trim();
      if (name) attachments.push({ name, locator });
    }
  }
  return { type, ...fields, events, archiveDate, attachments, warnings };
}
