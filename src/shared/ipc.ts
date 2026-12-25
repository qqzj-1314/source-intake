export const IPC_CHANNELS = {
  callTool: 'si:call-tool',
  getRuntimeInfo: 'si:get-runtime-info',
  writeClipboard: 'si:write-clipboard',
} as const;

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
}
