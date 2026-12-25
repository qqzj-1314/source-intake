// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import App from '../../src/renderer/src/App';
import { WorkspaceController } from '../../src/shared/workspace/controller.ts';
import { defaultTabPreferences } from '../../src/shared/workspace/tab-preferences.ts';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function setupFsAndSlowImport() {
  const fsListArgs: any[] = [];
  let releaseImport!: (v: any) => void;
  const importGate = new Promise(r => { releaseImport = r; });
  const callTool = vi.fn(async (name: string, args: any = {}) => {
    switch (name) {
      case 'panel_state':
        return { structuredContent: {
          settings: {
            recent_roots: ['D:/projA', 'D:/projB'],
            projects: {
              'd:/projA': { root: 'D:/projA', project_name: '项目A', profile: 'hisui', routes: {}, cls_layout: 'package' },
              'd:/projB': { root: 'D:/projB', project_name: '项目B', profile: 'hisui', routes: {}, cls_layout: 'package' },
            },
            revision: 's1', warnings: [],
          },
          prompt_preferences: { remember: true, selected: 'general', templates: [], revision: 'p1' },
          defaults: { profile: 'hisui', routes: { csp: 'csp', js: 'js', css: 'css', cls: 'cls' }, cls_layout: 'package' },
        } };
      case 'panel_bos_status': return { structuredContent: { configured: false } };
      case 'panel_remote_status': return { structuredContent: { configured: false } };
      case 'panel_fs_list': {
        fsListArgs.push(args);
        if (args.relative_path === 'one') {
          return { structuredContent: { entries: [{ name: 'note.txt', relative_path: 'one/note.txt', kind: 'file', previewable: true }], next_offset: null, total: 1, exists: true } };
        }
        return { structuredContent: { entries: [
          { name: 'one', relative_path: 'one', kind: 'dir' },
          { name: 'two', relative_path: 'two', kind: 'dir' },
        ], next_offset: null, total: 2, exists: true } };
      }
      case 'panel_preview':
        return { structuredContent: { preview_id: '11111111-1111-4111-8111-111111111111', expires_at: '2099', plan: { summary: { total: 1, ready: 1 }, items: [{ status: 'ready' }] } } };
      case 'panel_import':
        await importGate;
        return { structuredContent: { ok: true, status: 'completed', batch_id: 'B1', summary: { written: 1 }, items: [] } };
      case 'panel_save_settings':
        return { structuredContent: { settings: { recent_roots: ['D:/projA', 'D:/projB'], projects: {}, revision: 's2', project_revisions: {} }, root_exists: true } };
      default: return { structuredContent: {} };
    }
  });
  const settingsView = {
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
    getRuntimeInfo: async () => ({ backendReady: true, backendError: null }),
    writeClipboard: vi.fn(async () => true),
    getSettings: async () => settingsView,
    saveWorkspaceSettings: async () => settingsView,
    saveBosCredentials: async () => settingsView,
    clearBosCredentials: async () => settingsView,
  };
  return { callTool, fsListArgs, releaseImport: () => releaseImport({}) };
}

async function renderApp() {
  const backend = setupFsAndSlowImport();
  const controller = new WorkspaceController(backend.callTool);
  const utils = render(<App controller={controller} />);
  await waitFor(() => expect(screen.getByTestId('connection-label').textContent).toContain('已连接'));
  await waitFor(() => expect(controller.draft().root).toBe('D:/projA'));
  return { ...backend, controller, ...utils };
}

describe('UI busy disabling, tree expansion and tab visibility regressions', () => {
  it('disables rule, quick paste and paste box inputs in DOM during import busy and keeps them disabled after switching tabs mid-import', async () => {
    const { controller, releaseImport } = await renderApp();
    act(() => { controller.addText('const a = 1;', 'a.js'); });
    await act(async () => { await controller.previewImport({ switchToPlan: false }); });
    const importPromise = (async () => { await act(async () => { void controller.runImport({ switchToPlan: false }); await new Promise(r => setTimeout(r, 30)); }); })();
    await importPromise;
    expect(controller.getSnapshot().busy).toBe(true);

    act(() => controller.activateTab('rules'));
    expect((screen.getByLabelText('项目目录') as HTMLInputElement).disabled).toBe(true);

    act(() => controller.activateTab('sources'));
    expect((screen.getByDisplayValue('a.js') as HTMLInputElement).disabled).toBe(true);

    act(() => controller.activateTab('paste'));
    expect((screen.getByLabelText('粘贴代码或图片') as HTMLTextAreaElement).disabled).toBe(true);
    expect((screen.getByLabelText('粘贴文件名') as HTMLInputElement).disabled).toBe(true);

    act(() => releaseImport());
    await waitFor(() => expect(controller.getSnapshot().busy).toBe(false));
  });

  it('isolates directory tree expansion per project and preserves expansion on manual refresh in DOM', async () => {
    const { controller, fsListArgs } = await renderApp();
    // Project A tree loads and renders "one" dir
    await screen.findByTitle('one');
    fireEvent.click(screen.getByTitle('one'));
    await screen.findByRole('button', { name: 'note.txt' });
    expect(controller.draft().treeExpanded).toContain('one');

    // Manual refresh on same root preserves expanded dir and reloads its children
    fsListArgs.length = 0;
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await waitFor(() => expect(fsListArgs.some(a => a.relative_path === 'one')).toBe(true));
    await screen.findByRole('button', { name: 'note.txt' });

    // Switch to project B: B has its own expansion state (not A's 'one')
    act(() => controller.switchProject('D:/projB'));
    await waitFor(() => expect(controller.draft().root).toBe('D:/projB'));
    expect(controller.draft().treeExpanded).toEqual([]);
    act(() => controller.setTreeExpanded('two', true));
    expect(controller.draft().treeExpanded).toEqual(['two']);

    // Back to project A restores A's expanded set ('one', not 'two')
    act(() => controller.switchProject('D:/projA'));
    await screen.findByRole('button', { name: 'note.txt' });
    expect(controller.draft().treeExpanded).toContain('one');
    expect(controller.draft().treeExpanded).not.toContain('two');
  });

  it('scrolls active back tab into view when opened from + menu', async () => {
    const scrollSpy = vi.fn();
    (HTMLElement.prototype as any).scrollIntoView = scrollSpy;
    const { container } = await renderApp();
    fireEvent.click(screen.getByTitle('打开更多页签'));
    fireEvent.click(screen.getByRole('menuitem', { name: /AI 提示词/ }));
    await waitFor(() => expect(container.querySelector('.ws-content')?.getAttribute('data-active-tab')).toBe('prompts'));
    expect(scrollSpy).toHaveBeenCalled();
    const lastCallTarget = container.querySelector('.ws-tab.active');
    expect(lastCallTarget?.textContent).toContain('AI 提示词');
  });
});

describe('ResizeObserver keeps active tab visible on container shrink', () => {
  it('triggers active tab scrollIntoView when tab strip width changes', async () => {
    const callbacks: Array<() => void> = [];
    class FakeResizeObserver {
      cb: () => void;
      constructor(cb: () => void) { this.cb = cb; callbacks.push(() => cb()); }
      observe() {}
      disconnect() {}
      unobserve() {}
    }
    (globalThis as any).ResizeObserver = FakeResizeObserver;
    const scrollSpy = vi.fn();
    (HTMLElement.prototype as any).scrollIntoView = scrollSpy;
    const { controller } = await renderApp();
    scrollSpy.mockClear();
    act(() => controller.activateTab('code-preview'));
    scrollSpy.mockClear();
    for (const cb of callbacks) cb();
    expect(scrollSpy).toHaveBeenCalled();
  });
});
