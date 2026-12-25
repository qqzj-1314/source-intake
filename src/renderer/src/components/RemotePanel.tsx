import { useMemo } from 'react';
import { useActiveDraft, useWorkspace } from '../workspace-context';
import { filteredRemoteFiles, foreignRemoteSourceCount, formatRemoteExpiry, formatRemoteSize } from '../../../shared/workspace/helpers.ts';

export default function RemotePanel() {
  const { controller, state } = useWorkspace();
  const d = useActiveDraft();
  const manifest = d.remoteManifest;
  const files = manifest?.files || [];
  const selectedSet = useMemo(() => new Set(d.remoteSelected), [d.remoteSelected]);
  const filtered = useMemo(() => filteredRemoteFiles(manifest, d.remoteSearch), [manifest, d.remoteSearch]);
  const pulledRemoteCount = d.sources.filter(entry => entry.role !== 'attachment' && (entry.remoteSession || entry.remoteName)).length;
  const busy = state.busy || !state.ready;
  const expired = Boolean(manifest?.expires_at && Number(manifest.expires_at) * 1000 <= Date.now());
  const foreignCount = manifest ? foreignRemoteSourceCount(d.sources, manifest.session) : 0;

  const pulledFor = (fileId: string, fileName: string) => d.sources.find(entry => entry.role !== 'attachment' && (
    entry.remoteSession === manifest?.session && (entry.remoteId ? entry.remoteId === fileId : entry.remoteName === fileName)
  ));

  return (
    <div className="rs-view" data-testid="react-remote-panel">
      <section className="rs-card">
        <div className="rs-view-head">
          <div>
            <h2>拉取代码</h2>
            <p className="rs-hint">{state.remoteConfigHint}</p>
          </div>
          <div className="rs-toolbar">
            <button type="button" className="rs-btn sm" disabled={busy} onClick={() => void controller.remoteRefresh()}>获取远程清单</button>
            <button
              type="button"
              className="rs-btn primary sm"
              disabled={busy || !manifest || d.remoteSelected.length === 0}
              onClick={() => void controller.remotePull()}
            >
              拉取所选文件
            </button>
            <button type="button" className="rs-btn sm" disabled={busy || pulledRemoteCount === 0} onClick={() => controller.showBatchPreview()}>
              {pulledRemoteCount ? `查看本批源码（${pulledRemoteCount}）` : '查看本批源码'}
            </button>
          </div>
        </div>
        <p className="rs-hint">从已授权医院端拉取获批的 .cls / .csp / .js / .css 文件；拉取后仍按现有规则预览、处理冲突再导入。</p>

        {manifest && (
          <div className="rs-banner" data-testid="remote-meta">
            医院/项目：{manifest.project} ｜ 环境：{manifest.environment || '未提供'} ｜ 命名空间：{manifest.namespace || '未提供'} ｜ 有效期至：{formatRemoteExpiry(manifest.expires_at)}（共 {files.length} 项）
          </div>
        )}
        {expired && <p className="rs-notes error">当前保存的远程清单已过期，请点击“获取远程清单”刷新后再拉取；已拉取的暂存来源仍可预览。</p>}
        {foreignCount > 0 && <p className="rs-notes error">来源清单中仍有 {foreignCount} 项其他批次的远程来源（会话不同），拉取新批次前请先删除旧批次远程来源或完成导入。</p>}
        {d.remoteStatus && <p className={`rs-notes${d.remoteStatusError ? ' error' : ''}`} role="status" data-testid="remote-status">{d.remoteStatus}</p>}

        <div className="rs-grid two" style={{ marginTop: 10 }}>
          <label className="rs-field">
            <span>按名称搜索</span>
            <input className="rs-input" value={d.remoteSearch} placeholder="输入文件名或路径片段筛选" onChange={e => controller.setRemoteSearch(e.target.value)} />
          </label>
          <label className="rs-field">
            <span>多行匹配（每行一个名称或片段）</span>
            <textarea className="rs-textarea" rows={2} value={d.remoteMatchInput} placeholder="例如 web.Demo.cls&#10;/csp/his/" onChange={e => controller.setRemoteMatchInput(e.target.value)} />
          </label>
        </div>
        <div className="rs-toolbar">
          <button type="button" className="rs-btn sm" disabled={busy || !manifest} onClick={() => controller.remoteMatch()}>匹配并勾选</button>
          <button type="button" className="rs-btn sm" disabled={busy || !manifest} onClick={() => controller.remoteSelectFiltered()}>勾选当前筛选</button>
          <button type="button" className="rs-btn sm" disabled={busy || !manifest || !d.remoteSelected.length} onClick={() => controller.remoteClearSelection()}>清空勾选</button>
          <span className="rs-hint" data-testid="remote-selected-count">已选 {d.remoteSelected.length} 项 · 筛选显示 {filtered.length}/{files.length}</span>
        </div>
      </section>

      <section className="rs-card">
        <div className="rs-card-title">远程文件清单</div>
        <div className="rs-file-list" data-testid="remote-file-list">
          {!manifest && <div className="rs-empty sm">尚未获取远程清单；请先点击“获取远程清单”。</div>}
          {manifest && !filtered.length && <div className="rs-hint">{files.length ? '没有符合当前搜索条件的远程文件。' : '当前远程清单为空。'}</div>}
          {filtered.map(file => {
            const pulled = pulledFor(file.id, file.name);
            return (
              <div key={file.id} className="rs-file-row remote-file-row" data-remote-file={file.id} style={{ borderBottom: '1px solid var(--border)' }}>
                <label className="rs-check" style={{ flex: 1, minWidth: 0 }}>
                  <input
                    type="checkbox"
                    aria-label={`选择远程文件 ${file.name}`}
                    checked={selectedSet.has(file.id)}
                    onChange={e => controller.toggleRemoteFile(file.id, e.target.checked)}
                  />
                  <span style={{ flex: 1, minWidth: 0 }}>
                    <span className="rs-file-name" title={file.name}>{file.name}</span>
                    <span className="rs-hint" style={{ display: 'block' }}>
                      大小 {formatRemoteSize(file.size)} · <span className="remote-pull-state">{pulled ? '已拉取到暂存区' : '未拉取'}</span> · 本机文件名 {file.filename}
                    </span>
                  </span>
                </label>
                <button
                  type="button"
                  className={`rs-btn sm ${pulled ? '' : ''}`}
                  data-remote-preview={file.id}
                  onClick={() => controller.viewRemoteFile(file.id)}
                >
                  {pulled ? '查看原文' : '未拉取'}
                </button>
              </div>
            );
          })}
        </div>
      </section>

      <section className="rs-card rs-details">
        <details>
          <summary>发送需求清单给院内（手动接收，按需展开）</summary>
          <p className="rs-hint" style={{ marginTop: 8 }}>只发送名称或限定 Web 目录的前缀规则（如 imedical/web/csp/dhcem*），不含源码或命令。院内需手动接收清单、预览后发布；服务端同一时刻仅保留一份请求，发送新请求会替换旧请求。</p>
          <div className="rs-grid two" style={{ marginTop: 10 }}>
            <label className="rs-field">
              <span>目标医院项目（必填）</span>
              <input className="rs-input" value={d.remoteReqProject} maxLength={100} onChange={e => controller.setRemoteReqField('remoteReqProject', e.target.value)} />
            </label>
            <label className="rs-field">
              <span>目标命名空间（必填）</span>
              <input className="rs-input" value={d.remoteReqNamespace} maxLength={100} placeholder="例如 HIS 或 DHC-APP" onChange={e => controller.setRemoteReqField('remoteReqNamespace', e.target.value)} />
            </label>
          </div>
          <label className="rs-field" style={{ marginTop: 10 }}>
            <span>源名称（每行一个：精确 .cls .csp .js .css 或目录内前缀*）</span>
            <textarea className="rs-textarea" rows={4} value={d.remoteReqPatterns} placeholder="web.Demo.cls&#10;/csp/his/test.csp&#10;imedical/web/csp/dhcem*" onChange={e => controller.setRemoteReqField('remoteReqPatterns', e.target.value)} />
          </label>
          <div className="rs-toolbar">
            <button type="button" className="rs-btn primary sm" disabled={busy} onClick={() => void controller.sendRemoteRequest()}>
              发送需求清单
            </button>
            <span className="rs-hint">有效期 15 分钟，仅发名称</span>
          </div>
          {d.remoteReqStatus && <p className={`rs-notes${d.remoteReqError ? ' error' : ''}`} role="status" data-testid="remote-req-status">{d.remoteReqStatus}</p>}
        </details>
      </section>
    </div>
  );
}
