import type { WorkspaceTabPreferences } from './workspace/tab-preferences';

export type { WorkspaceTabPreferences } from './workspace/tab-preferences';

export const IPC_CHANNELS = {
  callTool: 'si:call-tool',
  getRuntimeInfo: 'si:get-runtime-info',
  writeClipboard: 'si:write-clipboard',
  getSettings: 'si:get-settings',
  saveWorkspaceSettings: 'si:save-workspace-settings',
  saveBosCredentials: 'si:save-bos-credentials',
  clearBosCredentials: 'si:clear-bos-credentials',
} as const;

export type BosCredentialSource = 'ui' | 'env' | 'none';

export interface SecretSummary {
  hasValue: boolean;
  last4?: string;
}

export interface BosSettingsStatusView {
  source: BosCredentialSource;
  configured: boolean;
  uiSaved: { gatewayKey: SecretSummary; bosToken: SecretSummary };
  environment: { gatewayKey: { hasValue: boolean }; bosToken: { hasValue: boolean } };
  encryptionAvailable: boolean;
  sessionOnly: boolean;
  warning?: string;
}

export interface DesktopSettingsView {
  revision: string;
  workspace: WorkspaceTabPreferences;
  bos: BosSettingsStatusView;
}

export interface RuntimeInfo {
  appVersion: string;
  platform: string;
  electronVersion: string;
  nodeVersion: string;
  pythonPath: string | null;
  pluginDir: string;
  backendReady: boolean;
  backendError: string | null;
  savedProjectCount: number | null;
}

export interface McpToolResult {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface SourceIntakeDesktopApi {
  callTool(name: string, args?: Record<string, unknown>): Promise<McpToolResult>;
  getRuntimeInfo(): Promise<RuntimeInfo>;
  writeClipboard(text: string): Promise<boolean>;
  getSettings(): Promise<DesktopSettingsView>;
  saveWorkspaceSettings(input: { workspace: WorkspaceTabPreferences; expectedRevision: string }): Promise<DesktopSettingsView>;
  saveBosCredentials(input: { gatewayKey?: string; bosToken?: string; expectedRevision: string }): Promise<DesktopSettingsView>;
  clearBosCredentials(input: { expectedRevision: string }): Promise<DesktopSettingsView>;
}
