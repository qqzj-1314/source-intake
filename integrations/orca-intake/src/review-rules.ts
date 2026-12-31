import { createHash } from 'node:crypto';
import { pendingHandling } from './review-types.ts';
import type { Attachment, CaseInfo } from './case-types.ts';
import type {
  Assessment, Clause, DecisionLine, Disposition, EvidenceKey, Handling, KnowledgeEntry,
  ReviewContext, Site, SpecDraft,
} from './review-types.ts';

// Drafts cross the editor/Worker boundary. Reconstruct only the supported fields;
// in particular a caller cannot supply an assessment, approval or attachment state.
type Bag = Record<string, unknown>;
function invalid(label: string): never {
  throw new Error('规格中的' + label + '格式或长度不符合要求。');
}
function object(value: unknown, fields: string[], label: string): Bag {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) invalid(label);
  const result: Bag = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !fields.includes(key)) invalid(label);
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    if (!('value' in descriptor) || !descriptor.enumerable) invalid(label);
    result[key] = descriptor.value;
  }
  return result;
}
function array(value: unknown, limit: number, label: string): unknown[] {
  if (!Array.isArray(value) || value.length > limit || Object.getPrototypeOf(value) !== Array.prototype ||
      Reflect.ownKeys(value).length !== value.length + 1) invalid(label);
  const result: unknown[] = [];
  for (let index = 0; index < value.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) invalid(label);
    result.push(descriptor.value);
  }
  return result;
}
function text(value: unknown, max: number, label: string, multiline = false): string {
  if (typeof value !== 'string' || value.length > max ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(value) ||
      (!multiline && /[\r\n\t]/.test(value))) invalid(label);
  return value.replace(/\r\n?/g, '\n').trim().normalize('NFC');
}
function flag(value: unknown) {
  if (typeof value !== 'boolean') invalid('核验状态');
  return value;
}
function reference(value: unknown): EvidenceKey {
  const r = object(value, ['key', 'revision'], '证据引用');
  const key = text(r.key, 200, '证据编号');
  if (!key || typeof r.revision !== 'number' || !Number.isSafeInteger(r.revision) || r.revision < 1) invalid('证据版本');
  return { key, revision: r.revision };
}
const routes: Record<Disposition, string> = {
  configuration: '配置可满足', collaboration: '跨产品协同', development: '需开发', pending: '待确认',
};
const handlingFields = ['route','basis','reference','verified','siteVersion','permission','setting','next','rollback'];
function handling(c: Bag): Handling {
  if (typeof c.route !== 'string' || !Object.hasOwn(routes, c.route)) invalid('处理方式');
  return {
    route: c.route as Disposition, basis: text(c.basis, 4000, '现场依据', true),
    ...(c.reference !== undefined ? { reference: reference(c.reference) } : {}),
    verified: flag(c.verified), siteVersion: flag(c.siteVersion), permission: flag(c.permission), setting: flag(c.setting),
    next: text(c.next, 2000, '下一步', true), rollback: text(c.rollback, 2000, '回退说明', true),
  };
}
function clause(input: unknown): Clause {
  const c = object(input, ['id','requirement','acceptance','owner', ...handlingFields], '验收项');
  const id = text(c.id, 64, '验收项编号');
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(id) || /^(?:constructor|prototype)$/i.test(id)) invalid('验收项编号');
  const {next, rollback, ...proof} = handling(c);
  return {
    id, requirement: text(c.requirement, 2000, '业务要求', true),
    acceptance: text(c.acceptance, 2000, '验收条件', true),
    ...proof, owner: text(c.owner, 160, '责任人'), next, rollback,
  };
}

// The plan references this scope within a specific saved review digest. Older
// plans must keep exactly their original subset of approved clause IDs.
export function reviewTargets(draft: SpecDraft) {
  return draft.handling ? [{ ...draft.handling, id: '本次范围' }] : draft.clauses;
}

export function validateDraft(value: unknown): SpecDraft {
  const d = object(value, ['hospital','campus','version','scope','excluded','preserve','confirmedBy',
    'reason','handling','clauses','attachments'], '字段');
  const clauses = array(d.clauses, 40, '验收项数量').map(clause);
  const whole = d.handling === undefined ? undefined : handling(object(d.handling, handlingFields, '处理方式'));
  const hasLegacy = clauses.length > 0;
  if (Boolean(whole) === hasLegacy || new Set(clauses.map(c => c.id.toLowerCase())).size !== clauses.length) {
    throw new Error('请按本次范围核对，不能混用或遗漏核对方式。');
  }
  const attachments = array(d.attachments, 20, '附件数量').map(v => text(v, 320, '附件编号'));
  if (attachments.some(v => !v) || new Set(attachments).size !== attachments.length) invalid('附件编号或重复项');
  return {
    hospital: text(d.hospital, 180, '医院'), campus: text(d.campus, 180, '院区'),
    version: text(d.version, 160, '产品版本'), scope: text(d.scope, 4000, '本次范围', true),
    excluded: text(d.excluded, 4000, '排除范围', true), preserve: text(d.preserve, 4000, '保留行为', true),
    confirmedBy: text(d.confirmedBy, 160, '确认人'), reason: text(d.reason, 4000, '变更依据', true),
    ...(whole ? { handling: whole } : {}), clauses, attachments,
  };
}

function siteMatches(a: Site, b: Site) {
  return a.hospital === b.hospital && a.campus === b.campus && a.version === b.version;
}
function materialChanged(ctx: ReviewContext) {
  return !!(ctx.previous && ctx.material !== undefined && ctx.previous.material !== ctx.material);
}
function allRecords(info: CaseInfo): CaseInfo[] {
  return [info, ...info.linked.flatMap(allRecords)];
}
const excluded = /^(?:本次|暂时|暂|请)?(?:不(?:改|做|含|动|涉及|修改|需要|要求|调整|包含|变更|新增)|无需|排除|仅限|范围外)/;
const preserved = /^(?:保留|维持|沿用|保持|仍按|继续使用)|(?:保留|保持原样|不变|照旧|保持原有)$/;
const operationBan = /禁止(?:用户)?(?:操作|点击|执行|保存|提交|编辑|修改|打印)|禁用|不可(?:操作|点击|执行|编辑)|不允许(?:操作|执行|修改)|只读/;
function requirementText(record: CaseInfo) {
  const body = record.summary.trim() || record.title;
  // Only BOS sections delimit the goal. Bracketed menus, groups and field
  // names inside it remain part of the requirement, even with a trailing colon.
  const headings = [...body.matchAll(/(?:【([^】\n]{1,24})】|\[([^\]\n]{1,24})\])\s*[:：]?\s*/g)]
    .filter(m => /^(?:需求提出人|提出人|需求背景|需求描述|使用环境|使用场景|现状|现状\/问题|存在问题|当前问题|复现过程|复现步骤|需求目标|需求内容|期望效果|预期结果|业务目标|验收要求|验收标准|备注|其他说明|附件说明|补充说明|(?:排除|不涉及|保留)(?:项|内容|范围|事项|功能)?)$/.test((m[1]||m[2]).trim()));
  const sections = headings.map((match, index) => ({
    name: (match[1] || match[2]).trim(),
    text: body.slice(match.index! + match[0].length, headings[index + 1]?.index).trim(),
  }));
  const goal = /^(?:需求目标|需求内容|期望效果|预期结果|业务目标)$/;
  const explicit = sections.some(s => goal.test(s.name) && s.text);
  const isGoal = (name: string) => goal.test(name) || /^(?:验收要求|验收标准)$/.test(name) ||
    (!explicit && name === '需求描述');
  const goals = sections.filter(s => isGoal(s.name) && s.text).map(s => s.text);
  if (!goals.length) return body;
  // Preserve explicit exceptions (even in a background paragraph), not the
  // requester's name, project identifiers or the entire description.
  const limits = sections.filter(s => !isGoal(s.name)).flatMap(s => {
    if (/排除|不涉及/.test(s.name)) return ['不涉及' + s.text];
    if (/保留/.test(s.name)) return ['保留' + s.text];
    return s.text.split(/[。；;，,\n]+/).map(p => p.trim()).filter(p => excluded.test(p) || preserved.test(p));
  });
  return [...goals, ...limits].join('。');
}
/** Suggestions never authorize an action or claim on-site knowledge. */
export function propose(ctx: ReviewContext): SpecDraft {
  const previous = ctx.previous?.draft;
  if (previous && !materialChanged(ctx)) {
    const draft = validateDraft(previous);
    if (siteMatches(draft, ctx.site)) return draft;
    // Preserve the written scope, never transfer verification to another environment.
    return { ...draft, ...ctx.site, reason: '', confirmedBy: '', attachments: [],
      ...(draft.handling ? { handling: pendingHandling() } : {}),
      clauses: draft.clauses.map(({ reference: _old, ...item }) => ({
        ...item, basis: '', verified: false, siteVersion: false, permission: false, setting: false,
      })) };
  }
  const summary = allRecords(ctx.info).map(requirementText).join('。');
  // Keep field lists together. Punctuation is only used to recognise explicit
  // exclusions and things to preserve, never to invent individual test cases.
  const parts = summary.replace(/\r?\n+/g, '；').split(/(?<=[。；;，,])/).map(s => s.trim()).filter(Boolean);
  const out: string[] = [], keep: string[] = [], inside: string[] = [];
  for (const part of parts) {
    const value = part.replace(/[。；;，,]+$/, '').trim();
    if (!value) continue;
    if (excluded.test(value) || /^(?:只改|只修改|仅改|仅修改)/.test(value)) out.push(value);
    if (preserved.test(value)) keep.push(value);
    if (!excluded.test(value) && !preserved.test(value)) inside.push(part);
  }
  const scope = inside.join('').replace(/[。；;，,]+$/, '') || ctx.info.title.trim();
  return {
    ...ctx.site, scope: scope.length <= 4000 ? scope : '', excluded: out.join('；').slice(0, 4000),
    preserve: keep.join('；').slice(0, 4000) || '保留未涉及的原有业务行为、权限和其他入口。',
    confirmedBy: '', reason: '', handling: pendingHandling(), clauses: [], attachments: [],
  };
}

function filled(value: string): boolean {
  return !!value.trim() && !/^(?:待[核确查补定]|待确认|待核实|待补充|无|暂无|未知|不详|无记录|无依据|未核实|未确认|不确定|不清楚|未填写|未指定|无数据|todo|tbd|n\/?a|[-—？?…]+)$/i.test(value.trim());
}
function meaningful(value: string) {
  return filled(value) && !/请拆分并核实|没(?:有)?(?:找到|查到)|未(?:找到|查到|核实|确认|取得|验证)|无法(?:判断|确认|核实)|仅(?:参考|查阅)(?:手册|标准版)/.test(value);
}
function localBasis(value: string) {
  if (!meaningful(value)) return false;
  return !/手册|标准版|产品说明/.test(value) || /本院|现场|实测|测试区|院区|目标环境/.test(value);
}
function day(value: string) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(value)) return '';
  const timestamp = Date.parse(value);
  const iso = value.slice(0, 10);
  return Number.isFinite(timestamp) && new Date(iso).toISOString().slice(0, 10) === iso ? iso : '';
}
function currentSource(entry: KnowledgeEntry, site: Site, today: string) {
  const when = day(today);
  const checked = day(entry.checkedAt);
  const expires = day(entry.validUntil);
  if (entry.retired) return '引用的资料已废弃，请选择当前版本。';
  if (!when || !checked || !expires || checked > when || expires < when || checked > expires)
    return '引用的资料已过期、尚未生效或缺少核验日期。';
  if (!siteMatches(entry, site)) return '引用的医院、院区或产品版本与本单不一致。';
  if (!filled(entry.source) || !filled(entry.content)) return '资料缺少来源或核验内容。';
  return '';
}

function evaluateLine(ctx: ReviewContext, draft: SpecDraft, c: Handling & {id: string}, stale: boolean, legacy?: Clause): DecisionLine {
  const issues: string[] = [];
  const sources: string[] = [];
  if (legacy) {
    if (!meaningful(legacy.requirement)) issues.push('请核对本条业务要求。');
    if (!filled(legacy.acceptance) || /^(?:通过|正常|符合要求|没问题|成功|已完成|ok)$/i.test(legacy.acceptance))
      issues.push('请写出验收动作和可观察的预期结果。');
    if (!filled(legacy.owner)) issues.push('请填写验收责任人。');
  }
  if (c.route === 'pending') issues.push('请确认配置、跨产品协同或开发缺口。');

  let siteEvidence = false;
  if (c.reference) {
    const matches = ctx.entries.filter(e => e.key === c.reference!.key);
    const entry = matches.find(e => e.revision === c.reference!.revision);
    if (!entry || matches.some(e => e.revision > c.reference!.revision)) {
      issues.push('引用资料缺失或版本已更新，请重新核对。');
    } else {
      const invalidSource = currentSource(entry, draft, ctx.today);
      if (invalidSource) issues.push(invalidSource);
      else {
        sources.push(entry.title + ' · ' + entry.key + ' v' + entry.revision + ' · ' + entry.source + ' · ' + entry.checkedAt);
        siteEvidence = entry.kind === 'verification' || entry.kind === 'configuration' ||
          (entry.kind === 'dependency' && c.route === 'collaboration');
      }
    }
  }
  // A product manual can supplement, but cannot substitute for, local verification.
  if (localBasis(c.basis)) {
    sources.push('现场依据　' + c.basis);
    siteEvidence = true;
  } else if (c.basis && c.route !== 'pending') {
    issues.push('填写的现场依据仍有未核实内容，请补充核验记录。');
  }
  if (c.route !== 'pending') {
    if (!siteEvidence) issues.push('请提供本院核验记录或当前有效的本院证据，通用手册和未查到记录均不足以判定。');
    if (!c.verified) issues.push('请核实证据来源和实际业务结果。');
    if (!c.siteVersion) issues.push('请确认目标版本与院区。');
    if (!c.permission) issues.push('请核对实际账号权限。');
    if (!c.setting) issues.push('请核对配置现值、开关和接口前提。');
    if (c.route === 'configuration' && (!filled(c.next) || !filled(c.rollback)))
      issues.push('配置核对单需要操作建议和恢复原值的方法。');
    if (c.route === 'collaboration' && !filled(c.next)) issues.push('请列出上下游负责人需确认的接口和条件。');
    if (stale) issues.push('材料或目标已变，请重新记录本次核验依据。');
  }
  return { id: c.id, result: issues.length ? 'pending' : c.route, issues, sources };
}

function attachmentIssues(info: CaseInfo, approved: string[]) {
  const issues: string[] = [];
  const attachments = allRecords(info).flatMap(r => r.attachments);
  const byId = new Map<string, Attachment>();
  for (const file of attachments) {
    if (byId.has(file.id)) issues.push('附件编号重复，请先核对原单和关联单来源。');
    byId.set(file.id, file);
  }
  for (const id of approved) {
    const file = byId.get(id);
    if (!file || !['stored', 'extracted', 'verified'].includes(file.state) || !file.sha256)
      issues.push('只允许核实当前材料中已保存并留有摘要的附件。');
  }
  for (const file of attachments) {
    if (file.critical && file.state !== 'verified' && !approved.includes(file.id))
      issues.push('关键附件尚未核实　' + file.sourceNumber + ' · ' + file.name);
  }
  return issues;
}

const approvalIssue = '业务范围或口径有变化，请登记本次确认人和新的确认依据。';
function describeChanges(ctx: ReviewContext, draft: SpecDraft) {
  const changes: string[] = [];
  const recheck = new Set<string>();
  const prior = ctx.previous?.draft;
  if (ctx.previous && !materialChanged(ctx) && JSON.stringify(validateDraft(prior)) === JSON.stringify(draft)) {
    const saved = ctx.previous.assessment;
    return { changes: [...saved.changes], recheck: [...saved.recheck], missing: saved.issues.includes(approvalIssue) };
  }
  const all = () => reviewTargets(draft).forEach(c => recheck.add(c.id));
  const content = allRecords(ctx.info).map(r => r.title + '。' + requirementText(r)).join('。');
  const requested = [draft.scope, draft.handling?.next, ...draft.clauses.flatMap(c => [c.requirement, c.acceptance, c.next])]
    .join('。').replace(/(?:不|未|无需)(?:禁止|禁用)/g, '');
  if (/(?:显示|展示|提示)/.test(content) && !operationBan.test(content) && operationBan.test(requested)) {
    changes.push('原单仅明确显示或提示，新口径增加禁止操作或权限限制。');
    all();
  }
  if (/只(?:改|修改|调整)列表|不(?:改|修改|调整)导出|导出(?:保持)?不变/.test(content) &&
      /(?:同步|修改|调整|改造)导出|导出(?:也要|需要|同步|增加|新增)/.test(requested)) {
    changes.push('原单限定为列表，本次新增导出同步，查询与导出都需要复核。');
    all();
  }
  const originalWarnings = changes.length;
  if (prior) {
    if (materialChanged(ctx)) {
      changes.push('原文或附件发生变化，需按新材料重核来源及业务范围。');
      all();
    }
    const fields = { hospital: '医院', campus: '院区', version: '产品版本', scope: '范围', excluded: '排除项', preserve: '保留行为' } as const;
    for (const k of Object.keys(fields) as (keyof typeof fields)[]) {
      if (prior[k] === draft[k]) continue;
      changes.push(fields[k] + '　' + (prior[k] || '未指定') + ' → ' + (draft[k] || '未指定'));
      all();
    }
    if (draft.handling) {
      const before = prior.handling?.route;
      if (!before && prior.clauses.some(c => c.route !== 'pending')) {
        changes.push('由旧版分项核对改为按本次范围核对，请确认开发范围。');
        all();
      } else if (before && before !== 'pending' && before !== draft.handling.route) {
        changes.push('处理方式　' + routes[before] + ' → ' + routes[draft.handling.route]);
        all();
      }
    }
    const old = new Map((draft.handling ? [] : prior.clauses).map(c => [c.id, c]));
    for (const c of draft.clauses) {
      const prev = old.get(c.id);
      if (!prev) {
        changes.push('新增 ' + c.id + '　' + c.requirement);
        recheck.add(c.id);
        continue;
      }
      old.delete(c.id);
      const compare = (name: string, before: string, after: string) => {
        if (before === after) return;
        changes.push(c.id + ' ' + name + '　' + before + ' → ' + after);
        recheck.add(c.id);
      };
      compare('业务要求', prev.requirement, c.requirement);
      compare('验收口径', prev.acceptance, c.acceptance);
      if (prev.route !== 'pending') compare('处理方式', routes[prev.route], routes[c.route]);
    }
    for (const c of old.values()) {
      changes.push('移除 ' + c.id + '　' + c.requirement);
      all();
    }
  }
  const changed = changes.length > originalWarnings;
  const unresolved = ctx.previous?.assessment.issues.includes(approvalIssue);
  if (unresolved && !changed) {
    for (const change of ctx.previous!.assessment.changes) if (!changes.includes(change)) changes.push(change);
    for (const id of ctx.previous!.assessment.recheck) recheck.add(id);
  }
  const needsConfirmation = changed || unresolved ||
    (originalWarnings > 0 && !(prior && filled(prior.confirmedBy) && meaningful(prior.reason) &&
      prior.confirmedBy === draft.confirmedBy && prior.reason === draft.reason));
  const confirmed = filled(draft.confirmedBy) && meaningful(draft.reason) &&
    (!(changed || unresolved) || !prior || prior.reason !== draft.reason || !prior.confirmedBy);
  if (changes.length && confirmed) changes.push('变更确认　' + draft.confirmedBy + ' · ' + draft.reason);
  return { changes, recheck: [...recheck], missing: !!needsConfirmation && !confirmed };
}

// Track evidence independently of clause IDs. Reopening and saving a pending
// draft (including temporarily clearing a field) must not revive old proof.
function evidenceKeys(c: Handling, ctx?: ReviewContext) {
  const hash = (s: string) => createHash('sha256').update(s).digest('hex');
  const keys: string[] = [];
  if (localBasis(c.basis)) keys.push(hash('basis:' + c.basis.normalize('NFKC').replace(/\s/g, '')));
  const ref = c.reference;
  if (ref) {
    const entry = ctx?.entries.find(e => e.key === ref.key && e.revision === ref.revision);
    if (!ctx || (entry && entry.kind !== 'manual' && (entry.kind !== 'dependency' || c.route === 'collaboration'))) {
      keys.push(hash('ref:' + JSON.stringify([ref.key, ref.revision])));
    }
  }
  return keys;
}

export function assess(ctx: ReviewContext, input: SpecDraft): Assessment {
  const draft = validateDraft(input);
  const { changes, recheck, missing } = describeChanges(ctx, draft);
  const issues = attachmentIssues(ctx.info, draft.attachments);
  if (!filled(draft.hospital) || (ctx.info.hospital && draft.hospital !== ctx.info.hospital) || !siteMatches(ctx.site, draft)) {
    issues.push('医院、院区或产品版本与核验目标不一致，请确认当前归属。');
  }
  if (!filled(draft.version)) issues.push('请填写本院产品版本。');
  if (!filled(draft.scope) || !filled(draft.preserve)) issues.push('请填写本次范围和需要保留的行为。');
  if (draft.handling && draft.scope.includes('请拆分并核实原单剩余要求'))
    issues.push('旧版未收录完整需求，请对照原单补全本次范围。');
  if (missing) issues.push(approvalIssue);

  const prior = ctx.previous?.draft;
  const invalidated = new Set(ctx.previous?.assessment.invalidated ?? []);
  if (prior && (!siteMatches(prior, draft) || materialChanged(ctx))) {
    for (const old of reviewTargets(prior)) for (const key of evidenceKeys(old)) invalidated.add(key);
  }
  const targets = reviewTargets(draft);
  const lines = targets.map((c, index) => {
    const keys = evidenceKeys(c, ctx);
    const stale = keys.length > 0 && keys.every(key => invalidated.has(key));
    const line = evaluateLine(ctx, draft, c, stale, draft.clauses[index]);
    for (const message of line.issues) issues.push(draft.handling ? message : c.id + '　' + message);
    return line;
  });
  const checklist: string[] = [];
  const coordination: string[] = [];
  const gaps: string[] = [];
  for (const [index, line] of lines.entries()) {
    const c = targets[index], legacy = draft.clauses[index];
    const item = legacy ? legacy.id + ' · ' + legacy.requirement + ' · ' + legacy.owner : draft.scope;
    if (line.result === 'configuration') {
      checklist.push([item, [draft.hospital, draft.campus, draft.version].filter(Boolean).join(' · '),
        ...line.sources, '建议　' + c.next, ...(legacy ? ['核对　' + legacy.acceptance] : []), '回退　' + c.rollback].join('\n'));
    } else if (line.result === 'collaboration') {
      coordination.push([item, ...line.sources, '待协调　' + c.next, ...(legacy ? ['回填条件　' + legacy.acceptance] : [])].join('\n'));
    } else if (line.result === 'development') gaps.push(line.id);
  }
  // A pending decision or an unresolved product dependency blocks the entire
  // automatic preparation. Only explicit, fully verified gaps can ever appear.
  const conclusion = issues.length ? 'pending' : coordination.length ? 'collaboration'
    : gaps.length && checklist.length ? 'partial' : gaps.length ? 'development' : 'configuration';
  return {
    conclusion, lines, issues, checklist, coordination, changes, recheck,
    ...(invalidated.size ? { invalidated: [...invalidated] } : {}),
    development: conclusion === 'partial' || conclusion === 'development' ? gaps : [],
  };
}
