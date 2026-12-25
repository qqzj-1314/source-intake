import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const MAX_ARGS_CHARS = 32 * 1024 * 1024;
const CALL_TIMEOUT_MS = 310_000;
const SERIALIZED_TOOLS = new Set(['panel_save_settings', 'panel_save_prompts']);

export interface NativeBridge {
  clipboard(): Promise<Record<string, unknown>>;
  screenshot(): Promise<Record<string, unknown>>;
  chooseDirectory(initial: string): Promise<Record<string, unknown>>;
  chooseFiles(initial: string, purpose?: string): Promise<Record<string, unknown>>;
}

interface McpServerHandle {
  connect(transport: unknown): Promise<void>;
  close(): Promise<void>;
}

interface ToolDescriptor {
  name: string;
  _meta?: {
    ui?: {
      resourceUri?: string;
      visibility?: string[];
    };
  };
}

interface ServerModule {
  createServer(options: Record<string, unknown>): Promise<McpServerHandle>;
  panelHtml(): Promise<string>;
  PANEL_URI: string;
}

interface EngineModule {
  detectPython(): Promise<string>;
}

export interface DesktopBackendOptions {
  pluginDir: string;
  native: NativeBridge;
  python?: string;
  settingsDir?: string;
}

export interface DesktopBackend {
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>;
  panelHtml(): Promise<string>;
  pythonPath(): string;
  close(): Promise<void>;
}

export async function startDesktopBackend(options: DesktopBackendOptions): Promise<DesktopBackend> {
  const serverUrl = pathToFileURL(join(options.pluginDir, 'server.mjs')).href;
  const engineUrl = pathToFileURL(join(options.pluginDir, 'engine.mjs')).href;
  const [serverModule, engineModule] = await Promise.all([
    import(/* @vite-ignore */ serverUrl) as Promise<ServerModule>,
    import(/* @vite-ignore */ engineUrl) as Promise<EngineModule>,
  ]);

  const pythonPath = options.python || await engineModule.detectPython();
  const server = await serverModule.createServer({
    python: pythonPath,
    native: options.native,
    ...(options.settingsDir ? { settingsDir: options.settingsDir } : {}),
    serverName: 'source_intake_desktop',
  });
  const client = new Client({ name: 'source-intake-desktop', version: '1.0.0' });
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();

  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
  } catch (error) {
    await server.close().catch(() => {});
    throw error;
  }

  const { tools } = await client.listTools();
  const allowed = new Set(
    (tools as ToolDescriptor[])
      .filter(({ name, _meta }) =>
        name.startsWith('panel_') &&
        _meta?.ui?.resourceUri === serverModule.PANEL_URI &&
        _meta.ui.visibility?.length === 1 &&
        _meta.ui.visibility[0] === 'app')
      .map(({ name }) => name),
  );

  let saves: Promise<unknown> = Promise.resolve();
  let closing: Promise<void> | null = null;

  const dispatch = (name: string, args: Record<string, unknown>) =>
    client.callTool({ name, arguments: args }, undefined, { timeout: CALL_TIMEOUT_MS });

  return {
    async callTool(name, args) {
      if (!allowed.has(name)) throw new Error('该工具不属于面板');
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('参数格式不正确');
      if (JSON.stringify(args).length > MAX_ARGS_CHARS) throw new Error('请求超过 32 MiB');
      if (!SERIALIZED_TOOLS.has(name)) return dispatch(name, args);
      const task = saves.then(() => dispatch(name, args));
      saves = task.catch(() => {});
      return task;
    },
    panelHtml: () => serverModule.panelHtml(),
    pythonPath: () => pythonPath,
    close() {
      return (closing ??= (async () => {
        await server.close().catch(() => {});
        await client.close().catch(() => {});
      })());
    },
  };
}
