import { useRef, useState } from 'react';
import { BUILT_IN_PROMPTS, PROMPT_FIELDS } from '../../../shared/workspace/constants.ts';
import type { PromptTemplate } from '../../../shared/workspace/types.ts';
import { useActiveDraft, useWorkspace } from '../workspace-context';

interface EditorState {
  id: string;
  isExisting: boolean;
  name: string;
  body: string;
}

export default function PromptPanel() {
  const { controller, state } = useWorkspace();
  const d = useActiveDraft();
  const prefs = state.promptPreferences;
  const allTemplates: PromptTemplate[] = [...BUILT_IN_PROMPTS, ...prefs.templates];
  const current = allTemplates.find(t => t.id === state.selectedTemplateId) || BUILT_IN_PROMPTS[0];
  const isCustom = current.id.startsWith('custom-');

  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [editorError, setEditorError] = useState('');
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [notice, setNotice] = useState('');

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
    setEditor({ ...editor, body: editor.body.slice(0, start) + token + editor.body.slice(end) });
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
      await controller.savePromptTemplate({ ...(editor.isExisting ? { id: editor.id } : {}), name: editor.name, body: editor.body });
      setEditor(null);
      setNotice('模板已保存。');
    } catch (err) {
      setEditorError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const orca = controller.orcaView();

  return (
    <div className="rs-view" data-testid="react-prompt-panel">
      <section className="rs-card">
        <div className="rs-view-head">
          <div>
            <h2>交给 AI 的提示词</h2>
            <p className="rs-hint">导入成功或选择已有需求后自动生成预览；复制和发送都不会自动派工。</p>
          </div>
          <label className="rs-check">
            <input
              type="checkbox"
              checked={prefs.remember}
              onChange={e => void controller.setPromptRemember(e.target.checked)}
            />
            记住上次选择
          </label>
        </div>

        <div className="rs-prompt-controls">
          <select
            className="rs-select grow"
            aria-label="提示词模板"
            value={current.id}
            onChange={e => void controller.selectPromptTemplate(e.target.value)}
          >
            <optgroup label="内置模板">
              {BUILT_IN_PROMPTS.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
            </optgroup>
            {prefs.templates.length > 0 && (
              <optgroup label="自定义模板">
                {prefs.templates.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
              </optgroup>
            )}
          </select>
          <button type="button" className="rs-btn" onClick={() => { setEditor({ id: '', isExisting: false, name: '', body: '' }); setEditorError(''); setConfirmDelete(false); }}>新建模板</button>
          <button
            type="button"
            className="rs-btn"
            onClick={() => {
              setEditorError('');
              setConfirmDelete(false);
              if (isCustom) setEditor({ id: current.id, isExisting: true, name: current.name, body: current.body });
              else setEditor({ id: '', isExisting: false, name: `${current.name} 副本`.slice(0, 50), body: current.body });
            }}
          >
            {isCustom ? '编辑模板' : '另存为自定义'}
          </button>
        </div>

        {d.promptTarget ? (
          <div className="rs-target-box">
            <strong>{d.promptTarget.requirement_id} · {d.promptTarget.requirement_title}</strong>
            <span className="rs-hint">{d.promptTarget.requirement_dir}</span>
          </div>
        ) : (
          <div className="rs-target-box">
            <span className="rs-hint">导入成功后自动生成，也可在“已有需求”中选择一条记录。</span>
            <button type="button" className="rs-btn sm" onClick={() => controller.activateTab('history')}>选择已有需求</button>
          </div>
        )}

        {d.promptTarget && (
          <>
            <textarea
              className="rs-textarea mono prompt-preview"
              aria-label="提示词预览"
              rows={11}
              value={d.promptText}
              onChange={e => controller.updatePromptPreview(e.target.value)}
            />
            <div className="rs-toolbar between">
              <span className="rs-hint" data-testid="prompt-status">{state.promptStatus}</span>
              <div className="rs-toolbar">
                <button type="button" className="rs-btn" onClick={() => controller.resetPromptPreview()}>重新生成</button>
                <button
                  type="button"
                  className="rs-btn primary"
                  disabled={!d.promptText.trim()}
                  onClick={() => void window.sourceIntakeDesktop.writeClipboard(d.promptText).then(() => setNotice('提示词已复制，可直接粘贴给 AI。')).catch(err => setNotice(String(err)))}
                >
                  复制提示词
                </button>
              </div>
            </div>
          </>
        )}
        {state.promptWarning && <p className="rs-notice error">{state.promptWarning}</p>}
        {notice && <p className="rs-notice">{notice}</p>}
      </section>

      {orca.visible && (
        <section className="rs-card orca-card" data-testid="orca-card">
          <div className="rs-spacer-between">
            <div>
              <h3>Orca 一键开发</h3>
              <p className="rs-hint">{orca.projectText}</p>
              <p className="rs-hint">按完整路径匹配本机工作区，未登记时自动添加。点击后在新 Codex 会话中执行上方提示词。</p>
            </div>
            <button type="button" className="rs-btn primary" disabled={orca.disabled} onClick={() => void controller.sendOrca()}>
              {orca.buttonText}
            </button>
          </div>
          {orca.statusText && <p className={`rs-notice${orca.error ? ' error' : ''}`} data-testid="orca-status">{orca.statusText}</p>}
        </section>
      )}

      {editor && (
        <div className="rs-modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget && !saving) setEditor(null); }}>
          <div className="rs-modal wide" role="dialog" aria-modal="true" aria-label="模板编辑">
            <div className="rs-modal-head">
              <h3>{editor.isExisting ? '编辑自定义模板' : editor.name ? '另存为自定义模板' : '新建模板'}</h3>
              <button type="button" className="rs-btn sm" disabled={saving} onClick={() => setEditor(null)}>取消</button>
            </div>
            <label className="rs-field">
              <span>模板名称（最多 50 字，不能与现有模板重名）</span>
              <input className="rs-input" maxLength={50} value={editor.name} onChange={e => { setEditor({ ...editor, name: e.target.value }); setConfirmDelete(false); }} />
            </label>
            <label className="rs-field">
              <span>模板正文</span>
              <textarea ref={bodyRef} className="rs-textarea" rows={9} maxLength={12000} value={editor.body} onChange={e => { setEditor({ ...editor, body: e.target.value }); setConfirmDelete(false); }} />
            </label>
            <div className="rs-var-chips">
              {Object.entries(PROMPT_FIELDS).map(([key, label]) => (
                <button key={key} type="button" className="rs-chip" onClick={() => insertVariable(key)}>{label}</button>
              ))}
            </div>
            {editorError && <p className="rs-notice error">{editorError}</p>}
            <div className="rs-toolbar between">
              <div>
                {editor.isExisting && (
                  confirmDelete ? (
                    <div className="rs-toolbar">
                      <button
                        type="button"
                        className="rs-btn danger"
                        disabled={saving}
                        onClick={() => void (async () => {
                          setSaving(true);
                          try {
                            await controller.deletePromptTemplate(editor.id);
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
                    <button type="button" className="rs-btn danger" disabled={saving} onClick={() => { setConfirmDelete(true); setEditorError(''); }}>删除模板</button>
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
