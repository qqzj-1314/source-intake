import { useCallback, useEffect, useRef, useState } from 'react';
import { useActiveDraft, useWorkspace } from '../workspace-context';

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
  total: number;
  exists: boolean;
}

export default function ProjectTree() {
  const { controller, state } = useWorkspace();
  const d = useActiveDraft();
  const root = d.root.trim();
  const treeTick = state.treeRefreshTick;
  const expandedList = d.treeExpanded;
  const expanded = new Set(expandedList);
  const [dirs, setDirs] = useState<Record<string, DirPage>>({});
  const [error, setError] = useState('');
  const [statusText, setStatusText] = useState('');
  const [refreshTick, setRefreshTick] = useState(0);
  const epochRef = useRef(0);

  const fetchDir = useCallback(async (relativePath: string, offset = 0): Promise<DirPage> => {
    const result = await window.sourceIntakeDesktop.callTool('panel_fs_list', {
      root, relative_path: relativePath, offset, limit: 200,
    });
    if (result.isError) throw new Error(result.content?.[0]?.text || '读取目录失败');
    const data = (result.structuredContent || {}) as { entries?: FsEntry[]; next_offset?: number | null; total?: number; exists?: boolean };
    const entries = data.entries || [];
    return { entries, nextOffset: data.next_offset ?? null, total: data.total ?? entries.length, exists: data.exists !== false };
  }, [root]);

  const loadDir = useCallback(async (relativePath: string, offset = 0, append = false) => {
    if (!root.trim()) return;
    const epoch = epochRef.current;
    try {
      const page = await fetchDir(relativePath, offset);
      if (epoch !== epochRef.current) return;
      setDirs(prev => ({
        ...prev,
        [relativePath]: append && prev[relativePath]
          ? { ...page, entries: [...prev[relativePath].entries.filter(a => !page.entries.some(b => b.relative_path === a.relative_path)), ...page.entries] }
          : page,
      }));
      setError('');
    } catch (err) {
      if (epoch !== epochRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
    }
  }, [root, fetchDir]);

  useEffect(() => {
    const epoch = ++epochRef.current;
    setDirs({});
    setError('');
    const toRestore = controller.draft().treeExpanded.filter(rel => rel && rel !== '').slice(0, 120);
    if (!root.trim()) { setStatusText('选择项目后显示只读目录。'); return; }
    setStatusText('正在读取只读目录树…');
    void (async () => {
      try {
        const first = await fetchDir('', 0);
        if (epoch !== epochRef.current) return;
        const nextDirs: Record<string, DirPage> = { '': first };
        const expandedList = toRestore;
        await Promise.all(expandedList.map(async rel => {
          try {
            const page = await fetchDir(rel, 0);
            if (epoch === epochRef.current) nextDirs[rel] = page;
          } catch { /* Removed subdirectories stay unloaded. */ }
        }));
        if (epoch !== epochRef.current) return;
        setDirs(nextDirs);
        setStatusText(first.exists === false ? '目录尚未创建（预览不建目录）。' : `只读树已更新，根目录共 ${first.total} 项。`);
      } catch (err) {
        if (epoch !== epochRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
        setStatusText('');
      }
    })();
  }, [root, treeTick, refreshTick, fetchDir, controller]);

  const toggleDir = (rel: string) => {
    const open = expanded.has(rel);
    controller.setTreeExpanded(rel, !open);
    if (!open && !dirs[rel]) void loadDir(rel);
  };

  const renderEntries = (parentRel: string, depth: number): React.ReactNode => {
    const page = dirs[parentRel];
    if (!page) return <div className="rs-tree-hint" style={{ paddingLeft: 12 + depth * 14 }}>加载中…</div>;
    if (page.exists === false) {
      return <p className="rs-hint pad">项目目录尚未创建；预览不会创建目录，导入时才会创建。</p>;
    }
    if (!page.entries.length && parentRel === '') return <p className="rs-hint pad">（空目录）</p>;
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
                  aria-expanded={open}
                  onClick={() => toggleDir(entry.relative_path)}
                >
                  <span className="rs-tree-chevron">{open ? '▾' : '▸'}</span>
                  <span className="rs-tree-label">{entry.name}</span>
                </button>
                {open && renderEntries(entry.relative_path, depth + 1)}
              </div>
            );
          }
          if (entry.kind !== 'file') {
            return <div key={entry.relative_path} className="rs-tree-row" style={{ paddingLeft: 8 + depth * 14 }}><span className="rs-hint">{entry.name}（链接/特殊项已跳过）</span></div>;
          }
          return (
            <button
              key={entry.relative_path}
              type="button"
              className="rs-tree-row file"
              style={{ paddingLeft: 8 + depth * 14 + 14 }}
              title={entry.previewable === false ? `${entry.relative_path}（超过预览上限或特殊文件）` : entry.relative_path}
              onClick={() => controller.previewTreeFile({ name: entry.name, relative_path: entry.relative_path })}
            >
              <span className="rs-tree-label">{entry.name}</span>
            </button>
          );
        })}
        {page.nextOffset !== null && (
          <button type="button" className="rs-link tree-more" onClick={() => void loadDir(parentRel, page.nextOffset!, true)}>
            加载更多（已显示 {page.entries.length}/{page.total}）
          </button>
        )}
      </>
    );
  };

  return (
    <aside className="rs-tree-pane" aria-label="项目目录树">
      <div className="rs-side-head">
        <h2>项目文件</h2>
        <div className="rs-toolbar">
          <button type="button" className="rs-btn sm" disabled={!root || state.busy} onClick={() => setRefreshTick(t => t + 1)}>刷新</button>
          <button type="button" className="rs-btn sm" title="收起右栏" onClick={() => controller.togglePane('right')}>›</button>
        </div>
      </div>
      <div className="rs-tree-root" title={root}>{root ? `根目录：${root}` : '未选择项目目录'}</div>
      {error && <p className="rs-notice error tree-error">目录树读取失败：{error}</p>}
      <div className="rs-tree-scroll">
        {root && !error && !dirs[''] && <p className="rs-hint pad">正在读取目录…</p>}
        {!error && root && renderEntries('', 0)}
      </div>
      <div className="rs-side-meta">{statusText}</div>
    </aside>
  );
}
