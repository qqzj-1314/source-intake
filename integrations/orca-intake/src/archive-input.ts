import { createHash } from 'node:crypto';
import type { Attachment, CaseInfo } from './case-types';

export type FileOptions = {
  remember?: boolean;
  projectName?: string;
  expectedId?: string;
  linkId?: string;
  files?: Record<string, Uint8Array>;
  expectedVersion?: number;
};

export const sha = (input: string | Uint8Array) => createHash('sha256').update(input).digest('hex');

// Keep the same NFC and ASCII folding semantics as the existing intake profile.
export function nameKey(value: string): string {
  return value.normalize('NFC').trim().replace(/\s+/g, ' ').replace(/[A-Z]/g, c => c.toLowerCase());
}

function field(value: unknown, max: number, what: string, required = false) {
  if (value == null && !required) return '';
  if (typeof value !== 'string' || value.length > max || /[\x00-\x1f]/.test(value) ||
      (required && !value.trim())) throw Error(what + '无效或过长。');
  return value.trim().normalize('NFC');
}

// Status is optional display metadata, never part of the material fingerprint.
export function normalizeBosStatus(value: unknown): string | undefined {
  if (typeof value !== 'string' || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) return undefined;
  const status = value.trim().normalize('NFC');
  return status && status.length <= 40 ? status : undefined;
}

function body(value: unknown, max: number) {
  if (typeof value !== 'string' || value.length > max || value.includes('\0')) throw Error('需求材料格式或大小不符合限制。');
  return value;
}

export function directoryPart(value: string) {
  const sanitized = value.normalize('NFC').replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '');
  if (!sanitized) throw Error('无法从医院或单号生成安全目录名。');
  const name = /^(con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³])(?:\s*\.|$)/i.test(sanitized)
    ? '_' + sanitized : sanitized;
  // Keep ordinary names readable without conflating sanitized or shortened names.
  const short = Array.from(name).slice(0, 42).join('').replace(/[. ]+$/, '');
  return short === value ? short : short + '-' + sha(value).slice(0, 8);
}

const materialStates = new Set(['pending', 'failed', 'stored', 'extracted', 'verified']);
export function flatten(info: CaseInfo): Attachment[] {
  return [...info.attachments, ...info.linked.flatMap(flatten)];
}

/** Preserve raw evidence in storage. Exclude display fields and refetch timestamps
 * from business identity, so title-only edits don't invalidate source preparation. */
export function fingerprint(info: CaseInfo, legacyPreview = false): string {
  const fields = (r: CaseInfo): unknown => ({
    number: r.number, source: r.source, hospital: nameKey(r.hospital), group: nameKey(r.group || ''),
    rawDigest: !legacyPreview && r.raw !== undefined ? sha(r.raw) : undefined,
    summary: r.summary, attachments: [...r.attachments].sort((a, b) => byId(a.id, b.id)),
    linked: [...r.linked].sort((a, b) => byId(a.number, b.number)).map(fields),
  });
  const byId = (a: string, b: string) => a < b ? -1 : a === b ? 0 : 1;
  return sha(JSON.stringify(fields(info)));
}

/** Copy and validate all inputs before awaiting IO. File names and IDs are
 * labels only; attachment bytes never use either value as a filesystem path. */
export function materials(input: CaseInfo, options: FileOptions) {
  const hospital = field(input?.hospital, 180, '医院', true);
  const numbers = new Set<string>();
  const ids = new Set<string>();
  const candidates = new Map<string, Uint8Array>(Object.entries(options.files ?? {}));
  const blobs = new Map<string, Uint8Array>();
  let total = 0;
  const attachment = (a: Attachment, owner: string): Attachment => {
    const id = field(a?.id, 320, '附件标识', true);
    const sourceNumber = field(a?.sourceNumber, 120, '附件来源', true);
    const name = field(a?.name, 512, '附件名称', true);
    if (ids.has(id) || ids.size >= 20 || sourceNumber !== owner || !materialStates.has(a.state) ||
        typeof a.critical !== 'boolean') throw Error('附件标识重复、超过 20 项、状态无效或来源与单号不一致。');
    ids.add(id);
    const state = a.state;
    const result: Attachment = { id, name, sourceNumber, state, critical: a.critical };
    const supplied = candidates.get(id);
    if (supplied !== undefined) {
      if (!(supplied instanceof Uint8Array) || !supplied.byteLength ||
          supplied.byteLength > 20 * 1024 * 1024 || (total += supplied.byteLength) > 64 * 1024 * 1024) throw Error('附件不能为空，单个最多 20 MiB，合计最多 64 MiB。');
      const bytes = Buffer.from(supplied);
      const hash = sha(bytes);
      if (a.sha256 != null && a.sha256 !== hash) throw Error('附件摘要与原始字节不一致。');
      blobs.set(hash, bytes);
      result.sha256 = hash;
      candidates.delete(id);
      if (state === 'pending' || state === 'failed') result.state = 'stored';
    } else if (state !== 'pending' && state !== 'failed') {
      if (!a.sha256 || !/^[0-9a-f]{64}$/.test(a.sha256)) throw Error('已下载附件缺少原始字节或摘要。');
      result.sha256 = a.sha256;
    }
    if (result.state === 'extracted' || result.state === 'verified') {
      if (a.text !== undefined) result.text = body(a.text, 512 * 1024);
      if (result.state === 'extracted' && !result.text?.trim()) throw Error('附件尚未提取正文。');
    }
    return result;
  };

  const record = (r: CaseInfo, depth: number): CaseInfo => {
    const number = field(r?.number, 120, '需求号', true);
    const hospitalName = field(r.hospital, 180, '医院') || hospital;
    if (nameKey(hospitalName) !== nameKey(hospital)) throw Error('关联单医院与主单不一致，请先核对。');
    if (depth > 6 || numbers.size >= 64 || numbers.has(nameKey(number)) ||
        !Array.isArray(r.attachments) || !Array.isArray(r.linked) ||
        !['manual', 'BOS'].includes(r.source)) throw Error('关联单重复、过多或来源格式无效。');
    numbers.add(nameKey(number));
    return {
      number, source: r.source, title: field(r.title, 600, '标题', !depth),
      hospital: hospitalName, group: field(r.group, 240, '发起组') || undefined,
      acceptor: field(r.acceptor, 240, '接受人') || undefined,
      bosStatus: r.source === 'BOS' ? normalizeBosStatus(r.bosStatus) : undefined,
      summary: body(r.summary, 512 * 1024),
      raw: r.raw === undefined ? undefined : body(r.raw, 1024 * 1024),
      updatedAt: field(r.updatedAt, 120, '更新时间') || undefined,
      attachments: r.attachments.map(a => attachment(a, number)),
      linked: r.linked.map(v => record(v, depth + 1)),
    };
  };
  const info = record(input, 0);
  if (candidates.size) throw Error('存在未在清单登记的附件字节。');
  return pack(info, blobs);
}

function pack(info: CaseInfo, blobs: Map<string, Uint8Array>) {
  const payload = JSON.stringify(info);
  if (Buffer.byteLength(payload) > 12 * 1024 * 1024) throw Error('整单文字材料超限。');
  return { info, payload, digest: fingerprint(info), blobs };
}

/** An unchecked box in a repeated preview is not a request to delete an original.
 * Reuse only prior evidence for the very same source. A failed new download is
 * reported as failed, and a changed upstream record needs a fresh verification. */
export function carryUnchanged(data: ReturnType<typeof materials>, previous: CaseInfo) {
  let retained = false;
  function retain(next: CaseInfo, old: CaseInfo) {
    if (next.source !== old.source || next.number !== old.number ||
        next.raw !== old.raw || next.summary !== old.summary) return;
    next.attachments = next.attachments.map(item => {
      if (item.state !== 'pending') return item;
      const known = old.attachments.find(a => a.id === item.id &&
        a.sourceNumber === item.sourceNumber && a.name === item.name && a.critical === item.critical);
      if (!known?.sha256) return item;
      retained = true;
      if (next.updatedAt !== old.updatedAt) return { ...item, state: 'stored', sha256: known.sha256 };
      return { ...known };
    });
    for (const linked of next.linked) {
      const prior = old.linked.find(r => r.number === linked.number);
      if (prior) retain(linked, prior);
    }
  }
  retain(data.info, previous);
  if (retained) Object.assign(data, pack(data.info, data.blobs));
}
