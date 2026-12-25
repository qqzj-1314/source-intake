import { useEffect, useState } from 'react';
import type { PanelSnapshot, SourceItemView } from '../bridge';
import { statusTone, type BridgeSend } from './common';

interface Props {
  snapshot: PanelSnapshot;
  send: BridgeSend;
}

function SourceRow({ entry, busy, send, onPreviewImage, onError }: {
  entry: SourceItemView;
  busy: boolean;
  send: BridgeSend;
  onPreviewImage: (url: string, title: string) => void;
  onError: (message: string) => void;
}) {
  const [filename, setFilename] = useState(entry.filename);
  const [destination, setDestination] = useState(entry.destination);
  const [editing, setEditing] = useState(false);

  useEffect(() => {
    if (!editing) {
      setFilename(entry.filename);
      setDestination(entry.destination);
    }
  }, [entry.filename, entry.destination, editing]);

  const commit = async () => {
    setEditing(false);
    if (filename === entry.filename && destination === entry.destination) return;
    try {
      await send('updateSource', { id: entry.id, filename, destination });
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  const onPreview = async () => {
    try {
      const result = await send<{ kind: string; data_url?: string }>('previewSource', { id: entry.id });
      if (result.kind === 'image' && result.data_url) {
        onPreviewImage(result.data_url, entry.filename || entry.label);
      }
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <article className="rs-card compact">
      <div className="rs-source-head">
        <span className="rs-index">#{entry.number}</span>
        <span className="rs-badge">{entry.kindText}</span>
        <span className={`rs-badge tone-${statusTone(entry.status)}`}>{entry.statusText}</span>
        <div className="rs-spacer" />
        <button type="button" className="rs-btn sm" disabled={busy} onClick={() => void onPreview()}>
          {entry.kind === 'text' ? '预览代码' : entry.isImage ? '预览图片' : '查看原文'}
        </button>
        <button
          type="button"
          className="rs-btn sm danger"
          disabled={busy}
          onClick={() => void send('removeSource', { id: entry.id }).catch(err => onError(String(err)))}
        >
          删除
        </button>
      </div>
      <p className="rs-source-label" title={entry.label}>
        {entry.kind === 'text' ? `${entry.filename ? `${entry.filename} · ` : ''}粘贴内容 #${entry.number}（${entry.textLength} 字符）` : entry.label}
      </p>
      <div className="rs-source-fields">
        <label className="rs-field">
          <span>文件名{entry.filename ? '' : '（默认）'}</span>
          <input
            className="rs-input"
            value={filename}
            placeholder="保留原文件名"
            onFocus={() => setEditing(true)}
            onBlur={() => void commit()}
            onChange={e => setFilename(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}
          />
        </label>
        <label className="rs-field">
          <span>目标相对路径</span>
          <input
            className="rs-input"
            value={destination}
            placeholder="按目录规则自动计算"
            onFocus={() => setEditing(true)}
            onBlur={() => void commit()}
            onChange={e => setDestination(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}
          />
        </label>
      </div>
      {entry.notesText && <p className={`rs-notes${['invalid', 'conflict', 'failed'].includes(entry.status) ? ' error' : ''}`}>{entry.notesText}</p>}
    </article>
  );
}

export default function SourceList({ snapshot, send }: Props) {
  const sources = snapshot.sources.filter(entry => entry.role !== 'attachment');
  const attachmentCount = snapshot.sources.length - sources.length;
  const [pasteOpen, setPasteOpen] = useState(false);
  const [text, setText] = useState('');
  const [filename, setFilename] = useState('');
  const [imageModal, setImageModal] = useState<{ url: string; title: string } | null>(null);
  const [error, setError] = useState('');

  return (
    <div className="rs-view" data-testid="react-source-list">
      <div className="rs-view-head">
        <div>
          <h2>来源清单</h2>
          <p className="rs-hint">源码会按目录规则导入；已选 {sources.length} 项源码。</p>
        </div>
        <div className="rs-toolbar">
          <button type="button" className="rs-btn" disabled={snapshot.busy} onClick={() => void send('chooseSourceFiles')}>选择文件…</button>
          <button type="button" className="rs-btn" disabled={snapshot.busy} onClick={() => void send('collectSourceClipboard')}>收集剪贴板</button>
          <button type="button" className={`rs-btn${pasteOpen ? ' primary' : ''}`} onClick={() => setPasteOpen(open => !open)}>粘贴代码</button>
        </div>
      </div>

      {snapshot.pulledRemoteCount > 0 && (
        <div className="rs-banner">
          <span>本批包含 {snapshot.pulledRemoteCount} 个远程拉取源码。</span>
          <button type="button" className="rs-btn sm" onClick={() => void send('showBatchPreview')}>查看本批源码</button>
        </div>
      )}
      {attachmentCount > 0 && (
        <p className="rs-hint">
          另有 {attachmentCount} 项需求附件不在此列表显示。
          <button type="button" className="rs-link" onClick={() => void send('activateTab', { id: 'attachments' })}>打开需求附件页签</button>
        </p>
      )}

      {pasteOpen && (
        <section className="rs-card">
          <div className="rs-field">
            <span>文件名（可选）</span>
            <input className="rs-input" value={filename} onChange={e => setFilename(e.target.value)} placeholder="例如 demo.js" />
          </div>
          <div className="rs-field">
            <span>代码内容</span>
            <textarea className="rs-textarea mono" rows={6} value={text} onChange={e => setText(e.target.value)} placeholder="粘贴源码原文…" />
          </div>
          <div className="rs-toolbar">
            <button
              type="button"
              className="rs-btn primary"
              onClick={() => void (async () => {
                try {
                  const res = await send<{ ok: boolean }>('addTextSource', { text, filename });
                  if (!res.ok) { setError('粘贴内容不能为空。'); return; }
                  setText('');
                  setFilename('');
                  setError('');
                } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
              })()}
            >
              追加到清单
            </button>
            <button type="button" className="rs-btn" onClick={() => { setPasteOpen(false); setError(''); }}>收起</button>
          </div>
        </section>
      )}

      {error && <p className="rs-notice error">{error}</p>}
      {!sources.length && <div className="rs-empty">尚未添加源码。可选择文件、收集剪贴板或直接粘贴代码；预览前不会写入项目。</div>}
      <div className="rs-stack">
        {sources.map(entry => (
          <SourceRow
            key={entry.id}
            entry={entry}
            busy={snapshot.busy}
            send={send}
            onPreviewImage={(url, title) => setImageModal({ url, title })}
            onError={setError}
          />
        ))}
      </div>

      {imageModal && (
        <div className="rs-modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) setImageModal(null); }}>
          <div className="rs-modal image-modal" role="dialog" aria-modal="true">
            <div className="rs-modal-head">
              <h3>{imageModal.title}</h3>
              <button type="button" className="rs-btn sm" onClick={() => setImageModal(null)}>关闭</button>
            </div>
            <div className="rs-image-scroll"><img src={imageModal.url} alt={imageModal.title} /></div>
          </div>
        </div>
      )}
    </div>
  );
}
