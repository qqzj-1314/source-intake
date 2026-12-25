import { useEffect, useState } from 'react';
import type { BosStateView, PanelSnapshot } from '../bridge';
import type { BridgeSend } from './common';

interface Props {
  snapshot: PanelSnapshot;
  send: BridgeSend;
}

function BosForm({ inputs, bos, busy, send, onError }: {
  inputs: BosStateView['inputs'];
  bos: BosStateView;
  busy: boolean;
  send: BridgeSend;
  onError: (message: string) => void;
}) {
  const [fields, setFields] = useState(inputs);
  useEffect(() => {
    const timer = setTimeout(() => {
      void send('syncBosInputs', { fields }).catch(() => {});
    }, 150);
    return () => clearTimeout(timer);
  }, [fields, send]);
  const set = (key: keyof BosStateView['inputs']) => (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
    setFields(prev => ({ ...prev, [key]: event.target.value }));

  return (
    <>
      <section className="rs-card">
        <div className="rs-field">
          <span>需求序号（单个编号，或粘贴多个编号，最多 20 个）</span>
          <textarea className="rs-textarea" rows={2} value={fields.id} onChange={set('id')} placeholder="例如 10001 或 10001，10002" />
        </div>
        <details className="rs-details">
          <summary>高级筛选：接受人、接受组、创建日期与标题</summary>
          <div className="rs-grid two">
            <label className="rs-field"><span>接受人</span><input className="rs-input" value={fields.tuser} onChange={set('tuser')} placeholder="可输入中文姓名" /></label>
            <label className="rs-field"><span>接受组</span><input className="rs-input" value={fields.tgroup} onChange={set('tgroup')} placeholder="中文组名，精确匹配" /></label>
            <label className="rs-field"><span>创建日期起</span><input className="rs-input" value={fields.date} onChange={set('date')} placeholder="YYYY-MM-DD" /></label>
            <label className="rs-field"><span>创建日期止</span><input className="rs-input" value={fields.date2} onChange={set('date2')} placeholder="YYYY-MM-DD" /></label>
            <label className="rs-field span-two"><span>标题关键字</span><input className="rs-input" value={fields.title} onChange={set('title')} /></label>
          </div>
        </details>
        <div className="rs-toolbar">
          <button
            type="button"
            className="rs-btn primary"
            disabled={bos.busy || busy}
            onClick={() => void send('runBosQuery', { fields }).catch(err => onError(err instanceof Error ? err.message : String(err)))}
          >
            {bos.busy ? '查询中…' : '查询 BOS'}
          </button>
          {bos.cancelVisible && (
            <button type="button" className="rs-btn" disabled={bos.cancelDisabled} onClick={() => void send('cancelBos')}>取消等待</button>
          )}
          <span className="rs-hint">按编号查询时忽略高级筛选。查询和勾选不会修改当前需求。</span>
        </div>
        {bos.statusText && <p className="rs-notes">{bos.statusText}</p>}
        {bos.materialStatus && <p className="rs-notes">{bos.materialStatus}</p>}
      </section>
    </>
  );
}

export default function BosPanel({ snapshot, send }: Props) {
  const bos = snapshot.bos;
  const [bosStatus, setBosStatus] = useState<{ configured?: boolean; connected?: boolean } | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    window.sourceIntakeDesktop.callTool('panel_bos_status', {})
      .then(result => {
        if (!cancelled && result.structuredContent) setBosStatus(result.structuredContent as { configured?: boolean; connected?: boolean });
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  return (
    <div className="rs-view" data-testid="react-bos-panel">
      <div className="rs-view-head">
        <div>
          <h2>BOS 只读查询</h2>
          <p className="rs-hint">
            {bosStatus ? (bosStatus.configured ? (bosStatus.connected ? '已连接 BOS' : 'BOS 已配置，首次查询时连接') : '未配置 BOS 环境变量，可手工填写需求') : bos.connectionText}
          </p>
        </div>
        <div className="rs-current-req">
          当前需求：<strong>{bos.linked.length ? `${bos.linked.length + (snapshot.requirement.id ? 1 : 0)} 条关联` : (snapshot.requirement.id || '未编号')}</strong>
          {snapshot.requirement.title && <span> · {snapshot.requirement.title}</span>}
        </div>
      </div>

      <BosForm
        key={`${snapshot.projectKey || 'none'}`}
        inputs={bos.inputs}
        bos={bos}
        busy={snapshot.busy}
        send={send}
        onError={setError}
      />
      {error && <p className="rs-notice error">{error}</p>}

      <div className="rs-stack">
        {bos.results.map(r => {
          const rec = r.record || {};
          const rawId = rec['需求号'];
          const id = (typeof rawId === 'string' || typeof rawId === 'number') && String(rawId).trim() ? String(rawId) : '缺少需求号';
          const title = typeof rec['标题'] === 'string' && rec['标题'].trim() ? String(rec['标题']) : '缺少标题';
          const status = typeof rec['状态'] === 'string' && rec['状态'] ? String(rec['状态']) : '未提供状态';
          return (
            <article key={r.index} className="rs-card compact bos-result">
              <label className="rs-bos-select">
                <input
                  type={bos.multiMode ? 'checkbox' : 'radio'}
                  name="react-bos-result"
                  checked={bos.multiMode ? r.checked : bos.selected === r.index}
                  disabled={Boolean(r.error)}
                  onChange={e => void send('setBosSelection', { index: r.index, checked: e.target.checked }).catch(err => setError(String(err)))}
                />
                <div>
                  <div className="rs-source-label">{id} · {title}</div>
                  <div className="rs-notes">状态：{status}</div>
                  {r.error && <div className="rs-notes error">无法带入：{r.error}</div>}
                </div>
              </label>
              {r.record && (
                <details className="rs-details">
                  <summary>查看返回字段</summary>
                  <pre className="rs-json-pre">{JSON.stringify(r.record, null, 2)}</pre>
                </details>
              )}
            </article>
          );
        })}
      </div>

      {!!bos.results.length && (
        <div className="rs-toolbar sticky-actions">
          <button type="button" className="rs-btn primary" disabled={bos.applyDisabled || bos.busy} onClick={() => void send('applyBos').catch(err => setError(String(err)))}>
            {bos.applyText}
          </button>
          {bos.appendVisible && (
            <button type="button" className="rs-btn" disabled={bos.appendDisabled || bos.busy} onClick={() => void send('appendBos')}>
              {bos.appendText}
            </button>
          )}
          <span className="rs-hint">带入后可在“关联需求”页签核对描述与修改提示词，并重新预览。</span>
        </div>
      )}

      {!!bos.linked.length && (
        <section className="rs-card">
          <div className="rs-card-title">已关联 BOS 需求 {bos.linkedCountText}</div>
          <div className="rs-stack">
            {bos.linked.map(item => (
              <div key={item.id} className="rs-source-head bordered">
                <div>
                  <div className="rs-source-label">{item.id} · {item.title}</div>
                  <div className="rs-notes">
                    {item.collecting ? '正在收集材料…' : item.collectError ? `材料收集失败：${item.collectError}` : (item.failuresCount ? `${item.failuresCount} 项材料未收集` : (item.updatedAt || '已关联'))}
                  </div>
                </div>
                <div className="rs-spacer" />
                <button type="button" className="rs-btn sm danger" onClick={() => void send('removeLinked', { id: item.id })}>解除</button>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
