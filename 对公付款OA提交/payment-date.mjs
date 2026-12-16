// 国务院办公厅放假调休安排。月份和日期用 MMDD，跨年时逐日切换日历。
const calendars = {
  // https://www.forestry.gov.cn/c/www/szxx/594663.jhtml
  2025: {
    holidays: [[101, 101], [128, 204], [404, 406], [501, 505], [531, 602], [1001, 1008]],
    extraWorkdays: [126, 208, 427, 928, 1011],
  },
  // https://www.beijing.gov.cn/zhengce/zhengcefagui/202511/t20251104_4258873.html
  2026: {
    holidays: [[101, 103], [215, 223], [404, 406], [501, 505], [619, 621], [925, 927], [1001, 1007]],
    extraWorkdays: [104, 214, 228, 509, 920, 1010],
  },
  // https://chinajob.mohrss.gov.cn/h5/c/2026-11-09/635850.shtml
  2027: {
    holidays: [[101, 103], [205, 213], [403, 405], [501, 505], [609, 609], [915, 915], [1001, 1007]],
    extraWorkdays: [131, 214, 508, 926, 1009],
  },
};

function dateOnly(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(value) ? date : null;
}

export function termLabel(term) {
  return term ? term.days + (term.workdays ? ' 个工作日' : ' 个自然日') : '账期待核对';
}

export function suggestPaymentDate(invoices, contracts) {
  const manual = reason => ({ date: '', hint: reason + '，请核对后填写要求付款日期。' });
  if (!invoices.length || invoices.some(item => !dateOnly(item?.date))) return manual('缺少有效的开票日期');
  const issued = invoices[0].date;
  if (!invoices.every(item => item.date === issued)) return manual('多张发票的开票日期不同');
  const terms = contracts.map(item => item?.term);
  if (!terms.length || terms.some(t => !Number.isInteger(t?.days) || t.days < 0 || t.days > 999 || typeof t.workdays !== 'boolean')) {
    return manual('未能从全部合同确认单一账期');
  }
  const term = terms[0];
  if (terms.some(t => t.days !== term.days || t.workdays !== term.workdays)) return manual('合同账期不一致');
  const cursor = dateOnly(issued);
  let remaining = term.days;
  while (remaining > 0) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    if (term.workdays) {
      const calendar = calendars[cursor.getUTCFullYear()];
      if (!calendar) return manual(`缺少 ${cursor.getUTCFullYear()} 年的放假调休安排`);
      const day = (cursor.getUTCMonth() + 1) * 100 + cursor.getUTCDate();
      if (calendar.holidays.some(([from, to]) => from <= day && day <= to)) continue;
      if ([0, 6].includes(cursor.getUTCDay()) && !calendar.extraWorkdays.includes(day)) continue;
    }
    remaining--;
  }
  const date = cursor.toISOString().slice(0, 10);
  return { date, hint: `开票日 ${issued} + ${termLabel(term)} = ${date}` };
}
