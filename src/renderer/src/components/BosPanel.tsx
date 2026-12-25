import { useActiveDraft, useWorkspace } from '../workspace-context';
import { linkedModeOf } from '../../../shared/workspace/helpers.ts';

function formatFieldValue(value: unknown): string {
  if (typeof value === 'string') return value || '（空字符串）';
  if (value === null) return 'null';
  if (typeof value === 'object') {
    try { return JSON.stringify(value, null, 2); } catch { return String(value); }
  }
  return String(value);
}

export default function BosPanel({ onOpenSettings }: { onOpenSettings?: () => void } = {}) {
  const { controller, state } = useWorkspace();
  const d = useActiveDraft();
  const linked = linkedModeOf(d);
  const busy = state.busy || !state.ready;

  const selectedCount = d.bosMultiMode
    ? d.bosResults.filter(entry => entry.checked && !entry.error && entry.requirement).length
    : (() => {
      const entry = d.bosResults[d.bosSelected];
      return entry && !entry.error && entry.requirement ? 1 : 0;
    })();
  const hasSelection = selectedCount > 0;
  const applyDisabled = busy || d.bosBusy || !hasSelection;
  const controlsLinked = d.bosMultiMode || linked;
  const applyText = controlsLinked ? '关联所选需求' : '带入需求';
  const appendVisible = !controlsLinked && d.bosResults.length > 0;

  const inputField = (key: keyof typeof d.bosInputs, label: string, placeholder?: string) => (
    <label className="rs-field">
      <span>{label}</span>
      <input
        className="rs-input"
        type="text"
        disabled={busy}
        value={d.bosInputs[key]}
        placeholder={placeholder}
        onChange={e => controller.setBosInput(key, e.target.value)}
      />
    </label>
  );

  return (
    <div className="rs-view" data-testid="react-bos-panel">
      <section className="rs-card">
        <div className="rs-view-head">
          <div>
            <h2>BOS 只读查询</h2>
            <p className="rs-hint">{state.bosConnectionText}</p>
          </div>
          <div className="rs-current-req" data-testid="bos-linked-summary">
            当前关联：<strong>{linked ? `${d.linkedRequirements.length} 条关联` : (d.requirement.id || '未编号')}</strong>
            {linked && <span> · {d.requirement.title}</span>}
          </div>
        </div>

        {state.ready && !state.bosConfigured && (
          <div className="rs-banner" data-testid="bos-credentials-notice">
            <span>尚未配置 BOS 凭据（IMEDWAY_GATEWAY_KEY / IMEDWAY_BOS_TOKEN），可在设置中直接填写并加密保存；不配置也可手工填写需求。</span>
            {onOpenSettings && (
              <button type="button" className="rs-btn sm" data-testid="bos-open-settings" onClick={onOpenSettings}>
                打开设置配置 BOS
              </button>
            )}
          </div>
        )}

        <div className="rs-grid two">
          <label className="rs-field">
            <span>需求序号（单个或粘贴多个编号，最多 20 个）</span>
            <textarea
              className="rs-textarea"
              aria-label="BOS需求序号"
              rows={2}
              disabled={busy}
              value={d.bosInputs.id}
              placeholder="输入一个编号，或粘贴多个编号&#10;例如 10001、10002、10003"
              onChange={e => controller.setBosInput('id', e.target.value)}
            />
          </label>
          <div className="rs-field">
            <span>同一界面有多条需求？</span>
            <p className="rs-hint">用逗号、空格、换行、顿号或分号分隔，最多 20 条。查询后勾选要一起处理的需求，点“关联所选需求”。源码只需添加一次。</p>
          </div>
        </div>

        <details className="rs-details">
          <summary>高级筛选：接受人、接受组、创建日期与标题</summary>
          <div className="rs-grid two" style={{ marginTop: 10 }}>
            {inputField('tuser', '接受人', '可输入中文姓名')}
            {inputField('tgroup', '接受组', '中文组名，精确匹配')}
            {inputField('date', '创建日期起', 'YYYY-MM-DD')}
            {inputField('date2', '创建日期止', 'YYYY-MM-DD')}
            {inputField('title', '标题关键字')}
          </div>
          <p className="rs-hint">非序号查询至少填写接受人或接受组。默认日期为 Asia/Hong_Kong 当日至次日；查询历史请先明确放宽日期范围。</p>
        </details>

        <div className="rs-toolbar">
          <button type="button" className="rs-btn primary" disabled={busy} onClick={() => void controller.runBosQuery()}>
            {d.bosBusy ? '重新查询 BOS' : '查询 BOS'}
          </button>
          {d.bosBusy && (
            <button type="button" className="rs-btn" disabled={!state.ready} onClick={() => controller.cancelBosWait()}>取消等待</button>
          )}
          <span className="rs-hint">按编号查询时忽略高级筛选。查询和勾选不会修改当前需求。</span>
        </div>
        {d.bosStatus && <p className={`rs-notes${d.bosStatusError ? ' error' : ''}`} role="status" data-testid="bos-query-status">{d.bosStatus}</p>}
        {d.bosMaterialStatus && <p className={`rs-notes${d.bosMaterialError ? ' error' : ''}`} role="status" data-testid="bos-material-status">{d.bosMaterialStatus}</p>}
      </section>

      <div className="rs-stack" data-testid="bos-results">
        {!d.bosResults.length && !d.bosBusy && <p className="rs-hint">尚无查询结果。输入编号或筛选条件后点击“查询 BOS”。</p>}
        {d.bosMultiMode ? (
          d.bosResults.map((entry, index) => {
            const record = entry.record || {};
            const id = entry.queryId || (record['需求号'] !== undefined ? String(record['需求号']) : '缺少需求号');
            const title = entry.queryFailed ? '查询失败' : entry.missing ? '未找到记录' : (typeof record['标题'] === 'string' && record['标题'].trim() ? record['标题'] : '缺少标题');
            const status = typeof record['状态'] === 'string' && record['状态'].trim() ? record['状态'] : '未提供状态';
            const alreadyLinked = linked && d.linkedRequirements.some(item => item.requirement.id === entry.requirement?.id);
            return (
              <article key={`${entry.queryId || id}-${index}`} className="rs-card compact bos-result">
                {entry.requirement ? (
                  <label className="rs-bos-select">
                    <input
                      type="checkbox"
                      checked={Boolean(entry.checked)}
                      aria-label={`关联 BOS 需求 ${id}`}
                      onChange={e => controller.setBosSelection(index, e.target.checked)}
                    />
                    <div>
                      <div className="rs-source-label">{id} · {title}</div>
                      <div className="rs-notes">状态：{status}{alreadyLinked ? ' · 已关联' : ''}{entry.truncated ? ' · 已截断' : ''}</div>
                      {entry.error && <div className="rs-notes error">无法关联：{entry.error}</div>}
                    </div>
                  </label>
                ) : (
                  <div>
                    <div className="rs-source-label">{id} · {title}</div>
                    {entry.record && <div className="rs-notes">状态：{status}</div>}
                    <p className="rs-notes error">{entry.error || '无法关联该记录。'}</p>
                  </div>
                )}
                {entry.record && (
                  <details className="rs-details">
                    <summary>查看全部字段（{Object.keys(entry.record).length} 项）{entry.truncated ? ' · 已截断' : ''}</summary>
                    {entry.truncated && <p className="rs-notes warn">此记录部分字段或列表因上游/大小限制被截断；随包快照会标注 truncated=true，原始内容请以 BOS 系统为准。</p>}
                    <dl className="rs-bos-fields">
                      {Object.keys(entry.record).map(key => (
                        <div key={key} className="rs-bos-field-row">
                          <dt>{key}</dt>
                          <dd>{formatFieldValue((entry.record as Record<string, unknown>)[key])}</dd>
                        </div>
                      ))}
                    </dl>
                  </details>
                )}
              </article>
            );
          })
        ) : (
          d.bosResults.map((entry, index) => {
            const record = entry.record || {};
            const id = (typeof record['需求号'] === 'number' || typeof record['需求号'] === 'string') && String(record['需求号']).trim() ? String(record['需求号']) : '缺少需求号';
            const title = typeof record['标题'] === 'string' && record['标题'].trim() ? record['标题'] : '缺少标题';
            const status = typeof record['状态'] === 'string' && record['状态'].trim() ? record['状态'] : '未提供状态';
            return (
              <article key={index} className="rs-card compact bos-result">
                <label className="rs-bos-select">
                  <input
                    type="radio"
                    name="react-bos-result"
                    checked={d.bosSelected === index}
                    disabled={Boolean(entry.error)}
                    aria-label={`选择 BOS 需求 ${id}`}
                    onChange={() => controller.setBosSelection(index, true)}
                  />
                  <div>
                    <div className="rs-source-label">{id} · {title}</div>
                    <div className="rs-notes">状态：{status}{entry.truncated ? ' · 已截断' : ''}</div>
                    {entry.error && <div className="rs-notes error">无法带入：{entry.error}</div>}
                  </div>
                </label>
                {entry.record && (
                  <details className="rs-details">
                    <summary>查看全部字段（{Object.keys(entry.record).length} 项）{entry.truncated ? ' · 已截断' : ''}</summary>
                    {entry.truncated && <p className="rs-notes warn">此记录部分字段或列表因上游/大小限制被截断；随包快照会标注 truncated=true，原始内容请以 BOS 系统为准。</p>}
                    <pre className="rs-json-pre">{JSON.stringify(entry.record, null, 2)}</pre>
                  </details>
                )}
              </article>
            );
          })
        )}
      </div>

      {!!d.bosResults.length && (
        <div className="rs-toolbar sticky-actions">
          <button type="button" className="rs-btn primary" disabled={applyDisabled} onClick={() => void controller.applyBos()}>
            {applyText}
          </button>
          {appendVisible && (
            <button type="button" className="rs-btn" disabled={applyDisabled} onClick={() => void controller.appendBos()}>
              追加关联
            </button>
          )}
          <span className="rs-hint">单条带入会替换原需求；关联/追加会保留原需求并下载新需求的图片和附件。</span>
        </div>
      )}

      {linked && (
        <section className="rs-card" data-testid="bos-linked-list">
          <div className="rs-card-title">已关联 BOS 需求（{d.linkedRequirements.length} 条并列）</div>
          <div className="rs-stack">
            {d.linkedRequirements.map(item => (
              <div key={item.requirement.id} className="rs-source-head bordered">
                <div>
                  <div className="rs-source-label">{item.requirement.id} · {item.requirement.title}</div>
                  <div className="rs-notes">
                    {item.collecting ? '正在收集材料…' : item.collectError ? `材料收集失败：${item.collectError}` : (item.materialFailures.length ? `${item.materialFailures.length} 项材料未收集` : `操作时间：${item.requirement.updated_at || '未提供'}`)}
                  </div>
                </div>
                <div className="rs-spacer" />
                <button type="button" className="rs-btn sm danger" disabled={state.busy} onClick={() => controller.removeLinkedRequirement(item.requirement.id)}>解除</button>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
