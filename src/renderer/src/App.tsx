import { useCallback, useEffect, useRef, useState } from 'react';
import type { RuntimeInfo } from '../../shared/ipc';

const PANEL_URL = 'si-panel://panel/panel.html';

type BackendState = 'loading' | 'ready' | 'error';

function currentTheme(): 'light' | 'dark' {
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export default function App() {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [backendState, setBackendState] = useState<BackendState>('loading');
  const [runtimeInfo, setRuntimeInfo] = useState<RuntimeInfo | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [projectCount, setProjectCount] = useState<number | null>(null);

  const refreshRuntime = useCallback(async () => {
    setBackendState('loading');
    try {
      const info = await window.sourceIntakeDesktop.getRuntimeInfo();
      setRuntimeInfo(info);
      setBackendState(info.backendReady ? 'ready' : 'error');
      if (info.backendReady) {
        const state = await window.sourceIntakeDesktop.callTool('panel_state', {});
        const projects = (state.structuredContent as { settings?: { projects?: unknown } } | undefined)?.settings?.projects;
        if (Array.isArray(projects)) setProjectCount(projects.length);
        else if (projects && typeof projects === 'object') setProjectCount(Object.keys(projects).length);
      }
    } catch {
      setBackendState('error');
    }
  }, []);

  useEffect(() => {
    void refreshRuntime();
  }, [refreshRuntime, reloadKey]);

  useEffect(() => {
    const postToFrame = (message: Record<string, unknown>) => {
      frameRef.current?.contentWindow?.postMessage({ jsonrpc: '2.0', ...message }, '*');
    };

    const onMessage = async (event: MessageEvent) => {
      if (event.source !== frameRef.current?.contentWindow) return;
      const message = event.data;
      if (!message || message.jsonrpc !== '2.0') return;
      if (message.id === undefined) return;

      if (message.method === 'ui/initialize') {
        postToFrame({
          id: message.id,
          result: {
            protocolVersion: '2026-01-26',
            hostContext: { theme: currentTheme() },
          },
        });
        return;
      }

      if (message.method === 'tools/call') {
        const name = message.params?.name;
        const args = message.params?.arguments ?? {};
        try {
          if (typeof name !== 'string') throw new Error('缺少工具名称');
          const result = await window.sourceIntakeDesktop.callTool(name, args);
          postToFrame({ id: message.id, result });
        } catch (error) {
          postToFrame({
            id: message.id,
            error: { code: -32000, message: error instanceof Error ? error.message : '桌面调用失败' },
          });
        }
        return;
      }

      postToFrame({ id: message.id, error: { code: -32601, message: '不支持的面板请求' } });
    };

    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [reloadKey]);

  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => {
      frameRef.current?.contentWindow?.postMessage(
        {
          jsonrpc: '2.0',
          method: 'ui/notifications/host-context-changed',
          params: { theme: currentTheme() },
        },
        '*',
      );
    };
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark">SI</span>
          <div>
            <div className="brand-title">源码导入</div>
            <div className="brand-subtitle">独立桌面版 · Electron + React</div>
          </div>
        </div>
        <div className="status-group">
          <span
            className={`status-pill status-${backendState}`}
            title={runtimeInfo?.backendError ?? runtimeInfo?.pythonPath ?? undefined}
          >
            {backendState === 'loading' && '后端启动中…'}
            {backendState === 'ready' && '后端已就绪'}
            {backendState === 'error' && `后端异常${runtimeInfo?.backendError ? `：${runtimeInfo.backendError}` : ''}`}
          </span>
          {projectCount !== null && <span className="info-pill">已保存项目 {projectCount}</span>}
          {runtimeInfo && <span className="info-pill">Node {runtimeInfo.nodeVersion}</span>}
          <button type="button" className="reload-button" onClick={() => setReloadKey(key => key + 1)}>
            重载面板
          </button>
        </div>
      </header>
      <main className="workspace">
        <iframe
          key={reloadKey}
          ref={frameRef}
          title="源码导入工作区"
          src={PANEL_URL}
          sandbox="allow-scripts"
          className="panel-frame"
        />
      </main>
    </div>
  );
}
