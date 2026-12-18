import { constants } from 'node:fs';
import { access, readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';

const FIELD_NAMES = new Set([
  '标题', '关联采购备货流程', '我司合同签订主体', '办公地点', '客户/供应商',
  '合同类型', '合同性质', '账期', '采购合同账期', '无账期', '有账期', '预付款比例',
  '币种', '是否是内部交易合同', '合计金额', '合同详情', '相关流程', '印章名称',
]);
export const REQUIRED_FIELDS = ['我司合同签订主体', '币种', '印章名称'];
const INPUT_KEYS = new Set(['oaUrl', 'fields', 'attachments']);
const MAX_ATTACHMENT_BYTES = 800 * 1024 * 1024;

export function stockOaNumber(value) {
  const number = typeof value === 'string' ? value.normalize('NFKC').trim().toUpperCase() : '';
  return /^(?=.*\d)[A-Z0-9_-]{1,100}$/u.test(number) ? number : '';
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function parseOaUrl(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value.trim())) {
    throw new Error('oaUrl 必须是以 http:// 或 https:// 开头的完整 OA 地址。');
  }

  let url;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error('oaUrl 不是有效的 OA 地址。');
  }
  if (url.username || url.password) {
    throw new Error('oaUrl 不能包含用户名或密码，请在浏览器登录。');
  }
  return url.href;
}

function normalizeFields(values) {
  if (!isRecord(values)) throw new Error('fields 必须是以表单字段名为键的 JSON 对象。');

  const fields = {};
  for (const [name, value] of Object.entries(values)) {
    if (!FIELD_NAMES.has(name)) throw new Error(`不支持的表单字段「${name}」。`);
    if (typeof value !== 'string') throw new Error(`「${name}」必须用 JSON 字符串填写。`);

    const normalized = value.trim();
    if (!normalized) continue;
    if (name === '合计金额' && !/^\d+(?:\.\d{1,2})?$/.test(normalized)) {
      throw new Error('「合计金额」必须是非负十进制字符串，最多保留两位小数，例如 "0" 或 "1250.50"。');
    }
    fields[name] = normalized;
  }

  const missing = REQUIRED_FIELDS.filter((name) => !fields[name]);
  if (missing.length) throw new Error(`请填写 OA 必填字段：${missing.join('、')}。`);
  if (fields.采购合同账期 === '有账期' && !fields.有账期) {
    throw new Error('采购合同选择「有账期」时，请根据合同付款条款填写「有账期」的 OA 档位。');
  }
  if (fields.有账期 && fields.采购合同账期 !== '有账期') {
    throw new Error('填写「有账期」档位时，请在「采购合同账期」同时选择「有账期」。');
  }
  fields.预付款比例 ??= '预付款0%（货到付款）';
  fields.是否是内部交易合同 ??= '否';
  return fields;
}

async function resolveAttachments(values, inputDirectory) {
  if (!Array.isArray(values)) throw new Error('attachments 必须是附件路径数组。');

  const paths = [];
  const seen = new Set();
  const names = new Set();
  for (const value of values) {
    if (typeof value !== 'string' || !value.trim()) throw new Error('附件路径必须是非空字符串。');

    const filePath = resolve(inputDirectory, value);
    const label = basename(filePath);
    let info;
    let canonicalPath;
    try {
      canonicalPath = await realpath(filePath);
      info = await stat(canonicalPath);
      await access(canonicalPath, constants.R_OK);
    } catch {
      throw new Error(`找不到附件或无法读取「${label}」。`);
    }
    if (!info.isFile()) throw new Error(`附件「${label}」必须是普通文件。`);
    if (info.size > MAX_ATTACHMENT_BYTES) throw new Error(`附件「${label}」超过 800 MiB。`);
    if (seen.has(canonicalPath)) throw new Error(`附件「${label}」重复。`);
    const nameKey = label.normalize('NFC').toLowerCase();
    if (names.has(nameKey)) throw new Error(`有多个名为「${label}」的附件，请使用不同文件名。`);

    seen.add(canonicalPath);
    names.add(nameKey);
    paths.push(filePath);
  }
  return paths;
}

export async function validateContractInput(input, inputDirectory) {
  if (!isRecord(input)) throw new Error('申请数据的顶层必须是 JSON 对象。');
  for (const key of Object.keys(input)) {
    if (!INPUT_KEYS.has(key)) throw new Error(`不支持的申请数据属性「${key}」。`);
  }

  const oaUrl = parseOaUrl(input.oaUrl);
  const fields = normalizeFields(input.fields);
  const attachments = await resolveAttachments(input.attachments === undefined ? [] : input.attachments, inputDirectory);
  return { oaUrl, fields, attachments };
}

export async function readContractInput(filePath) {
  const inputPath = resolve(filePath);
  let source;
  try {
    source = await readFile(inputPath, 'utf8');
  } catch {
    throw new Error(`无法读取申请数据文件「${basename(inputPath)}」。`);
  }

  let input;
  try {
    input = JSON.parse(source.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('申请数据文件不是有效的 JSON，请检查引号、逗号和括号。');
  }
  return validateContractInput(input, dirname(inputPath));
}
