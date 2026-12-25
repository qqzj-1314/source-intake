import { useActiveDraft, useWorkspace } from '../workspace-context';

export default function HistoryPanel() {
  const { controller, state } = useWorkspace();
  const d = useActiveDraft();
  const response = d.historyResponse;
  const items = response?.items || [];

  return (
    <div className="rs-view" data-testid="react-history-panel">
      <section className="rs-card">
        <div className="rs-card-head">
          <h2>已有需求</h2>
          <p className="rs-hint">查找需求后可重新生成提示词，无需再次导入。</p>
        </div>
        <div className="rs-toolbar" style={{ marginTop: 0 }}>
          <input
            className="rs-input grow"
            type="text"
            aria-label="需求搜索"
            value={d.historyQuery}
            placeholder="编号、标题或目录名"
            maxLength={500}
            onChange={e => controller.setHistoryQuery(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') void controller.searchHistory(); }}
          />
          <button type="button" className="rs-btn" disabled={state.busy || !state.ready} onClick={() => void controller.searchHistory()}>查找已有需求</button>
        </div>
        <div className="rs-stack" style={{ marginTop: 12 }} data-testid="requirement-results" aria-live="polite">
          {response && !items.length && <p className="rs-hint">没有匹配的需求目录。</p>}
          {items.map((item, index) => (
            <article key={`${item.directory}-${index}`} className="rs-card compact">
              <strong>{item.id || '未编号'} · {item.title || '未填写标题'}</strong>
              <p className="rs-notes">{item.directory}</p>
              <div className="rs-toolbar">
                <button
                  type="button"
                  className="rs-btn sm"
                  disabled={state.busy}
                  onClick={() => controller.generateHistoryPrompt(item, response?.project_root)}
                >
                  重新生成提示词
                </button>
              </div>
              {item.warnings?.length ? <p className="rs-notes error">{item.warnings.join('；')}</p> : null}
            </article>
          ))}
          {(response?.warnings || []).map((warning, i) => <p key={i} className="rs-notes">{warning}</p>)}
        </div>
      </section>
    </div>
  );
}
