import { KINDS } from '../../../shared/workspace/constants.ts';
import { useActiveDraft, useWorkspace } from '../workspace-context';

export default function RulesPanel() {
  const { controller, state } = useWorkspace();
  const d = useActiveDraft();
  const settings = state.settings;
  const busy = state.busy || !state.ready;
  const routeLabels: Record<string, string> = { csp: 'CSP 目录', js: 'JS 目录', css: 'CSS 目录', cls: 'CLS 目录' };

  return (
    <div className="rs-view" data-testid="react-rules-panel">
      <section className="rs-card">
        <div className="rs-card-head">
          <h2>项目目录</h2>
          <p className="rs-hint">目录不存在时会在导入时创建；预览不会创建。切换项目会隔离当前项目草稿。</p>
        </div>
        <div className="rs-grid two">
          <label className="rs-field">
            <span>项目目录</span>
            <input
              className="rs-input"
              aria-label="项目目录"
              value={d.rootInput}
              disabled={busy}
              spellCheck={false}
              placeholder="例如 D:\项目\目录"
              onChange={e => controller.setRootInput(e.target.value)}
              onBlur={() => controller.commitTypedRoot()}
              onKeyDown={e => { if (e.key === 'Enter') controller.commitTypedRoot(); }}
            />
          </label>
          <label className="rs-field">
            <span>最近项目</span>
            <select className="rs-select" disabled={busy} value="" onChange={e => { if (e.target.value) controller.switchProject(e.target.value); }}>
              <option value="">选择已保存的目录</option>
              {(settings?.recent_roots || []).map(root => <option key={root} value={root}>{root}</option>)}
            </select>
          </label>
        </div>
        <div className="rs-toolbar">
          <button type="button" className="rs-btn" disabled={busy} onClick={() => void controller.chooseDirectory()}>选择目录…</button>
          <button type="button" className="rs-btn" disabled={busy || !d.root.trim()} onClick={() => void controller.saveRules()}>保存目录规则</button>
          <button type="button" className="rs-btn" disabled={busy || !d.root.trim()} onClick={() => void controller.reloadProjectRules()}>重新读取最新项目规则</button>
          <span className="rs-hint">选择器取消不会更改任何内容。</span>
        </div>
        <label className="rs-field" style={{ marginTop: 12 }}>
          <span>项目名称</span>
          <input className="rs-input" disabled={busy} value={d.projectName} placeholder="留空时使用目录名" onChange={e => controller.setProjectName(e.target.value)} />
        </label>
      </section>

      <section className="rs-card">
        <div className="rs-card-head">
          <h2>目录规则</h2>
          <p className="rs-hint">hisui 使用项目默认层级；flat 平铺到根目录。四类目录均可修改。</p>
        </div>
        <div className="rs-grid two">
          <label className="rs-field">
            <span>布局</span>
            <select className="rs-select" disabled={busy} value={d.profile} onChange={e => controller.setProfile(e.target.value as 'hisui' | 'flat')}>
              <option value="hisui">hisui（分层）</option>
              <option value="flat">flat（平铺）</option>
            </select>
          </label>
          <label className="rs-field">
            <span>CLS 目录</span>
            <select className="rs-select" disabled={busy} value={d.clsLayout} onChange={e => controller.setClsLayout(e.target.value as 'package' | 'fullname')}>
              <option value="package">保留包层级</option>
              <option value="fullname">文件名含完整包名</option>
            </select>
          </label>
        </div>
        <div className="rs-grid two" style={{ marginTop: 12 }}>
          {KINDS.map(kind => (
            <label key={kind} className="rs-field">
              <span>{routeLabels[kind]}</span>
              <input className="rs-input" disabled={busy} value={d.routes[kind]} spellCheck={false} onChange={e => controller.setRoute(kind, e.target.value)} />
            </label>
          ))}
        </div>
      </section>
    </div>
  );
}
