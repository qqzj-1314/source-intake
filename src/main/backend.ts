import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { BosClientManager, type BosClientFactory, type BosEnvValues } from './bos-client-manager';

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
  remoteConfigPath?: string;
  engineBinDir?: string;
  bosEnv?: BosEnvValues;
  bosClientFactory?: BosClientFactory;
}

export interface DesktopBackend {
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>;
  updateBosEnv(env: BosEnvValues): Promise<void>;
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

  const exeSuffix = process.platform === 'win32' ? '.exe' : '';
  const requiredExes = ['source_intake', 'requirement_context', 'requirement_index', 'requirement_handoff']
    .map(name => name + exeSuffix);
  const binDir = options.engineBinDir;
  const hasBundledExes = Boolean(
    binDir && requiredExes.every(name => existsSync(join(binDir, name))),
  );
  const previousBinDir = process.env.SOURCE_INTAKE_ENGINE_BIN_DIR;
  if (hasBundledExes) process.env.SOURCE_INTAKE_ENGINE_BIN_DIR = binDir!;
  else delete process.env.SOURCE_INTAKE_ENGINE_BIN_DIR;

  let pythonPath = options.python || '';
  if (!pythonPath) {
    try {
      pythonPath = await engineModule.detectPython();
    } catch (error) {
      if (!hasBundledExes) throw error;
      // Python is optional when all engine CLIs run from bundled executables; native bridge is Electron's.
      pythonPath = join(options.engineBinDir!, 'unused-python-fallback');
    }
  }

  const initialBosEnv: BosEnvValues = options.bosEnv || {
    IMEDWAY_GATEWAY_KEY: process.env.IMEDWAY_GATEWAY_KEY || '',
    IMEDWAY_BOS_TOKEN: process.env.IMEDWAY_BOS_TOKEN || '',
  };
  let bosFactory = options.bosClientFactory;
  if (!bosFactory) {
    const bosUrl = pathToFileURL(join(options.pluginDir, 'bos-client.mjs')).href;
    const bosModule = await import(/* @vite-ignore */ bosUrl) as { createBosClient(options: { env: BosEnvValues }): unknown };
    bosFactory = opts => bosModule.createBosClient(opts) as ReturnType<BosClientFactory>;
  }
  const bosManager = new BosClientManager(initialBosEnv, bosFactory);

  let server: McpServerHandle;
  try {
    server = await serverModule.createServer({
      python: pythonPath,
      native: options.native,
      bos: bosManager.client,
      ...(options.settingsDir ? { settingsDir: options.settingsDir } : {}),
      ...(options.remoteConfigPath ? { remote: { configPath: options.remoteConfigPath } } : {}),
      serverName: 'source_intake_desktop',
    });
  } catch (error) {
    if (previousBinDir === undefined) delete process.env.SOURCE_INTAKE_ENGINE_BIN_DIR;
    else process.env.SOURCE_INTAKE_ENGINE_BIN_DIR = previousBinDir;
    throw error;
  }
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
    pythonPath: () => pythonPath,
    updateBosEnv: env => bosManager.updateEnv(env),
    close() {
      return (closing ??= (async () => {
        if (previousBinDir === undefined) delete process.env.SOURCE_INTAKE_ENGINE_BIN_DIR;
        else process.env.SOURCE_INTAKE_ENGINE_BIN_DIR = previousBinDir;
        await server.close().catch(() => {});
        await client.close().catch(() => {});
        await bosManager.close().catch(() => {});
      })());
    },
  };
}
