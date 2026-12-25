import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { RuntimeInfo } from '../../shared/ipc';
import { TAB_LABELS } from '../../shared/workspace/constants.ts';
import { WorkspaceController } from '../../shared/workspace/controller.ts';
import { basename } from '../../shared/workspace/helpers.ts';
import type { ConflictStrategy } from '../../shared/workspace/types.ts';
import { WorkspaceContext } from './workspace-context';
import ProjectSidebar from './components/ProjectSidebar';
import SourceList from './components/SourceList';
import CodePreview from './components/CodePreview';
import PromptPanel from './components/PromptPanel';
import BosPanel from './components/BosPanel';
import RemotePanel from './components/RemotePanel';
import ProjectTree from './components/ProjectTree';
import RequirementPanel from './components/RequirementPanel';
import PastePanel from './components/PastePanel';
import AttachmentsPanel from './components/AttachmentsPanel';
import RulesPanel from './components/RulesPanel';
import HistoryPanel from './components/HistoryPanel';
import PlanPanel from './components/PlanPanel';
import SettingsModal from './components/SettingsModal';

export default function App({ controller: injectedController }: { controller?: WorkspaceController } = {}) {
  const [ownedController] = useState(() => injectedController ?? new WorkspaceController(
    (name, args) => window.sourceIntakeDesktop.callTool(name, args),
  ));
  const controller = injectedController ?? ownedController;
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const [tabMenuOpen, setTabMenuOpen] = useState(false);
  const [runtimeInfo, setRuntimeInfo] = useState<RuntimeInfo | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const menuWrapRef = useRef<HTMLDivElement>(null);
  const tabsListRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void controller.init();
    window.sourceIntakeDesktop.getRuntimeInfo?.().then(setRuntimeInfo).catch(() => {});
    window.sourceIntakeDesktop.getSettings?.()
      .then(view => { if (view?.workspace) controller.applyWorkspacePreferences(view.workspace); })
      .catch(() => {});
  }, [controller]);

  const scrollActiveTabIntoView = () => {
    const active = tabsListRef.current?.querySelector<HTMLElement>('.ws-tab.active');
    if (active && typeof active.scrollIntoView === 'function') {
      active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  };

  useEffect(() => {
    scrollActiveTabIntoView();
  }, [state.tabs.active, state.tabs.open]);

  useEffect(() => {
    const el = tabsListRef.current;
    const onResize = () => scrollActiveTabIntoView();
    window.addEventListener('resize', onResize);
    if (typeof ResizeObserver === 'undefined') {
      return () => window.removeEventListener('resize', onResize);
    }
    const observer = new ResizeObserver(onResize);
    if (el) observer.observe(el);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', onResize);
    };
  }, []);

  useEffect(() => {
    if (!tabMenuOpen) return;
    const onDown = (event: MouseEvent) => {
      if (menuWrapRef.current && !menuWrapRef.current.contains(event.target as Node)) setTabMenuOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [tabMenuOpen]);

  const draft = state.drafts[state.activeKey];
  const summary = controller.summary(draft);
  const sources = draft.sources;
  const projectLabel = draft.projectName.trim() || basename(draft.root) || '未选择项目';
  const activeTab = state.tabs.active;

  const renderActiveTab = () => {
    switch (activeTab) {
      case 'requirement': return <RequirementPanel />;
      case 'bos': return <BosPanel onOpenSettings={() => setSettingsOpen(true)} />;
      case 'remote': return <RemotePanel />;
      case 'paste': return <PastePanel />;
      case 'code-preview': return <CodePreview />;
      case 'sources': return <SourceList />;
      case 'attachments': return <AttachmentsPanel />;
      case 'rules': return <RulesPanel />;
      case 'history': return <HistoryPanel />;
      case 'plan': return <PlanPanel />;
      case 'prompts': return <PromptPanel />;
      default:
        return (
          <div className="rs-empty" data-testid="tabs-empty-state">
            <p>所有页签已关闭。输入和已收集材料仍保留在本次窗口内存中。</p>
            <button type="button" className="rs-btn primary" onClick={() => controller.restoreDefaultTabs()}>恢复默认页签</button>
          </div>
        );
    }
  };

  return (
    <WorkspaceContext.Provider value={{ controller, state }}>
      <div className="app-root">
        <header className="topbar">
          <div className="brand">
            <button
              type="button"
              className="rs-btn sm"
              aria-expanded={!state.panes.leftCollapsed}
              title="展开或收起左侧项目栏"
              onClick={() => controller.togglePane('left')}
            >
              ☰ 项目
            </button>
            <span className="brand-mark">SI</span>
            <div className="brand-text">
              <div className="brand-title">源码导入</div>
              <div className="brand-subtitle">{draft.root ? `${projectLabel} · ${draft.root}` : '独立桌面工作区'}</div>
            </div>
            <span className="conn-badge" data-testid="connection-label">
              <i className={`conn-dot${state.connectionLabel === '已连接' ? ' online' : ''}`} />
              {state.connectionLabel}
            </span>
          </div>
          <div className="topbar-actions">
            {runtimeInfo && !runtimeInfo.backendReady && (
              <span className="rs-badge tone-error" title={runtimeInfo.backendError ?? ''}>后端异常</span>
            )}
            <button type="button" className={`rs-btn sm${!state.panes.rightCollapsed ? ' active' : ''}`} onClick={() => controller.togglePane('right')}>
              {!state.panes.rightCollapsed ? '收起目录树' : '目录树'}
            </button>
            <button
              type="button"
              className="rs-btn sm"
              disabled={!state.ready || state.busy}
              title="清除当前项目本次需求、BOS 查询条件与结果、源码草稿、来源附件及预览结果；保留项目路径与配置，不删除已导入文件"
              onClick={() => controller.clearPanel()}
            >
              一键清屏
            </button>
            <button type="button" className="rs-btn sm" aria-haspopup="dialog" data-testid="open-settings-button" onClick={() => setSettingsOpen(true)}>
              设置
            </button>
          </div>
        </header>

        <div className="app-body">
          {!state.panes.leftCollapsed && <ProjectSidebar />}

          <div className="center-col">
            <div className="ws-tabbar">
              <div className="ws-tabs" role="tablist" aria-label="工作页签" ref={tabsListRef}>
                {state.tabs.open.map(id => (
                  <div
                    key={id}
                    role="tab"
                    tabIndex={0}
                    aria-selected={activeTab === id}
                    data-tab-id={id}
                    className={`ws-tab${activeTab === id ? ' active' : ''}`}
                    onClick={() => controller.activateTab(id)}
                    onKeyDown={e => { if (e.key === 'Enter') controller.activateTab(id); }}
                  >
                    <span>{TAB_LABELS[id] || id}</span>
                    <button
                      type="button"
                      className="ws-tab-close"
                      aria-label={`关闭${TAB_LABELS[id] || id}`}
                      title={`关闭${TAB_LABELS[id] || id}（仅隐藏页签，不丢输入）`}
                      onClick={e => { e.stopPropagation(); controller.closeTab(id); }}
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
              <div className="ws-tab-menu-wrap" ref={menuWrapRef}>
                <button type="button" className="ws-tab-add" title="打开更多页签" aria-haspopup="menu" aria-expanded={tabMenuOpen} onClick={() => setTabMenuOpen(open => !open)}>＋</button>
                {tabMenuOpen && (
                  <div className="ws-tab-menu" role="menu">
                    {controller.getTabOrder().map(id => (
                      <button
                        key={id}
                        type="button"
                        role="menuitem"
                        onClick={() => { setTabMenuOpen(false); controller.activateTab(id); }}
                      >
                        {TAB_LABELS[id]}{state.tabs.open.includes(id) ? '（已打开）' : ''}
                      </button>
                    ))}
                    <button type="button" role="menuitem" onClick={() => { setTabMenuOpen(false); controller.restoreDefaultTabs(); }}>恢复默认页签</button>
                  </div>
                )}
              </div>
            </div>

            <div className="ws-content" data-active-tab={activeTab}>
              {renderActiveTab()}
            </div>

            <footer className="ws-footer" data-testid="workspace-footer">
              <div className="ws-footer-meta-row">
                <span className="ws-footer-project" title={draft.root || ''}>{draft.root ? `${projectLabel} · ${draft.root}` : '未选择项目'}</span>
                <button type="button" className="ws-footer-count" onClick={() => controller.activateTab('sources')}>
                  {sources.length} 项来源
                </button>
                <span className={`ws-footer-summary ${summary.tone || ''}`} title={summary.text} data-testid="footer-summary">
                  {summary.text}
                </span>
              </div>
              <div className="ws-footer-actions-row">
                <div className="rs-toolbar ws-footer-actions">
                  <select
                    className="rs-select sm"
                    aria-label="底栏同名文件策略"
                    value={draft.conflict}
                    title="同名文件冲突处理方式"
                    disabled={state.busy}
                    onChange={e => controller.setConflict(e.target.value as ConflictStrategy)}
                  >
                    <option value="skip">同名跳过</option>
                    <option value="backup-replace">备份后替换</option>
                  </select>
                  <button type="button" className="rs-btn sm" onClick={() => controller.footerCode()}>代码预览</button>
                  <button
                    type="button"
                    className="rs-btn sm"
                    disabled={!state.ready || state.busy}
                    onClick={() => void controller.previewImport()}
                  >
                    {state.busy ? '处理中…' : '预览导入'}
                  </button>
                  <button
                    type="button"
                    className="rs-btn sm primary"
                    disabled={!controller.canImport(draft)}
                    onClick={() => void controller.runImport()}
                  >
                    导入
                  </button>
                  <button type="button" className="rs-btn sm" onClick={() => controller.activateTab('plan')}>导入计划</button>
                </div>
              </div>
              <div className={`ws-status-line ${state.statusError ? 'error' : ''}`} role="status" data-testid="global-status">{state.statusText || '准备就绪'}</div>
            </footer>
          </div>

          {!state.panes.rightCollapsed && <ProjectTree />}
        </div>

        {settingsOpen && (
          <SettingsModal
            onClose={() => setSettingsOpen(false)}
            onWorkspaceApplied={prefs => controller.applyWorkspacePreferences(prefs)}
            onBosChanged={() => { void controller.refreshBosStatus(); }}
          />
        )}

        {state.imagePreview && (
          <div className="rs-modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) controller.closeImagePreview(); }}>
            <div className="rs-modal image-modal" role="dialog" aria-modal="true" aria-label="图片预览">
              <div className="rs-modal-head">
                <h3>{state.imagePreview.title}</h3>
                <div className="rs-toolbar">
                  {state.imagePreview.dataUrl && (
                    <button type="button" className="rs-btn sm" onClick={() => controller.toggleImageOriginalSize()}>
                      {state.imagePreview.originalSize ? '适应窗口' : '原始尺寸'}
                    </button>
                  )}
                  <button type="button" className="rs-btn sm" onClick={() => controller.closeImagePreview()}>关闭预览</button>
                </div>
              </div>
              {state.imagePreview.loading && <p className="rs-hint">正在加载图片…</p>}
              {state.imagePreview.error && <p className="rs-notice error" role="alert">{state.imagePreview.error}</p>}
              {state.imagePreview.dataUrl && (
                <div className="rs-image-scroll">
                  <img
                    src={state.imagePreview.dataUrl}
                    alt={state.imagePreview.title}
                    style={state.imagePreview.originalSize ? { maxWidth: 'none', maxHeight: 'none' } : { maxWidth: '100%', maxHeight: '60vh', objectFit: 'contain' }}
                  />
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </WorkspaceContext.Provider>
  );
}
