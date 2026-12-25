import { IMAGE_NAME } from '../../../shared/workspace/constants.ts';
import { sourceLabel, sourceViewFields } from '../../../shared/workspace/helpers.ts';
import type { SourceEntry } from '../../../shared/workspace/types.ts';
import { useActiveDraft, useWorkspace } from '../workspace-context';
import { statusTone } from './common';

export function SourceCard({ entry, showDestination = true, onPreview }: { entry: SourceEntry; showDestination?: boolean; onPreview?: () => void }) {
  const { controller, state } = useWorkspace();
  const busy = state.busy;
  const view = sourceViewFields(entry);
  const label = sourceLabel(entry);
  const isImage = entry.kind === 'path' && Boolean(entry.imageUrl || IMAGE_NAME.test(entry.path));
  const canPreview = entry.role !== 'attachment' || isImage || entry.kind === 'text';

  return (
    <article className="rs-card compact" data-source-id={entry.id}>
      <div className="rs-source-head">
        <span className="rs-index">#{entry.number}</span>
        <span className="rs-badge">{view.kindText}</span>
        <span className={`rs-badge tone-${statusTone(view.status)}`}>{view.statusText}</span>
        {entry.bosAuto && <span className="rs-badge tone-muted">BOS 自动材料</span>}
        <div className="rs-spacer" />
        {canPreview && (
          <button
            type="button"
            className="rs-btn sm"
            disabled={busy}
            onClick={() => {
              if (onPreview) { onPreview(); return; }
              if (isImage) void controller.openImagePreview(entry.id);
              else controller.openSourceEntryPreview(entry);
            }}
          >
            {entry.kind === 'text' ? '预览代码' : isImage ? '预览图片' : '查看原文'}
          </button>
        )}
        <button
          type="button"
          className="rs-btn sm danger"
          disabled={busy}
          onClick={() => controller.removeSource(entry.id)}
        >
          删除
        </button>
      </div>
      <p className="rs-source-label" title={entry.path || label}>{label}</p>
      <div className="rs-source-fields">
        <label className="rs-field">
          <span>文件名</span>
          <input
            className="rs-input"
            aria-label={`文件名 ${entry.id}`}
            value={entry.filename}
            disabled={busy}
            placeholder="留空自动识别"
            onChange={e => controller.updateSource(entry.id, { filename: e.target.value })}
          />
        </label>
        <label className="rs-field">
          <span>目标相对路径</span>
          <input
            className="rs-input"
            aria-label={`目标相对路径 ${entry.id}`}
            value={entry.destination}
            disabled={busy || entry.role === 'attachment'}
            placeholder={entry.role === 'attachment' ? '自动保存到本次需求目录的 attachments/' : '留空按目录规则生成'}
            onChange={e => controller.updateSource(entry.id, { destination: e.target.value })}
          />
        </label>
      </div>
      {view.notesText && <p className={`rs-notes${view.notesError ? ' error' : ''}`}>{view.notesText}</p>}
      {entry.imageUrl && (
        <img
          className="image-thumb"
          src={entry.imageUrl}
          alt="已粘贴图片缩略图"
          style={{ maxWidth: 200, maxHeight: 110, cursor: 'zoom-in', display: 'block', marginTop: 8 }}
          onClick={() => void controller.openImagePreview(entry.id)}
        />
      )}
    </article>
  );
}

export default function SourceList() {
  const { controller, state } = useWorkspace();
  const d = useActiveDraft();
  const sources = d.sources.filter(entry => entry.role !== 'attachment');
  const attachmentCount = d.sources.length - sources.length;
  const pulledCount = d.sources.filter(entry => entry.role !== 'attachment' && (entry.remoteSession || entry.remoteName)).length;

  return (
    <div className="rs-view" data-testid="react-source-list">
      <div className="rs-view-head">
        <div>
          <h2>来源清单</h2>
          <p className="rs-hint">源码会按目录规则导入；已选 {sources.length} 项源码。可连续追加，文件名和目标相对路径可逐项编辑。</p>
        </div>
        <div className="rs-toolbar">
          <button type="button" className="rs-btn" disabled={state.busy || !state.ready} onClick={() => void controller.chooseSourceFiles()}>选择文件…</button>
          <button type="button" className="rs-btn" disabled={state.busy || !state.ready} onClick={() => void controller.collectSourceClipboard()}>收集剪贴板</button>
          <button type="button" className="rs-btn primary" onClick={() => controller.activateTab('paste')}>粘贴代码 / 图片</button>
        </div>
      </div>

      {pulledCount > 0 && (
        <div className="rs-banner">
          <span>本批包含 {pulledCount} 个远程拉取源码。</span>
          <button type="button" className="rs-btn sm" onClick={() => controller.showBatchPreview()}>查看本批源码</button>
        </div>
      )}
      {attachmentCount > 0 && (
        <p className="rs-hint">
          另有 {attachmentCount} 项需求附件。
          <button type="button" className="rs-link" onClick={() => controller.activateTab('attachments')}>打开需求附件页签</button>
        </p>
      )}

      <details className="rs-card rs-details">
        <summary>快速粘贴代码到当前项目</summary>
        <label className="rs-field" style={{ marginTop: 8 }}>
          <span>文件名（可选）</span>
          <input className="rs-input" disabled={state.busy} value={d.pasteFilename} onChange={e => controller.setPasteField('pasteFilename', e.target.value)} placeholder="例如 demo.js" />
        </label>
        <label className="rs-field" style={{ marginTop: 8 }}>
          <span>代码内容</span>
          <textarea className="rs-textarea mono" disabled={state.busy} rows={5} value={d.pasteText} onChange={e => controller.setPasteField('pasteText', e.target.value)} placeholder="粘贴源码原文…" />
        </label>
        <div className="rs-toolbar">
          <button type="button" className="rs-btn primary" disabled={state.busy} onClick={() => controller.appendPaste()}>追加到清单</button>
        </div>
      </details>

      {!sources.length && <div className="rs-empty">尚未添加来源。可选择文件，或在“粘贴代码 / 图片”中直接粘贴。</div>}
      <div className="rs-stack" data-testid="source-list-items">
        {sources.map(entry => <SourceCard key={entry.id} entry={entry} />)}
      </div>
    </div>
  );
}
