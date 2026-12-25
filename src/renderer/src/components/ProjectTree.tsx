import { useCallback, useEffect, useState } from 'react';
import type { BridgeSend } from './common';

interface FsEntry {
  name: string;
  relative_path: string;
  kind: 'dir' | 'file' | 'link' | 'other' | string;
  size?: number;
  previewable?: boolean;
}

interface DirPage {
  entries: FsEntry[];
  nextOffset: number | null;
}

interface Props {
  root: string;
  send: BridgeSend;
}

export default function ProjectTree({ root, send }: Props) {
  const [dirs, setDirs] = useState<Record<string, DirPage>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set(['']));
  const [loadingKeys, setLoadingKeys] = useState<Set<string>>(new Set());
  const [error, setError] = useState('');
  const [refreshTick, setRefreshTick] = useState(0);

  const loadDir = useCallback(async (relativePath: string, offset = 0, append = false) => {
    if (!root.trim()) return;
    setLoadingKeys(prev => new Set(prev).add(relativePath));
    try {
      const result = await window.sourceIntakeDesktop.callTool('panel_fs_list', {
        root, relative_path: relativePath, offset, limit: 200,
      });
      if (result.isError) throw new Error(result.content?.[0]?.text || '读取目录失败');
      const data = result.structuredContent as { entries?: FsEntry[]; next_offset?: number | null };
      const entries = data.entries || [];
      const nextOffset = data.next_offset ?? null;
      setDirs(prev => ({
        ...prev,
        [relativePath]: { entries: append ? [...(prev[relativePath]?.entries || []), ...entries] : entries, nextOffset },
      }));
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingKeys(prev => {
        const next = new Set(prev);
        next.delete(relativePath);
        return next;
      });
    }
  }, [root]);

  useEffect(() => {
    setDirs({});
    setExpanded(new Set(['']));
    setError('');
    if (root.trim()) void loadDir('');
  }, [root, loadDir, refreshTick]);

  const toggleDir = (rel: string) => {
    setExpanded(prev => {
      const next = new Set(prev);
      if (next.has(rel)) next.delete(rel);
      else next.add(rel);
      return next;
    });
    if (!expanded.has(rel) && !dirs[rel]) void loadDir(rel);
  };

  const renderEntries = (parentRel: string, depth: number): React.ReactNode => {
    const page = dirs[parentRel];
    if (!page) return loadingKeys.has(parentRel) ? <div className="rs-tree-hint" style={{ paddingLeft: 12 + depth * 14 }}>加载中…</div> : null;
    return (
      <>
        {page.entries.map(entry => {
          if (entry.kind === 'dir') {
            const open = expanded.has(entry.relative_path);
            return (
              <div key={entry.relative_path}>
                <button
                  type="button"
                  className="rs-tree-row"
                  style={{ paddingLeft: 8 + depth * 14 }}
                  title={entry.relative_path}
                  onClick={() => toggleDir(entry.relative_path)}
                >
                  <span className="rs-tree-chevron">{open ? '▾' : '▸'}</span>
                  <span className="rs-tree-label">{entry.name}</span>
                </button>
                {open && renderEntries(entry.relative_path, depth + 1)}
              </div>
            );
          }
          return (
            <button
              key={entry.relative_path}
              type="button"
              className="rs-tree-row file"
              style={{ paddingLeft: 8 + depth * 14 + 14 }}
              title={entry.relative_path}
              onClick={() => void send('previewTreeFile', { name: entry.name, relativePath: entry.relative_path }).catch(err => setError(String(err)))}
            >
              <span className="rs-tree-label">{entry.name}</span>
            </button>
          );
        })}
        {page.nextOffset !== null && (
          <button
            type="button"
            className="rs-link tree-more"
            onClick={() => void loadDir(parentRel, page.nextOffset!, true)}
          >
            加载更多（已显示 {page.entries.length} 项）
          </button>
        )}
      </>
    );
  };

  return (
    <aside className="rs-tree-pane" aria-label="项目目录树">
      <div className="rs-side-head">
        <h2>项目文件</h2>
        <button type="button" className="rs-btn sm" disabled={!root.trim()} onClick={() => setRefreshTick(t => t + 1)}>刷新</button>
      </div>
      <div className="rs-tree-root" title={root}>{root || '未选择项目目录'}</div>
      {error && <p className="rs-notice error tree-error">{error}</p>}
      <div className="rs-tree-scroll">
        {root.trim() && !error && !dirs[''] && <p className="rs-hint pad">正在读取目录…</p>}
        {renderEntries('', 0)}
      </div>
    </aside>
  );
}
