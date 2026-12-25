// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import App from '../../src/renderer/src/App';
import { WorkspaceController } from '../../src/shared/workspace/controller.ts';
import { defaultTabPreferences } from '../../src/shared/workspace/tab-preferences.ts';

afterEach(() => cleanup());

interface FakeBackendState {
  settings: { recent_roots: string[]; projects: Record<string, any>; revision: string; warnings: string[] };
  prefs: { remember: boolean; selected: string; templates: any[]; revision: string };
}

function setupDomBackend(initial?: Partial<FakeBackendState>) {
  const fb: FakeBackendState = {
    settings: { recent_roots: [], projects: {}, revision: 's0', warnings: [], ...initial?.settings },
    prefs: { remember: true, selected: 'general', templates: [], revision: 'p0', ...initial?.prefs },
  };
  const toolCalls: Array<{ name: string; args: any }> = [];
  const callTool = vi.fn(async (name: string, args: any = {}) => {
    toolCalls.push({ name, args });
    switch (name) {
      case 'panel_state': return { structuredContent: { settings: fb.settings, prompt_preferences: fb.prefs, defaults: { profile: 'hisui', routes: { csp: 'frontend/csp', js: 'frontend/js', css: 'frontend/css', cls: 'backend' }, cls_layout: 'package' } } };
      case 'panel_bos_status': return { structuredContent: { configured: false, connected: false } };
      case 'panel_remote_status': return { structuredContent: { configured: false, message: '未配置远程拉取。' } };
      case 'panel_save_settings': {
        const root = args.root as string;
        const key = root.toLowerCase();
        fb.settings = {
          ...fb.settings,
          revision: `s-${toolCalls.length}`,
          recent_roots: [root, ...fb.settings.recent_roots.filter(r => r.toLowerCase() !== key)],
          projects: { ...fb.settings.projects, [key]: { root, project_name: args.project_name || '', profile: args.profile, routes: args.routes, cls_layout: args.cls_layout } },
        };
        return { structuredContent: { settings: fb.settings, root_exists: true } };
      }
      case 'panel_save_prompts': {
        fb.prefs = { remember: args.remember, selected: args.remember ? args.selected : 'general', templates: args.templates, revision: `p-${toolCalls.length}` };
        return { structuredContent: { prompt_preferences: fb.prefs } };
      }
      case 'panel_preview':
        return { structuredContent: { preview_id: '11111111-1111-4111-8111-111111111111', expires_at: '2099-01-01T00:00:00Z', plan: { root_exists: true, summary: { total: 1, ready: 0, exists: 1 }, items: [{ status: 'exists', destination: 'frontend/js/a.js' }], work_package: { enabled: true, relative_dir: 'requirements/req' } } } };
      case 'panel_import':
        return { structuredContent: { ok: true, status: 'completed', batch_id: 'batch-1', summary: { written: 1 }, items: [{ index: 0, final_status: 'written', destination: 'frontend/js/a.js' }], requirement: { id: 'REQ-1', title: '演示需求' }, root: 'D:/demo', work_package: { dir: 'D:/demo/requirements/req', orca_ticket: '11111111-1111-4111-8111-111111111111' } } };
      case 'panel_fs_list':
        return { structuredContent: { entries: [{ name: 'index.js', relative_path: 'index.js', kind: 'file', previewable: true }], next_offset: null, total: 1, exists: true } };
      case 'panel_fs_read':
        return { structuredContent: { kind: 'text', text: `file body of ${args.relative_path || args.path}`, bytes: 20, encoding: 'utf-8', origin: 'local' } };
      case 'panel_bos_query':
        return { structuredContent: { items: [{ 需求号: 1001, 标题: '测试需求', 描述: 'D', 操作时间: '2026-01-01' }], total: 1 } };
      default:
        return { isError: true, content: [{ type: 'text', text: `unmocked ${name}` }] };
    }
  });

  let settingsView: any = {
    revision: 'ds0',
    workspace: defaultTabPreferences(),
    bos: {
      source: 'none', configured: false,
      uiSaved: { gatewayKey: { hasValue: false }, bosToken: { hasValue: false } },
      environment: { gatewayKey: { hasValue: false }, bosToken: { hasValue: false } },
      encryptionAvailable: true, sessionOnly: false,
    },
  };
  (window as any).sourceIntakeDesktop = {
    callTool,
    getRuntimeInfo: async () => ({ appVersion: '0.8.0', platform: 'win32', electronVersion: '45', nodeVersion: '22', pythonPath: null, pluginDir: '', backendReady: true, backendError: null, savedProjectCount: null }),
    writeClipboard: vi.fn(async () => true),
    getSettings: async () => settingsView,
    saveWorkspaceSettings: async (input: any) => { settingsView = { ...settingsView, workspace: input.workspace }; return settingsView; },
    saveBosCredentials: async () => settingsView,
    clearBosCredentials: async () => settingsView,
  };
  return { callTool, toolCalls, fb };
}

async function renderReadyApp(initialSettings?: FakeBackendState['settings']) {
  const backend = setupDomBackend({ settings: initialSettings });
  const controller = new WorkspaceController(backend.callTool);
  const utils = render(<App controller={controller} />);
  await waitFor(() => expect(screen.getByTestId('connection-label').textContent).toContain('已连接'));
  return { controller, backend, ...utils };
}

function openTab(container: HTMLElement, id: string) {
  const existing = container.querySelector(`[data-tab-id="${id}"]`);
  if (existing) {
    fireEvent.click(existing);
    return;
  }
  fireEvent.click(screen.getByTitle('打开更多页签'));
  const menuBtn = screen.getAllByRole('menuitem').find(b => b.textContent?.startsWith('') && menuLabelMatches(b.textContent || '', id));
  if (!menuBtn) throw new Error(`menu item not found for ${id}`);
  fireEvent.click(menuBtn);
}

function menuLabelMatches(text: string, id: string) {
  const labels: Record<string, string> = {
    requirement: '关联需求', bos: 'BOS 查询', remote: '拉取代码', paste: '粘贴代码', 'code-preview': '代码预览',
    sources: '来源清单', attachments: '需求附件', rules: '目录规则', history: '已有需求', plan: '预览与导入', prompts: 'AI 提示词',
  };
  return text.replace('（已打开）', '') === labels[id];
}

describe('React desktop full UI integration (no iframe, no DOM bridge)', () => {
  it('renders zero iframes and switches across all 11 tabs via tab bar and + menu; close/reopen preserves draft inputs', async () => {
    const { controller, container } = await renderReadyApp();
    expect(container.querySelector('iframe')).toBeNull();
    expect(document.querySelector('iframe')).toBeNull();

    for (const id of ['requirement', 'bos', 'remote', 'paste', 'code-preview', 'sources', 'attachments', 'rules', 'history', 'plan', 'prompts']) {
      openTab(container, id);
      await waitFor(() => expect(container.querySelector('.ws-content')?.getAttribute('data-active-tab')).toBe(id));
      expect(container.querySelector('.ws-content')?.textContent).not.toMatch(/占位|TODO|暂未实现/);
    }

    openTab(container, 'paste');
    const textarea = screen.getByLabelText('粘贴代码或图片') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'const draft = "保留";' } });
    fireEvent.click(screen.getByLabelText('关闭粘贴代码'));
    expect(container.querySelector('[data-tab-id="paste"]')).toBeNull();
    openTab(container, 'paste');
    expect((screen.getByLabelText('粘贴代码或图片') as HTMLTextAreaElement).value).toBe('const draft = "保留";');
    expect(controller.draft().pasteText).toBe('const draft = "保留";');
  });

  it('syncs conflict strategy between footer and plan select in both directions and sends chosen conflict to panel_import', async () => {
    const { controller, backend, container } = await renderReadyApp();
    act(() => { controller.switchProject('C:\\projA'); controller.addPaths(['C:\\a.js']); });
    openTab(container, 'plan');
    const footerSelect = screen.getByLabelText('底栏同名文件策略') as HTMLSelectElement;
    const planSelect = screen.getByLabelText('计划同名文件策略') as HTMLSelectElement;

    fireEvent.change(footerSelect, { target: { value: 'backup-replace' } });
    expect(planSelect.value).toBe('backup-replace');
    fireEvent.click(screen.getByRole('button', { name: '预览' }));
    await waitFor(() => expect(screen.getByTestId('preview-summary').textContent).toContain('备份后替换'));

    fireEvent.change(planSelect, { target: { value: 'skip' } });
    expect(footerSelect.value).toBe('skip');
    expect(screen.getByTestId('preview-summary').textContent).toContain('默认跳过');

    const planPanel = screen.getByTestId('react-plan-panel');
    fireEvent.click(within(planPanel).getByRole('button', { name: '导入' }));
    await waitFor(() => expect(screen.getByTestId('import-result').textContent).toContain('导入完成'));
    const importCall = backend.toolCalls.find(c => c.name === 'panel_import');
    expect(importCall?.args.conflict).toBe('skip');

    // Now import via footer after switching to backup-replace on plan
    await act(async () => { await controller.previewImport({ switchToPlan: false }); });
    fireEvent.change(planSelect, { target: { value: 'backup-replace' } });
    const footer = container.querySelector('.ws-footer')!;
    fireEvent.click(within(footer as HTMLElement).getByRole('button', { name: '导入' }));
    await waitFor(() => expect(backend.toolCalls.filter(c => c.name === 'panel_import')).toHaveLength(2));
    expect(backend.toolCalls.filter(c => c.name === 'panel_import').at(-1)!.args.conflict).toBe('backup-replace');
  });

  it('performs BOS input change immediate invalidation in DOM', async () => {
    const { controller } = await renderReadyApp();
    act(() => controller.activateTab('bos'));
    const idInput = screen.getByLabelText('BOS需求序号') as HTMLTextAreaElement;
    fireEvent.change(idInput, { target: { value: '1001' } });
    fireEvent.click(screen.getByRole('button', { name: '查询 BOS' }));
    await screen.findByText(/1001 · 测试需求/);
    fireEvent.click(screen.getByLabelText('选择 BOS 需求 1001'));
    const applyBtn = screen.getByRole('button', { name: '带入需求' }) as HTMLButtonElement;
    await waitFor(() => expect(applyBtn.disabled).toBe(false));

    fireEvent.change(idInput, { target: { value: '2002' } });
    expect(screen.queryByLabelText('选择 BOS 需求 1001')).toBeNull();
    const nextApply = screen.queryByRole('button', { name: '带入需求' }) as HTMLButtonElement | null;
    if (nextApply) expect(nextApply.disabled).toBe(true);
    expect(controller.draft().requirement.id).toBe('');
    expect(screen.getByTestId('bos-query-status').textContent).toContain('查询条件已变化');
  });

  it('isolates paste draft and sources per project through sidebar project switching (A→B→A) and clears cleanly', async () => {
    const { controller, container } = await renderReadyApp({
      recent_roots: ['D:\\projA', 'D:\\projB'],
      projects: {
        'd:\\projA': { root: 'D:\\projA', project_name: '项目A', profile: 'hisui', routes: {}, cls_layout: 'package' },
        'd:\\projB': { root: 'D:\\projB', project_name: '项目B', profile: 'hisui', routes: {}, cls_layout: 'package' },
      },
    });
    await waitFor(() => expect(controller.draft().root).toBe('D:\\projA'));
    openTab(container, 'paste');
    const textarea = await screen.findByLabelText('粘贴代码或图片');
    fireEvent.change(textarea, { target: { value: '项目A的未提交粘贴' } });
    fireEvent.click(screen.getByRole('button', { name: '追加到清单' }));
    expect(controller.draft().sources).toHaveLength(1);

    fireEvent.click(screen.getByRole('option', { name: /项目B/ }));
    openTab(container, 'paste');
    await waitFor(() => expect((screen.getByLabelText('粘贴代码或图片') as HTMLTextAreaElement).value).toBe(''));
    fireEvent.change(screen.getByLabelText('粘贴代码或图片'), { target: { value: '项目B草稿' } });

    fireEvent.click(screen.getByRole('option', { name: /项目A/ }));
    openTab(container, 'paste');
    await waitFor(() => expect(controller.draft().sources.length).toBe(1));
    expect(controller.draft().sources[0].text).toBe('项目A的未提交粘贴');

    fireEvent.click(screen.getByRole('button', { name: '一键清屏' }));
    expect(controller.draft().sources).toHaveLength(0);
    expect(controller.draft().root).toBe('D:\\projA');
    // Project B still has its draft
    fireEvent.click(screen.getByRole('option', { name: /项目B/ }));
    expect(controller.draft().pasteText).toBe('项目B草稿');
  });

  it('allows temporary template selection when remember is off', async () => {
    const { controller } = await renderReadyApp();
    await act(async () => { await controller.setPromptRemember(false); });
    act(() => controller.activateTab('prompts'));
    const select = screen.getByLabelText('提示词模板') as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'qoder' } });
    await waitFor(() => expect(select.value).toBe('qoder'));
    expect(controller.getSnapshot().promptPreferences.selected).toBe('general');
  });
});
