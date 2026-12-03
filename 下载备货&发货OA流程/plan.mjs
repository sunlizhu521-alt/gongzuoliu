const filenameReplacements = {
  '/': '／', '\\': '＼', ':': '：', '"': '＂', '*': '＊', '?': '？', '<': '＜', '>': '＞', '|': '｜',
};

function calendarDate(value, label) {
  const match = typeof value === 'string' && value.trim().match(
    /^(\d{4}-\d{2}-\d{2})(?:[ T](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)?$/u,
  );
  const date = match?.[1];
  const parsed = date && new Date(`${date}T00:00:00.000Z`);
  if (!parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new Error(`「${label}」缺失或日期无效。`);
  }
  return date;
}

function filenamePart(value) {
  return value.replace(/[\\/:"*?<>|\u0000-\u001f\u007f]/gu, character => filenameReplacements[character] ?? ' ').trim();
}

function requiredFilenamePart(value, label) {
  const part = typeof value === 'string' && filenamePart(value);
  if (!part) throw new Error(`流程表单缺少「${label}」。`);
  return part;
}

export function planExports(form, { operator, month } = {}) {
  if (month && !/^\d{4}-(?:0[1-9]|1[0-2])$/u.test(month)) {
    throw new Error('筛选月份须使用 YYYY-MM。');
  }

  const events = form.events ?? [];
  const actor = operator?.trim();
  const archiveDates = form.archiveDate ? [form.archiveDate] : [];
  let stages;

  switch (form.type) {
    case 'stock':
      if (!actor) throw new Error('请填写负责采购执行的 OA 人员姓名。');
      stages = [{
        category: '备货',
        dates: events.filter(event => event.actor === actor && event.node === '采购执行人' && event.action === '批准')
          .map(event => event.date),
      }];
      break;
    case 'shipment':
      stages = [
        { category: '转办', dates: events.filter(event => event.action === '转办').map(event => event.date) },
        { category: '归档', dates: archiveDates },
      ];
      break;
    case 'order2b':
      if (!actor) throw new Error('请填写负责计划履约的 OA 人员姓名。');
      stages = [
        {
          category: '2B备货',
          dates: events.filter(event => event.actor === actor && event.node === '计划履约执行人审批节点' && event.action === '转办')
            .map(event => event.date),
        },
        { category: '2B发货', dates: archiveDates },
      ];
      break;
    default:
      throw new Error('当前表单不是已支持的 OA 流程。');
  }

  const jobs = [];
  for (const { category, dates } of stages) {
    const seenMonths = new Set();
    for (const date of dates.map(value => calendarDate(value, `${category}日期`)).sort()) {
      const yearMonth = date.slice(0, 7);
      if ((month && yearMonth !== month) || seenMonths.has(yearMonth)) continue;
      seenMonths.add(yearMonth);
      const monthNumber = Number(date.slice(5, 7));
      const directory = [`${monthNumber}月份`];
      if (form.type === 'shipment') directory.push(monthNumber === 12 ? 'OA发货流程' : '发货文件夹', category);
      else directory.push(form.type === 'stock' ? '备货文件夹' : category);
      jobs.push({ category, date, directory });
    }
  }

  if (!jobs.length) return jobs;

  const prefix = [
    requiredFilenamePart(form.number, '流程编号'),
    requiredFilenamePart(form.applicant, '申请人'),
    calendarDate(form.applicationDate, '申请日期'),
  ].join('+');
  const files = form.type === 'stock'
    ? [{ name: `${prefix}+${filenamePart(form.title ?? '')}+${filenamePart(form.stockType ?? '')}.xlsx` }]
    : (form.attachments ?? []).map(({ name }, attachmentIndex) => ({
      name: `${prefix}+${requiredFilenamePart(name, '附件名称').replace(/\.+$/u, dots => '．'.repeat(dots.length))}`,
      attachmentIndex,
    }));

  return jobs.map(job => ({ ...job, files }));
}
