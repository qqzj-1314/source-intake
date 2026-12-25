import { describe, expect, it } from 'vitest';
import { WorkspaceController } from '../../src/shared/workspace/controller.ts';

function makeMock(handlers: Record<string, (args: any) => any> = {}) {
  const calls: Array<{ name: string; args: any }> = [];
  let prefs = { remember: true, selected: 'general', templates: [] as any[], revision: 'r1' };
  const call = async (name: string, args: any = {}): Promise<any> => {
    calls.push({ name, args });
    if (handlers[name]) return handlers[name](args);
    switch (name) {
      case 'panel_state':
        return {
          settings: { recent_roots: [], projects: {}, revision: 's1', warnings: [] },
          prompt_preferences: prefs,
          defaults: { profile: 'hisui', routes: { csp: 'frontend/csp', js: 'frontend/js', css: 'frontend/css', cls: 'backend' }, cls_layout: 'package' },
        };
      case 'panel_save_prompts':
        prefs = { remember: args.remember, selected: args.selected, templates: args.templates, revision: 'r-next' };
        return { prompt_preferences: prefs };
      case 'panel_bos_status': return { configured: false, connected: false };
      case 'panel_remote_status': return { configured: false, message: '未配置' };
      default: return {};
    }
  };
  return { call, calls };
}

async function ready(handlers: Record<string, (args: any) => any> = {}) {
  const mock = makeMock(handlers);
  const c = new WorkspaceController(mock.call);
  await c.init();
  return { c, mock };
}

describe('Codex supplementary acceptance edge cases', () => {
  it('matches edges scenario: import busy not stolen by pasteImageFiles, import receipt preserved, source preview cleared on edit', async () => {
    let resolveImport: (v: any) => void = () => {};
    let imported = 0;
    const { c } = await ready({
      panel_preview: async () => ({ preview_id: 'preview-token-1', expires_at: '2099', plan: { items: [{ destination: 'abc.js', status: 'ready' }], summary: { ready: 1 } } }),
      panel_import: async () => {
        imported++;
        return new Promise(r => { resolveImport = r; });
      },
      panel_add_image: async () => ({ path: 'D:/demo/image.png' }),
    });
    c.switchProject('D:/demo');
    c.addText('const a = 123;', 'demo.js');
    await c.previewImport();
    expect(c.canImport()).toBe(true);
    c.updateSource('src-1', { filename: 'new.js' });
    expect(c.canImport()).toBe(false);
    expect(c.draft().sources[0].preview).toBeNull();

    await c.previewImport();
    const applying = c.runImport();
    expect(c.getSnapshot().busy).toBe(true);
    expect(imported).toBe(1);
    const sourcesBefore = c.draft().sources.length;

    await c.pasteImageFiles([{ type: 'image/png', size: 1, readDataUrl: async () => 'data:image/png;base64,AA==' }]);
    expect(c.getSnapshot().busy).toBe(true);
    expect(c.draft().sources.length).toBe(sourcesBefore);

    resolveImport({ ok: true, items: [], summary: { written: 1 }, batch_id: 'qa' });
    await applying;
    expect(c.draft().importResult?.batch_id).toBe('qa');
    expect(c.getSnapshot().statusText).toContain('导入完成');
    expect(c.getSnapshot().busy).toBe(false);
  });

  it('blocks rule edits, quick paste and source additions during busy import while preserving consecutive image paste queue when idle', async () => {
    let releaseImport!: (v: any) => void;
    const { c } = await ready({
      panel_preview: async () => ({ preview_id: 'tok-1', expires_at: '2099', plan: { summary: { total: 1, ready: 1 } } }),
      panel_import: async () => new Promise(r => { releaseImport = r; }),
      panel_add_image: async () => ({ path: 'C:/tmp/img.png' }),
    });
    c.switchProject('C:/proj');
    c.setPasteField('pasteText', 'pending paste');
    await c.previewImport({ switchToPlan: false });
    const importing = c.runImport({ switchToPlan: false });
    expect(c.getSnapshot().busy).toBe(true);

    c.setRoute('js', 'other/js');
    c.setProfile('flat');
    c.setProjectName('changed');
    c.setClsLayout('fullname');
    c.setRootInput('C:/other');
    expect(c.appendPaste()).toBe(false);
    expect(c.addPaths(['C:/extra.js'])).toBe(0);
    expect(c.addText('x = 1', 'x.js')).toBe(false);
    expect(c.draft().profile).toBe('hisui');
    expect(c.draft().projectName).toBe('proj');
    expect(c.draft().pasteText).toBe('pending paste');
    expect(c.draft().sources).toHaveLength(0);

    releaseImport({ ok: true, items: [], summary: { written: 1 }, batch_id: 'b-ok' });
    await importing;
    expect(c.draft().importResult?.batch_id).toBe('b-ok');

    const order: string[] = [];
    let firstReadRelease!: () => void;
    const firstGate = new Promise<void>(r => { firstReadRelease = r; });
    const p1 = c.pasteImageFiles([{ type: 'image/png', size: 10, readDataUrl: async () => { await firstGate; order.push('1'); return 'data:image/png;base64,AA=='; } }]);
    const p2 = c.pasteImageFiles([{ type: 'image/png', size: 10, readDataUrl: async () => { order.push('2'); return 'data:image/png;base64,BB=='; } }]);
    firstReadRelease();
    await Promise.all([p1, p2]);
    expect(order).toEqual(['1', '2']);
    expect(c.draft().sources.filter(s => s.role === 'attachment')).toHaveLength(2);
    expect(c.getSnapshot().busy).toBe(false);
  });

  it('clears old import result and Orca binding on new edits/failed preview while preserving real history and successful import bindings across tabs', async () => {
    let previewShouldFail = false;
    const { c } = await ready({
      panel_preview: async () => {
        if (previewShouldFail) throw new Error('来源校验失败');
        return { preview_id: 'tok-ok', expires_at: '2099', plan: { items: [{ status: 'ready' }], summary: { total: 1, ready: 1 } } };
      },
      panel_import: async () => ({
        ok: true, status: 'completed', batch_id: 'B-REAL', summary: { written: 1 }, root: 'C:/proj',
        requirement: { id: 'REQ-REAL', title: '真实导入需求' },
        work_package: { dir: 'C:/proj/requirements/req-real', orca_ticket: '11111111-1111-4111-8111-111111111111' },
        items: [{ final_status: 'written', destination: 'a.js' }],
      }),
    });
    c.switchProject('C:/proj');
    c.addText('const x=1', 'a.js');
    c.setRequirementField('id', 'REQ-REAL');
    await c.previewImport();
    await c.runImport({ switchToPlan: false });
    expect(c.draft().importResult?.batch_id).toBe('B-REAL');
    expect(c.draft().promptTarget?.requirement_dir).toBe('C:/proj/requirements/req-real');
    expect(c.draft().selectedTicket).toBe('11111111-1111-4111-8111-111111111111');

    c.activateTab('sources');
    c.activateTab('prompts');
    expect(c.draft().promptTarget?.requirement_dir).toBe('C:/proj/requirements/req-real');

    previewShouldFail = true;
    await c.previewImport({ switchToPlan: false });
    expect(c.draft().preview).toBeNull();
    expect(c.canImport()).toBe(false);
    expect(c.draft().summaryOverride?.tone).toBe('error');
    expect(c.draft().promptTarget).toBeNull();
    expect(c.draft().selectedTicket).toBeNull();
    expect(c.orcaView().visible).toBe(false);

    previewShouldFail = false;
    await c.previewImport({ switchToPlan: false });
    await c.runImport({ switchToPlan: false });
    expect(c.draft().importResult?.batch_id).toBe('B-REAL');
    c.updateSource('src-1', { destination: 'sub/new-a.js' });
    expect(c.draft().importResult).toBeNull();
    expect(c.draft().sources.every(s => s.preview === null)).toBe(true);
    expect(c.draft().summaryOverride?.tone).toBe('warn');

    c.generateHistoryPrompt({ id: 'H-1', title: '历史需求', directory: 'C:/proj/requirements/h1', orca_ticket: '22222222-2222-4222-8222-222222222222' });
    const histDir = c.draft().promptTarget?.requirement_dir;
    c.activateTab('sources');
    c.activateTab('prompts');
    expect(c.draft().promptTarget?.requirement_dir).toBe(histDir);
  });

  it('preserves current project rules after clearPanel and isolates tree expansion per project', async () => {
    const { c } = await ready();
    c.switchProject('C:/projA');
    c.setProfile('flat');
    c.setRoute('js', 'custom/scripts');
    c.setClsLayout('fullname');
    c.setProjectName('自定义项目名');
    c.setTreeExpanded('src', true);

    c.clearPanel();
    expect(c.draft().profile).toBe('flat');
    expect(c.draft().routes.js).toBe('custom/scripts');
    expect(c.draft().clsLayout).toBe('fullname');
    expect(c.draft().projectName).toBe('自定义项目名');
    expect(c.draft().treeExpanded).toEqual(['src']);

    c.switchProject('C:/projB');
    expect(c.draft().treeExpanded).toEqual([]);
    c.setTreeExpanded('docs', true);
    c.switchProject('C:/projA');
    expect(c.draft().treeExpanded).toEqual(['src']);
    expect(c.draft().routes.js).toBe('custom/scripts');
  });

  it('editing one of multiple sources after preview clears every row preview badge and old notes', async () => {
    const { c } = await ready({
      panel_preview: async () => ({
        preview_id: 'tok-multi', expires_at: '2099',
        plan: { summary: { total: 2, ready: 2 }, items: [{ status: 'ready', destination: 'js/one.js' }, { status: 'ready', destination: 'js/two.js' }] },
      }),
    });
    c.switchProject('C:/proj');
    c.addPaths(['D:/src/one.js', 'D:/src/two.js']);
    await c.previewImport({ switchToPlan: false });
    expect(c.draft().sources[1].preview?.destination).toBe('js/two.js');
    c.updateSource('src-1', { filename: 'renamed.js' });
    expect(c.draft().sources[0].preview).toBeNull();
    expect(c.draft().sources[1].preview).toBeNull();
    expect(c.canImport()).toBe(false);

    c.addText('const newCode = 1;', 'new.js');
    expect(c.draft().sources.every(s => s.preview === null)).toBe(true);
    c.removeSource('src-1');
    expect(c.draft().sources.every(s => s.preview === null)).toBe(true);
  });
});
