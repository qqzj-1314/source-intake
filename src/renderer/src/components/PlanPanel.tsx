import { STATUS_TEXT } from '../../../shared/workspace/constants.ts';
import { useActiveDraft, useWorkspace } from '../workspace-context';
import { statusTone } from './common';

function ImportResultView({ result }: { result: Record<string, any> }) {
  const { controller } = useWorkspace();
  const ok = result.ok === true;
  const summary = result.summary || {};
  const counts = Object.entries(summary).filter(([, value]) => typeof value === 'number' && value > 0)
    .map(([key, value]) => `${STATUS_TEXT[key] || key} ${value}`);
  return (
    <div className="rs-card compact" data-testid="import-result" style={{ marginTop: 12 }}>
      <div className="rs-card-title">{ok ? '导入完成' : '导入未完成'}</div>
      <p className="rs-notes">状态：{result.status || '—'}</p>
      {result.batch_id && <p className="rs-notes mono">批次：{result.batch_id}</p>}
      {result.batch_dir && <p className="rs-notes mono">批次目录：{result.batch_dir}</p>}
      {ok && result.work_package?.dir && <p className="rs-notes mono" data-testid="import-work-package-dir">需求目录：{result.work_package.dir}</p>}
      {counts.length > 0 && <p className="rs-notes">统计：{counts.join('，')}</p>}
      {result.message && <p className="rs-notes">说明：{result.message}</p>}
      {result.error?.message && <p className="rs-notes error">错误：{result.error.message}</p>}
      {(result.blocked || []).map((item: any, i: number) => (
        <p key={`blocked-${i}`} className="rs-notes error">阻塞 #{(item.index ?? 0) + 1}：{STATUS_TEXT[item.status] || item.status}{item.notes?.length ? `：${item.notes.join('；')}` : ''}</p>
      ))}
      {(result.items || []).map((item: any, i: number) => {
        const status = item.final_status || item.status;
        if (!['written', 'replaced', 'failed', 'rolled-back', 'rollback-failed', 'skipped-not-attempted'].includes(status) && !item.error) return null;
        return (
          <p key={`item-${i}`} className={`rs-notes${item.error ? ' error' : ''}`}>
            #{(item.index ?? 0) + 1}：{STATUS_TEXT[status] || status}{item.destination ? `：${item.destination}` : ''}{item.error ? `（${item.error}）` : ''}
          </p>
        );
      })}
      {result.work_package?.dir && (
        <div className="rs-toolbar">
          <button type="button" className="rs-btn sm primary" onClick={() => controller.activateTab('prompts')}>查看 AI 提示词 / 发送到 Orca</button>
        </div>
      )}
    </div>
  );
}

export default function PlanPanel() {
  const { controller, state } = useWorkspace();
  const d = useActiveDraft();
  const summary = controller.summary(d);
  const items = d.preview?.plan?.items || [];
  const canImport = controller.canImport(d);

  return (
    <div className="rs-view" data-testid="react-plan-panel">
      <section className="rs-card">
        <div className="rs-card-head">
          <h2>预览与导入</h2>
          <p className="rs-hint">检查路径、重复及冲突后再导入；编辑任何内容后需重新预览。</p>
        </div>
        <div className="rs-toolbar" style={{ marginTop: 0 }}>
          <label className="rs-field" style={{ width: 200 }}>
            <span>同名文件策略</span>
            <select
              className="rs-select"
              aria-label="计划同名文件策略"
              value={d.conflict}
              disabled={state.busy}
              onChange={e => controller.setConflict(e.target.value as 'skip' | 'backup-replace')}
            >
              <option value="skip">默认跳过</option>
              <option value="backup-replace">备份后替换</option>
            </select>
          </label>
          <div className="rs-spacer" />
          <button type="button" className="rs-btn" disabled={!state.ready || state.busy} onClick={() => void controller.previewImport({ switchToPlan: false })}>
            {state.busy ? '处理中…' : '预览'}
          </button>
          <button type="button" className="rs-btn primary" disabled={!canImport} onClick={() => void controller.runImport({ switchToPlan: false })}>
            导入
          </button>
        </div>

        <p className={`rs-banner summary-${summary.tone || 'muted'}`} role="status" data-testid="preview-summary" style={{ marginTop: 12 }}>
          {summary.text}
        </p>

        {d.preview && items.length > 0 && (
          <div className="rs-stack" style={{ marginTop: 12 }} data-testid="plan-items">
            {items.map((item: any, index: number) => {
              const status = item.status || item.final_status || '';
              const src = d.sources[index];
              const label = src ? (src.filename || src.path || `粘贴内容 #${src.number}`) : `来源 ${index + 1}`;
              return (
                <div key={index} className="rs-card compact" data-plan-index={index}>
                  <div className="rs-source-head">
                    <span className="rs-source-label">#{index + 1} {label}</span>
                    <span className={`rs-badge tone-${statusTone(status)}`}>{STATUS_TEXT[status] || status || '待处理'}</span>
                  </div>
                  {(item.destination || item.notes?.length || item.error) && (
                    <p className={`rs-notes${['pending', 'invalid', 'conflict', 'failed'].includes(status) ? ' error' : ''}`}>
                      {[item.destination ? `目标：${item.destination}` : '', ...(item.notes || []).map(String), item.error || ''].filter(Boolean).join('；')}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {d.importResult && <ImportResultView result={d.importResult} />}
      </section>
    </div>
  );
}
