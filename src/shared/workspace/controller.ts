import { ALL_TAB_IDS, BUILT_IN_PROMPTS, DEFAULT_ROUTES, IMAGE_NAME, KINDS, STATUS_TEXT } from './constants.ts';
import { defaultTabPreferences, normalizeTabPreferences, type WorkspaceTabPreferences } from './tab-preferences.ts';
import {
  basename, buildBosQuery, buildDraftRequest, chosenTemplateById, createDefaultDraft, customPromptId, projectBaseRevision,
  draftSummary, findProjectRule, filteredRemoteFiles, foreignRemoteSourceCount, hongKongDate,
  linkedDescription, linkedModeOf, linkedTitle, linkedUpdatedAt, normalizeBosRequirement, normalizeRoot,
  planBlocked, prefixedMaterialFilename, randomId, remoteBatchBlockReason, renderPromptText, sourceLabel,
  uniqueAttachmentFilename, formatRemoteExpiry,
} from './helpers.ts';
import type {
  BosInputs, ConflictStrategy, ImagePreviewModal, LinkedBosItem, ProjectDraft, ProjectListItem,
  PromptPreferences, PromptTemplate, RequirementFields, RouteKind, SourceEntry, SourceRole,
  ToolCallRaw, WorkspaceState, CodeViewItem, HistoryItem, RemoteManifest,
} from './types.ts';

export type ImagePasteFile = {
  type: string;
  size: number;
  readDataUrl(): Promise<string>;
};

function emptyCodeContent(): WorkspaceState['codeContent'] {
  return { key: '', kind: 'empty', text: '', dataUrl: '', meta: '', label: '', fullPath: '', originText: '', loading: false, error: '' };
}

function defaultPromptPreferences(): PromptPreferences {
  return { remember: true, selected: 'general', templates: [], revision: '' };
}

export class WorkspaceController {
  private _state: WorkspaceState;
  private listeners = new Set<() => void>();
  private callToolRaw: ToolCallRaw;
  private epoch = 0;
  private busyToken = 0;
  private codeSeq = 0;
  private imageSeq = 0;
  private batchSeq = 1;
  private promptSaveQueue: Promise<unknown> = Promise.resolve();
  private backgroundTasks = new Set<Promise<unknown>>();

  private trackBackground(promise: Promise<unknown>) {
    this.backgroundTasks.add(promise);
    void promise.finally(() => this.backgroundTasks.delete(promise));
  }

  async flushBackgroundTasks(): Promise<void> {
    while (this.backgroundTasks.size) await Promise.allSettled([...this.backgroundTasks]);
  }
  private pasteQueue: Array<{ epoch: number; key: string; files: ImagePasteFile[] }> = [];
  private processingPaste = false;

  private tabPreferences: WorkspaceTabPreferences;

  constructor(callToolRaw: ToolCallRaw, options: { initialRoot?: string; tabPreferences?: WorkspaceTabPreferences } = {}) {
    this.callToolRaw = callToolRaw;
    this.tabPreferences = normalizeTabPreferences(options.tabPreferences ?? defaultTabPreferences());
    const initialRoot = options.initialRoot ?? '';
    const initialDraft = createDefaultDraft(initialRoot, undefined, { profile: 'hisui', routes: DEFAULT_ROUTES.hisui });
    const key = normalizeRoot(initialRoot);
    this._state = {
      ready: false,
      busy: false,
      connectionLabel: '连接中',
      statusText: '',
      statusError: false,
      settings: null,
      defaults: { profile: 'hisui', routes: { ...DEFAULT_ROUTES.hisui }, cls_layout: 'package' },
      promptPreferences: defaultPromptPreferences(),
      selectedTemplateId: 'general',
      promptStatus: '',
      promptWarning: '',
      promptSaving: false,
      orcaLaunchStates: {},
      remoteConfigHint: '正在读取本机远程拉取配置…',
      bosConnectionText: '正在读取配置状态…',
      bosConfigured: false,
      bosConnected: false,
      activeKey: key,
      drafts: { [key]: initialDraft },
      tabs: { open: [...this.tabPreferences.defaultOpenTabs], active: this.tabPreferences.defaultActiveTab },
      panes: { leftCollapsed: false, rightCollapsed: false },
      projectNotice: '',
      codeContent: emptyCodeContent(),
      codeViewRevision: 0,
      imagePreview: null,
      treeRefreshTick: 0,
    };
  }

  getSnapshot = (): WorkspaceState => this._state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private emit(patch?: Partial<WorkspaceState>) {
    this._state = { ...this._state, ...patch };
    for (const listener of [...this.listeners]) listener();
  }

  private commitDraft(patch: Partial<ProjectDraft>, key = this._state.activeKey) {
    const current = this._state.drafts[key];
    if (!current) return;
    const nextDraft = { ...current, ...patch };
    this.emit({ drafts: { ...this._state.drafts, [key]: nextDraft } });
  }

  private commitDraftFrom(key: string, updater: (draft: ProjectDraft) => Partial<ProjectDraft>) {
    const current = this._state.drafts[key];
    if (!current) return;
    this.commitDraft(updater(current), key);
  }

  draft(): ProjectDraft {
    return this._state.drafts[this._state.activeKey];
  }

  summary(draft = this.draft()): { text: string; tone: string } {
    return draftSummary(draft);
  }

  projectList(): ProjectListItem[] {
    const settings = this._state.settings;
    const list: ProjectListItem[] = [];
    const seen = new Set<string>();
    for (const project of Object.values(settings?.projects || {})) {
      if (!project?.root?.trim()) continue;
      const key = normalizeRoot(project.root);
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({ root: project.root, name: project.project_name?.trim() || basename(project.root), label: '', key });
    }
    for (const root of settings?.recent_roots || []) {
      if (!root?.trim()) continue;
      const key = normalizeRoot(root);
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({ root, name: basename(root), label: '', key });
    }
    const counts = new Map<string, number>();
    for (const item of list) counts.set(item.name.toLowerCase(), (counts.get(item.name.toLowerCase()) || 0) + 1);
    for (const item of list) {
      item.label = (counts.get(item.name.toLowerCase()) || 0) > 1
        ? `${item.name} · ${parentFolder(item.root) || item.root}` : item.name;
    }
    return list;
  }

  private async call(name: string, args: Record<string, unknown> = {}): Promise<any> {
    const res = await this.callToolRaw(name, args);
    if (res?.isError) throw new Error(res.content?.[0]?.text || '操作失败，请重试。');
    if (res && res.structuredContent !== undefined) return res.structuredContent;
    const text = res?.content?.find?.((item: any) => item?.type === 'text')?.text;
    if (typeof text === 'string') {
      try { return JSON.parse(text); } catch { return text; }
    }
    return res;
  }

  private setStatus(text: string, error = false, key = this._state.activeKey) {
    this.emit({ statusText: text, statusError: error });
    void key;
  }

  private beginBusy(): number {
    const token = ++this.busyToken;
    this.emit({ busy: true });
    return token;
  }

  private endBusy(token: number) {
    if (token !== this.busyToken) return;
    this.emit({ busy: false });
  }

  private isCurrent(token: number, epoch: number, key?: string): boolean {
    if (token !== this.busyToken || epoch !== this.epoch || !this._state.ready) return false;
    if (key !== undefined && key !== this._state.activeKey) return false;
    return true;
  }

  private initPromise: Promise<void> | null = null;

  init(): Promise<void> {
    if (!this.initPromise) this.initPromise = this.runInit();
    return this.initPromise;
  }

  private async runInit(): Promise<void> {
    try {
      const data = await this.call('panel_state', {});
      const settings = data.settings || { recent_roots: [], projects: {}, warnings: [] };
      const defaults = data.defaults || this._state.defaults;
      const prefs: PromptPreferences = data.prompt_preferences || defaultPromptPreferences();
      this._state = { ...this._state, defaults };
      const initialSavedRoot = settings.recent_roots?.[0] || (Object.values(settings.projects || {}) as Array<{ root?: string }>)[0]?.root || '';
      const targetRoot = initialSavedRoot || this.draft().root;
      const key = normalizeRoot(targetRoot);
      const fresh = createDefaultDraft(targetRoot, findProjectRule(settings.projects, targetRoot), defaults, projectBaseRevision(settings, targetRoot));
      this.emit({
        ready: true,
        connectionLabel: '已连接',
        settings,
        promptPreferences: prefs,
        selectedTemplateId: prefs.selected,
        bosConfigured: false,
        drafts: { [key]: fresh },
        activeKey: key,
        statusText: settings.warnings?.length ? settings.warnings.join('；') : '请选择项目目录并添加来源；预览不会写入文件。',
        statusError: false,
      });
      void this.refreshBosStatus();
      void this.refreshRemoteStatus();
    } catch (error) {
      this.emit({ connectionLabel: '未连接', ready: false });
      this.setStatus(`连接失败：${messageOf(error)}`, true);
    }
  }

  dispose() {
    this.epoch++;
    this.busyToken++;
    this.bosInvalidateAll();
    this.listeners.clear();
  }

  private bosInvalidateAll() {
    for (const [k, d] of Object.entries(this._state.drafts)) {
      if (d.bosBusy) this._state.drafts[k] = { ...d, bosBusy: false, bosRevision: d.bosRevision + 1 };
    }
  }

  async refreshBosStatus(): Promise<void> {
    try {
      const status = await this.call('panel_bos_status', {});
      const configured = Boolean(status?.configured);
      const connected = Boolean(status?.connected);
      this.emit({
        bosConfigured: configured,
        bosConnected: connected,
        bosConnectionText: !configured ? 'BOS 未配置；可在右上角“设置”中填写凭据，也可继续手工填写。' : connected ? 'BOS 已连接；仅执行只读查询。' : 'BOS 已配置，尚未连接；首次查询才连接。',
      });
    } catch (error) {
      this.emit({ bosConnectionText: `BOS 状态读取失败：${messageOf(error)}；仍可手工填写。` });
    }
  }

  async refreshRemoteStatus(): Promise<void> {
    try {
      const info = await this.call('panel_remote_status', {});
      this.emit({ remoteConfigHint: info?.message || (info?.configured ? '已找到本机远程拉取配置。' : '未配置远程拉取。') });
    } catch (error) {
      this.emit({ remoteConfigHint: `读取远程拉取配置状态失败：${messageOf(error)}` });
    }
  }

  // ---------- Tabs & panes ----------

  activateTab(id: string): void {
    if (!(id in TAB_ID_LOOKUP)) return;
    const open = this._state.tabs.open.includes(id) ? this._state.tabs.open : [...this._state.tabs.open, id];
    this.emit({ tabs: { open, active: id } });
    if (id === 'paste') this.commitDraft({ pasteBoxHidden: false });
  }

  closeTab(id: string): void {
    if (!this._state.tabs.open.includes(id)) return;
    const open = this._state.tabs.open.filter(item => item !== id);
    const active = this._state.tabs.active === id ? (open.at(-1) || '') : this._state.tabs.active;
    this.emit({ tabs: { open, active } });
  }

  restoreDefaultTabs(): void {
    this.emit({ tabs: { open: [...this.tabPreferences.defaultOpenTabs], active: this.tabPreferences.defaultActiveTab } });
  }

  getTabOrder(): string[] {
    return [...this.tabPreferences.tabOrder];
  }

  applyWorkspacePreferences(prefs: WorkspaceTabPreferences): void {
    this.tabPreferences = normalizeTabPreferences(prefs);
    this.emit({
      tabs: {
        open: [...this.tabPreferences.defaultOpenTabs],
        active: this.tabPreferences.defaultActiveTab,
      },
    });
  }

  setTreeExpanded(rel: string, isExpanded: boolean): void {
    const d = this.draft();
    const next = new Set(d.treeExpanded);
    if (isExpanded) next.add(rel); else next.delete(rel);
    this.commitDraft({ treeExpanded: [...next] });
  }

  togglePane(side: 'left' | 'right'): void {
    this.emit({
      panes: {
        ...this._state.panes,
        ...(side === 'left' ? { leftCollapsed: !this._state.panes.leftCollapsed } : { rightCollapsed: !this._state.panes.rightCollapsed }),
      },
    });
  }

  // ---------- Projects, rules & drafts ----------

  private invalidationSummary(draft: ProjectDraft, message?: string): { text: string; tone: string } | null {
    if (draft.preview || draft.importResult?.ok || message) {
      return { text: message || '配置已变化，请重新预览。', tone: 'warn' };
    }
    return draft.summaryOverride && draft.summaryOverride.tone !== 'ok' ? draft.summaryOverride : null;
  }

  // Central invalidation helper: clears preview token, stale import result and every
  // source's old preview status AFTER applying patch.sources so callers cannot override it.
  private commitInvalidated(patch: Partial<ProjectDraft>, message?: string, key = this._state.activeKey): void {
    const current = this._state.drafts[key];
    if (!current) return;
    const mergedSources = patch.sources ?? current.sources;
    const sources = mergedSources.map(item => (item.preview ? { ...item, preview: null } : item));
    this.commitDraft({
      ...patch,
      sources,
      preview: null,
      importResult: null,
      summaryOverride: this.invalidationSummary(current, message),
    }, key);
  }

  invalidatePreview(message?: string): void {
    if (this._state.busy) return;
    this.commitInvalidated({});
  }

  switchProject(nextRoot: string, { silentStatus = false } = {}): boolean {
    if (this._state.busy) {
      this.setStatus('正在进行导入、拉取或收集操作，已保护当前批次并阻止项目切换；请完成后再切换项目。', true);
      return false;
    }
    const nextText = String(nextRoot || '').trim();
    const nextKey = normalizeRoot(nextText);
    if (nextKey === this._state.activeKey) {
      this.commitDraft({ root: nextText, rootInput: nextText });
      return true;
    }
    this.epoch++;
    this.busyToken++;
    this.codeSeq++;
    this.imageSeq++;
    const existing = this._state.drafts[nextKey];
    const isFresh = !existing;
    const draft = existing
      ? {
          ...existing,
          root: nextText,
          rootInput: nextText,
          preview: null,
          importResult: null,
          sources: existing.sources.map(s => (s.preview ? { ...s, preview: null } : s)),
          bosBusy: false,
          bosRevision: existing.bosRevision + 1,
          summaryOverride: { text: '切换项目后原预览已失效，请重新预览。', tone: '' },
        }
      : createDefaultDraft(nextText, findProjectRule(this._state.settings?.projects, nextText), this._state.defaults, projectBaseRevision(this._state.settings, nextText));
    const tabsActive = this._state.tabs.active;
    void tabsActive;
    this.emit({
      activeKey: nextKey,
      drafts: { ...this._state.drafts, [nextKey]: draft },
      codeContent: emptyCodeContent(),
      codeViewRevision: this._state.codeViewRevision + 1,
      imagePreview: null,
    });
    if (!silentStatus) this.setStatus(`已切换到项目：${nextText || '未填写路径'}；需求、来源、BOS、远端勾选与提示词目标均按项目隔离。`);
    return true;
  }

  setRootInput(value: string): void {
    if (this._state.busy) return;
    this.commitDraft({ rootInput: value });
  }

  commitTypedRoot(): void {
    if (this._state.busy) return;
    const d = this.draft();
    const next = d.rootInput.trim();
    if (!this._state.activeKey && next && !this._state.drafts[normalizeRoot(next)]) {
      const nextKey = normalizeRoot(next);
      const project = findProjectRule(this._state.settings?.projects, next);
      const profile = project?.profile === 'flat' ? 'flat' : d.profile;
      const routes = project ? { ...DEFAULT_ROUTES[profile], ...project.routes } : d.routes;
      const clsLayout = project?.cls_layout === 'fullname' ? 'fullname' : d.clsLayout;
      const projectName = project?.project_name || d.projectName || basename(next);
      const updated: ProjectDraft = { ...d, root: next, rootInput: next, projectName, profile, routes, clsLayout, baseProjectRevision: projectBaseRevision(this._state.settings, next), ...this.invalidDraftBasePatch(d) };
      this.emit({
        activeKey: nextKey,
        drafts: { ...this._state.drafts, [nextKey]: { ...updated, sources: updated.sources.map(s => s.preview ? { ...s, preview: null } : s) } },
      });
      return;
    }
    if (normalizeRoot(next) !== this._state.activeKey) {
      this.switchProject(next);
      const cur = this.draft();
      if (!cur.projectName.trim() && cur.root.trim()) this.commitDraft({ projectName: basename(cur.root) });
    } else if (next !== d.root) {
      this.commitInvalidated({ rootInput: next, root: next });
    } else {
      this.commitDraft({ rootInput: next });
    }
  }

  private invalidDraftBasePatch(draft: ProjectDraft, message?: string): Partial<ProjectDraft> {
    return { preview: null, importResult: null, summaryOverride: this.invalidationSummary(draft, message) };
  }

  async chooseDirectory(): Promise<void> {
    if (this._state.busy) return;
    const epoch = this.epoch;
    const token = this.beginBusy();
    try {
      const value = await this.call('panel_choose_directory', { initial: this.draft().root.trim() });
      if (token !== this.busyToken) return;
      void epoch;
      if (value?.canceled || !value?.path) {
        this.setStatus('已取消目录选择，未做任何更改。');
        return;
      }
      const chosen = value.path;
      this.endBusy(token);
      if (this.switchProject(chosen)) this.setStatus(`已选择目录：${chosen}；该项目的独立草稿已载入。`);
      return;
    } catch (error) {
      if (token === this.busyToken) this.setStatus(`选择目录失败：${messageOf(error)}`, true);
    } finally {
      this.endBusy(token);
    }
  }

  async pickDirectory(initial = ''): Promise<{ canceled: boolean; path: string | null }> {
    return this.call('panel_choose_directory', { initial: initial || this.draft().root.trim() });
  }

  async addProject({ root, name }: { root: string; name: string }): Promise<{ rootExists: boolean; notice: string }> {
    const cleanRoot = String(root || '').trim();
    if (!cleanRoot) throw new Error('请填写项目路径，或点击“选择目录…”。');
    const nameText = String(name || '').trim() || basename(cleanRoot);
    const existing = findProjectRule(this._state.settings?.projects, cleanRoot);
    const res = await this.saveProjectOnce({
      root: cleanRoot,
      project_name: nameText,
      profile: existing?.profile || this._state.defaults.profile || 'hisui',
      routes: existing?.routes || { ...this._state.defaults.routes },
      cls_layout: existing?.cls_layout || this._state.defaults.cls_layout || 'package',
    }, projectBaseRevision(this._state.settings, cleanRoot));
    const settings = res.settings || this._state.settings;
    const newBaseRev = projectBaseRevision(settings, cleanRoot);
    const nextKey = normalizeRoot(cleanRoot);
    if (!this._state.drafts[nextKey]) {
      this.emit({ drafts: { ...this._state.drafts, [nextKey]: createDefaultDraft(cleanRoot, findProjectRule(settings.projects, cleanRoot), this._state.defaults, newBaseRev) } });
    } else {
      this.commitDraft({ baseProjectRevision: newBaseRev }, nextKey);
    }
    this.switchProject(cleanRoot);
    const notice = res.root_exists === false
      ? '已保存项目配置；目录尚未创建，预览不会创建目录（将在导入时创建）。'
      : '已保存并打开项目。';
    this.emit({ projectNotice: notice });
    this.setStatus(notice, res.root_exists === false);
    return { rootExists: res.root_exists !== false, notice };
  }

  private async saveProjectOnce(input: Record<string, any>, expectedProjectRevision: string): Promise<any> {
    const payload: Record<string, any> = {
      ...input,
      expected_revision: this._state.settings?.revision ?? '',
      expected_project_revision: expectedProjectRevision,
    };
    try {
      const res = await this.call('panel_save_settings', payload);
      if (res?.settings) this.emit({ settings: res.settings });
      return res;
    } catch (error) {
      // Never blindly retry and overwrite another process's edit to the same project.
      // Reloading global settings never upgrades the draft's bound baseProjectRevision.
      if (/已在其他进程修改|其他窗口写入/.test(messageOf(error))) await this.reloadSettingsOnly();
      throw error;
    }
  }

  private async reloadSettingsOnly(): Promise<void> {
    try {
      const data = await this.call('panel_state', {});
      if (data?.settings) this.emit({ settings: data.settings });
    } catch { /* Keep previous settings on refresh failure. */ }
  }

  async saveSettings(): Promise<boolean> {
    const key = this._state.activeKey;
    const d = this.draft();
    if (!d.root.trim()) return false;
    try {
      await this.saveProjectOnce({
        root: d.root.trim(),
        project_name: d.projectName.trim(),
        profile: d.profile,
        routes: Object.fromEntries(KINDS.map(kind => [kind, (d.routes[kind] || '').trim()])),
        cls_layout: d.clsLayout,
      }, d.baseProjectRevision);
      // Only the successfully saved draft advances its own base revision.
      this.commitDraft({ baseProjectRevision: projectBaseRevision(this._state.settings, d.root) }, key);
      return true;
    } catch (error) {
      this.setStatus(`目录规则保存失败：${messageOf(error)}（未覆盖其他窗口的修改；如需基于最新规则编辑，请点击“重新读取最新项目规则”）`, true);
      return false;
    }
  }

  // Explicit user action to adopt the latest persisted rules and revision baseline for
  // this project. Never called implicitly by background saves or global refreshes.
  async reloadProjectRules(): Promise<void> {
    if (this._state.busy) return;
    const key = this._state.activeKey;
    const d = this.draft();
    if (!d.root.trim()) return;
    try {
      const data = await this.call('panel_state', {});
      const settings = data?.settings || this._state.settings;
      if (data?.settings) this.emit({ settings: data.settings });
      const project = findProjectRule(settings?.projects, d.root);
      const profile = project ? (project.profile === 'flat' ? 'flat' : 'hisui') : d.profile;
      const routes = project ? { ...DEFAULT_ROUTES[profile], ...(project.routes || {}) } : d.routes;
      this.commitInvalidated({
        baseProjectRevision: projectBaseRevision(settings, d.root),
        projectName: project?.project_name || d.projectName,
        profile,
        routes: { ...routes },
        clsLayout: project ? (project.cls_layout === 'fullname' ? 'fullname' : 'package') : d.clsLayout,
      }, '已重新读取该项目最新目录规则，原预览已失效，请重新预览。', key);
      this.setStatus('已重新读取当前项目最新目录规则与版本，请核对后保存或预览。');
    } catch (error) {
      this.setStatus(`重新读取项目规则失败：${messageOf(error)}`, true);
    }
  }

  async saveRules(): Promise<void> {
    const ok = await this.saveSettings();
    if (ok) this.setStatus('目录规则已保存。');
  }

  setProjectName(value: string): void {
    if (this._state.busy) return;
    this.commitInvalidated({ projectName: value });
  }

  setProfile(profile: 'hisui' | 'flat'): void {
    if (this._state.busy) return;
    const next = profile === 'flat' ? 'flat' : 'hisui';
    this.commitInvalidated({ profile: next, routes: { ...DEFAULT_ROUTES[next] } }, '布局已切换，请重新预览。');
  }

  setClsLayout(clsLayout: 'package' | 'fullname'): void {
    if (this._state.busy) return;
    this.commitInvalidated({ clsLayout: clsLayout === 'fullname' ? 'fullname' : 'package' }, 'CLS 目录规则已修改，请重新预览。');
  }

  setRoute(kind: RouteKind, value: string): void {
    if (this._state.busy) return;
    this.commitInvalidated({ routes: { ...this.draft().routes, [kind]: value } }, '目录规则已修改，请重新预览。');
  }

  setConflict(conflict: ConflictStrategy): void {
    if (this._state.busy) return;
    const value: ConflictStrategy = conflict === 'backup-replace' ? 'backup-replace' : 'skip';
    this.commitDraft({ conflict: value });
  }

  // ---------- Requirement & BOS ----------

  setRequirementField(name: 'id' | 'title' | 'description' | 'url' | 'prompt' | 'updated_at', value: string): void {
    if (this._state.busy) return;
    const d = this.draft();
    if (linkedModeOf(d) && name !== 'prompt') return;
    const nextReq: RequirementFields = { ...d.requirement, [name]: value };
    let origin = d.requirementOrigin;
    let originNote = d.originNote;
    let sources = d.sources;
    if (name === 'id' && origin && value.trim() !== origin.id) {
      origin = null;
      nextReq.system = 'manual';
      nextReq.updated_at = '';
      originNote = '需求编号已修改，已自动切换为手工；原 BOS 操作时间已清除。';
      sources = sources.filter(item => !item.bosAuto);
    } else if (name === 'id' && sources.some(item => item.bosAuto && item.bosRequirementId !== value.trim())) {
      sources = sources.filter(item => !item.bosAuto || item.bosRequirementId === value.trim());
    }
    const clearTarget = name === 'id' && Boolean(d.promptTarget && value.trim() !== d.promptTarget.requirement_id);
    this.commitInvalidated({
      requirement: nextReq,
      requirementOrigin: origin,
      originNote,
      sources,
      ...(clearTarget ? { promptTarget: null, selectedTicket: null, targetRoot: '', promptText: '' } : {}),
    });
  }

  switchToManual(): void {
    if (this._state.busy) return;
    const d = this.draft();
    if (!d.requirementOrigin && !linkedModeOf(d)) return;
    const sources = d.sources.filter(item => !item.bosAuto);
    this.commitInvalidated({
      requirementOrigin: null,
      requirement: { ...d.requirement, system: 'manual', updated_at: '' },
      linkedRequirements: [],
      bosMultiMode: false,
      bosResults: [],
      bosSelected: -1,
      bosApplyRevision: d.bosApplyRevision + 1,
      sources,
      bosMaterialStatus: '',
      bosMaterialError: false,
      originNote: '已切换为手工；当前字段保留，原 BOS 操作时间已清除。',
      promptTarget: null, selectedTicket: null, targetRoot: '', promptText: '',
    }, '需求来源已切换为手工，请重新预览。');
  }

  setBosInput(key: keyof BosInputs, value: string): void {
    if (this._state.busy) return;
    const d = this.draft();
    this.commitDraft({
      bosInputs: { ...d.bosInputs, [key]: value },
      bosRevision: d.bosRevision + 1,
      bosBusy: false,
      bosResults: [],
      bosSelected: -1,
      bosMultiMode: false,
      bosMaterialStatus: '',
      bosMaterialError: false,
      bosStatus: '查询条件已变化，请重新查询；当前需求未修改。',
      bosStatusError: false,
    });
  }

  private selectedBosEntries(d = this.draft()) {
    if (d.bosMultiMode) return d.bosResults.filter(entry => entry.checked && !entry.error && entry.requirement);
    const entry = d.bosResults[d.bosSelected];
    return entry && !entry.error && entry.requirement ? [entry] : [];
  }

  async runBosQuery(): Promise<void> {
    if (this._state.busy || !this._state.ready) return;
    const key = this._state.activeKey;
    const d = this.draft();
    let query;
    try { query = buildBosQuery(d.bosInputs); }
    catch (error) {
      this.commitDraft({ bosStatus: messageOf(error), bosStatusError: true }, key);
      return;
    }
    if (query.kind === 'filter') {
      this.commitDraft({ bosInputs: { ...d.bosInputs, date: (query.args as any).date, date2: (query.args as any).date2 } }, key);
    }
    const revision = (d.bosRevision || 0) + 1;
    const epoch = this.epoch;
    const bosMultiMode = query.kind === 'multi' || linkedModeOf(d);
    const check = () => this._state.ready && epoch === this.epoch && key === this._state.activeKey && this._state.drafts[key]?.bosRevision === revision;
    this.commitDraft({
      bosMultiMode,
      bosBusy: true,
      bosRevision: revision,
      bosResults: [],
      bosSelected: -1,
      bosStatus: query.kind === 'multi' ? `正在查询 BOS（1/${query.ids.length}）：${query.ids[0]}…首次连接包含初始化与工具核对，单次最长等待 40 秒。` : '正在查询 BOS…首次连接包含初始化与工具核对，面板最长等待 40 秒。',
      bosStatusError: false,
    }, key);
    try {
      if (query.kind === 'multi') {
        const entries: ProjectDraft['bosResults'] = [];
        for (let index = 0; index < query.ids.length; index++) {
          if (!check()) return;
          const id = query.ids[index];
          this.commitDraft({ bosStatus: `正在查询 BOS（${index + 1}/${query.ids.length}）：${id}…首次连接包含初始化与工具核对，单次最长等待 40 秒。` }, key);
          let response: any;
          try {
            response = await this.call('panel_bos_query', { id, limit: 20 });
          } catch (error) {
            if (!check()) return;
            entries.push({ queryId: id, record: null, requirement: null, error: `查询失败：${messageOf(error)}`, queryFailed: true, truncated: false, checked: false });
            continue;
          }
          if (!check()) return;
          if (!Array.isArray(response?.items)) throw new Error('BOS 返回缺少结果列表。');
          const truncatedFlags = Array.isArray(response.truncated_items) ? response.truncated_items : null;
          if (!response.items.length) {
            entries.push({ queryId: id, record: null, requirement: null, error: `未找到 BOS 需求 ${id}。`, missing: true, truncated: false, checked: false });
            continue;
          }
          if (response.items.length !== 1 || String(response.items[0]?.['需求号']) !== id) {
            entries.push({ queryId: id, record: null, requirement: null, queryFailed: true, checked: false, truncated: false, error: '返回结果与查询编号不一致，已跳过。' });
            continue;
          }
          const record = response.items[0];
          const truncated = Boolean(truncatedFlags?.[0] ?? response.truncated);
          try {
            entries.push({ queryId: id, record, requirement: normalizeBosRequirement(record), truncated, checked: true });
          } catch (error) {
            entries.push({ queryId: id, record, requirement: null, checked: false, error: messageOf(error), truncated });
          }
        }
        if (!check()) return;
        const failures = entries.filter(entry => entry.error);
        const success = entries.filter(entry => !entry.error).length;
        const truncatedCount = entries.filter(entry => entry.truncated).length;
        const truncationNote = truncatedCount ? ` 有 ${truncatedCount} 条记录被截断，快照中会标注 truncated=true。` : '';
        let text: string;
        if (failures.length) {
          const details = failures.slice(0, 5).map(entry => `${entry.queryId || '未知'}（${entry.error}）`).join('；');
          const more = failures.length > 5 ? ` 等共 ${failures.length} 项` : '';
          text = `BOS 多号查询完成：请求 ${query.ids.length} 个序号，成功 ${success} 条，失败 ${failures.length} 项：${details}${more}。已默认勾选成功项，请核对后点击“关联所选需求”。${truncationNote}`;
        } else {
          text = `BOS 多号查询完成：请求 ${query.ids.length} 个序号，成功 ${success} 条，已默认勾选；请核对后点击“关联所选需求”。${truncationNote}`;
        }
        this.commitDraft({ bosResults: entries, bosStatus: text, bosStatusError: failures.length > 0 }, key);
        if (success) this.emit({ bosConnectionText: 'BOS 已连接；仅执行只读查询。', bosConnected: true });
        else void this.refreshBosStatus();
        return;
      }
      const response = await this.call('panel_bos_query', query.args as Record<string, unknown>);
      if (!check()) return;
      if (!Array.isArray(response?.items)) throw new Error('BOS 返回缺少结果列表。');
      const truncatedFlags = Array.isArray(response.truncated_items) ? response.truncated_items : null;
      const results = response.items.map((record: Record<string, unknown>, index: number) => {
        let requirement: RequirementFields | null = null;
        let error = '';
        try { requirement = normalizeBosRequirement(record); }
        catch (caught) { error = messageOf(caught); }
        return { record, requirement, error, truncated: truncatedFlags ? Boolean(truncatedFlags[index]) : Boolean(response.truncated), checked: !error && bosMultiMode };
      });
      let text: string;
      if (bosMultiMode) {
        const total = typeof response.total === 'number' ? response.total : results.length;
        const success = results.filter((e: any) => !e.error).length;
        const failures = results.filter((e: any) => e.error).length;
        const truncation = response.truncated ? ` 结果已截断（可能含超长字段），仅显示 ${results.length}/${total} 条。` : '';
        text = `BOS 查询完成：显示 ${results.length} 条，成功 ${success} 条，已默认勾选成功项。${truncation}${failures ? ` ${failures} 条缺少有效核心字段。` : ''}`;
      } else if (!results.length) {
        text = 'BOS 查询完成：0 条。';
      } else {
        const total = typeof response.total === 'number' ? response.total : results.length;
        const truncation = response.truncated ? ` 结果已截断（可能含超长字段），仅显示 ${results.length}/${total} 条，请缩小筛选范围。` : '';
        const invalid = results.filter((e: any) => e.error).length;
        text = `BOS 查询完成：显示 ${results.length} 条。${truncation}${invalid ? ` ${invalid} 条缺少有效核心字段。` : ''} 请选择后显式带入。`;
      }
      this.commitDraft({
        bosResults: results,
        bosStatus: text,
        bosStatusError: bosMultiMode ? results.some((e: any) => e.error) : results.length > 0 && results.some((e: any) => e.error),
      }, key);
      this.emit({ bosConnectionText: 'BOS 已连接；仅执行只读查询。', bosConnected: true });
    } catch (error) {
      if (!check()) return;
      this.commitDraft({ bosStatus: `BOS 查询失败：${messageOf(error)} 当前需求未修改。`, bosStatusError: true }, key);
    } finally {
      if (check()) this.commitDraft({ bosBusy: false }, key);
    }
  }

  cancelBosWait(): void {
    if (!this.draft().bosBusy) return;
    const d = this.draft();
    this.commitDraft({
      bosRevision: d.bosRevision + 1, bosBusy: false, bosResults: [], bosSelected: -1, bosMultiMode: false,
      bosStatus: '已取消等待并丢弃后续响应；仅停止本页面等待，未中断服务端或上游查询。当前需求未修改。', bosStatusError: false,
    });
  }

  setBosSelection(index: number, checked = true): void {
    const d = this.draft();
    if (!Number.isInteger(index) || index < 0 || index >= d.bosResults.length) return;
    if (d.bosResults[index].error || !d.bosResults[index].requirement) return;
    if (d.bosMultiMode) {
      const bosResults = d.bosResults.map((entry, i) => i === index ? { ...entry, checked } : entry);
      const count = bosResults.filter(entry => entry.checked && !entry.error && entry.requirement).length;
      this.commitDraft({ bosResults, bosStatus: count ? `已勾选 ${count} 条 BOS 需求；尚未关联，当前需求和预览保持有效。` : '未勾选有效 BOS 需求。', bosStatusError: false });
    } else {
      const entry = d.bosResults[index];
      const id = entry.requirement?.id || String(entry.record?.['需求号'] || '');
      this.commitDraft({
        bosSelected: index,
        bosResults: d.bosResults.map((item, i) => ({ ...item, checked: i === index })),
        bosStatus: `已选择需求 ${id}；尚未带入，当前需求和预览保持有效。`,
        bosStatusError: false,
      });
    }
  }

  private bosSessionId(key: string, requirementId: string): string {
    return `${this._state.drafts[key]?.sessionId || ''}:${requirementId}`.slice(0, 128);
  }

  private buildBosMaterialEntries(draft: ProjectDraft, response: any, reqId: string, linked: boolean) {
    const used = new Set<string>();
    for (const item of draft.sources) {
      if (item.role === 'attachment') used.add((item.filename.trim() || basename(item.path)).normalize('NFC').toLowerCase());
    }
    const staged: Array<{ path: string; filename: string; bosKind: 'snapshot' | 'material'; bosSourceUrl: string; stageId: string }> = [];
    const snapshot = response?.snapshot;
    if (snapshot && typeof snapshot.path === 'string' && snapshot.path.trim()) {
      staged.push({
        path: snapshot.path.trim(),
        filename: uniqueAttachmentFilename(snapshot.filename || basename(snapshot.path), used),
        bosKind: 'snapshot', bosSourceUrl: '', stageId: snapshot.stage_id || '',
      });
    }
    for (const material of Array.isArray(response?.materials) ? response.materials : []) {
      if (!material || typeof material.path !== 'string' || !material.path.trim()) continue;
      const rawName = material.filename || basename(material.path);
      const localName = linked ? prefixedMaterialFilename(reqId, rawName) : rawName;
      staged.push({
        path: material.path.trim(),
        filename: uniqueAttachmentFilename(localName, used),
        bosKind: 'material',
        bosSourceUrl: typeof material.source_url === 'string' ? material.source_url : '',
        stageId: material.stage_id || '',
      });
    }
    let nextNumber = draft.nextSourceId;
    const entries: SourceEntry[] = staged.map(item => ({
      id: `src-${nextNumber}`, number: nextNumber++, kind: 'path', path: item.path, role: 'attachment',
      text: '', filename: item.filename, destination: '', preview: null, imageUrl: '',
      bosAuto: true, bosKind: item.bosKind, bosRequirementId: reqId, bosSourceUrl: item.bosSourceUrl, bosLinked: linked, stageId: item.stageId || undefined,
    }));
    return { entries, nextNumber, failures: Array.isArray(response?.failures) ? response.failures : [] };
  }

  async applyBos(): Promise<void> {
    if (this.draft().bosMultiMode || linkedModeOf(this.draft())) return this.applyLinkedBos();
    return this.applySingleBos();
  }

  async appendBos(): Promise<void> {
    return this.applyLinkedBos();
  }

  private async applySingleBos(): Promise<void> {
    const d = this.draft();
    if (this._state.busy || d.bosBusy) return;
    const entry = d.bosResults[d.bosSelected];
    if (!entry) { this.commitDraft({ bosStatus: '请先选择一条有效的 BOS 结果。', bosStatusError: true }); return; }
    if (entry.error || !entry.requirement) { this.commitDraft({ bosStatus: entry.error || 'BOS 结果缺少核心字段。', bosStatusError: true }); return; }
    const key = this._state.activeKey;
    const epoch = this.epoch;
    const applyRevision = d.bosApplyRevision + 1;
    const reqId = entry.requirement.id;
    const sources = d.sources.filter(item => !item.bosAuto);
    this.commitInvalidated({
      bosApplyRevision: applyRevision,
      sources,
      promptTarget: null, selectedTicket: null, targetRoot: '', promptText: '',
      requirement: { ...d.requirement, ...entry.requirement, prompt: d.requirement.prompt || '' },
      requirementOrigin: { system: 'BOS', id: reqId },
      originNote: '',
      bosMaterialStatus: '',
      bosMaterialError: false,
      bosStatus: `已带入 BOS 需求 ${reqId}，正在收集原始记录与附件…`,
      bosStatusError: false,
    }, key);
    const token = this.beginBusy();
    let response: any = null;
    let failure: unknown = null;
    try {
      response = await this.call('panel_bos_collect', { record: entry.record, truncated: Boolean(entry.truncated), session_id: this.bosSessionId(key, reqId) });
    } catch (error) { failure = error; }
    const currentDraft = this._state.drafts[key];
    const current = this.isCurrent(token, epoch) && currentDraft && currentDraft.bosApplyRevision === applyRevision && currentDraft.requirementOrigin?.id === reqId;
    if (current && currentDraft) {
      if (failure) {
        this.commitDraft({
          bosMaterialStatus: `BOS 原始记录/附件收集失败：${messageOf(failure)} 需求字段已带入，可继续使用已有材料预览导入。`,
          bosMaterialError: true,
          bosStatus: `已带入 BOS 需求 ${reqId}，但原始记录/附件收集失败：${messageOf(failure)}`,
          bosStatusError: true,
        }, key);
        this.setStatus(`BOS 附件收集失败：${messageOf(failure)} 已保留需求字段和已有材料，可继续预览导入。`, true);
      } else {
        const built = this.buildBosMaterialEntries(currentDraft, response, reqId, false);
        const failures = built.failures as Array<{ filename?: string; url?: string; message?: string }>;
        const details = failures.slice(0, 5).map(item => `${item.filename || item.url || '附件'}：${item.message || '下载失败'}`);
        const more = failures.length > 5 ? ` 等共 ${failures.length} 项` : '';
        const truncatedNote = entry.truncated ? ' 所选原始记录已截断，JSON 快照中已标注 truncated=true。' : '';
        const materialStatus = failures.length
          ? `已加入 ${built.entries.length} 项 BOS 材料；${failures.length} 项未收集：${details.join('；')}${more}。可继续使用已有材料预览导入。${truncatedNote}`
          : `已加入 ${built.entries.length} 项 BOS 材料（含原始记录 JSON）；补充提示词和手工材料保持不变。${truncatedNote}`;
        const allSources = [...currentDraft.sources, ...built.entries];
        this.commitInvalidated({
          sources: allSources,
          nextSourceId: built.nextNumber,
          bosMaterialStatus: materialStatus,
          bosMaterialError: failures.length > 0,
          bosStatus: `已带入 BOS 需求 ${reqId}；补充提示词和手工材料保持不变，请重新预览。`,
          bosStatusError: false,
        }, 'BOS 需求已带入，原预览已失效，请重新预览。', key);
        this.setStatus(`已带入 BOS 需求 ${reqId}，${built.entries.length} 项 BOS 材料已加入附件${failures.length ? `；${failures.length} 项未收集，详见提示` : ''}；请重新预览。`, failures.length > 0);
      }
    }
    this.endBusy(token);
  }

  private adoptLegacyBos(draft: ProjectDraft): LinkedBosItem | null {
    const origin = draft.requirementOrigin;
    if (origin?.system !== 'BOS' || !origin.id) return null;
    if (draft.linkedRequirements.some(item => item.requirement.id === origin.id)) return null;
    const requirement: RequirementFields = {
      system: 'BOS', id: origin.id,
      title: draft.requirement.title?.trim() || `BOS 需求 ${origin.id}`,
      description: draft.requirement.description || '',
      updated_at: draft.requirement.updated_at || '', url: draft.requirement.url || '', prompt: '',
    };
    const used = new Set<string>();
    for (const item of draft.sources) {
      if (item.role === 'attachment' && !(item.bosAuto && item.bosRequirementId === origin.id)) {
        used.add((item.filename.trim() || basename(item.path)).normalize('NFC').toLowerCase());
      }
    }
    draft.sources = draft.sources.map(item => {
      if (!item.bosAuto || item.bosRequirementId !== origin.id) return item;
      if (item.bosKind === 'material') {
        return { ...item, bosLinked: true, filename: uniqueAttachmentFilename(prefixedMaterialFilename(origin.id, item.filename || basename(item.path)), used) };
      }
      used.add((item.filename.trim() || basename(item.path)).normalize('NFC').toLowerCase());
      return { ...item, bosLinked: true };
    });
    return { requirement, record: null, truncated: false, inherited: true, collectError: '', materialFailures: [], added: 0, collecting: false };
  }

  private syncLinkedFields(linked: LinkedBosItem[], prompt: string): RequirementFields {
    const reqs = linked.map(item => item.requirement);
    return {
      system: 'BOS',
      id: reqs.map(item => item.id).join(','),
      title: linkedTitle(reqs),
      description: linkedDescription(reqs),
      url: '',
      updated_at: linkedUpdatedAt(reqs),
      prompt,
    };
  }

  private async applyLinkedBos(): Promise<void> {
    const d = this.draft();
    if (this._state.busy || d.bosBusy) return;
    const selected = this.selectedBosEntries(d);
    if (!selected.length) {
      this.commitDraft({ bosStatus: d.bosMultiMode ? '请先勾选至少一条有效的 BOS 结果。' : '请先选择一条有效的 BOS 结果。', bosStatusError: true });
      return;
    }
    const seen = new Set(d.linkedRequirements.map(item => item.requirement.id));
    const currentId = !linkedModeOf(d) && d.requirementOrigin?.system === 'BOS' ? d.requirementOrigin.id : '';
    if (currentId) seen.add(currentId);
    const existingCount = seen.size;
    const additions: LinkedBosItem[] = [];
    for (const entry of selected) {
      const req = entry.requirement!;
      if (seen.has(req.id)) continue;
      seen.add(req.id);
      additions.push({ requirement: { ...req }, record: entry.record, truncated: Boolean(entry.truncated), inherited: false, collectError: '', materialFailures: [], added: 0, collecting: true });
    }
    if (!additions.length) {
      this.commitDraft({ bosStatus: currentId ? `BOS 需求 ${currentId} 已是当前需求，无需重复追加。` : '所选 BOS 需求已在关联列表中，未重复添加。', bosStatusError: false });
      return;
    }
    if (existingCount + additions.length > 20) {
      this.commitDraft({ bosStatus: `最多关联 20 条 BOS 需求；当前已有 ${existingCount} 条，请减少勾选或先解除部分需求。`, bosStatusError: true });
      return;
    }
    const candidateIds = [...d.linkedRequirements.map(item => item.requirement.id), ...(currentId ? [currentId] : []), ...additions.map(item => item.requirement.id)];
    const invalidId = candidateIds.find(id => !/^[0-9]{1,20}$/.test(id));
    if (invalidId) {
      this.commitDraft({ bosStatus: `BOS 关联编号“${invalidId}”不符合 1-20 位数字要求，无法关联。`, bosStatusError: true });
      return;
    }
    const key = this._state.activeKey;
    const epoch = this.epoch;
    const applyRevision = d.bosApplyRevision + 1;
    const workingDraft: ProjectDraft = { ...d, sources: d.sources.map(s => ({ ...s })), linkedRequirements: [...d.linkedRequirements] };
    if (currentId) {
      const adopted = this.adoptLegacyBos(workingDraft);
      if (adopted) workingDraft.linkedRequirements.push(adopted);
    }
    workingDraft.linkedRequirements.push(...additions);
    const reqFields = this.syncLinkedFields(workingDraft.linkedRequirements, d.requirement.prompt || '');
    this.commitInvalidated({
      bosApplyRevision: applyRevision,
      linkedRequirements: workingDraft.linkedRequirements,
      sources: workingDraft.sources,
      promptTarget: null, selectedTicket: null, targetRoot: '', promptText: '',
      requirement: reqFields,
      requirementOrigin: { system: 'BOS', id: reqFields.id },
      bosMaterialStatus: '', bosMaterialError: false,
      bosStatus: `正在关联 ${workingDraft.linkedRequirements.length} 条 BOS 需求（${reqFields.id.split(',').join('、')}），正在收集原始记录与附件…`,
      bosStatusError: false,
    }, 'BOS 关联需求已变化，原预览已失效，请重新预览。', key);

    const token = this.beginBusy();
    const totalLinked = workingDraft.linkedRequirements.length;
    const idsText = workingDraft.linkedRequirements.map(item => item.requirement.id).join('、');
    const isLive = () => {
      const cur = this._state.drafts[key];
      return this.isCurrent(token, epoch) && cur && cur.bosApplyRevision === applyRevision;
    };
    let addedCount = 0;
    for (let index = 0; index < additions.length; index++) {
      if (!isLive()) { this.endBusy(token); return; }
      const itemId = additions[index].requirement.id;
      this.commitDraft({ bosStatus: `正在关联 ${totalLinked} 条 BOS 需求（${idsText}），正在收集第 ${index + 1}/${additions.length} 条：${itemId}…` }, key);
      let response: any = null;
      let failure: unknown = null;
      try {
        response = await this.call('panel_bos_collect', { record: additions[index].record, truncated: Boolean(additions[index].truncated), session_id: this.bosSessionId(key, itemId) });
      } catch (error) { failure = error; }
      if (!isLive()) { this.endBusy(token); return; }
      const cur = this._state.drafts[key];
      const linkedRequirements = cur.linkedRequirements.map(item => {
        if (item.requirement.id !== itemId) return item;
        if (failure) return { ...item, collecting: false, collectError: messageOf(failure) };
        return { ...item, collecting: false };
      });
      let nextSources = cur.sources;
      let nextNumber = cur.nextSourceId;
      let failures: LinkedBosItem['materialFailures'] = [];
      let added = 0;
      if (!failure) {
        const built = this.buildBosMaterialEntries(cur, response, itemId, true);
        nextSources = [...cur.sources, ...built.entries];
        nextNumber = built.nextNumber;
        failures = built.failures;
        added = built.entries.length;
        addedCount += added;
      }
      const finalLinked = linkedRequirements.map(item => item.requirement.id === itemId ? { ...item, materialFailures: failures, added } : item);
      this.commitDraft({ linkedRequirements: finalLinked, sources: nextSources, nextSourceId: nextNumber }, key);
    }
    if (isLive()) {
      const cur = this._state.drafts[key];
      const failureParts: string[] = [];
      for (const item of additions.map(a => cur.linkedRequirements.find(l => l.requirement.id === a.requirement.id) || a)) {
        if (item.collectError) failureParts.push(`${item.requirement.id}：材料收集失败（${item.collectError}）`);
        else if (item.materialFailures.length) {
          const details = item.materialFailures.slice(0, 3).map(f => `${f.filename || f.url || '附件'}：${f.message || '下载失败'}`).join('；');
          failureParts.push(`${item.requirement.id}：${item.materialFailures.length} 项未收集（${details}${item.materialFailures.length > 3 ? ' 等' : ''}）`);
        }
      }
      const truncatedNote = additions.some(item => item.truncated) ? ' 部分原始记录已截断，JSON 快照中已标注 truncated=true。' : '';
      const materialStatus = failureParts.length
        ? `已关联 ${totalLinked} 条 BOS 需求，新增 ${addedCount} 项 BOS 材料；部分失败：${failureParts.slice(0, 5).join('；')}${failureParts.length > 5 ? ` 等共 ${failureParts.length} 条需求` : ''}。可继续使用已有材料预览导入。${truncatedNote}`
        : `已关联 ${totalLinked} 条 BOS 需求，新增 ${addedCount} 项 BOS 材料（含每条原始记录 JSON）；公共提示词、源码和手工材料保持不变。${truncatedNote}`;
      this.commitInvalidated({
        bosMaterialStatus: materialStatus,
        bosMaterialError: failureParts.length > 0,
        bosStatus: `已关联 ${totalLinked} 条 BOS 需求（${idsText}）；公共提示词、源码和手工材料保持不变${failureParts.length ? `；${failureParts.length} 条需求存在未收集材料，详见提示` : ''}；请重新预览。`,
        bosStatusError: failureParts.length > 0,
        bosResults: [], bosSelected: -1, bosMultiMode: false,
      }, 'BOS 关联需求已更新，原预览已失效，请重新预览。', key);
      this.setStatus(`已关联 ${totalLinked} 条 BOS 需求，新增 ${addedCount} 项 BOS 材料${failureParts.length ? '（部分失败，详见提示）' : ''}；请重新预览。`, failureParts.length > 0);
    }
    this.endBusy(token);
  }

  removeLinkedRequirement(requirementId: string): void {
    if (this._state.busy) return;
    const d = this.draft();
    const index = d.linkedRequirements.findIndex(item => item.requirement.id === requirementId);
    if (index < 0) return;
    const remaining = d.linkedRequirements.filter(item => item.requirement.id !== requirementId);
    const removedItems = d.sources.filter(item => item.bosAuto && item.bosRequirementId === requirementId);
    const sources = d.sources.filter(item => !(item.bosAuto && item.bosRequirementId === requirementId));
    if (remaining.length) {
      const reqFields = this.syncLinkedFields(remaining, d.requirement.prompt || '');
      this.commitInvalidated({
        bosApplyRevision: d.bosApplyRevision + 1,
        linkedRequirements: remaining,
        sources,
        requirement: reqFields,
        requirementOrigin: { system: 'BOS', id: reqFields.id },
        bosMaterialStatus: '', bosMaterialError: false,
      }, `已解除 BOS 需求 ${requirementId}，原预览已失效，请重新预览。`);
      this.setStatus(`已解除 BOS 需求 ${requirementId}，移除 ${removedItems.length} 项自动材料；其余关联需求、公共提示词和手工材料保持不变。`);
      return;
    }
    this.commitInvalidated({
      bosApplyRevision: d.bosApplyRevision + 1,
      linkedRequirements: [],
      bosMultiMode: false, bosResults: [], bosSelected: -1,
      requirement: { ...d.requirement, system: 'manual', id: '', title: '', description: '', url: '', updated_at: '' },
      requirementOrigin: null,
      originNote: '已解除全部关联 BOS 需求，已切换为手工；公共补充提示词保留。',
      sources,
      bosMaterialStatus: '', bosMaterialError: false,
    }, '已解除全部关联 BOS 需求，原预览已失效，请重新预览。');
    this.setStatus(`已解除 BOS 需求 ${requirementId}，移除 ${removedItems.length} 项自动材料；已无关联需求，切换为手工，公共提示词保留。`);
  }

  // ---------- Sources, clipboard, paste & attachments ----------

  addPaths(paths: string[], role: SourceRole = 'source', imageUrl = '', extra: Partial<SourceEntry> = {}): number {
    if (this._state.busy) return 0;
    return this.addPathsInternal(paths, role, imageUrl, extra);
  }

  private addPathsInternal(paths: string[], role: SourceRole = 'source', imageUrl = '', extra: Partial<SourceEntry> = {}): number {
    const d = this.draft();
    const valid = (paths || []).filter(p => typeof p === 'string' && p.trim());
    if (!valid.length) return 0;
    let nextNumber = d.nextSourceId;
    const additions: SourceEntry[] = valid.map(p => ({
      id: `src-${nextNumber}`, number: nextNumber++, kind: 'path', path: p.trim(), role,
      text: '', filename: '', destination: '', preview: null, imageUrl, pastedImage: Boolean(imageUrl), ...extra,
    }));
    this.commitInvalidated({
      sources: [...d.sources, ...additions],
      nextSourceId: nextNumber,
    });
    return additions.length;
  }

  addText(text: string, filename = ''): boolean {
    if (this._state.busy) return false;
    return this.addTextInternal(text, filename);
  }

  private addTextInternal(text: string, filename = ''): boolean {
    if (typeof text !== 'string' || !text.trim()) return false;
    const d = this.draft();
    const number = d.nextSourceId;
    const entry: SourceEntry = { id: `src-${number}`, number, kind: 'text', path: '', role: 'source', text, filename: filename.trim(), destination: '', preview: null, imageUrl: '' };
    this.commitInvalidated({ sources: [...d.sources, entry], nextSourceId: number + 1 });
    return true;
  }

  updateSource(id: string, fields: { filename?: string; destination?: string }): void {
    if (this._state.busy) return;
    const d = this.draft();
    const sources = d.sources.map(item => {
      if (item.id !== id) return item;
      return {
        ...item,
        ...(typeof fields.filename === 'string' ? { filename: fields.filename.slice(0, 255) } : {}),
        ...(typeof fields.destination === 'string' && item.role !== 'attachment' ? { destination: fields.destination.slice(0, 2048) } : {}),
      };
    });
    this.commitInvalidated({ sources });
  }

  removeSource(id: string): void {
    if (this._state.busy) return;
    const d = this.draft();
    const target = d.sources.find(item => item.id === id);
    if (!target) return;
    const sources = d.sources.filter(item => item.id !== id);
    const codeView = d.codeView.items.some(item => item.sourceId === id)
      ? { batchId: d.codeView.batchId + 1, items: [], index: 0 } : d.codeView;
    this.commitInvalidated({ sources, codeView });
    if (this.draft().codeView.items.length === 0 && codeView.items.length === 0) {
      this.codeSeq++;
      this.emit({ codeContent: emptyCodeContent(), codeViewRevision: this._state.codeViewRevision + 1 });
    }
    if (this._state.imagePreview?.entryId === id) this.emit({ imagePreview: null });
    this.setStatus(`已删除 1 项，当前 ${sources.length} 项。`);
  }

  async chooseSourceFiles(): Promise<void> {
    if (this._state.busy) return;
    const epoch = this.epoch;
    const key = this._state.activeKey;
    const token = this.beginBusy();
    try {
      const value = await this.call('panel_choose_files', { initial: this.draft().root.trim(), purpose: 'source' });
      if (!this.isCurrent(token, epoch, key)) return;
      if (value?.canceled || !value?.paths?.length) { this.setStatus('已取消文件选择，未添加任何来源。'); return; }
      const added = this.addPathsInternal(value.paths, 'source');
      this.setStatus(`已添加 ${added} 个文件来源，共 ${this.draft().sources.length} 项。`);
    } catch (error) {
      if (this.isCurrent(token, epoch, key)) this.setStatus(`选择文件失败：${messageOf(error)}`, true);
    } finally {
      this.endBusy(token);
    }
  }

  async collectSourceClipboard(): Promise<void> {
    if (this._state.busy) return;
    const epoch = this.epoch;
    const key = this._state.activeKey;
    const token = this.beginBusy();
    try {
      const value = await this.call('panel_clipboard', {});
      if (!this.isCurrent(token, epoch, key)) return;
      if (value?.kind === 'files' && value.files?.length) {
        const added = this.addPathsInternal(value.files, 'source');
        this.setStatus(`已从剪贴板收集 ${added} 个文件来源。${value.note || ''}`);
      } else if (value?.kind === 'text' && typeof value.text === 'string' && value.text.trim()) {
        this.addTextInternal(value.text);
        this.setStatus(`已从剪贴板收集文本，可在清单中补充文件名。${value.note || ''}`);
      } else {
        this.setStatus(value?.note || '剪贴板中没有可用的文件列表或文本。');
      }
    } catch (error) {
      if (this.isCurrent(token, epoch, key)) this.setStatus(`读取剪贴板失败：${messageOf(error)}`, true);
    } finally {
      this.endBusy(token);
    }
  }

  setPasteField(field: 'pasteText' | 'pasteFilename', value: string): void {
    if (this._state.busy) return;
    this.commitDraft({ [field]: value } as Partial<ProjectDraft>);
  }

  setPasteBoxHidden(hidden: boolean): void {
    if (this._state.busy) return;
    this.commitDraft({ pasteBoxHidden: hidden });
    if (hidden) this.setStatus('已取消粘贴，未添加内容。');
  }

  clearPasteDraft(): void {
    if (this._state.busy) return;
    this.commitDraft({ pasteText: '', pasteFilename: '' });
    this.setStatus('已清空粘贴草稿，未添加内容。');
  }

  appendPaste(): boolean {
    if (this._state.busy) return false;
    const d = this.draft();
    if (!d.pasteText.trim()) { this.setStatus('粘贴内容为空，未添加。', true); return false; }
    const ok = this.addTextInternal(d.pasteText, d.pasteFilename);
    if (ok) {
      this.commitDraft({ pasteText: '', pasteFilename: '' });
      this.setStatus(`已追加粘贴内容，共 ${this.draft().sources.length} 项。`);
    }
    return ok;
  }

  private pasteDrainPromise: Promise<void> | null = null;

  async pasteImageFiles(files: ImagePasteFile[]): Promise<void> {
    if (!this._state.ready) { this.setStatus('面板尚未就绪，请稍后重新粘贴图片。', true); return; }
    if (!files.length) return;
    if (files.length > 20) { this.setStatus('一次最多粘贴 20 张图片。', true); return; }
    // Never steal busyToken from an in-flight import/preview/collect. Rapid successive
    // image pastes while the image queue itself is draining still queue sequentially.
    if (this._state.busy && !this.processingPaste) {
      this.setStatus('当前操作尚未完成，请稍后重新粘贴图片。', true);
      return;
    }
    this.pasteQueue.push({ epoch: this.epoch, key: this._state.activeKey, files });
    if (!this.pasteDrainPromise) {
      this.pasteDrainPromise = this.processImageQueue();
    }
    await this.pasteDrainPromise;
  }

  private async processImageQueue(): Promise<void> {
    if (this.processingPaste) return;
    this.processingPaste = true;
    const token = this.beginBusy();
    try {
      while (this.pasteQueue.length) {
        const batch = this.pasteQueue.shift()!;
        let added = 0;
        const failures: string[] = [];
        for (const file of batch.files) {
          try {
            if (batch.epoch !== this.epoch || !this._state.ready) continue;
            if (file.size > 20 * 1024 * 1024) throw new Error('图片超过 20 MiB，请选择文件导入。');
            const url = await file.readDataUrl();
            if (batch.epoch !== this.epoch) continue;
            const base64 = url.includes(',') ? url.slice(url.indexOf(',') + 1) : url;
            const value = await this.call('panel_add_image', { image_base64: base64, mime_type: file.type || 'image/png' });
            if (batch.epoch !== this.epoch) continue;
            if (!value?.path) throw new Error('图片未暂存成功。');
            if (batch.key !== this._state.activeKey) continue;
            added += this.addPathsInternal([value.path], 'attachment', url, { pastedImage: true });
          } catch (error) {
            if (batch.epoch === this.epoch) failures.push(messageOf(error));
          }
        }
        if (batch.epoch === this.epoch && batch.key === this._state.activeKey && this._state.ready && (added > 0 || failures.length > 0)) {
          this.setStatus(`已将 ${added} 张图片加入需求附件，已有代码输入保持不变。${failures.length ? ` ${failures.length} 张未添加：${failures.join('；')}` : ''}`, failures.length > 0);
        }
      }
    } finally {
      this.processingPaste = false;
      this.pasteDrainPromise = null;
      this.endBusy(token);
    }
  }

  async collectAttachments(mode: 'files' | 'clipboard' | 'screenshot'): Promise<void> {
    if (this._state.busy) return;
    const epoch = this.epoch;
    const key = this._state.activeKey;
    const token = this.beginBusy();
    try {
      const tool = mode === 'files' ? 'panel_choose_files' : mode === 'screenshot' ? 'panel_screenshot' : 'panel_clipboard';
      const args = mode === 'files' ? { initial: this.draft().root.trim(), purpose: 'attachment' } : {};
      const value = await this.call(tool, args);
      if (!this.isCurrent(token, epoch, key)) return;
      const paths = mode === 'files' ? value.paths : mode === 'screenshot' ? (value.path ? [value.path] : []) : value.files;
      if (paths?.length) this.setStatus(`已收集 ${this.addPathsInternal(paths, 'attachment')} 个需求附件。`);
      else this.setStatus(value.note || '未收集到附件。请复制文件、复制截图或选择已保存的文件。');
    } catch (error) {
      if (this.isCurrent(token, epoch, key)) this.setStatus(`附件收集失败：${messageOf(error)}`, true);
    } finally {
      this.endBusy(token);
    }
  }

  async openImagePreview(entryId: string): Promise<void> {
    const entry = this.draft().sources.find(item => item.id === entryId);
    if (!entry) return;
    const requestSeq = ++this.imageSeq;
    const key = this._state.activeKey;
    const title = entry.filename || basename(entry.path) || '图片预览';
    this.emit({ imagePreview: { entryId, title, dataUrl: '', loading: true, error: '', originalSize: false } });
    try {
      const value = await this.call('panel_image_preview', { path: entry.path });
      if (requestSeq !== this.imageSeq || key !== this._state.activeKey || this._state.imagePreview?.entryId !== entryId) return;
      if (!/^data:image\/(png|jpeg|gif|webp|bmp);base64,/.test(value?.data_url || '')) throw new Error('图片预览返回无效。');
      this.emit({ imagePreview: { entryId, title, dataUrl: value.data_url, loading: false, error: '', originalSize: false } });
    } catch (error) {
      if (requestSeq !== this.imageSeq || key !== this._state.activeKey) return;
      this.emit({ imagePreview: { entryId, title, dataUrl: '', loading: false, error: messageOf(error), originalSize: false } });
    }
  }

  closeImagePreview(): void {
    this.imageSeq++;
    this.emit({ imagePreview: null });
  }

  toggleImageOriginalSize(): void {
    if (!this._state.imagePreview) return;
    this.emit({ imagePreview: { ...this._state.imagePreview, originalSize: !this._state.imagePreview.originalSize } });
  }

  // ---------- Preview, import & clear ----------

  async previewImport(opts: { switchToPlan?: boolean } = {}): Promise<void> {
    if (opts.switchToPlan !== false) this.activateTab('plan');
    if (!this._state.ready || this._state.busy) return;
    let request;
    try { request = buildDraftRequest(this.draft()); }
    catch (error) { this.setStatus(messageOf(error), true); return; }
    const key = this._state.activeKey;
    const epoch = this.epoch;
    const signatureOf = (draft: ProjectDraft) => JSON.stringify([
      draft.root, draft.projectName, draft.profile, draft.routes, draft.clsLayout, draft.requirement,
      draft.linkedRequirements.map(item => item.requirement.id),
      draft.sources.map(s => [s.path, s.text, s.filename, s.destination, s.role]),
    ]);
    const startSignature = signatureOf(this.draft());
    // Clear any prior importable token, old batch result and old Orca binding up front so a
    // failed re-preview can never leave a stale importable token or stale send target behind.
    this.commitDraft({
      preview: null,
      importResult: null,
      summaryOverride: null,
      sources: this.draft().sources.map(s => (s.preview ? { ...s, preview: null } : s)),
      promptTarget: null, selectedTicket: null, targetRoot: '', promptText: '',
    }, key);
    const token = this.beginBusy();
    this.setStatus('正在生成预览…');
    try {
      const response = await this.call('panel_preview', request);
      if (!this.isCurrent(token, epoch, key)) return;
      const cur = this.draft();
      if (signatureOf(cur) !== startSignature) {
        this.commitDraft({ preview: null, importResult: null, summaryOverride: { text: '预览期间配置已变化，请重新预览。', tone: 'warn' } }, key);
        this.setStatus('预览结果已作废。');
        return;
      }
      const plan = response.plan || {};
      const blocked = planBlocked(plan);
      const projectName = cur.projectName.trim() ? cur.projectName : (plan.project_name || '');
      this.commitDraft({
        preview: { previewId: response.preview_id, expiresAt: response.expires_at, plan, blocked },
        sources: cur.sources.map((entry, index) => ({ ...entry, preview: plan.items?.[index] || null })),
        projectName,
        importResult: null,
        summaryOverride: null,
      }, key);
      this.emit({ treeRefreshTick: this._state.treeRefreshTick + 1 });
      this.setStatus('预览完成；确认后点击“导入”。');
      this.trackBackground(this.saveSettings());
    } catch (error) {
      if (!this.isCurrent(token, epoch, key)) return;
      this.commitDraft({ preview: null, importResult: null, summaryOverride: { text: `预览失败：${messageOf(error)}`, tone: 'error' } }, key);
      this.setStatus(`预览失败：${messageOf(error)}`, true);
    } finally {
      this.endBusy(token);
    }
  }

  canImport(draft = this.draft()): boolean {
    return Boolean(draft.preview) && !draft.preview!.blocked && !this._state.busy && this._state.ready;
  }

  async runImport(opts: { switchToPlan?: boolean } = {}): Promise<void> {
    if (opts.switchToPlan !== false) this.activateTab('plan');
    const d = this.draft();
    if (!this.canImport(d) || !d.preview) {
      if (!this._state.busy) this.setStatus('请先预览，确认目标路径和状态后再导入。', true);
      return;
    }
    const previewId = d.preview.previewId;
    const conflict: ConflictStrategy = d.conflict;
    const inputRoot = d.root.trim();
    const key = this._state.activeKey;
    const epoch = this.epoch;
    const token = this.beginBusy();
    this.setStatus('正在导入…');
    try {
      const payload = await this.call('panel_import', { preview_id: previewId, conflict });
      if (!this.isCurrent(token, epoch, key)) return;
      const cur = this.draft();
      const sources = cur.sources.map((entry, index) => payload?.items?.[index] ? { ...entry, preview: { ...(entry.preview || {}), ...payload.items[index] } } : entry);
      const ok = payload?.ok === true;
      let summaryOverride: ProjectDraft['summaryOverride'];
      if (ok) {
        const summary = payload.summary || {};
        const skipped = (summary['skipped-same'] || 0) + (summary['skipped-existing'] || 0);
        summaryOverride = { text: `导入完成${payload.batch_id ? `，批次 ${payload.batch_id}` : ''}${skipped ? `，跳过 ${skipped} 项` : ''}。再次导入前请重新预览。`, tone: 'ok' };
      } else {
        summaryOverride = { text: '导入未完成，请检查结果；如需重试请重新预览。', tone: 'warn' };
      }
      const patch: Partial<ProjectDraft> = { preview: null, sources, summaryOverride, importResult: payload, importInputRoot: inputRoot };
      if (ok && payload?.work_package?.dir) {
        const target = makePromptTarget({ ...payload.requirement, directory: payload.work_package.dir }, payload.root, inputRoot);
        const template = chosenTemplateById(this._state.selectedTemplateId, this._state.promptPreferences.templates);
        patch.promptTarget = target;
        patch.targetRoot = inputRoot;
        patch.selectedTicket = payload.work_package.orca_ticket || null;
        patch.promptText = renderPromptText(template.body, target);
      } else if (!ok) {
        patch.promptTarget = null;
        patch.selectedTicket = null;
        patch.targetRoot = '';
        patch.promptText = '';
      }
      this.commitDraft(patch, key);
      if (ok) {
        this.emit({ treeRefreshTick: this._state.treeRefreshTick + 1 });
        this.setStatus('导入完成。');
      } else {
        this.setStatus(payload?.error?.message || payload?.message || '导入未完成，请查看结果与批次目录。', true);
      }
      this.trackBackground(this.saveSettings());
    } catch (error) {
      if (!this.isCurrent(token, epoch, key)) return;
      const cur = this.draft();
      this.commitDraft({
        preview: null,
        importResult: null,
        promptTarget: null, selectedTicket: null, targetRoot: '', promptText: '',
        sources: cur.sources.map(entry => (entry.preview ? { ...entry, preview: null } : entry)),
        summaryOverride: { text: '导入未完成或已被拒绝，请重新预览。', tone: 'error' },
      }, key);
      this.setStatus(`导入失败：${messageOf(error)} 请重新预览后再导入。`, true);
    } finally {
      this.endBusy(token);
    }
  }

  async createEmptyRequirement(): Promise<void> {
    if (this._state.busy) return;
    let request;
    try { request = buildDraftRequest(this.draft(), true); }
    catch (error) { this.setStatus(messageOf(error), true); return; }
    const key = this._state.activeKey;
    const epoch = this.epoch;
    this.commitInvalidated({ promptTarget: null, selectedTicket: null, targetRoot: '', promptText: '' });
    const token = this.beginBusy();
    try {
      const preview = await this.call('panel_preview', request);
      if (!this.isCurrent(token, epoch, key)) return;
      const payload = await this.call('panel_import', { preview_id: preview.preview_id, conflict: 'skip' });
      if (!this.isCurrent(token, epoch, key)) return;
      const patch: Partial<ProjectDraft> = { importResult: payload, importInputRoot: request.root };
      if (payload?.ok && payload?.work_package?.dir) {
        const target = makePromptTarget({ ...payload.requirement, directory: payload.work_package.dir }, payload.root, request.root);
        const template = chosenTemplateById(this._state.selectedTemplateId, this._state.promptPreferences.templates);
        patch.promptTarget = target;
        patch.targetRoot = request.root;
        patch.selectedTicket = payload.work_package.orca_ticket || null;
        patch.promptText = renderPromptText(template.body, target);
        this.commitDraft(patch, key);
        this.emit({ treeRefreshTick: this._state.treeRefreshTick + 1 });
      } else {
        patch.promptTarget = null;
        patch.selectedTicket = null;
        patch.promptText = '';
        this.commitDraft(patch, key);
      }
      this.setStatus(payload?.ok ? '空白需求目录已创建，可自行放入材料；当前清单尚未导入。' : '需求目录创建失败。', !payload?.ok);
      this.trackBackground(this.saveSettings());
    } catch (error) {
      if (this.isCurrent(token, epoch, key)) this.setStatus(messageOf(error), true);
    } finally {
      this.endBusy(token);
    }
  }

  clearPanel(): void {
    if (!this._state.ready) return;
    this.epoch++;
    this.busyToken++;
    this.codeSeq++;
    this.imageSeq++;
    this.pasteQueue.length = 0;
    const d = this.draft();
    const fresh = createDefaultDraft(d.root, findProjectRule(this._state.settings?.projects, d.root), this._state.defaults);
    fresh.conflict = 'skip';
    this.commitDraft({
      ...fresh,
      baseProjectRevision: d.baseProjectRevision,
      root: d.root,
      rootInput: d.root,
      projectName: d.projectName,
      profile: d.profile,
      routes: { ...d.routes },
      clsLayout: d.clsLayout,
      treeExpanded: [...d.treeExpanded],
    }, this._state.activeKey);
    this.emit({
      busy: false,
      imagePreview: null,
      codeContent: emptyCodeContent(),
      codeViewRevision: this._state.codeViewRevision + 1,
      treeRefreshTick: this._state.treeRefreshTick + 1,
    });
    this.setStatus('已清屏，可开始下一次导入；项目路径、配置和已导入文件保持不变。');
  }

  // ---------- Code preview & batch preview ----------

  previewTreeFile(entry: { name?: string; relative_path: string }): void {
    const root = this.draft().root.trim();
    if (!root) return;
    const d = this.draft();
    const item: CodeViewItem = {
      label: entry.relative_path, root, relativePath: entry.relative_path, origin: 'local',
      itemVersion: d.nextItemVersion,
    };
    const codeView = { batchId: ++this.batchSeq, items: [item], index: 0 };
    this.commitDraft({ codeView, nextItemVersion: d.nextItemVersion + 1 });
    this.activateTab('code-preview');
    void this.loadCodeViewItem(0);
  }

  openSourceEntryPreview(entryOrId: SourceEntry | string): void {
    const entry = typeof entryOrId === 'string' ? this.draft().sources.find(item => item.id === entryOrId) : entryOrId;
    if (!entry) return;
    const d = this.draft();
    const item: CodeViewItem = entry.kind === 'text'
      ? { sourceId: entry.id, label: entry.filename || `粘贴内容 #${entry.number}`, text: entry.text, origin: 'pasted', itemVersion: d.nextItemVersion }
      : { sourceId: entry.id, label: entry.filename || basename(entry.path), path: entry.path, stageId: entry.stageId || '', origin: entry.remoteName || entry.stageId ? 'staged' : 'local', itemVersion: d.nextItemVersion };
    this.commitDraft({ codeView: { batchId: ++this.batchSeq, items: [item], index: 0 }, nextItemVersion: d.nextItemVersion + 1 });
    this.activateTab('code-preview');
    void this.loadCodeViewItem(0);
  }

  openPastedPreview(entry: SourceEntry): void {
    this.openSourceEntryPreview(entry);
  }

  showBatchPreview(): void {
    const d = this.draft();
    const remoteEntries = d.sources.filter(entry => entry.role !== 'attachment' && (entry.remoteSession || entry.remoteName));
    if (!remoteEntries.length) {
      this.commitDraft({ remoteStatus: '当前项目尚未拉取远程源码；请先勾选并拉取后再查看本批原文。', remoteStatusError: false });
      return;
    }
    const items: CodeViewItem[] = remoteEntries.map((entry, index) => ({
      sourceId: entry.id,
      label: entry.remoteName || entry.filename || basename(entry.path),
      path: entry.path,
      stageId: entry.stageId || '',
      origin: 'staged',
      itemVersion: index + 1,
    }));
    this.commitDraft({ codeView: { batchId: ++this.batchSeq, items, index: 0 } });
    this.activateTab('code-preview');
    void this.loadCodeViewItem(0);
  }

  selectCodeIndex(index: number): void {
    const d = this.draft();
    if (!Number.isInteger(index) || index < 0 || index >= d.codeView.items.length) return;
    this.commitDraft({ codeView: { ...d.codeView, index } });
    void this.loadCodeViewItem(index);
  }

  footerCode(): void {
    const d = this.draft();
    if (d.codeView.items.length) { this.activateTab('code-preview'); return; }
    if (d.sources.some(entry => entry.remoteSession)) { this.showBatchPreview(); return; }
    const first = d.sources.find(entry => entry.role !== 'attachment');
    if (!first) { this.activateTab('code-preview'); return; }
    this.openSourceEntryPreview(first);
  }

  async loadCodeViewItem(index?: number): Promise<void> {
    const d = this.draft();
    const idx = index ?? d.codeView.index;
    const item = d.codeView.items[idx];
    const revision = ++this.codeSeq;
    this.emit({ codeViewRevision: revision });
    if (!item) {
      this.emit({ codeContent: emptyCodeContent() });
      return;
    }
    const key = this._state.activeKey;
    const fullPath = item.relativePath || item.path || '';
    const contentKey = JSON.stringify([d.codeView.batchId, idx, item.path, item.relativePath, item.stageId, item.text, item.itemVersion]);
    this.emit({
      codeContent: { key: contentKey, kind: 'empty', text: '', dataUrl: '', meta: '', label: item.label, fullPath, originText: originLabel(item.origin), loading: true, error: '' },
    });
    if (item.origin === 'pasted' || item.text !== undefined) {
      if (revision !== this.codeSeq || key !== this._state.activeKey) return;
      const text = item.text ?? '';
      this.emit({
        codeContent: { key: contentKey, kind: 'text', text, dataUrl: '', meta: `${text.length} 字符 · 粘贴原文只读预览`, label: item.label, fullPath, originText: '粘贴代码', loading: false, error: '' },
      });
      return;
    }
    const args: Record<string, unknown> = item.stageId ? { stage_id: item.stageId }
      : item.relativePath && item.root ? { root: item.root, relative_path: item.relativePath }
        : { path: item.path || '' };
    try {
      const value = await this.call('panel_fs_read', args);
      if (revision !== this.codeSeq || key !== this._state.activeKey) return;
      this.emit({
        codeContent: {
          key: contentKey,
          kind: value.kind === 'image' ? 'image' : 'text',
          text: value.text || '',
          dataUrl: value.data_url || '',
          meta: `${value.bytes} B · ${value.encoding || value.mime_type || ''} · 只读预览，不改变导入清单`,
          label: item.label, fullPath: item.path || fullPath,
          originText: originLabel(value.origin || item.origin),
          loading: false, error: '',
        },
      });
    } catch (error) {
      if (revision !== this.codeSeq || key !== this._state.activeKey) return;
      this.emit({
        codeContent: { key: contentKey, kind: 'empty', text: '', dataUrl: '', meta: '', label: item.label, fullPath, originText: originLabel(item.origin), loading: false, error: messageOf(error) },
      });
    }
  }

  // ---------- Remote ----------

  private updateRemoteSelectionUiCheck(ids: string[], manifest: RemoteManifest | null): string[] {
    const valid = new Set((manifest?.files || []).map(file => file.id));
    return ids.filter(id => valid.has(id));
  }

  setRemoteSearch(value: string): void { this.commitDraft({ remoteSearch: value }); }
  setRemoteMatchInput(value: string): void { this.commitDraft({ remoteMatchInput: value }); }
  setRemoteReqField(field: 'remoteReqProject' | 'remoteReqNamespace' | 'remoteReqPatterns', value: string): void { this.commitDraft({ [field]: value } as Partial<ProjectDraft>); }

  setRemoteSelection(ids: string[]): void {
    const d = this.draft();
    this.commitDraft({ remoteSelected: this.updateRemoteSelectionUiCheck([...new Set(ids)], d.remoteManifest) });
  }

  toggleRemoteFile(id: string, checked: boolean): void {
    const d = this.draft();
    const next = new Set(d.remoteSelected);
    if (checked) next.add(id); else next.delete(id);
    this.setRemoteSelection([...next]);
  }

  remoteMatch(): void {
    const d = this.draft();
    if (this._state.busy || !d.remoteManifest) return;
    const lines = [...new Set(d.remoteMatchInput.split(/\r?\n/).map(line => line.trim().toLowerCase()).filter(Boolean))];
    if (!lines.length) { this.commitDraft({ remoteStatus: '请输入多行匹配内容（每行一个名称或片段）。', remoteStatusError: true }); return; }
    const matched = d.remoteManifest.files.filter(file => lines.some(line => file.name.toLowerCase().includes(line)));
    const next = new Set(d.remoteSelected);
    for (const file of matched) next.add(file.id);
    this.commitDraft({ remoteSelected: [...next], remoteStatus: `多行匹配命中 ${matched.length} 项，当前共选中 ${next.size} 项。`, remoteStatusError: false });
  }

  remoteSelectFiltered(): void {
    const d = this.draft();
    if (this._state.busy || !d.remoteManifest) return;
    const next = new Set(d.remoteSelected);
    for (const file of filteredRemoteFiles(d.remoteManifest, d.remoteSearch)) next.add(file.id);
    this.commitDraft({ remoteSelected: [...next], remoteStatus: `已勾选当前筛选结果，当前共选中 ${next.size} 项。`, remoteStatusError: false });
  }

  remoteClearSelection(): void {
    this.commitDraft({ remoteSelected: [], remoteStatus: '已清空远程勾选。', remoteStatusError: false });
  }

  async remoteRefresh(): Promise<void> {
    if (this._state.busy) return;
    const key = this._state.activeKey;
    const epoch = this.epoch;
    const token = this.beginBusy();
    this.commitDraft({ remoteStatus: '正在获取远程清单…', remoteStatusError: false }, key);
    try {
      const value = await this.call('panel_remote_manifest', {});
      if (!this.isCurrent(token, epoch, key)) return;
      if (!value?.configured) {
        this.commitDraft({ remoteManifest: null, remoteSelected: [], remoteStatus: '尚未配置远程拉取，请先按上方说明放置本机配置文件。', remoteStatusError: false }, key);
        this.emit({ remoteConfigHint: value?.message || '未配置远程拉取。' });
        return;
      }
      const cur = this.draft();
      const foreignCount = foreignRemoteSourceCount(cur.sources, value.session);
      const patch: Partial<ProjectDraft> = {
        remoteManifest: value,
        remoteSelected: [],
        remoteReqProject: cur.remoteReqProject.trim() ? cur.remoteReqProject : (value.project || ''),
        remoteReqNamespace: cur.remoteReqNamespace.trim() ? cur.remoteReqNamespace : (value.namespace || ''),
      };
      if (foreignCount > 0) {
        patch.remoteStatus = `已切换到新清单（医院/项目：${value.project}，${value.files.length} 项），但来源清单仍保留 ${foreignCount} 项其他批次的远程来源；请先删除该批远程来源或完成导入后再拉取，手工来源不会自动删除。`;
        patch.remoteStatusError = true;
      } else {
        patch.remoteStatus = `已获取远程清单（${value.files.length} 项），请搜索、多行匹配或勾选后拉取。`;
        patch.remoteStatusError = false;
      }
      this.commitDraft(patch, key);
    } catch (error) {
      if (!this.isCurrent(token, epoch, key)) return;
      this.commitDraft({ remoteManifest: null, remoteSelected: [], remoteStatus: `获取远程清单失败：${messageOf(error)}`, remoteStatusError: true }, key);
    } finally {
      this.endBusy(token);
    }
  }

  async remotePull(): Promise<void> {
    const d = this.draft();
    const manifest = d.remoteManifest;
    if (this._state.busy || !manifest) return;
    const valid = new Set(manifest.files.map(file => file.id));
    const ids = d.remoteSelected.filter(id => valid.has(id));
    if (!ids.length) { this.commitDraft({ remoteStatus: '请先勾选或匹配要拉取的远程文件。', remoteStatusError: true }); return; }
    const session = manifest.session;
    const project = manifest.project;
    const preBlock = remoteBatchBlockReason(d.sources, session, ids.length);
    if (preBlock) {
      this.commitDraft({ remoteStatus: preBlock, remoteStatusError: true });
      this.setStatus(preBlock, true);
      return;
    }
    const key = this._state.activeKey;
    const epoch = this.epoch;
    const token = this.beginBusy();
    this.commitDraft({ remoteStatus: `正在拉取 ${ids.length} 个远程文件…`, remoteStatusError: false }, key);
    try {
      const value = await this.call('panel_remote_fetch', { session, ids });
      if (!this.isCurrent(token, epoch, key)) return;
      const cur = this.draft();
      if (cur.remoteManifest?.session !== session) throw new Error('拉取期间远程清单已切换，本批未加入来源清单。');
      const items = Array.isArray(value?.items) ? value.items : [];
      if (!items.length || items.length !== ids.length || items.some((item: any) => !item?.path || !item?.filename)) {
        throw new Error('远程返回文件数量或路径与所选不一致，整批未加入来源清单。');
      }
      const postBlock = remoteBatchBlockReason(cur.sources, session, items.length);
      if (postBlock) throw new Error(`拉取后来源清单复核未通过，本批未加入：${postBlock}`);
      let nextNumber = cur.nextSourceId;
      const additions: SourceEntry[] = items.map((item: any) => {
        const manifestFile = (cur.remoteManifest?.files || []).find(file => file.name === item.name);
        return {
          id: `src-${nextNumber}`, number: nextNumber++, kind: 'path', path: item.path, role: 'source',
          text: '', filename: item.filename, destination: '', preview: null, imageUrl: '',
          remoteName: item.name || item.filename, remoteSession: session, remoteProject: project,
          stageId: item.stage_id || '', remoteId: manifestFile?.id || '',
        };
      });
      const nextSelected = cur.remoteSelected.filter(id => !ids.includes(id));
      const nextSources = [...cur.sources, ...additions];
      this.commitInvalidated({
        sources: nextSources,
        nextSourceId: nextNumber,
        remoteSelected: nextSelected,
        remoteStatus: `已成功拉取 ${additions.length} 项并暂存到本机安全临时目录；可点击上方“查看本批源码”直接预览。`,
        remoteStatusError: false,
      }, undefined, key);
      this.setStatus(`已拉取 ${additions.length} 个远程文件加入来源清单（原手动来源保留），可点击“查看本批源码”阅读或预览确认冲突后导入。`);
    } catch (error) {
      if (!this.isCurrent(token, epoch, key)) return;
      const msg = messageOf(error);
      const retryHint = /会话|过期|重新获取/.test(msg) ? ' 请点击“获取远程清单”刷新后再重拉（已拉取的暂存来源不受影响）。' : '';
      this.setStatus(`远程拉取失败，整批未加入来源清单：${msg}${retryHint}`, true);
      this.commitDraft({ remoteStatus: `远程拉取失败：${msg}${retryHint}`, remoteStatusError: true }, key);
    } finally {
      this.endBusy(token);
    }
  }

  async sendRemoteRequest(): Promise<void> {
    if (this._state.busy) return;
    const d = this.draft();
    const project = d.remoteReqProject.trim();
    const namespace = d.remoteReqNamespace.trim();
    const patterns = [...new Set(d.remoteReqPatterns.split(/\r?\n/).map(line => line.trim()).filter(Boolean))];
    if (!project || !namespace) { this.commitDraft({ remoteReqStatus: '请填写目标医院项目与命名空间。', remoteReqError: true }); return; }
    if (!patterns.length) { this.commitDraft({ remoteReqStatus: '请填写至少一行源名称或前缀规则。', remoteReqError: true }); return; }
    const key = this._state.activeKey;
    const epoch = this.epoch;
    const token = this.beginBusy();
    this.commitDraft({ remoteReqStatus: `正在加密并发送 ${patterns.length} 行需求清单…`, remoteReqError: false }, key);
    try {
      const value = await this.call('panel_remote_request', { project, namespace, patterns });
      if (!this.isCurrent(token, epoch, key)) return;
      if (value?.sent !== true) throw new Error(value?.message || '本机尚未配置远程读取配置，无法发送。');
      const message = `已发送 ${value.count} 行名称到交换服务（有效期至 ${formatRemoteExpiry(value.expires_at)}）；请通知院内手动接收清单、预览后发布。`;
      this.commitDraft({ remoteReqStatus: message, remoteReqError: false }, key);
      this.setStatus(message);
    } catch (error) {
      if (!this.isCurrent(token, epoch, key)) return;
      this.commitDraft({ remoteReqStatus: `发送需求清单失败：${messageOf(error)}`, remoteReqError: true }, key);
      this.setStatus(`发送需求清单失败：${messageOf(error)}`, true);
    } finally {
      this.endBusy(token);
    }
  }

  viewRemoteFile(fileId: string): void {
    const d = this.draft();
    const file = d.remoteManifest?.files.find(item => item.id === fileId);
    if (!file) return;
    const pulled = d.sources.find(entry => entry.role !== 'attachment' && (
      entry.remoteSession === d.remoteManifest?.session &&
      (entry.remoteId ? entry.remoteId === file.id : entry.remoteName === file.name)
    ));
    if (pulled) this.openSourceEntryPreview(pulled);
    else this.commitDraft({ remoteStatus: `文件 ${file.name} 尚未拉取，请先勾选并拉取后再预览；当前未读取任何文件内容。`, remoteStatusError: false });
  }

  // ---------- History ----------

  setHistoryQuery(query: string): void { this.commitDraft({ historyQuery: query }); }

  async searchHistory(): Promise<void> {
    if (this._state.busy) return;
    const key = this._state.activeKey;
    const d = this.draft();
    if (!d.root.trim()) { this.setStatus('请先选择或输入项目目录。', true); return; }
    const searchedRoot = d.root.trim();
    const searchedQuery = d.historyQuery;
    const epoch = this.epoch;
    const token = this.beginBusy();
    try {
      const response = await this.call('panel_list_requirements', { root: searchedRoot, query: searchedQuery });
      if (!this.isCurrent(token, epoch, key)) return;
      const cur = this.draft();
      if (cur.root.trim() !== searchedRoot || cur.historyQuery !== searchedQuery) {
        this.setStatus('项目目录或查询已变化，请重新查找。');
        return;
      }
      this.commitDraft({ historyResponse: response }, key);
      this.setStatus(`找到 ${response.matches || 0} 个需求；材料归档状态不代表业务需求已实现。`);
    } catch (error) {
      if (this.isCurrent(token, epoch, key)) this.setStatus(`查找需求失败：${messageOf(error)}`, true);
    } finally {
      this.endBusy(token);
    }
  }

  generateHistoryPrompt(item: HistoryItem, responseProjectRoot?: string): void {
    if (this._state.busy) return;
    const root = this.draft().root.trim();
    const target = makePromptTarget(item, responseProjectRoot || root, root);
    const template = chosenTemplateById(this._state.selectedTemplateId, this._state.promptPreferences.templates);
    this.commitDraft({
      promptTarget: target,
      targetRoot: root,
      selectedTicket: item.orca_ticket || null,
      promptText: renderPromptText(template.body, target),
    });
    this.activateTab('prompts');
    this.emit({ promptStatus: '可临时修改预览，切换模板会重新生成。', promptWarning: '' });
  }

  // ---------- Prompt templates & Orca ----------

  private enqueuePromptSave<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.promptSaveQueue.then(fn, fn);
    this.promptSaveQueue = run.catch(() => {});
    return run;
  }

  private async persistPrompts(templates: PromptTemplate[], selected: string, remember: boolean): Promise<PromptPreferences> {
    return this.enqueuePromptSave(async () => {
      this.emit({ promptSaving: true });
      try {
        const response = await this.call('panel_save_prompts', {
          selected, templates, remember, revision: this._state.promptPreferences.revision,
        });
        const prefs: PromptPreferences = response.prompt_preferences;
        this.emit({ promptPreferences: prefs, promptWarning: '' });
        return prefs;
      } catch (error) {
        this.emit({ promptWarning: `模板设置未保存。${messageOf(error)}` });
        throw error;
      } finally {
        this.emit({ promptSaving: false });
      }
    });
  }

  async selectPromptTemplate(id: string): Promise<void> {
    const prefs = this._state.promptPreferences;
    const valid = chosenTemplateById(id, prefs.templates);
    const chosenId = (prefs.templates.some(t => t.id === id) || BUILT_IN_PROMPTS.some(t => t.id === id)) ? id : valid.id;
    // Session selection always updates immediately; persistence is separate and controlled by remember.
    this.emit({ selectedTemplateId: chosenId, promptStatus: '切换模板后已重新生成预览。', promptWarning: '' });
    const d = this.draft();
    if (d.promptTarget) {
      const template = chosenTemplateById(chosenId, prefs.templates);
      this.commitDraft({ promptText: renderPromptText(template.body, d.promptTarget) });
    }
    if (prefs.remember) {
      try { await this.persistPrompts(prefs.templates, chosenId, true); }
      catch { /* Keep session choice; warning is surfaced. */ }
    }
  }

  async setPromptRemember(remember: boolean): Promise<void> {
    const prefs = this._state.promptPreferences;
    const nextRemember = Boolean(remember);
    this.emit({ promptPreferences: { ...prefs, remember: nextRemember } });
    try {
      await this.persistPrompts(prefs.templates, nextRemember ? this._state.selectedTemplateId : 'general', nextRemember);
    } catch {
      this.emit({ promptPreferences: { ...this._state.promptPreferences, remember: prefs.remember } });
    }
  }

  updatePromptPreview(text: string): void {
    this.commitDraft({ promptText: text });
    this.emit({ promptStatus: '仅本次预览已修改，原模板不变。' });
  }

  resetPromptPreview(): string {
    const d = this.draft();
    const template = chosenTemplateById(this._state.selectedTemplateId, this._state.promptPreferences.templates);
    const text = renderPromptText(template.body, d.promptTarget);
    this.commitDraft({ promptText: text });
    this.emit({ promptStatus: '已按模板重新生成。' });
    return text;
  }

  async savePromptTemplate(input: { id?: string; name: string; body: string }): Promise<string> {
    const prefs = this._state.promptPreferences;
    const name = String(input.name || '').trim();
    const body = String(input.body || '');
    if (!name || !body.trim()) throw new Error('请填写模板名称和正文。');
    const id = input.id?.startsWith('custom-') ? input.id.toLowerCase() : customPromptId();
    if ([...BUILT_IN_PROMPTS, ...prefs.templates].some(t => t.name.toLowerCase() === name.toLowerCase() && t.id !== id)) {
      throw new Error('模板名称已使用，请换一个名称。');
    }
    const templates = prefs.templates.some(t => t.id === id)
      ? prefs.templates.map(t => t.id === id ? { id, name, body } : t)
      : [...prefs.templates, { id, name, body }];
    await this.persistPrompts(templates, id, prefs.remember);
    this.emit({ selectedTemplateId: id });
    const d = this.draft();
    if (d.promptTarget) this.commitDraft({ promptText: renderPromptText(body, d.promptTarget) });
    return id;
  }

  async deletePromptTemplate(id: string): Promise<void> {
    const prefs = this._state.promptPreferences;
    const nextSelected = this._state.selectedTemplateId === id ? 'general' : this._state.selectedTemplateId;
    await this.persistPrompts(prefs.templates.filter(t => t.id !== id), nextSelected, prefs.remember);
    this.emit({ selectedTemplateId: nextSelected });
    const d = this.draft();
    if (d.promptTarget) this.resetPromptPreview();
  }

  orcaView(): { visible: boolean; projectText: string; buttonText: string; disabled: boolean; statusText: string; error: boolean } {
    const d = this.draft();
    const target = d.promptTarget;
    const ticket = d.selectedTicket || '';
    const receipt = ticket ? this._state.orcaLaunchStates[ticket] : undefined;
    const pending = receipt?.status === 'pending';
    const sent = receipt?.status === 'sent';
    const unsure = receipt?.status === 'unknown';
    const mismatch = Boolean(target && d.targetRoot !== d.root.trim());
    const blocked = mismatch ? '项目目录已变化，请重新选择需求。'
      : !ticket ? '此需求缺少有效的项目目录，请重新查找。'
        : !d.promptText.trim() ? '请先填写提示词。'
          : d.promptText.length > 24000 ? '提示词超过 24000 个字符，请缩短后发送。' : '';
    const disabled = !target?.requirement_dir || !this._state.ready || this._state.busy || this._state.promptSaving || Boolean(blocked || pending || sent || unsure);
    const buttonText = pending ? '正在启动 Codex…' : sent ? '已发送到 Orca' : unsure ? '请先核对 Orca' : '发送到 Orca 并开始开发';
    const statusText = sent
      ? `${receipt?.added ? '已添加项目。' : ''}已提交给 Codex，开发进度请在 Orca 查看。\n会话：${receipt?.session_id || ''}`
      : unsure ? `发送结果未确认，请先在 Orca 核对会话，避免重复派工。${receipt?.message || ''}`
        : receipt?.message || blocked;
    return { visible: Boolean(target), projectText: target ? `Orca 项目 · ${target.project_dir}` : '', buttonText, disabled, statusText, error: !(sent || pending) && Boolean(statusText) };
  }

  async sendOrca(): Promise<void> {
    const view = this.orcaView();
    const d = this.draft();
    const ticket = d.selectedTicket || '';
    if (view.disabled || !ticket || !d.promptText.trim()) return;
    this.emit({ orcaLaunchStates: { ...this._state.orcaLaunchStates, [ticket]: { status: 'pending', message: '正在匹配本机工作区并发送当前预览…' } } });
    try {
      const receipt = await this.call('panel_send_orca', { ticket, prompt: d.promptText });
      this.emit({ orcaLaunchStates: { ...this._state.orcaLaunchStates, [ticket]: receipt?.status ? receipt : { status: 'unknown' } } });
    } catch (error) {
      this.emit({ orcaLaunchStates: { ...this._state.orcaLaunchStates, [ticket]: { status: 'unknown', message: messageOf(error) } } });
    }
  }
}

const TAB_ID_LOOKUP: Record<string, true> = Object.fromEntries(ALL_TAB_IDS.map(k => [k, true]));

function parentFolder(root: string): string {
  const parts = String(root || '').replace(/[\\/]+$/, '').split(/[\\/]+/).filter(Boolean);
  return parts.length > 1 ? parts[parts.length - 2] : '';
}

function originLabel(origin: string): string {
  const map: Record<string, string> = { local: '本地文件', staged: '暂存文件', pasted: '粘贴代码' };
  return map[origin] || '只读文件';
}

function makePromptTarget(item: { id?: string; title?: string; directory: string }, root: string, _inputRoot: string): Record<string, string> {
  return {
    requirement_id: item.id || '未编号', requirement_title: item.title || '未填写标题',
    requirement_dir: item.directory, project_dir: root,
    coordinator: 'Codex', executor: 'Qoder CLI（qoder）', reviewer: 'Codex',
    execution_rules: '按需求范围修改并验证，报告修改文件、验证结果和未验证项。完成后追加真实进度和下一步，保留原始修改说明。未获授权不提交、不推送、不部署。',
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
