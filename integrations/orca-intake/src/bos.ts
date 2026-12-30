import { createHash } from 'node:crypto';
import {
  createBosClient, downloadBosMaterial, extractBosMaterials, safeAttachmentFilename,
  BOS_MATERIAL_LIMITS,
} from '../../../plugin/bos-client.mjs';
import type { Attachment, CaseInfo } from './case-types.ts';
import { normalizeBosStatus } from './archive-input.ts';

type RecordData = Record<string, unknown>;
type Source = { url: string; expires: number };
type Filters = { query?: string; date?: string; date2?: string };
type Credentials = { gateway?: string; token?: string };

// Only tests supply a local transport. No endpoint, action, body or headers are accepted from the editor.
type Dependencies = Pick<Parameters<typeof createBosClient>[0], 'transportFactory' | 'clientFactory'> & {
  fetch?: typeof fetch;
};

const messages = {
  FILTER_REQUIRED: '请先配置本人 BOS 接受人。',
  INVALID_ID: '请填写有效的数字单号。',
  INVALID_DATE: '请检查起止日期，格式为 yyyy-MM-dd。',
  INVALID_TITLE: '标题关键词过长或包含控制字符。',
  NOT_CONFIGURED: '请在本机配置完整的网关密钥和 BOS 令牌。',
  AUTH: 'BOS 认证失败，请核对当前账户和凭据。',
  CONTRACT: 'BOS 查询接口与当前版本不兼容，已停止查询。',
  CONNECTION: 'BOS 连接失败，请检查网络后重试。',
  TIMEOUT: 'BOS 查询超时，请稍后重试。',
  CANCELED: '已取消 BOS 操作。',
  QUERY: 'BOS 查询失败，请重试。',
  REJECTED: 'BOS 拒绝本次只读查询，请核对权限。',
  BUSINESS: 'BOS 未能完成查询，请核对筛选范围。',
  MALFORMED: 'BOS 返回记录不完整或单号不唯一，请核实原单。',
  TOO_LARGE: 'BOS 单据过大或内容已截断，请在 BOS 核对原单。',
  LIST_LIMIT: '本次查询量过大，无法完整加载。请缩短日期范围或输入标题、单号。',
  NOT_FOUND: 'BOS 未找到这个单号。',
  TOO_MANY: '该单及关联单的附件超过 20 项，请在 BOS 核对完整材料。',
  UNKNOWN_FILE: '附件引用不存在或已过期，请重新查询原单。',
  FILE: '附件下载失败，请核对原单后重试。',
  FILE_SIZE: '附件超过单文件大小限制。',
  REDIRECT: '附件链接发生跳转，已拒绝下载。',
};

type Code = keyof typeof messages;
export class BosReadError extends Error {
  readonly code: Code;
  readonly stage: string;
  constructor(code: Code, stage = '') {
    const timeouts: Record<string, string> = {
      initialize: 'BOS 初始化超时，请检查网关连接后重试。',
      'tools/list': 'BOS 查询接口检查超时，请稍后重试。',
      'tools/call': messages.TIMEOUT,
      attachment: 'BOS 附件下载超时，请重试。',
    };
    super(code === 'TIMEOUT' ? (timeouts[stage] ?? messages.TIMEOUT) : messages[code]);
    this.name = 'BosReadError';
    this.code = code;
    this.stage = stage;
  }
}
function fail(code: Code, stage = ''): never { throw new BosReadError(code, stage); }
function fromClient(error: unknown, signal: AbortSignal): BosReadError {
  if (signal.aborted) return new BosReadError('CANCELED');
  if (error instanceof BosReadError) return error;
  const e = error as { code?: unknown; stage?: string } | null;
  const code = typeof e?.code === 'string' && Object.hasOwn(messages, e.code) ? e.code as Code : 'QUERY';
  const stage = ['initialize', 'tools/list', 'tools/call'].includes(e?.stage ?? '') ? e!.stage : '';
  return new BosReadError(code, stage);
}

function stringField(record: RecordData, ...names: string[]): string {
  for (const key of names) {
    const v = record[key];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}
function numberKey(value: unknown): string {
  const s = typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '';
  return /^[1-9]\d{0,15}$/.test(s) && Number.isSafeInteger(Number(s)) ? s : '';
}
function date(value: string | undefined, days: number, time: number): string {
  const d = value?.trim() || new Date(time + 8 * 3600000 + days * 86400000).toISOString().slice(0, 10);
  const ts = Date.parse(d + 'T00:00:00Z');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !Number.isFinite(ts) || new Date(ts).toISOString().slice(0, 10) !== d) {
    fail('INVALID_DATE');
  }
  return d;
}

function textBody(raw: string) {
  return raw.replace(/<(?:script|style)\b[^>]*>[\s\S]*?<\/(?:script|style)>/gi, '')
    .replace(/<\s*(?:br\b|\/p\b|\/div\b|\/li\b)[^>]*>/gi, '\n')
    .replace(/<\/?[a-zA-Z][^>]*>/g, '')
    .replace(/&(?:nbsp|lt|gt|amp|quot);/gi, m =>
      ({'&nbsp;': ' ', '&lt;': '<', '&gt;': '>', '&amp;': '&', '&quot;': '"'})[m.toLowerCase()] ?? m)
    .replace(/\n{3,}/g, '\n\n').trim();
}

function related(record: RecordData): RecordData[] {
  const links = new Map<string, RecordData>();
  const own = numberKey(record['需求号']);
  // Deliberately ignore arbitrary numbers in the body, links, HTML and attachment names.
  for (const key of ['关联需求', '关联需求列表', '关联单', '关联需求号', '关联单号']) {
    const field = record[key];
    if (field == null || field === '') continue;
    const entries = Array.isArray(field) ? field :
      typeof field === 'string' ? field.split(/[，、,;；\s]+/).filter(Boolean) : [field];
    for (const value of entries) {
      const item: RecordData = value && typeof value === 'object' ? value : { 需求号: value };
      const id = numberKey(item['需求号'] ?? item['单号'] ?? item.id);
      if (!id || id === own) continue;
      if (links.size >= 20 && !links.has(id)) fail('TOO_LARGE');
      if (!links.has(id) || stringField(item, '标题')) links.set(id, { ...item, 需求号: id });
    }
  }
  return [...links.values()];
}

function normalize(record: RecordData, sources: Map<string, Source>, child = false): CaseInfo {
  const number = numberKey(record['需求号']);
  const title = stringField(record, '标题');
  const updatedAt = stringField(record, '操作时间');
  const raw = typeof record['描述'] === 'string' ? record['描述'] : undefined;
  if (!number || (!child && (!title || !updatedAt || raw === undefined))) fail('MALFORMED');
  const attached = record['附件'];
  const input = typeof attached === 'string' && attached.trim() ? { ...record, 附件: [attached] } : record;
  const { candidates, skipped } = extractBosMaterials(input);
  if (candidates.length + skipped.length > BOS_MATERIAL_LIMITS.maxFiles) fail('TOO_MANY');
  const key = (value: string) => 'bos-' + createHash('sha256')
    .update(JSON.stringify([number, value])).digest('hex');
  const attachments: Attachment[] = candidates.map(({ filename, url }) => {
    const id = key(url);
    sources.set(id, { url, expires: Date.now() + 30 * 60_000 });
    return { id, name: filename, sourceNumber: number, state: 'pending', critical: true };
  });
  for (const [index, item] of skipped.entries()) {
    attachments.push({
      id: key('missing-' + index), name: safeAttachmentFilename(item.filename || '缺少可信附件链接'),
      sourceNumber: number, state: 'failed', critical: true,
    });
  }
  const linked = child ? [] : related(record).map(link => normalize(link, sources, true));
  if (linked.reduce((n, a) => n + a.attachments.length, attachments.length) > BOS_MATERIAL_LIMITS.maxFiles) {
    fail('TOO_MANY');
  }
  return {
    source: 'BOS', number, title: title || '关联单 ' + number + '（待核对）',
    hospital: stringField(record, '医院', '医院名称'), group: stringField(record, '发起组'),
    acceptor: stringField(record, '接受人', '接收人'), updatedAt,
    bosStatus: normalizeBosStatus(record['状态']),
    summary: raw === undefined ? '关联单未返回原文，请按单号核对。' : textBody(raw),
    raw, attachments, linked,
  };
}

export function createBos(options: Credentials = {}, deps: Dependencies = {}) {
  const client = createBosClient({
    env: {
      IMEDWAY_GATEWAY_KEY: (options.gateway ?? process.env.IMEDWAY_GATEWAY_KEY ?? '').trim(),
      IMEDWAY_BOS_TOKEN: (options.token ?? process.env.IMEDWAY_BOS_TOKEN ?? '').trim(),
    },
    timeoutMs: 15_000,
    clientFactory: deps.clientFactory,
    transportFactory: deps.transportFactory,
  });
  // Store only opaque references in CaseInfo. The source map stays in this Worker instance.
  const files = new Map<string, Source>();
  const closed = new AbortController();
  const active = (signal?: AbortSignal) => signal ? AbortSignal.any([closed.signal, signal]) : closed.signal;
  function remember(sources: Map<string, Source>) {
    for (const [id, file] of sources) {
      files.delete(id);
      files.set(id, file);
    }
    const now = Date.now();
    for (const [id, file] of files) if (file.expires <= now || files.size > 2_000) files.delete(id);
  }
  async function query(input: Record<string, string | number>, signal: AbortSignal, projection?: 'personal-inbox') {
    if (signal.aborted) fail('CANCELED');
    if (!client.status().configured) fail('NOT_CONFIGURED');
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await client.query(input, { signal, projection });
        if (signal.aborted) fail('CANCELED');
        if (result.truncated) fail('TOO_LARGE');
        return result.items;
      } catch (error) {
        const safe = fromClient(error, signal);
        // At most one reconnect. Only the fixed read-only BOS lookup may retry.
        if (attempt || !['CONNECTION', 'TIMEOUT', 'QUERY'].includes(safe.code)) throw safe;
      }
    }
  }
  async function list(acceptor: string, filters: Filters = {}, signal?: AbortSignal): Promise<CaseInfo[]> {
    const tuser = typeof acceptor === 'string' ? acceptor.trim() : '';
    if (!tuser || tuser.length > 100 || /[\x00-\x1f\x7f,，;；*%]/.test(tuser)) fail('FILTER_REQUIRED');
    const title = filters.query?.trim() ?? '';
    if (title.length > 500 || /[\x00-\x1f\x7f]/.test(title)) fail('INVALID_TITLE');
    const now = Date.now();
    const from = date(filters.date, -29, now);
    const to = date(filters.date2, 0, now);
    if (from > to || to === '9999-12-31') fail('INVALID_DATE');
    // BOS uses [date, date2). Editor dates are inclusive. UTC calendar days
    // avoid daylight-saving offsets and keep every split disjoint.
    const day = 86_400_000;
    const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    const operation = active(signal);
    const records: RecordData[] = [];
    let remaining = 15;
    async function read(start: number, stop: number): Promise<void> {
      if (operation.aborted) fail('CANCELED');
      if (--remaining < 0) fail('LIST_LIMIT');
      let page: RecordData[];
      try {
        page = await query({ tuser, title, date: iso(start), date2: iso(stop), datetype: '创建时间' }, operation, 'personal-inbox');
      } catch (e) {
        if (!(e instanceof BosReadError) || e.code !== 'TOO_LARGE') throw e;
        if (stop - start <= day) fail('LIST_LIMIT');
        const mid = start + Math.floor((stop - start) / (2 * day)) * day;
        await read(mid, stop);
        await read(start, mid);
        return;
      }
      const owned = page.filter(r => stringField(r, '接受人', '接收人') === tuser);
      if (page.length && !owned.length) fail('MALFORMED');
      if (records.length + owned.length > 2000) fail('LIST_LIMIT');
      records.push(...owned);
    }
    await read(Date.parse(from), Date.parse(to) + day);
    const seen = new Set<string>();
    // Only an explicit detail lookup can produce a ticket, raw text or attachment references.
    return records.sort((a, b) => stringField(b, '创建时间').localeCompare(stringField(a, '创建时间')) ||
      Number(b['需求号']) - Number(a['需求号'])).map((r): CaseInfo => {
      const number = numberKey(r['需求号']);
      const name = stringField(r, '标题');
      if (!number || seen.has(number) || !name) fail('MALFORMED');
      seen.add(number);
      return {source: 'BOS', number, title: name, hospital: stringField(r, '医院', '医院名称'),
        group: stringField(r, '发起组'), acceptor: tuser, updatedAt: stringField(r, '操作时间'),
        bosStatus: normalizeBosStatus(r['状态']), summary: '', attachments: [], linked: []};
    });
  }
  async function detail(number: string, signal?: AbortSignal): Promise<CaseInfo> {
    const id = numberKey(number);
    if (!id) fail('INVALID_ID');
    const rows = await query({ id, limit: 2 }, active(signal));
    if (!rows.length) fail('NOT_FOUND');
    if (rows.length !== 1 || numberKey(rows[0]['需求号']) !== id) fail('MALFORMED');
    const pending = new Map<string, Source>();
    const record = normalize(rows[0], pending);
    remember(pending);
    return record;
  }
  async function download(id: string, signal?: AbortSignal): Promise<Uint8Array> {
    const operation = active(signal);
    if (operation.aborted) fail('CANCELED');
    const file = files.get(id);
    if (!file || file.expires <= Date.now()) fail('UNKNOWN_FILE');
    try {
      const { bytes } = await downloadBosMaterial(file.url, {
        fetchImpl: (url, init) => (deps.fetch ?? globalThis.fetch)(url, {
          ...init, signal: init?.signal ? AbortSignal.any([operation, init.signal]) : operation,
        }),
      });
      if (operation.aborted) fail('CANCELED');
      return bytes;
    } catch (e) {
      if (operation.aborted) fail('CANCELED');
      const code = (e as { code?: unknown })?.code;
      if (code === 'TIMEOUT' || code === 'REDIRECT') fail(code, 'attachment');
      if (code === 'TOO_LARGE') fail('FILE_SIZE', 'attachment');
      fail('FILE', 'attachment');
    }
  }
  async function close() {
    closed.abort();
    files.clear();
    await client.close();
  }
  return { list, detail, download, close };
}
