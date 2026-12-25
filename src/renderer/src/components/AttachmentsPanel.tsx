import { useActiveDraft, useWorkspace } from '../workspace-context';
import { SourceCard } from './SourceList';

export default function AttachmentsPanel() {
  const { controller, state } = useWorkspace();
  const d = useActiveDraft();
  const attachments = d.sources.filter(entry => entry.role === 'attachment');
  const busy = state.busy || !state.ready;

  return (
    <div className="rs-view" data-testid="react-attachments-panel">
      <section className="rs-card">
        <div className="rs-card-head">
          <h2>需求附件</h2>
          <p className="rs-hint">图片、文档原样保存到需求目录的 attachments/；也可在“粘贴代码”页直接 Ctrl+V 粘贴截图。</p>
        </div>
        <div className="rs-toolbar" style={{ marginTop: 0 }}>
          <button type="button" className="rs-btn" disabled={busy} onClick={() => void controller.collectAttachments('files')}>选择需求附件…</button>
          <button type="button" className="rs-btn" disabled={busy} onClick={() => void controller.collectAttachments('clipboard')}>收集复制的附件</button>
          <button type="button" className="rs-btn" disabled={busy} onClick={() => void controller.collectAttachments('screenshot')}>收集剪贴板截图</button>
          <span className="rs-hint">{attachments.length} 项附件</span>
        </div>
      </section>

      {!attachments.length && <p className="rs-hint">尚未添加需求附件。可选择文件、收集复制的附件、收集剪贴板截图或在粘贴页直接贴图。</p>}
      <div className="rs-stack" data-testid="attachment-list-items">
        {attachments.map(entry => (
          <SourceCard
            key={entry.id}
            entry={entry}
            onPreview={() => { void controller.openImagePreview(entry.id); }}
          />
        ))}
      </div>
    </div>
  );
}
