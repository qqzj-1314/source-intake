import { useMemo } from 'react';
import { useActiveDraft, useWorkspace } from '../workspace-context';

export default function CodePreview() {
  const { controller, state } = useWorkspace();
  const d = useActiveDraft();
  const items = d.codeView.items;
  const index = d.codeView.index;
  const content = state.codeContent;
  const lines = useMemo(() => (content.kind === 'text' && !content.loading ? content.text.split('\n') : []), [content.text, content.kind, content.loading]);

  return (
    <div className="rs-view rs-code-view" data-testid="react-code-preview">
      <div className="rs-view-head">
        <div>
          <h2>代码预览</h2>
          <p className="rs-hint">只读浏览源码、粘贴草稿或目录树文件，不会改变导入清单。</p>
        </div>
        {items.length > 1 && (
          <select
            className="rs-select code-batch-select"
            aria-label="本批文件"
            value={String(index)}
            onChange={event => controller.selectCodeIndex(Number(event.target.value))}
          >
            {items.map((item, i) => <option key={`${i}-${item.label}-${item.itemVersion}`} value={i}>{i + 1}. {item.label}</option>)}
          </select>
        )}
      </div>

      {!items.length && <div className="rs-empty">尚未选择预览文件。可从来源清单点击“查看原文/预览代码”，或点击右侧目录树中的文件。</div>}
      {!!items.length && (
        <div className="rs-code-card" data-content-key={content.key}>
          <div className="rs-code-meta">
            <span className="rs-badge">{content.originText || '只读文件'}</span>
            <strong data-testid="code-file-label">{content.label || items[index]?.label || ''}</strong>
            <span className="rs-hint">{content.loading ? '正在读取只读内容…' : content.meta}</span>
          </div>
          <div className="rs-notes mono" data-testid="code-file-path" style={{ marginBottom: 6 }}>{content.fullPath}</div>
          {content.error && <p className="rs-notice error" role="alert" data-testid="code-error">{content.error}</p>}
          {!content.error && content.kind === 'image' && content.dataUrl && (
            <div className="rs-image-scroll code-image"><img src={content.dataUrl} alt={content.label || '预览图片'} /></div>
          )}
          {!content.error && content.kind === 'text' && !content.loading && (
            <div className="rs-code-scroll" data-testid="code-content">
              <div className="rs-code-inner">
                {lines.length > 1 && <pre aria-hidden="true" className="rs-line-numbers">{lines.map((_, i) => i + 1).join('\n')}</pre>}
                <pre className="rs-code-pre">{content.text}</pre>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
