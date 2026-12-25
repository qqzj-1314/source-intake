import { useEffect, useMemo, useState } from 'react';
import type { CodeItemContent, PanelSnapshot } from '../bridge';
import type { BridgeSend } from './common';

interface Props {
  snapshot: PanelSnapshot;
  send: BridgeSend;
}

export default function CodePreview({ snapshot, send }: Props) {
  const { codeView, projectKey } = snapshot;
  const items = codeView.items;
  const index = codeView.index;
  const signature = useMemo(() => items.map((item, i) => `${i}:${item.label}:${item.origin}`).join('|'), [items]);
  const [content, setContent] = useState<CodeItemContent | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!items.length || index < 0 || index >= items.length) {
      setContent(null);
      setError('');
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError('');
    send<CodeItemContent>('getCodeItemContent', { index })
      .then(result => { if (!cancelled) setContent(result); })
      .catch(err => { if (!cancelled) setError(err instanceof Error ? err.message : String(err)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [signature, index, projectKey, send]);

  const lines = useMemo(() => (content?.kind === 'text' ? (content.text || '').split('\n') : []), [content]);

  return (
    <div className="rs-view rs-code-view" data-testid="react-code-preview">
      <div className="rs-view-head">
        <div>
          <h2>代码预览</h2>
          <p className="rs-hint">只读浏览源码、粘贴草稿或目录树文件，不会改变导入清单。</p>
        </div>
        <div className="rs-toolbar">
          {items.length > 1 && (
            <select
              className="rs-select code-batch-select"
              value={String(index)}
              onChange={event => void send('selectCodeIndex', { index: Number(event.target.value) })}
            >
              {items.map((item, i) => <option key={`${i}-${item.label}`} value={i}>{item.label}</option>)}
            </select>
          )}
        </div>
      </div>

      {!items.length && <div className="rs-empty">尚未选择预览文件。可从来源清单点击“查看原文/预览代码”，或点击右侧目录树中的文件。</div>}
      {!!items.length && (
        <div className="rs-code-card">
          <div className="rs-code-meta">
            <span className="rs-badge">{content?.originText || codeView.originText || '只读文件'}</span>
            <strong>{content?.label || items[index]?.label || ''}</strong>
            <span className="rs-hint">{loading ? '正在读取只读内容…' : content?.meta || ''}</span>
          </div>
          {error && <p className="rs-notice error">{error}</p>}
          {content?.kind === 'image' && content.dataUrl && (
            <div className="rs-image-scroll code-image"><img src={content.dataUrl} alt={content.label || '预览图片'} /></div>
          )}
          {content?.kind === 'text' && !loading && (
            <div className="rs-code-scroll" data-testid="code-content">
              <div className="rs-code-inner">
                {lines.length > 1 && (
                  <pre aria-hidden="true" className="rs-line-numbers">{lines.map((_, i) => i + 1).join('\n')}</pre>
                )}
                <pre className="rs-code-pre">{content.text || ''}</pre>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
