import { useCallback, useEffect, useRef, useState } from 'react';
import type { RuntimeInfo } from '../../shared/ipc';
import {
  ALL_TAB_IDS,
  PanelBridgeClient,
  REACT_TAB_IDS,
  TAB_LABELS,
  type PanelSnapshot,
} from './bridge';
import ProjectSidebar from './components/ProjectSidebar';
import SourceList from './components/SourceList';
import CodePreview from './components/CodePreview';
import PromptPanel from './components/PromptPanel';
import BosPanel from './components/BosPanel';
import RemotePanel from './components/RemotePanel';
import ProjectTree from './components/ProjectTree';
import type { BridgeSend } from './components/common';

const PANEL_URL = 'si-panel://panel/panel.html';

function currentTheme(): 'light' | 'dark' {
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export default function App() {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const bridgeRef = useRef<PanelBridgeClient | null>(null);
  const lastLegacyActiveRef = useRef<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [snapshot, setSnapshot] = useState<PanelSnapshot | null>(null);
  const [bridgeReady, setBridgeReady] = useState(false);
  const [activeTab, setActiveTab] = useState('requirement');
  const [showTree, setShowTree] = useState(true);
  const [tabMenuOpen, setTabMenuOpen] = useState(false);
  const [actionError, setActionError] = useState('');
  const [runtimeInfo, setRuntimeInfo] = useState<RuntimeInfo | null>(null);

  const send: BridgeSend = useCallback(<T,>(action: string, args: Record<string, unknown> = {}): Promise<T> => {
    const client = bridgeRef.current;
    if (!client) return Promise.reject(new Error('面板桥接尚未就绪'));
    return client.request<T>(action, args);
  }, []);

  useEffect(() => {
    let disposed = false;
    const client = new PanelBridgeClient(
      () => frameRef.current?.contentWindow ?? null,
      next => { if (!disposed) setSnapshot(next); },
      ready => { if (!disposed) setBridgeReady(ready); },
    );
    bridgeRef.current = client;

    const postToFrame = (message: Record<string, unknown>) => {
      frameRef.current?.contentWindow?.postMessage({ jsonrpc: '2.0', ...message }, '*');
    };

    const onMessage = (event: MessageEvent) => {
      if (client.handleWindowMessage(event)) return;
      if (event.source !== frameRef.current?.contentWindow) return;
      const message = event.data as {
        jsonrpc?: string;
        id?: string | number;
        method?: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      } | null;
      if (!message || message.jsonrpc !== '2.0' || message.id === undefined) return;

      if (message.method === 'ui/initialize') {
        postToFrame({ id: message.id, result: { protocolVersion: '2026-01-26', hostContext: { theme: currentTheme() } } });
      } else if (message.method === 'tools/call') {
        const name = message.params?.name;
        const args = message.params?.arguments ?? {};
        if (typeof name !== 'string') {
          postToFrame({ id: message.id, error: { code: -32602, message: '缺少工具名称' } });
          return;
        }
        window.sourceIntakeDesktop.callTool(name, args)
          .then(result => postToFrame({ id: message.id, result }))
          .catch(error => postToFrame({ id: message.id, error: { code: -32000, message: error instanceof Error ? error.message : '桌面调用失败' } }));
      } else {
        postToFrame({ id: message.id, error: { code: -32601, message: '不支持的面板请求' } });
      }
    };

    window.addEventListener('message', onMessage);
    return () => {
      disposed = true;
      window.removeEventListener('message', onMessage);
      client.dispose();
      if (bridgeRef.current === client) bridgeRef.current = null;
    };
  }, [reloadKey]);

  useEffect(() => {
    window.sourceIntakeDesktop.getRuntimeInfo().then(setRuntimeInfo).catch(() => {});
  }, []);

  useEffect(() => {
    const legacyActive = snapshot?.tabs.active ?? '';
    if (legacyActive !== (lastLegacyActiveRef.current ?? '')) {
      lastLegacyActiveRef.current = legacyActive;
      if (legacyActive) setActiveTab(legacyActive);
    }
  }, [snapshot?.tabs.active]);

  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => {
      frameRef.current?.contentWindow?.postMessage(
        { jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: { theme: currentTheme() } },
        '*',
      );
    };
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);

  const activateTab = (id: string) => {
    setTabMenuOpen(false);
    setActiveTab(id);
    if (id === 'bos') return;
    lastLegacyActiveRef.current = id;
    void send('activateTab', { id }).catch(err => setActionError(err instanceof Error ? err.message : String(err)));
  };

  const closeTab = (event: React.MouseEvent, id: string) => {
    event.stopPropagation();
    void send('closeTab', { id }).catch(err => setActionError(String(err)));
  };

  const isLegacyActive = activeTab !== 'bos' && !REACT_TAB_IDS.has(activeTab) && Boolean(TAB_LABELS[activeTab] || activeTab);
  const openTabs = snapshot?.tabs.open ?? ['requirement', 'remote', 'paste', 'code-preview'];
  const displayTabs = Array.from(new Set([...openTabs, 'sources', 'prompts']));
  const remainingTabs = ALL_TAB_IDS.filter(id => !openTabs.includes(id));

  const renderCenterContent = () => {
    if (!snapshot || !bridgeReady) {
      return <div className="rs-empty">正在连接本地核心服务并同步工作区状态…</div>;
    }
    switch (activeTab) {
      case 'sources': return <SourceList snapshot={snapshot} send={send} />;
      case 'code-preview': return <CodePreview snapshot={snapshot} send={send} />;
      case 'prompts': return <PromptPanel snapshot={snapshot} send={send} />;
      case 'bos': return <BosPanel snapshot={snapshot} send={send} />;
      case 'remote': return <RemotePanel snapshot={snapshot} send={send} />;
      default:
        return TAB_LABELS[activeTab] ? null : (
          <div className="rs-empty">
            <p>当前没有打开的页签。</p>
            <button type="button" className="rs-btn primary" onClick={() => activateTab('requirement')}>打开“关联需求”</button>
          </div>
        );
    }
  };

  const statusClass = snapshot?.statusError ? 'error' : '';
  const summaryClass = snapshot?.summaryClass.includes('error') ? 'error' : snapshot?.summaryClass.includes('warn') ? 'warn' : '';

  return (
    <div className="app-root">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark">SI</span>
          <div className="brand-text">
            <div className="brand-title">源码导入</div>
            <div className="brand-subtitle">{snapshot?.projectName || snapshot?.root || '独立桌面工作区'}</div>
          </div>
          <span className="conn-badge">
            <i className={`conn-dot${snapshot?.connectionLabel === '已连接' ? ' online' : ''}`} />
            {snapshot?.connectionLabel || (bridgeReady ? '连接中' : '启动中')}
          </span>
        </div>
        <div className="topbar-actions">
          {runtimeInfo && !runtimeInfo.backendReady && (
            <span className="rs-badge tone-error" title={runtimeInfo.backendError ?? ''}>后端异常</span>
          )}
          <button type="button" className={`rs-btn sm${showTree ? ' active' : ''}`} onClick={() => setShowTree(v => !v)}>
            {showTree ? '收起目录树' : '目录树'}
          </button>
          <button type="button" className="rs-btn sm" disabled={!snapshot || snapshot.busy} onClick={() => void send('clearPanel')}>
            一键清屏
          </button>
          <button
            type="button"
            className="rs-btn sm"
            title="重新加载面板进程连接（保留磁盘上的导入内容）"
            onClick={() => { setSnapshot(null); setBridgeReady(false); lastLegacyActiveRef.current = null; setReloadKey(key => key + 1); }}
          >
            重载
          </button>
        </div>
      </header>

      <div className="app-body">
        <ProjectSidebar snapshot={snapshot} send={send} />

        <div className="center-col">
          <div className="ws-tabbar">
            <div className="ws-tabs" role="tablist">
              {displayTabs.map(id => (
                <div
                  key={id}
                  role="tab"
                  tabIndex={0}
                  aria-selected={activeTab === id}
                  className={`ws-tab${activeTab === id ? ' active' : ''}`}
                  onClick={() => activateTab(id)}
                  onKeyDown={e => { if (e.key === 'Enter') activateTab(id); }}
                >
                  <span>{TAB_LABELS[id] || id}</span>
                  {openTabs.includes(id) && (
                    <button type="button" className="ws-tab-close" aria-label={`关闭${TAB_LABELS[id]}`} onClick={e => closeTab(e, id)}>×</button>
                  )}
                </div>
              ))}
              <div
                role="tab"
                tabIndex={0}
                aria-selected={activeTab === 'bos'}
                className={`ws-tab${activeTab === 'bos' ? ' active' : ''}`}
                onClick={() => activateTab('bos')}
                onKeyDown={e => { if (e.key === 'Enter') activateTab('bos'); }}
              >
                BOS 查询{snapshot?.bos.busy ? '…' : ''}
              </div>
            </div>
            <div className="ws-tab-menu-wrap">
              <button type="button" className="ws-tab-add" title="打开更多页签" onClick={() => setTabMenuOpen(open => !open)}>＋</button>
              {tabMenuOpen && (
                <div className="ws-tab-menu">
                  {remainingTabs.length ? remainingTabs.map(id => (
                    <button key={id} type="button" onClick={() => activateTab(id)}>{TAB_LABELS[id]}</button>
                  )) : <span className="rs-hint pad">所有页签均已打开</span>}
                </div>
              )}
            </div>
          </div>

          <div className="ws-content">
            <div className="legacy-host" style={{ display: isLegacyActive ? 'block' : 'none' }}>
              <iframe
                key={reloadKey}
                ref={frameRef}
                title="源码导入工作区"
                src={PANEL_URL}
                sandbox="allow-scripts"
                className="panel-frame"
              />
            </div>
            {!isLegacyActive && renderCenterContent()}
          </div>

          <footer className="ws-footer">
            <div className="ws-footer-top">
              <span className="ws-footer-project" title={snapshot?.root || ''}>
                {snapshot?.projectName || snapshot?.root || '未选择项目'}
              </span>
              <button type="button" className="ws-footer-count" onClick={() => activateTab('sources')}>
                {snapshot?.footerSourceText || '0 项来源'}
              </button>
              <span className={`ws-footer-summary ${summaryClass}`} title={snapshot?.summaryText || ''}>
                {snapshot?.summaryText || '尚未预览。'}
              </span>
              <div className="rs-toolbar">
                <select
                  className="rs-select sm"
                  value={snapshot?.conflict || 'skip'}
                  title="同名文件冲突处理方式"
                  onChange={e => void send('setConflict', { conflict: e.target.value })}
                >
                  <option value="skip">同名跳过</option>
                  <option value="backup-replace">备份后替换</option>
                </select>
                <button type="button" className="rs-btn sm" onClick={() => void send('footerCode')}>代码预览</button>
                <button
                  type="button"
                  className="rs-btn sm"
                  disabled={!snapshot?.canPreview}
                  onClick={() => void send('previewImport').catch(err => setActionError(String(err)))}
                >
                  {snapshot?.busy ? '处理中…' : '预览导入'}
                </button>
                <button
                  type="button"
                  className="rs-btn sm primary"
                  disabled={!snapshot?.canImport}
                  onClick={() => void send('runImport', { conflict: snapshot?.conflict || 'skip' }).catch(err => setActionError(String(err)))}
                >
                  导入
                </button>
                <button type="button" className="rs-btn sm" onClick={() => activateTab('plan')}>导入计划</button>
              </div>
            </div>
            <div className={`ws-status-line ${statusClass}`} role="status">{actionError || snapshot?.statusText || '准备就绪'}</div>
          </footer>
        </div>

        {showTree && <ProjectTree root={snapshot?.root || ''} send={send} />}
      </div>
    </div>
  );
}
