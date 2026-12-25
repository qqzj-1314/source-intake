import type { ClipboardEvent } from 'react';
import { useActiveDraft, useWorkspace } from '../workspace-context';
import type { ImagePasteFile } from '../../../shared/workspace/controller.ts';

export function readFileDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('无法读取本次粘贴的图片。'));
    reader.readAsDataURL(file);
  });
}

export function imagePasteFilesFromClipboard(event: ClipboardEvent<HTMLTextAreaElement>): ImagePasteFile[] {
  const items = Array.from(event.clipboardData?.items || []);
  let files: File[] = items.filter(item => item.kind === 'file' && item.type.startsWith('image/')).map(item => item.getAsFile()).filter((f): f is File => Boolean(f));
  if (!files.length) files = Array.from(event.clipboardData?.files || []).filter(file => file.type.startsWith('image/'));
  return files.map(file => ({ type: file.type, size: file.size, readDataUrl: () => readFileDataUrl(file) }));
}

export default function PastePanel() {
  const { controller, state } = useWorkspace();
  const d = useActiveDraft();
  const busy = state.busy || !state.ready;

  return (
    <div className="rs-view" data-testid="react-paste-panel">
      <section className="rs-card">
        <div className="rs-view-head">
          <div>
            <h2>粘贴代码</h2>
            <p className="rs-hint">代码按原文追加到当前项目来源；图片自动加入需求附件。切换页签或项目会保留草稿。</p>
          </div>
        </div>
        <div className="rs-toolbar" style={{ marginTop: 0 }}>
          <button type="button" className="rs-btn" disabled={busy} onClick={() => void controller.collectSourceClipboard()}>收集剪贴板</button>
          <button type="button" className="rs-btn" disabled={busy} onClick={() => void controller.chooseSourceFiles()}>选择文件…</button>
          <span className="rs-hint">{d.sources.length} 项来源</span>
        </div>

        {d.pasteBoxHidden ? (
          <div className="rs-toolbar">
            <button type="button" className="rs-btn primary" onClick={() => controller.setPasteBoxHidden(false)}>展开粘贴输入框</button>
          </div>
        ) : (
          <div className="paste-box rs-card" style={{ marginTop: 12, borderStyle: 'dashed' }}>
            <label className="rs-field">
              <span>文件名（可选）</span>
              <input className="rs-input" disabled={busy} aria-label="粘贴文件名" value={d.pasteFilename} placeholder="例如 demo.js" onChange={e => controller.setPasteField('pasteFilename', e.target.value)} />
            </label>
            <label className="rs-field" style={{ marginTop: 10 }}>
              <span>粘贴代码或图片</span>
              <textarea
                className="rs-textarea mono"
                aria-label="粘贴代码或图片"
                disabled={busy}
                rows={8}
                value={d.pasteText}
                placeholder="代码粘贴后点“追加到清单”；图片可直接 Ctrl+V / ⌘V，会自动加入需求附件并显示缩略图。"
                onChange={e => controller.setPasteField('pasteText', e.target.value)}
                onPaste={e => {
                  const images = imagePasteFilesFromClipboard(e);
                  if (!images.length) return;
                  e.preventDefault();
                  void controller.pasteImageFiles(images);
                }}
              />
            </label>
            <p className="rs-hint">代码按原文保存；可连续粘贴不同截图，每次使用本次粘贴内容，不读取剪贴板历史。</p>
            <div className="rs-toolbar" style={{ justifyContent: 'flex-end' }}>
              <button type="button" className="rs-btn" disabled={state.busy} onClick={() => controller.setPasteBoxHidden(true)}>取消</button>
              <button type="button" className="rs-btn" disabled={state.busy} onClick={() => controller.clearPasteDraft()}>清空输入</button>
              <button type="button" className="rs-btn primary" disabled={busy} onClick={() => controller.appendPaste()}>追加到清单</button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
