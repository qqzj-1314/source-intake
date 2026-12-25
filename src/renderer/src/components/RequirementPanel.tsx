import { useActiveDraft, useWorkspace } from '../workspace-context';
import { linkedModeOf } from '../../../shared/workspace/helpers.ts';

export default function RequirementPanel() {
  const { controller, state } = useWorkspace();
  const d = useActiveDraft();
  const linked = linkedModeOf(d);
  const origin = d.requirementOrigin;
  const busy = state.busy || !state.ready;

  const field = (label: string, name: 'id' | 'title' | 'url' | 'description' | 'prompt', rows?: number, placeholder?: string) => (
    <label className="rs-field" style={{ marginTop: rows ? 12 : 0 }}>
      <span>{label}</span>
      {rows ? (
        <textarea
          className="rs-textarea mono"
          aria-label={label}
          rows={rows}
          value={d.requirement[name]}
          disabled={linked && name !== 'prompt'}
          placeholder={placeholder}
          onChange={e => controller.setRequirementField(name, e.target.value)}
        />
      ) : (
        <input
          className="rs-input"
          type="text"
          aria-label={label}
          value={d.requirement[name]}
          disabled={linked && name !== 'prompt'}
          placeholder={placeholder}
          onChange={e => controller.setRequirementField(name, e.target.value)}
        />
      )}
    </label>
  );

  return (
    <div className="rs-view" data-testid="react-requirement-panel">
      <section className="rs-card">
        <div className="rs-view-head">
          <div>
            <h2>需求信息</h2>
            <p className="rs-hint">可手工填写，或只读查询 BOS 后显式带入；任何变化都需重新预览。</p>
          </div>
          <div className="rs-toolbar">
            <button type="button" className="rs-btn sm" onClick={() => controller.activateTab('bos')}>打开 BOS 查询</button>
          </div>
        </div>

        <div className="rs-toolbar">
          <span className="rs-badge" data-testid="requirement-origin-badge">
            {linked ? `BOS · 并列 ${d.linkedRequirements.length} 条` : origin ? `BOS · ${origin.id}` : '手工填写'}
          </span>
          {(origin || linked) && (
            <button type="button" className="rs-btn sm" disabled={busy} onClick={() => controller.switchToManual()}>切换为手工</button>
          )}
          <span className="rs-hint">
            {d.originNote || (linked
              ? `并列编号：${d.linkedRequirements.map(item => item.requirement.id).join('、')}；编号、标题和描述由关联列表组合，公共补充提示词可继续编辑。`
              : origin ? `来源：BOS 只读查询；操作时间：${d.requirement.updated_at}` : '当前内容按手工需求保存。')}
          </span>
        </div>

        <div className="rs-grid two" style={{ marginTop: 12 }}>
          {field('需求编号', 'id', undefined, '例如 BOS-123 或 10001')}
          {field('需求标题', 'title')}
        </div>
        {field('需求链接', 'url', undefined, '可选；BOS 未返回时留空')}
        {field('需求描述', 'description', 3)}
        {field('修改提示词 / 补充说明', 'prompt', 5, '补充具体修改方式、约束、验收标准；按原文保存为修改说明.md')}

        <div className="rs-toolbar">
          <button type="button" className="rs-btn" disabled={busy} onClick={() => void controller.createEmptyRequirement()}>创建空白需求目录</button>
          <span className="rs-hint">保存当前需求与补充说明，创建 attachments 空目录；可自行放入材料，当前来源清单不会导入。</span>
        </div>
      </section>

      {linked && (
        <section className="rs-card" data-testid="linked-bos-card">
          <div className="rs-card-title">已关联 BOS 需求 · {d.linkedRequirements.length} 条并列</div>
          <p className="rs-hint">可继续查询并追加需求。解除关联只移除该条自动收集的材料。</p>
          <div className="rs-stack">
            {d.linkedRequirements.map(item => {
              const failures = item.materialFailures || [];
              const badge = item.collecting ? '收集材料中' : item.collectError ? '材料收集失败' : failures.length ? '部分材料未收集' : '';
              return (
                <article key={item.requirement.id} className="rs-card compact" data-requirement-id={item.requirement.id}>
                  <div className="rs-source-head">
                    <span className="rs-source-label">{item.requirement.id} · {item.requirement.title}</span>
                    {badge && <span className={`rs-badge tone-${item.collectError ? 'error' : failures.length ? 'warn' : 'muted'}`}>{badge}</span>}
                    <div className="rs-spacer" />
                    <button type="button" className="rs-btn sm danger" disabled={state.busy} onClick={() => controller.removeLinkedRequirement(item.requirement.id)}>解除</button>
                  </div>
                  <p className="rs-notes">操作时间：{item.requirement.updated_at || '未提供'}</p>
                  {item.collectError && <p className="rs-notes error">材料收集失败：{item.collectError}</p>}
                  {failures.length > 0 && (
                    <p className="rs-notes error">
                      {failures.length} 项材料未收集：{failures.slice(0, 3).map(f => `${f.filename || f.url || '附件'}：${f.message || '下载失败'}`).join('；')}{failures.length > 3 ? ' 等' : ''}
                    </p>
                  )}
                  {item.record && (
                    <details className="rs-details">
                      <summary>查看全部字段{ item.truncated ? ' · 已截断' : '' }</summary>
                      <pre className="rs-json-pre">{JSON.stringify(item.record, null, 2)}</pre>
                    </details>
                  )}
                </article>
              );
            })}
          </div>
          {d.bosMaterialStatus && <p className={`rs-notes${d.bosMaterialError ? ' error' : ''}`}>{d.bosMaterialStatus}</p>}
        </section>
      )}
    </div>
  );
}
