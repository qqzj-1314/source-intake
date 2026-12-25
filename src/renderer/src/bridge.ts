export interface SourcePreviewInfo {
  previewId: string;
  expiresAt: string;
  blocked: boolean;
  summary: { ready?: number; pending?: number; invalid?: number; conflict?: number; total?: number; written?: number; [key: string]: unknown } | null;
}

export interface SourceItemView {
  id: string;
  number: number;
  kind: 'path' | 'text';
  role: 'source' | 'attachment' | string;
  path: string;
  filename: string;
  destination: string;
  textLength: number;
  label: string;
  kindText: string;
  status: string;
  statusText: string;
  notesText: string;
  isImage: boolean;
  remoteName: string;
  remoteSession: string;
  bosAuto: boolean;
}

export interface ProjectItemView {
  root: string;
  name: string;
  label: string;
  key: string;
}

export interface PromptTemplateView {
  id: string;
  name: string;
  body: string;
}

export interface PromptStateView {
  preferences: {
    remember: boolean;
    selected: string;
    revision: string;
    templates: PromptTemplateView[];
  };
  selectedTemplateId: string;
  builtIns: PromptTemplateView[];
  fields: Record<string, string>;
  target: {
    requirement_id: string;
    requirement_title: string;
    requirement_dir: string;
    project_dir: string;
    [key: string]: string;
  } | null;
  previewText: string;
  statusText: string;
  warningText: string;
  orca: {
    visible: boolean;
    projectText: string;
    buttonText: string;
    disabled: boolean;
    statusText: string;
    statusHidden: boolean;
  };
}

export interface BosResultView {
  index: number;
  checked: boolean;
  error: string;
  queryFailed: boolean;
  record: Record<string, unknown> | null;
}

export interface BosStateView {
  connectionText: string;
  busy: boolean;
  cancelVisible: boolean;
  cancelDisabled: boolean;
  statusText: string;
  materialStatus: string;
  inputs: Record<'id' | 'tuser' | 'tgroup' | 'date' | 'date2' | 'title', string>;
  multiMode: boolean;
  selected: number;
  results: BosResultView[];
  applyText: string;
  applyDisabled: boolean;
  appendText: string;
  appendDisabled: boolean;
  appendVisible: boolean;
  linkedCountText: string;
  linkedModeActive: boolean;
  linked: Array<{
    id: string;
    title: string;
    collecting: boolean;
    collectError: string;
    updatedAt: string;
    failuresCount: number;
  }>;
}

export interface RemoteFileView {
  id: string;
  name: string;
  filename: string;
  size: number;
  sha256: string;
}

export interface RemoteStateView {
  configHint: string;
  manifest: {
    configured?: boolean;
    session: string;
    project: string;
    environment?: string;
    namespace?: string;
    expires_at?: number;
    files: RemoteFileView[];
  } | null;
  selectedIds: string[];
  statusText: string;
  metaText: string;
  metaVisible: boolean;
  selectedCountText: string;
  pullDisabled: boolean;
  pullText: string;
  batchDisabled: boolean;
  batchText: string;
  busy: boolean;
}

export interface CodeItemContent {
  kind: 'text' | 'image' | 'empty';
  text?: string;
  dataUrl?: string;
  meta?: string;
  label?: string;
  originText?: string;
}

export interface PanelSnapshot {
  ready: boolean;
  busy: boolean;
  connectionLabel: string;
  root: string;
  projectKey: string;
  projectName: string;
  projectNotice: string;
  projects: ProjectItemView[];
  settingsProjects: Record<string, { root: string; project_name: string; profile?: string; routes?: Record<string, string>; cls_layout?: string }>;
  defaults: { profile: string; routes: Record<string, string>; cls_layout: string };
  tabs: { open: string[]; active: string };
  statusText: string;
  statusError: boolean;
  summaryText: string;
  summaryClass: string;
  footerSourceText: string;
  requirement: { id: string; title: string; system: string };
  preview: SourcePreviewInfo | null;
  canPreview: boolean;
  canImport: boolean;
  conflict: string;
  sources: SourceItemView[];
  pulledRemoteCount: number;
  codeView: { items: Array<{ label: string; origin: string }>; index: number; originText: string };
  prompt: PromptStateView;
  bos: BosStateView;
  remote: RemoteStateView;
}

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export class PanelBridgeClient {
  private pending = new Map<string, PendingRequest>();
  private getFrameWindow: () => Window | null;
  private onSnapshot: (snapshot: PanelSnapshot) => void;
  private onReadyChange: (ready: boolean) => void;

  constructor(
    getFrameWindow: () => Window | null,
    onSnapshot: (snapshot: PanelSnapshot) => void,
    onReadyChange: (ready: boolean) => void,
  ) {
    this.getFrameWindow = getFrameWindow;
    this.onSnapshot = onSnapshot;
    this.onReadyChange = onReadyChange;
  }

  handleWindowMessage(event: MessageEvent): boolean {
    if (event.source !== this.getFrameWindow() || !event.source) return false;
    const data = event.data as {
      jsonrpc?: string;
      siBridge?: boolean;
      type?: string;
      id?: string | number;
      snapshot?: PanelSnapshot;
      result?: unknown;
      error?: { message?: string };
    } | null;
    if (!data || data.jsonrpc !== '2.0' || data.siBridge !== true) return false;

    if (data.type === 'ready') {
      this.onReadyChange(true);
      void this.request<PanelSnapshot>('snapshot')
        .then(snapshot => this.onSnapshot(snapshot))
        .catch(() => {});
      return true;
    }
    if (data.type === 'changed') {
      if (data.snapshot) this.onSnapshot(data.snapshot);
      return true;
    }
    if (data.id !== undefined) {
      const entry = this.pending.get(String(data.id));
      if (entry) {
        this.pending.delete(String(data.id));
        clearTimeout(entry.timer);
        if (data.error) entry.reject(new Error(data.error.message || '面板操作失败'));
        else entry.resolve(data.result);
      }
      return true;
    }
    return true;
  }

  request<T = unknown>(action: string, args: Record<string, unknown> = {}): Promise<T> {
    const target = this.getFrameWindow();
    if (!target) return Promise.reject(new Error('面板尚未加载'));
    const id = crypto.randomUUID();
    const timeoutMs = action === 'snapshot' ? 15000 : 320000;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('面板操作超时'));
      }, timeoutMs);
      this.pending.set(id, { resolve: value => resolve(value as T), reject, timer });
      target.postMessage(
        { jsonrpc: '2.0', siBridge: true, id, action, args },
        '*',
      );
    });
  }

  dispose(): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('面板连接已重置'));
    }
    this.pending.clear();
    this.onReadyChange(false);
  }
}

export const TAB_LABELS: Record<string, string> = {
  requirement: '关联需求',
  remote: '拉取代码',
  paste: '粘贴代码',
  'code-preview': '代码预览',
  sources: '来源清单',
  attachments: '需求附件',
  rules: '目录规则',
  history: '已有需求',
  plan: '预览与导入',
  prompts: 'AI 提示词',
};

export const ALL_TAB_IDS = Object.keys(TAB_LABELS);
export const REACT_TAB_IDS = new Set(['sources', 'code-preview', 'prompts', 'remote']);
