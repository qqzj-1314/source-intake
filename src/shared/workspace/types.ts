export type ConflictStrategy = 'skip' | 'backup-replace';
export type ProfileKind = 'hisui' | 'flat';
export type ClsLayout = 'package' | 'fullname';
export type RouteKind = 'csp' | 'js' | 'css' | 'cls';
export type SourceRole = 'source' | 'attachment';

export interface RequirementFields {
  system: 'manual' | 'BOS';
  id: string;
  title: string;
  description: string;
  url: string;
  prompt: string;
  updated_at: string;
  linked_requirements?: LinkedRequirementSpec[];
}

export interface LinkedRequirementSpec {
  system: 'BOS';
  id: string;
  title: string;
  description?: string;
  updated_at?: string;
  url?: string;
}

export interface RequirementOrigin {
  system: 'BOS';
  id: string;
}

export interface SourcePreviewItem {
  kind?: string;
  status?: string;
  final_status?: string;
  destination?: string;
  filename?: string;
  notes?: string[];
  error?: string;
  [key: string]: unknown;
}

export interface SourceEntry {
  id: string;
  number: number;
  kind: 'path' | 'text';
  role: SourceRole;
  path: string;
  text: string;
  filename: string;
  destination: string;
  preview: SourcePreviewItem | null;
  imageUrl: string;
  pastedImage?: boolean;
  bosAuto?: boolean;
  bosKind?: 'snapshot' | 'material';
  bosRequirementId?: string;
  bosSourceUrl?: string;
  bosLinked?: boolean;
  remoteName?: string;
  remoteSession?: string;
  remoteProject?: string;
  stageId?: string;
  remoteId?: string;
}

export interface ProjectRule {
  root: string;
  project_name: string;
  profile: ProfileKind;
  routes: Partial<Record<RouteKind, string>>;
  cls_layout: ClsLayout;
}

export interface SettingsData {
  recent_roots: string[];
  projects: Record<string, ProjectRule>;
  project_revisions?: Record<string, string>;
  revision?: string;
  warnings?: string[];
  paths?: { panel: string; legacy: string | null; legacy_exists: boolean };
}

export interface PromptTemplate {
  id: string;
  name: string;
  body: string;
}

export interface PromptPreferences {
  remember: boolean;
  selected: string;
  templates: PromptTemplate[];
  revision: string;
}

export interface BosEntry {
  queryId?: string;
  record: Record<string, unknown> | null;
  requirement: RequirementFields | null;
  error?: string;
  queryFailed?: boolean;
  missing?: boolean;
  truncated: boolean;
  checked: boolean;
}

export interface BosInputs {
  id: string;
  tuser: string;
  tgroup: string;
  date: string;
  date2: string;
  title: string;
}

export interface LinkedBosItem {
  requirement: RequirementFields;
  record: Record<string, unknown> | null;
  truncated: boolean;
  inherited?: boolean;
  collectError: string;
  materialFailures: Array<{ filename?: string; url?: string; message?: string }>;
  added: number;
  collecting: boolean;
}

export interface RemoteFileItem {
  id: string;
  name: string;
  filename: string;
  size: number;
  sha256?: string;
}

export interface RemoteManifest {
  configured?: boolean;
  session: string;
  project: string;
  environment?: string;
  namespace?: string;
  expires_at?: number;
  files: RemoteFileItem[];
}

export interface HistoryItem {
  id?: string;
  title?: string;
  directory: string;
  warnings?: string[];
  orca_ticket?: string | null;
}

export interface HistoryResponse {
  items?: HistoryItem[];
  project_root?: string;
  matches?: number;
  warnings?: string[];
}

export interface CodeViewItem {
  sourceId?: string;
  label: string;
  path?: string;
  relativePath?: string;
  root?: string;
  stageId?: string;
  origin: 'local' | 'staged' | 'pasted';
  text?: string;
  itemVersion: number;
}

export interface CodeViewState {
  batchId: number;
  items: CodeViewItem[];
  index: number;
}

export interface CodeContentState {
  key: string;
  kind: 'text' | 'image' | 'empty';
  text: string;
  dataUrl: string;
  meta: string;
  label: string;
  fullPath: string;
  originText: string;
  loading: boolean;
  error: string;
}

export interface PreviewState {
  previewId: string;
  expiresAt: string;
  plan: Record<string, any>;
  blocked: boolean;
}

export interface ProjectDraft {
  baseProjectRevision: string;
  root: string;
  rootInput: string;
  projectName: string;
  profile: ProfileKind;
  routes: Record<RouteKind, string>;
  clsLayout: ClsLayout;
  sessionId: string;
  nextSourceId: number;
  nextItemVersion: number;
  conflict: ConflictStrategy;
  requirement: RequirementFields;
  requirementOrigin: RequirementOrigin | null;
  originNote: string;
  linkedRequirements: LinkedBosItem[];
  bosInputs: BosInputs;
  bosResults: BosEntry[];
  bosSelected: number;
  bosMultiMode: boolean;
  bosBusy: boolean;
  bosRevision: number;
  bosApplyRevision: number;
  bosStatus: string;
  bosStatusError: boolean;
  bosMaterialStatus: string;
  bosMaterialError: boolean;
  sources: SourceEntry[];
  remoteManifest: RemoteManifest | null;
  remoteSelected: string[];
  remoteSearch: string;
  remoteMatchInput: string;
  remoteStatus: string;
  remoteStatusError: boolean;
  remoteReqProject: string;
  remoteReqNamespace: string;
  remoteReqPatterns: string;
  remoteReqStatus: string;
  remoteReqError: boolean;
  pasteText: string;
  pasteFilename: string;
  pasteBoxHidden: boolean;
  historyQuery: string;
  historyResponse: HistoryResponse | null;
  preview: PreviewState | null;
  summaryOverride: { text: string; tone: string } | null;
  importResult: Record<string, any> | null;
  importInputRoot: string;
  promptTarget: Record<string, string> | null;
  targetRoot: string;
  selectedTicket: string | null;
  promptText: string;
  codeView: CodeViewState;
  treeExpanded: string[];
}

export interface OrcaLaunchState {
  status: 'pending' | 'sent' | 'unknown';
  message?: string;
  session_id?: string;
  added?: boolean;
}

export interface ImagePreviewModal {
  entryId: string;
  title: string;
  dataUrl: string;
  loading: boolean;
  error: string;
  originalSize: boolean;
}

export interface WorkspaceState {
  ready: boolean;
  busy: boolean;
  connectionLabel: string;
  statusText: string;
  statusError: boolean;
  settings: SettingsData | null;
  defaults: { profile: ProfileKind; routes: Record<RouteKind, string>; cls_layout: ClsLayout };
  promptPreferences: PromptPreferences;
  selectedTemplateId: string;
  promptStatus: string;
  promptWarning: string;
  promptSaving: boolean;
  orcaLaunchStates: Record<string, OrcaLaunchState>;
  remoteConfigHint: string;
  bosConnectionText: string;
  bosConnected: boolean;
  bosConfigured: boolean;
  activeKey: string;
  drafts: Record<string, ProjectDraft>;
  tabs: { open: string[]; active: string };
  panes: { leftCollapsed: boolean; rightCollapsed: boolean };
  projectNotice: string;
  codeContent: CodeContentState;
  codeViewRevision: number;
  imagePreview: ImagePreviewModal | null;
  treeRefreshTick: number;
}

export type ToolCallRaw = (name: string, args?: Record<string, unknown>) => Promise<any>;

export interface ProjectListItem {
  root: string;
  name: string;
  label: string;
  key: string;
}
