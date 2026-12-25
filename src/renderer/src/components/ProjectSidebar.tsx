import { useState } from 'react';
import type { PanelSnapshot } from '../bridge';
import type { BridgeSend } from './common';

interface Props {
  snapshot: PanelSnapshot | null;
  send: BridgeSend;
}

export default function ProjectSidebar({ snapshot, send }: Props) {
  const [query, setQuery] = useState('');
  const [addOpen, setAddOpen] = useState(false);
  const [addName, setAddName] = useState('');
  const [addRoot, setAddRoot] = useState('');
  const [addBusy, setAddBusy] = useState(false);
  const [error, setError] = useState('');

  const projects = snapshot?.projects ?? [];
  const activeKey = snapshot?.projectKey ?? '';
  const q = query.trim().toLowerCase();
  const filtered = q
    ? projects.filter(item => `${item.label} ${item.name} ${item.root}`.toLowerCase().includes(q))
    : projects;

  const run = async (fn: () => Promise<unknown>) => {
    setError('');
    try { await fn(); } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
  };

  const openAdd = () => {
    setAddName('');
    setAddRoot(snapshot?.root ?? '');
    setAddErrorReset();
    setAddOpen(true);
  };
  const [localError, setLocalError] = useState('');
  const setAddErrorReset = () => setLocalError('');

  const submitAdd = async () => {
    setAddBusy(true);
    setLocalError('');
    try {
      await send('addProject', { root: addRoot, name: addName });
      setAddOpen(false);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setAddBusy(false);
    }
  };

  return (
    <aside className="rs-sidebar" aria-label="项目侧栏">
      <div className="rs-side-head">
        <h2>项目</h2>
        <button type="button" className="rs-btn sm" title="新增项目" onClick={openAdd}>＋</button>
      </div>
      <div className="rs-side-search">
        <input
          className="rs-input"
          type="text"
          placeholder="搜索项目名称或路径"
          value={query}
          onChange={event => setQuery(event.target.value)}
        />
      </div>
      <div className="rs-project-list" role="listbox">
        {!filtered.length && <p className="rs-hint pad">{q ? '没有匹配的项目。' : '暂无已保存项目。'}</p>}
        {filtered.map(item => (
          <button
            key={item.key}
            type="button"
            role="option"
            aria-selected={item.key === activeKey}
            title={item.root}
            className={`rs-project-item${item.key === activeKey ? ' active' : ''}`}
            disabled={snapshot?.busy}
            onClick={() => void run(() => send('selectProject', { root: item.root }))}
          >
            <span className="rs-project-name">{item.label}</span>
            <span className="rs-project-path">{item.root}</span>
          </button>
        ))}
      </div>
      <div className="rs-side-foot">
        <button
          type="button"
          className="rs-btn"
          onClick={() => void run(() => send('chooseDirectory'))}
        >
          选择本地目录…
        </button>
        <div className="rs-side-meta">{q ? `${filtered.length}/${projects.length}` : `${projects.length} 个项目`}</div>
        {(error || snapshot?.projectNotice) && (
          <p className={`rs-notice${error ? ' error' : ''}`}>{error || snapshot?.projectNotice}</p>
        )}
      </div>

      {addOpen && (
        <div className="rs-modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget && !addBusy) setAddOpen(false); }}>
          <div className="rs-modal" role="dialog" aria-modal="true" aria-label="新增项目">
            <div className="rs-modal-head">
              <h3>新增项目</h3>
              <button type="button" className="rs-btn sm" disabled={addBusy} onClick={() => setAddOpen(false)}>取消</button>
            </div>
            <label className="rs-field">
              <span>项目名称</span>
              <input className="rs-input" value={addName} maxLength={200} onChange={e => setAddName(e.target.value)} placeholder="默认取目录名" />
            </label>
            <label className="rs-field">
              <span>项目路径</span>
              <div className="rs-inline">
                <input className="rs-input grow" value={addRoot} onChange={e => setAddRoot(e.target.value)} placeholder="本地源码项目目录" />
                <button
                  type="button"
                  className="rs-btn"
                  disabled={addBusy}
                  onClick={() => void (async () => {
                    try {
                      const res = await send<{ canceled: boolean; path?: string | null }>('pickDirectory', { initial: addRoot });
                      if (!res.canceled && res.path) setAddRoot(res.path);
                    } catch (err) { setLocalError(err instanceof Error ? err.message : String(err)); }
                  })()}
                >
                  选择目录…
                </button>
              </div>
            </label>
            <p className="rs-hint">目录尚不存在时会在导入时创建；可稍后在目录规则页签修改导入路径映射。</p>
            {localError && <p className="rs-notice error">{localError}</p>}
            <div className="rs-modal-actions">
              <button type="button" className="rs-btn primary" disabled={addBusy || !addRoot.trim()} onClick={() => void submitAdd()}>
                {addBusy ? '保存中…' : '保存并打开'}
              </button>
            </div>
          </div>
        </div>
      )}
    </aside>
  );
}
