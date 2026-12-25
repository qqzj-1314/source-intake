import { useEffect, useRef, useState } from 'react';
import type { PanelSnapshot, PromptTemplateView } from '../bridge';
import type { BridgeSend } from './common';

interface Props {
  snapshot: PanelSnapshot;
  send: BridgeSend;
}

interface EditorState {
  mode: 'new' | 'edit';
  id?: string;
  name: string;
  body: string;
}

export default function PromptPanel({ snapshot, send }: Props) {
  const prompt = snapshot.prompt;
  const allTemplates: PromptTemplateView[] = [...prompt.builtIns, ...prompt.preferences.templates];
  const current = allTemplates.find(t => t.id === prompt.selectedTemplateId) || allTemplates[0];
  const isCustom = Boolean(current && current.id.startsWith('custom-'));

  const [draft, setDraft] = useState(prompt.previewText);
  const focusedRef = useRef(false);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [editorError, setEditorError] = useState('');
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    if (!focusedRef.current) setDraft(prompt.previewText);
  }, [prompt.previewText]);

  useEffect(() => {
    setConfirmDelete(false);
  }, [editor?.id, editor?.name]);

  const insertVariable = (key: string) => {
    if (!editor) return;
    const token = `{{${key}}}`;
    const el = bodyRef.current;
    if (!el) {
      setEditor({ ...editor, body: editor.body + token });
      return;
    }
    const start = el.selectionStart ?? editor.body.length;
    const end = el.selectionEnd ?? start;
    const next = editor.body.slice(0, start) + token + editor.body.slice(end);
    setEditor({ ...editor, body: next });
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(start + token.length, start + token.length);
    });
  };

  const saveEditor = async () => {
    if (!editor) return;
    setSaving(true);
    setEditorError('');
    try {
      await send('savePromptTemplate', {
        ...(editor.mode === 'edit' && editor.id ? { id: editor.id } : {}),
        name: editor.name,
        body: editor.body,
      });
      setEditor(null);
      setNotice('模板已保存。');
    } catch (err) {
      setEditorError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="rs-view" data-testid="react-prompt-panel">
      <div className="rs-view-head">
        <div>
          <h2>交给 AI 的提示词</h2>
          <p className="rs-hint">导入成功或选择已有需求后自动生成预览；复制和发送都不会自动派工。</p>
        </div>
        <label className="rs-check">
          <input
            type="checkbox"
            checked={prompt.preferences.remember}
            onChange={e => void send('setPromptRemember', { remember: e.target.checked }).catch(err => setNotice(String(err)))}
          />
          记住上次选择
        </label>
      </div>

      <section className="rs-card">
        <div className="rs-prompt-controls">
          <select
            className="rs-select grow"
            value={current?.id || 'general'}
            onChange={e => void send('selectPromptTemplate', { id: e.target.value, remember: prompt.preferences.remember }).catch(err => setNotice(String(err)))}
          >
            <optgroup label="内置模板">
              {prompt.builtIns.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
            </optgroup>
            {prompt.preferences.templates.length > 0 && (
              <optgroup label="自定义模板">
                {prompt.preferences.templates.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
              </optgroup>
            )}
          </select>
          <button type="button" className="rs-btn" onClick={() => { setEditor({ mode: 'new', name: '', body: '' }); setEditorError(''); }}>新建模板</button>
          <button
            type="button"
            className="rs-btn"
            onClick={() => {
              setEditorError('');
              if (isCustom && current) setEditor({ mode: 'edit', id: current.id, name: current.name, body: current.body });
              else setEditor({ mode: 'new', name: `${current?.name || ''} 副本`.slice(0, 50), body: current?.body || '' });
            }}
          >
            {isCustom ? '编辑模板' : '另存为自定义'}
          </button>
        </div>

        {prompt.target ? (
          <div className="rs-target-box">
            <strong>{prompt.target.requirement_id} · {prompt.target.requirement_title}</strong>
            <span className="rs-hint">{prompt.target.requirement_dir}</span>
          </div>
        ) : (
          <div className="rs-target-box">
            <span className="rs-hint">导入成功后自动生成，也可在“已有需求”中选择一条记录。</span>
            <button type="button" className="rs-btn sm" onClick={() => void send('activateTab', { id: 'history' })}>选择已有需求</button>
          </div>
        )}

        {prompt.target && (
          <>
            <textarea
              className="rs-textarea mono prompt-preview"
              rows={11}
              value={draft}
              onFocus={() => { focusedRef.current = true; }}
              onBlur={() => { focusedRef.current = false; setDraft(prompt.previewText); }}
              onChange={e => {
                const next = e.target.value;
                setDraft(next);
                void send('updatePromptPreview', { text: next }).catch(() => {});
              }}
            />
            <div className="rs-toolbar between">
              <span className="rs-hint">{prompt.statusText}</span>
              <div className="rs-toolbar">
                <button
                  type="button"
                  className="rs-btn"
                  onClick={() => void send<string>('resetPromptPreview').then(value => setDraft(value)).catch(err => setNotice(String(err)))}
                >
                  重新生成
                </button>
                <button
                  type="button"
                  className="rs-btn primary"
                  disabled={!draft.trim()}
                  onClick={() => void window.sourceIntakeDesktop.writeClipboard(draft).then(() => {
                    setNotice('提示词已复制，可直接粘贴给 AI。');
                  }).catch(err => setNotice(String(err)))}
                >
                  复制提示词
                </button>
              </div>
            </div>
          </>
        )}
        {prompt.warningText && <p className="rs-notice error">{prompt.warningText}</p>}
        {notice && <p className="rs-notice">{notice}</p>}
      </section>

      {prompt.orca.visible && (
        <section className="rs-card orca-card">
          <div className="rs-spacer-between">
            <div>
              <h3>Orca 一键开发</h3>
              <p className="rs-hint">{prompt.orca.projectText || '按完整路径匹配本机工作区'}</p>
              <p className="rs-hint">点击后在新 Codex 会话中执行上方提示词。</p>
            </div>
            <button
              type="button"
              className="rs-btn primary"
              disabled={prompt.orca.disabled}
              onClick={() => void send('sendOrca').catch(err => setNotice(String(err)))}
            >
              {prompt.orca.buttonText}
            </button>
          </div>
          {!prompt.orca.statusHidden && prompt.orca.statusText && <p className="rs-notice">{prompt.orca.statusText}</p>}
        </section>
      )}

      {editor && (
        <div className="rs-modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget && !saving) setEditor(null); }}>
          <div className="rs-modal wide" role="dialog" aria-modal="true">
            <div className="rs-modal-head">
              <h3>{editor.mode === 'edit' ? '编辑自定义模板' : '新建模板'}</h3>
              <button type="button" className="rs-btn sm" disabled={saving} onClick={() => setEditor(null)}>取消</button>
            </div>
            <label className="rs-field">
              <span>模板名称（最多 50 字，不能与现有模板重名）</span>
              <input className="rs-input" maxLength={50} value={editor.name} onChange={e => setEditor({ ...editor, name: e.target.value })} />
            </label>
            <label className="rs-field">
              <span>模板正文</span>
              <textarea ref={bodyRef} className="rs-textarea" rows={9} maxLength={12000} value={editor.body} onChange={e => setEditor({ ...editor, body: e.target.value })} />
            </label>
            <div className="rs-var-chips">
              {Object.entries(prompt.fields).map(([key, label]) => (
                <button key={key} type="button" className="rs-chip" onClick={() => insertVariable(key)}>{label}</button>
              ))}
            </div>
            {editorError && <p className="rs-notice error">{editorError}</p>}
            <div className="rs-toolbar between">
              <div>
                {editor.mode === 'edit' && editor.id && (
                  confirmDelete ? (
                    <div className="rs-toolbar">
                      <button
                        type="button"
                        className="rs-btn danger"
                        disabled={saving}
                        onClick={() => void (async () => {
                          setSaving(true);
                          try {
                            await send('deletePromptTemplate', { id: editor.id });
                            setEditor(null);
                            setNotice('自定义模板已删除。');
                          } catch (err) { setEditorError(err instanceof Error ? err.message : String(err)); }
                          finally { setSaving(false); }
                        })()}
                      >
                        确认删除
                      </button>
                      <button type="button" className="rs-btn" onClick={() => setConfirmDelete(false)}>保留</button>
                    </div>
                  ) : (
                    <button type="button" className="rs-btn danger" disabled={saving} onClick={() => setConfirmDelete(true)}>删除模板</button>
                  )
                )}
              </div>
              <button type="button" className="rs-btn primary" disabled={saving} onClick={() => void saveEditor()}>
                {saving ? '保存中…' : '保存并使用'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
