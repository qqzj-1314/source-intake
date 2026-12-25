import { useEffect, useState } from 'react';
import type { DesktopSettingsView, SourceIntakeDesktopApi, WorkspaceTabPreferences } from '../../../shared/ipc';
import { ALL_TAB_IDS, TAB_LABELS } from '../../../shared/workspace/constants.ts';
import { defaultTabPreferences, sortTabIdsByOrder } from '../../../shared/workspace/tab-preferences.ts';

interface SettingsModalProps {
  onClose: () => void;
  onWorkspaceApplied: (prefs: WorkspaceTabPreferences) => void;
  onBosChanged: () => void;
  api?: SourceIntakeDesktopApi;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error || '操作失败');
}

export default function SettingsModal({ onClose, onWorkspaceApplied, onBosChanged, api: injectedApi }: SettingsModalProps) {
  const api = injectedApi ?? window.sourceIntakeDesktop;
  const [view, setView] = useState<DesktopSettingsView | null>(null);
  const [draftWorkspace, setDraftWorkspace] = useState<WorkspaceTabPreferences | null>(null);
  const [loadError, setLoadError] = useState('');
  const [gatewayInput, setGatewayInput] = useState('');
  const [tokenInput, setTokenInput] = useState('');
  const [showGateway, setShowGateway] = useState(false);
  const [showToken, setShowToken] = useState(false);
  const [busySection, setBusySection] = useState<'bos' | 'workspace' | null>(null);
  const [bosError, setBosError] = useState('');
  const [bosNotice, setBosNotice] = useState('');
  const [wsError, setWsError] = useState('');
  const [wsNotice, setWsNotice] = useState('');

  useEffect(() => {
    let cancelled = false;
    api.getSettings()
      .then(next => {
        if (cancelled) return;
        setView(next);
        setDraftWorkspace(next.workspace);
      })
      .catch(error => { if (!cancelled) setLoadError(messageOf(error)); });
    return () => { cancelled = true; };
  }, [api]);

  const isRevisionConflict = (message: string) => message.includes('设置已发生更新') || message.includes('设置已在');

  const handleBosError = async (error: unknown, fallback: string) => {
    const message = messageOf(error) || fallback;
    if (isRevisionConflict(message)) {
      try {
        const fresh = await api.getSettings();
        setView(fresh);
        setBosError(`${message} 已读取最新版本，请确认后重试。`);
        return;
      } catch { /* fall through */ }
    }
    setBosError(message);
  };

  const submitBos = async () => {
    if (!view || busySection) return;
    setBusySection('bos');
    setBosError('');
    setBosNotice('');
    try {
      const saved = await api.saveBosCredentials({
        ...(gatewayInput.trim() ? { gatewayKey: gatewayInput } : {}),
        ...(tokenInput.trim() ? { bosToken: tokenInput } : {}),
        expectedRevision: view.revision,
      });
      setView(saved);
      setGatewayInput('');
      setTokenInput('');
      setShowGateway(false);
      setShowToken(false);
      setBosNotice(saved.bos.sessionOnly ? '凭据已应用（仅本次会话有效）。' : 'BOS 凭据已加密保存并生效。');
      onBosChanged();
    } catch (error) {
      await handleBosError(error, 'BOS 凭据保存失败');
    } finally {
      setBusySection(null);
    }
  };

  const clearBos = async () => {
    if (!view || busySection) return;
    setBusySection('bos');
    setBosError('');
    setBosNotice('');
    try {
      const saved = await api.clearBosCredentials({ expectedRevision: view.revision });
      setView(saved);
      setGatewayInput('');
      setTokenInput('');
      setBosNotice('已清除界面凭据；若环境变量已完整配置，将自动回退使用环境变量。');
      onBosChanged();
    } catch (error) {
      await handleBosError(error, '清除 BOS 凭据失败');
    } finally {
      setBusySection(null);
    }
  };

  const toggleDefaultTab = (id: string) => {
    if (!draftWorkspace) return;
    const open = draftWorkspace.defaultOpenTabs;
    if (open.includes(id)) {
      const nextOpen = sortTabIdsByOrder(open.filter(item => item !== id), draftWorkspace.tabOrder);
      if (!nextOpen.length) return;
      setDraftWorkspace({
        ...draftWorkspace,
        defaultOpenTabs: nextOpen,
        defaultActiveTab: nextOpen.includes(draftWorkspace.defaultActiveTab) ? draftWorkspace.defaultActiveTab : nextOpen[0],
      });
    } else {
      setDraftWorkspace({
        ...draftWorkspace,
        defaultOpenTabs: sortTabIdsByOrder([...open, id], draftWorkspace.tabOrder),
      });
    }
  };

  const moveTab = (index: number, delta: number) => {
    if (!draftWorkspace) return;
    const target = index + delta;
    if (target < 0 || target >= draftWorkspace.tabOrder.length) return;
    const tabOrder = [...draftWorkspace.tabOrder];
    [tabOrder[index], tabOrder[target]] = [tabOrder[target], tabOrder[index]];
    setDraftWorkspace({
      ...draftWorkspace,
      tabOrder,
      defaultOpenTabs: sortTabIdsByOrder(draftWorkspace.defaultOpenTabs, tabOrder),
    });
  };

  const submitWorkspace = async () => {
    if (!view || !draftWorkspace || busySection) return;
    setBusySection('workspace');
    setWsError('');
    setWsNotice('');
    try {
      const saved = await api.saveWorkspaceSettings({ workspace: draftWorkspace, expectedRevision: view.revision });
      setView(saved);
      setDraftWorkspace(saved.workspace);
      onWorkspaceApplied(saved.workspace);
      setWsNotice('工作区页签偏好已保存并应用到当前界面。');
    } catch (error) {
      const message = messageOf(error);
      if (isRevisionConflict(message)) {
        try {
          const fresh = await api.getSettings();
          setView(fresh);
          setWsError(`${message} 已读取最新版本，请确认后重试。`);
          return;
        } catch { /* fall through */ }
      }
      setWsError(message);
    } finally {
      setBusySection(null);
    }
  };

  const busy = busySection !== null;
  const sourceLabel = !view ? '' : view.bos.source === 'ui' ? '当前生效：界面设置' : view.bos.source === 'env' ? '当前生效：环境变量' : '当前状态：未配置';

  return (
    <div className="rs-modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget && !busy) onClose(); }}>
      <div className="rs-modal wide" role="dialog" aria-modal="true" aria-label="设置">
        <div className="rs-modal-head">
          <h3>设置</h3>
          <button type="button" className="rs-btn sm" disabled={busy} onClick={onClose}>关闭</button>
        </div>

        {loadError && <p className="rs-notice error" role="alert">{loadError}</p>}
        {!view && !loadError && <p className="rs-hint">正在读取桌面设置…</p>}

        {view && draftWorkspace && (
          <>
            <section className="rs-card" data-testid="settings-bos-section">
              <div className="rs-spacer-between">
                <span className="rs-card-title">BOS 查询凭据</span>
                <span className={`rs-badge ${view.bos.configured ? 'tone-ok' : 'tone-warn'}`} data-testid="bos-source-badge">{sourceLabel}</span>
              </div>

              <div className="rs-toolbar" data-testid="bos-saved-badges">
                {view.bos.sessionOnly ? (
                  <>
                    <span className="rs-badge tone-warn">Gateway Key 仅内存保存{view.bos.uiSaved.gatewayKey.hasValue ? `（末四位 ${view.bos.uiSaved.gatewayKey.last4}）` : ''}</span>
                    <span className="rs-badge tone-warn">BOS Token 仅内存保存{view.bos.uiSaved.bosToken.hasValue ? `（末四位 ${view.bos.uiSaved.bosToken.last4}）` : ''}</span>
                  </>
                ) : (
                  <>
                    <span className={`rs-badge ${view.bos.uiSaved.gatewayKey.hasValue ? 'tone-ok' : 'tone-muted'}`}>
                      界面 Gateway Key：{view.bos.uiSaved.gatewayKey.hasValue ? `已保存（末四位 ${view.bos.uiSaved.gatewayKey.last4}）` : '未保存'}
                    </span>
                    <span className={`rs-badge ${view.bos.uiSaved.bosToken.hasValue ? 'tone-ok' : 'tone-muted'}`}>
                      界面 BOS Token：{view.bos.uiSaved.bosToken.hasValue ? `已保存（末四位 ${view.bos.uiSaved.bosToken.last4}）` : '未保存'}
                    </span>
                  </>
                )}
                {(view.bos.environment.gatewayKey.hasValue || view.bos.environment.bosToken.hasValue) && (
                  <span className="rs-badge tone-muted">
                    环境变量：Gateway Key {view.bos.environment.gatewayKey.hasValue ? '已设置' : '未设置'} · BOS Token {view.bos.environment.bosToken.hasValue ? '已设置' : '未设置'}
                  </span>
                )}
              </div>

              <p className="rs-hint">
                优先级：界面保存的完整凭据 &gt; 进程环境变量（按成对凭据生效，不混用）。清除界面凭据后自动回退到环境变量；环境变量在应用启动时读取，修改系统环境变量需重启应用。
                凭据使用系统安全存储（Windows DPAPI）加密保存在本机用户目录，仅注入 BOS 客户端，不传给 Python 或 Orca 子进程。保存后原 BOS 连接会断开，下次查询用新凭据连接。
              </p>
              {!view.bos.encryptionAvailable && <p className="rs-hint">当前系统安全存储不可用：本次填写的凭据仅在本次运行内存中生效，不会明文写入磁盘。</p>}
              {view.bos.warning && <p className="rs-notice error" data-testid="bos-settings-warning">{view.bos.warning}</p>}

              <div className="rs-grid two">
                <label className="rs-field">
                  <span>IMEDWAY_GATEWAY_KEY（网关 Key）</span>
                  <div className="rs-inline">
                    <input
                      className="rs-input grow mono"
                      aria-label="IMEDWAY_GATEWAY_KEY"
                      type={showGateway ? 'text' : 'password'}
                      autoComplete="new-password"
                      maxLength={4096}
                      value={gatewayInput}
                      placeholder={view.bos.uiSaved.gatewayKey.hasValue ? '已保存，留空则不修改' : '输入 Gateway Key'}
                      onChange={e => setGatewayInput(e.target.value)}
                    />
                    <button
                      type="button"
                      className="rs-btn sm"
                      aria-label={showGateway ? '隐藏 Gateway Key' : '显示 Gateway Key'}
                      aria-pressed={showGateway}
                      onClick={() => setShowGateway(value => !value)}
                    >
                      {showGateway ? '隐藏' : '显示'}
                    </button>
                  </div>
                </label>
                <label className="rs-field">
                  <span>IMEDWAY_BOS_TOKEN</span>
                  <div className="rs-inline">
                    <input
                      className="rs-input grow mono"
                      aria-label="IMEDWAY_BOS_TOKEN"
                      type={showToken ? 'text' : 'password'}
                      autoComplete="new-password"
                      maxLength={4096}
                      value={tokenInput}
                      placeholder={view.bos.uiSaved.bosToken.hasValue ? '已保存，留空则不修改' : '输入 BOS Token'}
                      onChange={e => setTokenInput(e.target.value)}
                    />
                    <button
                      type="button"
                      className="rs-btn sm"
                      aria-label={showToken ? '隐藏 BOS Token' : '显示 BOS Token'}
                      aria-pressed={showToken}
                      onClick={() => setShowToken(value => !value)}
                    >
                      {showToken ? '隐藏' : '显示'}
                    </button>
                  </div>
                </label>
              </div>

              {bosError && <p className="rs-notice error" role="alert">{bosError}</p>}
              {bosNotice && <p className="rs-notice" role="status" data-testid="bos-save-notice">{bosNotice}</p>}
              <div className="rs-toolbar">
                <button
                  type="button"
                  className="rs-btn primary"
                  disabled={busy || (!gatewayInput.trim() && !tokenInput.trim())}
                  data-testid="save-bos-credentials"
                  onClick={() => void submitBos()}
                >
                  {busySection === 'bos' ? '保存中…' : '保存凭据'}
                </button>
                <button
                  type="button"
                  className="rs-btn danger"
                  disabled={busy || (!view.bos.uiSaved.gatewayKey.hasValue && !view.bos.uiSaved.bosToken.hasValue)}
                  data-testid="clear-bos-credentials"
                  onClick={() => void clearBos()}
                >
                  清除界面凭据
                </button>
              </div>
            </section>

            <section className="rs-card" data-testid="settings-workspace-section">
              <span className="rs-card-title">工作区页签偏好</span>
              <p className="rs-hint">保存后立即按下方配置调整当前工作区的打开页签、激活页签和排列顺序，并作为下次启动及“恢复默认页签”的依据；“＋”菜单顺序也同步使用此处顺序。</p>

              <label className="rs-field">
                <span>默认激活页签</span>
                <select
                  className="rs-select"
                  aria-label="默认激活页签"
                  value={draftWorkspace.defaultActiveTab}
                  onChange={e => setDraftWorkspace({ ...draftWorkspace, defaultActiveTab: e.target.value })}
                >
                  {draftWorkspace.defaultOpenTabs.map(id => <option key={id} value={id}>{TAB_LABELS[id] || id}</option>)}
                </select>
              </label>

              <div className="rs-field">
                <span>默认打开的页签（至少保留一个）</span>
                <div className="settings-check-grid" role="group" aria-label="默认打开的页签">
                  {ALL_TAB_IDS.map(id => {
                    const checked = draftWorkspace.defaultOpenTabs.includes(id);
                    return (
                      <label key={id} className="rs-check">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={busy || (checked && draftWorkspace.defaultOpenTabs.length === 1)}
                          onChange={() => toggleDefaultTab(id)}
                        />
                        {TAB_LABELS[id]}
                      </label>
                    );
                  })}
                </div>
              </div>

              <div className="rs-field">
                <span>页签顺序（作用于“＋”菜单与默认打开排列）</span>
                <div className="settings-order-list">
                  {draftWorkspace.tabOrder.map((id, index) => (
                    <div key={id} className="settings-order-row">
                      <span>{index + 1}. {TAB_LABELS[id]}</span>
                      <div className="rs-toolbar">
                        <button type="button" className="rs-btn sm" aria-label={`上移${TAB_LABELS[id]}`} disabled={busy || index === 0} onClick={() => moveTab(index, -1)}>上移</button>
                        <button type="button" className="rs-btn sm" aria-label={`下移${TAB_LABELS[id]}`} disabled={busy || index === draftWorkspace.tabOrder.length - 1} onClick={() => moveTab(index, 1)}>下移</button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {wsError && <p className="rs-notice error" role="alert">{wsError}</p>}
              {wsNotice && <p className="rs-notice" role="status" data-testid="ws-save-notice">{wsNotice}</p>}
              <div className="rs-toolbar">
                <button type="button" className="rs-btn primary" disabled={busy} data-testid="save-workspace-preferences" onClick={() => void submitWorkspace()}>
                  {busySection === 'workspace' ? '保存中…' : '保存工作区偏好'}
                </button>
                <button type="button" className="rs-btn" disabled={busy} onClick={() => setDraftWorkspace(defaultTabPreferences())}>恢复默认</button>
              </div>
            </section>
          </>
        )}
      </div>
    </div>
  );
}
