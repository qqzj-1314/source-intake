import { useMemo, useState } from 'react';
import type { PanelSnapshot } from '../bridge';
import type { BridgeSend } from './common';

interface Props {
  snapshot: PanelSnapshot;
  send: BridgeSend;
}

export default function RemotePanel({ snapshot, send }: Props) {
  const remote = snapshot.remote;
  const files = remote.manifest?.files || [];
  const selectedSet = useMemo(() => new Set(remote.selectedIds), [remote.selectedIds]);
  const [search, setSearch] = useState('');
  const [matchText, setMatchText] = useState('');
  const [error, setError] = useState('');
  const [reqProject, setReqProject] = useState('');
  const [reqNamespace, setReqNamespace] = useState('');
  const [reqPatterns, setReqPatterns] = useState('');
  const [reqBusy, setReqBusy] = useState(false);
  const [reqResult, setReqResult] = useState('');

  const q = search.trim().toLowerCase();
  const filtered = q
    ? files.filter(file => `${file.name} ${file.filename}`.toLowerCase().includes(q))
    : files;

  const toggleFile = (id: string, checked: boolean) => {
    const next = new Set(remote.selectedIds);
    if (checked) next.add(id);
    else next.delete(id);
    void send('setRemoteSelection', { ids: [...next] }).catch(err => setError(String(err)));
  };

  const run = async (action: string, args?: Record<string, unknown>) => {
    setError('');
    try { await send(action, args); } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
  };

  return (
    <div className="rs-view" data-testid="react-remote-panel">
      <div className="rs-view-head">
        <div>
          <h2>拉取代码</h2>
          <p className="rs-hint">{remote.configHint}</p>
        </div>
        <div className="rs-toolbar">
          <button type="button" className="rs-btn" disabled={remote.busy} onClick={() => void run('remoteRefresh')}>获取远程清单</button>
          <button type="button" className="rs-btn primary" disabled={remote.pullDisabled || remote.busy} onClick={() => void run('remotePull')}>
            {remote.pullText || '拉取所选文件'}
          </button>
          <button type="button" className="rs-btn" disabled={remote.batchDisabled || remote.busy} onClick={() => void run('showBatchPreview')}>
            {remote.batchText || '查看本批源码'}
          </button>
        </div>
      </div>

      {remote.metaVisible && remote.metaText && <div className="rs-banner">{remote.metaText}</div>}
      {remote.manifest?.expires_at && (
        <p className="rs-hint">清单过期时间：{new Date(remote.manifest.expires_at * 1000).toLocaleString()}</p>
      )}
      {remote.statusText && <p className="rs-notes">{remote.statusText}</p>}
      {error && <p className="rs-notice error">{error}</p>}

      <section className="rs-card">
        <div className="rs-grid two">
          <label className="rs-field">
            <span>按名称筛选</span>
            <input className="rs-input" value={search} onChange={e => setSearch(e.target.value)} placeholder="输入文件名或路径片段筛选" />
          </label>
          <label className="rs-field">
            <span>多行匹配（每行一个名称或片段）</span>
            <textarea className="rs-textarea" rows={2} value={matchText} onChange={e => setMatchText(e.target.value)} placeholder="web.Demo.cls&#10;/csp/his/" />
          </label>
        </div>
        <div className="rs-toolbar between">
          <div className="rs-toolbar">
            <button type="button" className="rs-btn sm" disabled={!matchText.trim()} onClick={() => void run('remoteMatch', { text: matchText })}>匹配并勾选</button>
            <button type="button" className="rs-btn sm" disabled={!filtered.length} onClick={() => void run('remoteSelectFiltered', { search })}>勾选当前筛选</button>
            <button type="button" className="rs-btn sm" disabled={!remote.selectedIds.length} onClick={() => void run('remoteClearSelection')}>清空勾选</button>
          </div>
          <span className="rs-hint">{remote.selectedCountText} · 筛选显示 {filtered.length}/{files.length}</span>
        </div>

        <div className="rs-file-list">
          {!files.length && <div className="rs-empty sm">尚未获取远程清单；请先点击“获取远程清单”。</div>}
          {filtered.map(file => (
            <label key={file.id} className="rs-file-row">
              <input
                type="checkbox"
                checked={selectedSet.has(file.id)}
                onChange={e => toggleFile(file.id, e.target.checked)}
              />
              <span className="rs-file-name" title={file.name}>{file.name || file.filename}</span>
              <span className="rs-hint">{file.size} B</span>
            </label>
          ))}
        </div>
      </section>

      <details className="rs-card rs-details">
        <summary>高级：向院内发送远程源码需求清单</summary>
        <div className="rs-grid two">
          <label className="rs-field"><span>目标医院项目（必填）</span><input className="rs-input" value={reqProject} onChange={e => setReqProject(e.target.value)} maxLength={100} /></label>
          <label className="rs-field"><span>目标命名空间（必填）</span><input className="rs-input" value={reqNamespace} onChange={e => setReqNamespace(e.target.value)} placeholder="例如 HIS 或 DHC-APP" maxLength={100} /></label>
        </div>
        <label className="rs-field">
          <span>源名称（每行一个：精确 .cls .csp .js .css 或目录内前缀*）</span>
          <textarea className="rs-textarea" rows={4} value={reqPatterns} onChange={e => setReqPatterns(e.target.value)} />
        </label>
        <div className="rs-toolbar">
          <button
            type="button"
            className="rs-btn primary"
            disabled={reqBusy || !reqProject.trim() || !reqNamespace.trim() || !reqPatterns.trim()}
            onClick={() => void (async () => {
              setReqBusy(true);
              setReqResult('');
              setError('');
              try {
                const patterns = reqPatterns.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
                const res = await window.sourceIntakeDesktop.callTool('panel_remote_request', {
                  project: reqProject.trim(), namespace: reqNamespace.trim(), patterns,
                });
                if (res.isError) throw new Error(res.content?.[0]?.text || '发送失败');
                setReqResult('需求清单已加密发送，请通知院内管理员手动接收、预览后发布。');
              } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
              finally { setReqBusy(false); }
            })()}
          >
            {reqBusy ? '发送中…' : '发送需求清单'}
          </button>
          {reqResult && <span className="rs-notes">{reqResult}</span>}
        </div>
      </details>
    </div>
  );
}
