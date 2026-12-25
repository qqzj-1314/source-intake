import { BUILT_IN_PROMPTS, DEFAULT_ROUTES, KIND_TEXT, KINDS, STATUS_TEXT } from './constants.ts';
import type {
  BosInputs, LinkedRequirementSpec, ProjectDraft, ProjectListItem, ProjectRule, RemoteManifest,
  RequirementFields, RouteKind, SourceEntry, ConflictStrategy,
} from './types.ts';

export function randomId(): string {
  const c = (globalThis as any).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `id-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export function customPromptId(): string {
  const c = (globalThis as any).crypto;
  if (c?.randomUUID) return 'custom-' + c.randomUUID();
  return 'custom-' + 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, ch => {
    const r = Math.floor(Math.random() * 16);
    const v = ch === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export function normalizeRoot(value: unknown): string {
  return String(value || '').trim().replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

export function basename(value: unknown): string {
  const parts = String(value || '').trim().split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

export function extensionKind(name: unknown): string {
  const match = /\.([^.\\/]+)$/.exec(String(name || ''));
  if (!match) return '';
  const ext = `.${match[1].toLowerCase()}`;
  return KINDS.find(kind => ext === `.${kind}`) || '';
}

export function hongKongDate(offsetDays = 0): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Hong_Kong', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(Date.now() + offsetDays * 86_400_000));
  const values: Record<string, string> = {};
  for (const part of parts) values[part.type] = part.value;
  return `${values.year}-${values.month}-${values.day}`;
}

export function defaultBosInputs(): BosInputs {
  return { id: '', tuser: '', tgroup: '', date: hongKongDate(0), date2: hongKongDate(1), title: '' };
}

export function parseBosIds(raw: unknown): string[] {
  const tokens = String(raw || '').split(/[\s,，、;；]+/).map(token => token.trim()).filter(Boolean);
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    if (!/^-?\d+$/.test(token)) throw new Error('BOS 需求序号必须为整数；多个序号可用中英文逗号、空格、顿号或分号分隔。');
    if (seen.has(token)) continue;
    seen.add(token);
    ids.push(token);
  }
  if (ids.length > 20) throw new Error('一次最多查询 20 个 BOS 需求序号，请分批查询或减少重复。');
  return ids;
}

export type BosQueryPlan =
  | { kind: 'single'; ids: string[]; args: Record<string, unknown> }
  | { kind: 'multi'; ids: string[] }
  | { kind: 'filter'; ids: string[]; args: Record<string, unknown> };

export function buildBosQuery(inputs: BosInputs): BosQueryPlan {
  const rawId = inputs.id.trim();
  if (rawId) {
    const ids = parseBosIds(rawId);
    if (!ids.length) throw new Error('请至少输入一个需求序号。');
    if (ids.length === 1) return { kind: 'single', ids, args: { id: ids[0], limit: 20 } };
    return { kind: 'multi', ids };
  }
  const tuser = inputs.tuser.trim();
  const tgroup = inputs.tgroup.trim();
  if (!tuser && !tgroup) throw new Error('非序号查询至少填写接受人或接受组。');
  const date = inputs.date.trim() || hongKongDate(0);
  const date2 = inputs.date2.trim() || hongKongDate(1);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{4}-\d{2}-\d{2}$/.test(date2) || date > date2) {
    throw new Error('请输入有效的 YYYY-MM-DD 日期范围，且开始日期不晚于截止日期。');
  }
  return { kind: 'filter', ids: [], args: { tuser, tgroup, title: inputs.title.trim(), date, date2, datetype: '创建时间', limit: 20 } };
}

export function normalizeBosRequirement(record: any): RequirementFields {
  if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error('BOS 结果记录格式无效。');
  const id = record['需求号'];
  if (typeof id !== 'number' || !Number.isFinite(id)) throw new Error('BOS 结果核心字段无效：需求号。');
  for (const field of ['标题', '描述', '操作时间']) {
    if (typeof record[field] !== 'string') throw new Error(`BOS 结果核心字段无效：${field}。`);
  }
  if (!record['标题'].trim()) throw new Error('BOS 结果核心字段无效：标题。');
  if (!record['操作时间'].trim()) throw new Error('BOS 结果核心字段无效：操作时间。');
  return {
    system: 'BOS', id: String(id), title: record['标题'], description: record['描述'],
    updated_at: record['操作时间'], url: '',
    prompt: '',
  };
}

export function linkedModeOf(draft: ProjectDraft): boolean {
  return draft.linkedRequirements.length > 0;
}

export function linkedTitle(linked: Array<{ id: string; title: string }>): string {
  return linked.map(item => `${item.id} · ${item.title}`).join('；').slice(0, 500);
}

export function linkedDescription(linked: Array<{ id: string; title: string; updated_at?: string }>): string {
  const lines = linked.map(item => `${item.id} · ${item.title}（操作时间：${item.updated_at || '未提供'}）`);
  return [`并列关联 ${linked.length} 条 BOS 需求：`, ...lines].join('\n').slice(0, 20000);
}

export function linkedUpdatedAt(linked: Array<{ updated_at?: string }>): string {
  return linked.map(item => String(item.updated_at || '')).filter(Boolean).sort().at(-1) || '';
}

export function linkedRequirementPayload(linked: RequirementFields[]): LinkedRequirementSpec[] {
  return linked.map(item => ({
    system: 'BOS', id: item.id, title: item.title, description: item.description,
    updated_at: item.updated_at, url: item.url || '',
  }));
}

export function prefixedMaterialFilename(requirementId: string, filename: unknown): string {
  const base = String(filename || '').trim() || 'BOS附件';
  const prefix = `${requirementId}-`;
  return base.startsWith(prefix) ? base : `${prefix}${base}`;
}

export function uniqueAttachmentFilename(baseName: unknown, used: Set<string>): string {
  const cleaned = String(baseName || '').trim() || 'BOS附件';
  const dot = cleaned.lastIndexOf('.');
  const stem = dot > 0 ? cleaned.slice(0, dot) : cleaned;
  const ext = dot > 0 ? cleaned.slice(dot) : '';
  let candidate = cleaned;
  let index = 2;
  while (used.has(candidate.normalize('NFC').toLowerCase())) {
    candidate = `${stem}-${index}${ext}`;
    index++;
  }
  used.add(candidate.normalize('NFC').toLowerCase());
  return candidate;
}

export function sourceLabel(entry: SourceEntry): string {
  if (entry.remoteName) return `远程拉取 · ${entry.remoteName}（${entry.remoteProject || '远程'} · 本机名：${entry.filename || basename(entry.path)}）`;
  if (entry.bosAuto) {
    const kind = entry.bosKind === 'snapshot' ? 'BOS 原始记录' : 'BOS 附件';
    const tag = entry.bosLinked ? `（需求 ${entry.bosRequirementId}）` : '';
    return `${kind}${tag} · ${entry.filename || basename(entry.path)}`;
  }
  if (entry.pastedImage) return `粘贴图片 #${entry.number} · ${basename(entry.path)}`;
  return entry.kind === 'path' ? entry.path : `粘贴内容 #${entry.number}（${entry.text.length} 字符）`;
}

export function sourceViewFields(entry: SourceEntry) {
  const item = entry.preview || {};
  const status = item.status || item.final_status || '';
  const kind = item.kind || (entry.role === 'attachment' ? 'attachment' : extensionKind(entry.filename || entry.destination || entry.path));
  const notes: string[] = [];
  if (item.destination) notes.push(`目标：${item.destination}`);
  if (item.filename) notes.push(`文件名：${item.filename}`);
  for (const note of item.notes || []) notes.push(String(note));
  if (item.error) notes.push(String(item.error));
  return {
    kindText: KIND_TEXT[kind] || kind || '—',
    status,
    statusText: STATUS_TEXT[status] || status || '待预览',
    notesText: notes.join('；'),
    notesError: ['pending', 'invalid', 'conflict', 'failed', 'rollback-failed'].includes(status),
  };
}

export function planBlocked(plan: Record<string, any> | undefined): boolean {
  const summary = plan?.summary || {};
  return Boolean(plan?.work_package?.exists) || (summary.pending || 0) + (summary.invalid || 0) + (summary.conflict || 0) > 0;
}

export function planSummaryText(plan: Record<string, any>, conflict: ConflictStrategy): string {
  const summary = plan.summary || {};
  const parts = [`共 ${summary.total || 0} 项`, `可导入 ${summary.ready || 0}`];
  if (summary.same) parts.push(`内容一致 ${summary.same}`);
  if (summary.exists) parts.push(`同名文件 ${summary.exists}`);
  if (summary.pending) parts.push(`待补充 ${summary.pending}`);
  if (summary.invalid) parts.push(`无效 ${summary.invalid}`);
  if (summary.conflict) parts.push(`目标重复 ${summary.conflict}`);
  let text = `预览完成：${parts.join('，')}。`;
  if (summary.exists) text += ` 同名文件将按“${conflict === 'backup-replace' ? '备份后替换' : '默认跳过'}”处理。`;
  if (!plan.root_exists) text += ' 项目目录将在导入时创建。';
  if (plan.work_package?.enabled) text += ` 需求目录：${plan.work_package.relative_dir}，包含阅读入口和修改说明。`;
  if ((summary.pending || 0) + (summary.invalid || 0) + (summary.conflict || 0) > 0) {
    text += ' 需要先修正待补充/无效/冲突项并重新预览，整批导入会被阻止。';
  }
  if (plan.warnings?.length) text += ` 警告：${plan.warnings.join('；')}`;
  return text;
}

export function draftSummary(draft: ProjectDraft): { text: string; tone: string } {
  if (draft.preview && !draft.summaryOverride) {
    return { text: planSummaryText(draft.preview.plan, draft.conflict), tone: draft.preview.blocked ? 'warn' : 'ok' };
  }
  if (draft.summaryOverride) return draft.summaryOverride;
  if (draft.preview) return { text: planSummaryText(draft.preview.plan, draft.conflict), tone: draft.preview.blocked ? 'warn' : 'ok' };
  return { text: '尚未预览。', tone: '' };
}

export function projectBaseRevision(settings: { projects?: Record<string, ProjectRule>; project_revisions?: Record<string, string> } | null | undefined, root: string): string {
  if (!settings) return '';
  const projects = settings.projects || {};
  const targetKey = normalizeRoot(root);
  const entryKey = Object.keys(projects).find(k => normalizeRoot(projects[k]?.root) === targetKey);
  if (!entryKey) return '';
  const revs = settings.project_revisions;
  return revs && typeof revs[entryKey] === 'string' ? revs[entryKey] : '';
}

export function createDefaultDraft(rootText: string, project: ProjectRule | undefined, defaults: { profile: 'hisui' | 'flat'; routes: Record<RouteKind, string> }, baseProjectRevision = ''): ProjectDraft {
  const profile = project ? (project.profile === 'flat' ? 'flat' : 'hisui') : (defaults.profile === 'flat' ? 'flat' : 'hisui');
  const baseRoutes = profile === 'flat' ? DEFAULT_ROUTES.flat : { ...defaults.routes };
  return {
    baseProjectRevision,
    root: rootText,
    rootInput: rootText,
    projectName: project?.project_name || basename(rootText) || '',
    profile,
    routes: { ...baseRoutes, ...(project?.routes || {}) },
    clsLayout: project?.cls_layout === 'fullname' ? 'fullname' : 'package',
    sessionId: randomId(),
    nextSourceId: 1,
    nextItemVersion: 1,
    conflict: 'skip',
    requirement: { system: 'manual', id: '', title: '', description: '', url: '', prompt: '', updated_at: '' },
    requirementOrigin: null,
    originNote: '',
    linkedRequirements: [],
    bosInputs: defaultBosInputs(),
    bosResults: [],
    bosSelected: -1,
    bosMultiMode: false,
    bosBusy: false,
    bosRevision: 0,
    bosApplyRevision: 0,
    bosStatus: '',
    bosStatusError: false,
    bosMaterialStatus: '',
    bosMaterialError: false,
    sources: [],
    remoteManifest: null,
    remoteSelected: [],
    remoteSearch: '',
    remoteMatchInput: '',
    remoteStatus: '',
    remoteStatusError: false,
    remoteReqProject: '',
    remoteReqNamespace: '',
    remoteReqPatterns: '',
    remoteReqStatus: '',
    remoteReqError: false,
    pasteText: '',
    pasteFilename: '',
    pasteBoxHidden: true,
    historyQuery: '',
    historyResponse: null,
    preview: null,
    summaryOverride: null,
    importResult: null,
    importInputRoot: '',
    promptTarget: null,
    targetRoot: '',
    selectedTicket: null,
    promptText: '',
    codeView: { batchId: 0, items: [], index: 0 },
    treeExpanded: [],
  };
}

export function findProjectRule(projects: Record<string, ProjectRule> | undefined, root: string): ProjectRule | undefined {
  const key = normalizeRoot(root);
  if (!key || !projects) return undefined;
  return Object.values(projects).find(project => project && normalizeRoot(project.root) === key);
}

export function collectSavedProjects(settings: SettingsDataLike): ProjectListItem[] {
  const list: Array<{ root: string; name: string; label?: string; key: string }> = [];
  const seen = new Set<string>();
  for (const project of Object.values(settings?.projects || {})) {
    if (!project || typeof project.root !== 'string' || !project.root.trim()) continue;
    const key = normalizeRoot(project.root);
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({ root: project.root, name: project.project_name?.trim() || basename(project.root), key });
  }
  for (const root of settings?.recent_roots || []) {
    if (typeof root !== 'string' || !root.trim()) continue;
    const key = normalizeRoot(root);
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({ root, name: basename(root), key });
  }
  const counts = new Map<string, number>();
  for (const item of list) {
    const key = item.name.toLowerCase();
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  for (const item of list) {
    const key = item.name.toLowerCase();
    item.label = (counts.get(key) || 0) > 1 ? `${item.name} · ${parentFolderName(item.root) || item.root}` : item.name;
  }
  return list as ProjectListItem[];
}

type SettingsDataLike = { projects?: Record<string, ProjectRule>; recent_roots?: string[] } | null;

function parentFolderName(root: string): string {
  const parts = String(root || '').replace(/[\\/]+$/, '').split(/[\\/]+/).filter(Boolean);
  return parts.length > 1 ? parts[parts.length - 2] : '';
}

export function buildDraftRequest(draft: ProjectDraft, empty = false) {
  if (!draft.root.trim()) throw new Error('请先选择或输入项目目录。');
  const linkedActive = linkedModeOf(draft);
  const sources = (empty ? [] : draft.sources).map(entry => {
    const spec: Record<string, any> = entry.kind === 'path' ? { path: entry.path } : { text: entry.text };
    spec.role = entry.role || 'source';
    if (entry.filename.trim()) spec.filename = entry.filename.trim();
    if (entry.destination.trim()) spec.destination = entry.destination.trim();
    if (entry.kind === 'path' && (entry.remoteSession || entry.remoteName)) spec.remote_utf8 = true;
    if (linkedActive && entry.bosAuto && entry.bosRequirementId) spec.requirement_id = String(entry.bosRequirementId);
    return spec;
  });
  let requirement: Record<string, any>;
  if (linkedActive) {
    const linked = draft.linkedRequirements.map(item => item.requirement);
    requirement = {
      system: 'BOS',
      id: linked.map(item => item.id).join(','),
      title: linkedTitle(linked),
      description: linkedDescription(linked),
      url: '',
      updated_at: linkedUpdatedAt(linked),
      prompt: draft.requirement.prompt || '',
      linked_requirements: linkedRequirementPayload(linked),
    };
  } else {
    requirement = { ...draft.requirement };
  }
  return {
    session_id: draft.sessionId,
    root: draft.root.trim(),
    project_name: draft.projectName.trim(),
    profile: draft.profile,
    routes: Object.fromEntries(KINDS.map(kind => [kind, draft.routes[kind] ?? ''])),
    cls_layout: draft.clsLayout,
    requirement,
    sources,
    work_package: true,
  };
}

export function renderPromptText(body: string, target: Record<string, string> | null): string {
  if (!target) return '';
  return body.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (raw, key) => Object.prototype.hasOwnProperty.call(target, key) ? target[key] : raw);
}

export function formatRemoteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MiB`;
}

export function formatRemoteExpiry(seconds: number | undefined): string {
  try { return new Date(Number(seconds) * 1000).toLocaleString('zh-CN', { hour12: false }); }
  catch { return String(seconds); }
}

export function filteredRemoteFiles(manifest: RemoteManifest | null, search: string) {
  const files = manifest?.files || [];
  const q = search.trim().toLowerCase();
  if (!q) return files;
  return files.filter(file => file.name.toLowerCase().includes(q) || file.filename.toLowerCase().includes(q));
}

export function foreignRemoteSourceCount(sources: SourceEntry[], session: string): number {
  return sources.filter(entry => entry.remoteSession && entry.remoteSession !== session).length;
}

export function remoteBatchBlockReason(sources: SourceEntry[], session: string, incomingCount: number): string | null {
  const foreignCount = foreignRemoteSourceCount(sources, session);
  if (foreignCount > 0) {
    return `来源清单中仍有 ${foreignCount} 项其他批次的远程来源（会话不同），请先删除该批远程来源或完成导入后再拉取；不会删除手工来源。`;
  }
  if (incomingCount < 1) return '请先勾选或匹配要拉取的远程文件。';
  return null;
}

export function chosenTemplateById(id: string, templates: Array<{ id: string; name: string; body: string }>) {
  return templates.find(t => t.id === id) || BUILT_IN_PROMPTS.find(t => t.id === id) || BUILT_IN_PROMPTS[0];
}
