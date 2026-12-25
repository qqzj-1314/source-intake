// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import App from '../../src/renderer/src/App';
import { WorkspaceController } from '../../src/shared/workspace/controller.ts';
import { defaultTabPreferences, normalizeTabPreferences } from '../../src/shared/workspace/tab-preferences.ts';
import type { DesktopSettingsView, WorkspaceTabPreferences } from '../../src/shared/ipc';

afterEach(() => cleanup());

function baseView(): DesktopSettingsView {
  return {
    revision: 'r0',
    workspace: defaultTabPreferences(),
    bos: {
      source: 'none',
      configured: false,
      uiSaved: { gatewayKey: { hasValue: false }, bosToken: { hasValue: false } },
      environment: { gatewayKey: { hasValue: false }, bosToken: { hasValue: false } },
      encryptionAvailable: true,
      sessionOnly: false,
    },
  };
}

function setupMockBridge(initialView: DesktopSettingsView = baseView(), envFallback = false) {
  let view = initialView;
  let seq = 0;
  let savedGateway = '';
  let savedToken = '';
  let bosConfigured = view.bos.configured;
  const callTool = vi.fn(async (name: string) => {
    if (name === 'panel_state') {
      return {
        structuredContent: {
          settings: { recent_roots: [], projects: {}, revision: 's0', warnings: [] },
          prompt_preferences: { remember: true, selected: 'general', templates: [], revision: 'p0' },
          defaults: { profile: 'hisui', routes: { csp: '', js: '', css: '', cls: '' }, cls_layout: 'package' },
        },
      };
    }
    if (name === 'panel_bos_status') return { structuredContent: { configured: bosConfigured, connected: false } };
    return { structuredContent: {} };
  });

  const getSettings = vi.fn(async () => view);
  const saveWorkspaceSettings = vi.fn(async ({ workspace, expectedRevision }: { workspace: WorkspaceTabPreferences; expectedRevision: string }) => {
    if (expectedRevision !== view.revision) throw new Error('设置已发生更新，请重新读取后再保存。');
    seq += 1;
    view = { ...view, revision: `r${seq}`, workspace: normalizeTabPreferences(workspace) };
    return view;
  });
  const saveBosCredentials = vi.fn(async (input: { gatewayKey?: string; bosToken?: string; expectedRevision: string }) => {
    if (input.expectedRevision !== view.revision) throw new Error('设置已发生更新，请重新读取后再保存。');
    if (input.gatewayKey) savedGateway = input.gatewayKey;
    if (input.bosToken) savedToken = input.bosToken;
    seq += 1;
    bosConfigured = Boolean(savedGateway && savedToken);
    view = {
      ...view,
      revision: `r${seq}`,
      bos: {
        ...view.bos,
        source: 'ui',
        configured: bosConfigured,
        uiSaved: {
          gatewayKey: { hasValue: true, last4: savedGateway.slice(-4) },
          bosToken: { hasValue: true, last4: savedToken.slice(-4) },
        },
      },
    };
    return view;
  });
  const clearBosCredentials = vi.fn(async ({ expectedRevision }: { expectedRevision: string }) => {
    if (expectedRevision !== view.revision) throw new Error('设置已发生更新，请重新读取后再保存。');
    savedGateway = '';
    savedToken = '';
    bosConfigured = envFallback;
    seq += 1;
    view = {
      ...view,
      revision: `r${seq}`,
      bos: {
        ...view.bos,
        source: envFallback ? 'env' : 'none',
        configured: envFallback,
        uiSaved: { gatewayKey: { hasValue: false }, bosToken: { hasValue: false } },
      },
    };
    return view;
  });

  (window as any).sourceIntakeDesktop = {
    callTool,
    getRuntimeInfo: async () => ({ backendReady: true, backendError: null }),
    writeClipboard: async () => true,
    getSettings,
    saveWorkspaceSettings,
    saveBosCredentials,
    clearBosCredentials,
  };
  return { callTool, getSettings, saveWorkspaceSettings, saveBosCredentials, clearBosCredentials };
}

async function renderReadyApp() {
  const controller = new WorkspaceController(window.sourceIntakeDesktop.callTool);
  const utils = render(<App controller={controller} />);
  await waitFor(() => expect(screen.getByTestId('connection-label').textContent).toContain('已连接'));
  return { controller, ...utils };
}

describe('SettingsModal integration', () => {
  it('opens from topbar and BOS empty notice, masks secrets, saves/clears BOS credentials and refreshes BOS status', async () => {
    setupMockBridge();
    const { controller } = await renderReadyApp();

    fireEvent.click(controllerActivateTabButton(controller, 'bos'));
    await waitFor(() => expect(screen.getByTestId('bos-credentials-notice')).toBeTruthy());
    fireEvent.click(screen.getByTestId('bos-open-settings'));

    const dialog = await screen.findByRole('dialog', { name: '设置' });
    const gatewayInput = within(dialog).getByLabelText('IMEDWAY_GATEWAY_KEY') as HTMLInputElement;
    const tokenInput = within(dialog).getByLabelText('IMEDWAY_BOS_TOKEN') as HTMLInputElement;
    expect(gatewayInput.type).toBe('password');
    expect(tokenInput.type).toBe('password');

    fireEvent.click(within(dialog).getByLabelText('显示 Gateway Key'));
    expect(gatewayInput.type).toBe('text');

    const secretGateway = 'gateway-plaintext-abcdef';
    const secretToken = 'token-plaintext-987654';
    fireEvent.change(gatewayInput, { target: { value: secretGateway } });
    fireEvent.change(tokenInput, { target: { value: secretToken } });
    fireEvent.click(within(dialog).getByTestId('save-bos-credentials'));

    await waitFor(() => expect(screen.getByTestId('bos-save-notice').textContent).toContain('已加密保存'));
    expect(gatewayInput.value).toBe('');
    expect(tokenInput.value).toBe('');
    expect(document.body.textContent).not.toContain(secretGateway);
    expect(document.body.textContent).not.toContain(secretToken);
    expect(within(dialog).getByTestId('bos-source-badge').textContent).toBe('当前生效：界面设置');
    expect(within(dialog).getByTestId('bos-saved-badges').textContent).toContain('末四位 cdef');
    await waitFor(() => expect(controller.getSnapshot().bosConfigured).toBe(true));

    fireEvent.click(within(dialog).getByTestId('clear-bos-credentials'));
    await waitFor(() => expect(screen.getByTestId('bos-source-badge').textContent).toBe('当前状态：未配置'));
    await waitFor(() => expect(controller.getSnapshot().bosConfigured).toBe(false));

    fireEvent.click(within(dialog).getByText('关闭'));
    expect(screen.queryByRole('dialog', { name: '设置' })).toBeNull();
  });

  it('shows encryption fallback and decrypt warnings, and handles revision conflicts without losing inputs', async () => {
    const initial = baseView();
    initial.bos.encryptionAvailable = false;
    initial.bos.warning = '部分已保存的 BOS 凭据无法解密，请重新输入并保存。';
    const bridge = setupMockBridge(initial, true);
    await renderReadyApp();

    fireEvent.click(screen.getByTestId('open-settings-button'));
    const dialog = await screen.findByRole('dialog', { name: '设置' });
    expect(within(dialog).getByTestId('bos-settings-warning').textContent).toContain('无法解密');
    expect(within(dialog).getByText(/不会明文写入磁盘/)).toBeTruthy();

    bridge.saveBosCredentials.mockRejectedValueOnce(new Error('设置已发生更新，请重新读取后再保存。'));
    const callsBefore = bridge.getSettings.mock.calls.length;
    fireEvent.change(within(dialog).getByLabelText('IMEDWAY_GATEWAY_KEY'), { target: { value: 'keep-me-gateway' } });
    fireEvent.change(within(dialog).getByLabelText('IMEDWAY_BOS_TOKEN'), { target: { value: 'keep-me-token' } });
    fireEvent.click(within(dialog).getByTestId('save-bos-credentials'));

    await waitFor(() => expect(within(dialog).getByRole('alert').textContent).toContain('已读取最新版本'));
    expect((within(dialog).getByLabelText('IMEDWAY_GATEWAY_KEY') as HTMLInputElement).value).toBe('keep-me-gateway');
    expect(bridge.getSettings.mock.calls.length).toBe(callsBefore + 1);
  });

  it('edits default open/active tabs and order, applies immediately on save, and restores from saved defaults', async () => {
    setupMockBridge();
    const { controller, container } = await renderReadyApp();

    fireEvent.click(screen.getByTestId('open-settings-button'));
    const dialog = await screen.findByRole('dialog', { name: '设置' });
    await within(dialog).findByLabelText('默认激活页签');

    const group = within(dialog).getByRole('group', { name: '默认打开的页签' });
    fireEvent.click(within(group).getByLabelText('来源清单'));
    fireEvent.click(within(group).getByLabelText('关联需求'));
    fireEvent.click(within(group).getByLabelText('拉取代码'));
    fireEvent.click(within(group).getByLabelText('粘贴代码'));
    fireEvent.click(within(group).getByLabelText('代码预览'));

    fireEvent.change(within(dialog).getByLabelText('默认激活页签'), { target: { value: 'bos' } });
    const sourcesUp = within(dialog).getByLabelText('上移来源清单');
    for (let i = 0; i < 5; i += 1) fireEvent.click(sourcesUp);
    fireEvent.click(within(dialog).getByTestId('save-workspace-preferences'));

    await waitFor(() => expect(screen.getByTestId('ws-save-notice')).toBeTruthy());
    expect(controller.getSnapshot().tabs.active).toBe('bos');
    expect(controller.getSnapshot().tabs.open[0]).toBe('sources');
    expect(controller.getSnapshot().tabs.open).not.toContain('remote');
    expect(container.querySelector('.ws-content')?.getAttribute('data-active-tab')).toBe('bos');

    const lastChecked = within(group).getAllByRole('checkbox').filter(el => (el as HTMLInputElement).checked);
    expect(lastChecked).toHaveLength(2);

    fireEvent.click(within(dialog).getByText('关闭'));
    fireEvent.click(screen.getByTitle('打开更多页签'));
    const menuItems = screen.getAllByRole('menuitem');
    const orderLabels = menuItems.slice(0, 11).map(el => (el.textContent || '').replace('（已打开）', ''));
    expect(orderLabels[0]).toBe('来源清单');

    controller.activateTab('history');
    controller.restoreDefaultTabs();
    expect(controller.getSnapshot().tabs).toEqual({ open: ['sources', 'bos'], active: 'bos' });
  });

  it('prevents unchecking the last default tab and applies saved defaults on startup', async () => {
    const initial = baseView();
    initial.workspace = { defaultActiveTab: 'bos', defaultOpenTabs: ['bos'], tabOrder: initial.workspace.tabOrder };
    setupMockBridge(initial);
    const { controller } = await renderReadyApp();

    await waitFor(() => expect(controller.getSnapshot().tabs).toEqual({ open: ['bos'], active: 'bos' }));
    fireEvent.click(screen.getByTestId('open-settings-button'));
    const dialog = await screen.findByRole('dialog', { name: '设置' });
    const group = within(dialog).getByRole('group', { name: '默认打开的页签' });
    expect((within(group).getByLabelText('BOS 查询') as HTMLInputElement).disabled).toBe(true);
  });
});

function controllerActivateTabButton(controller: WorkspaceController, id: string): HTMLElement {
  const el = document.querySelector(`[data-tab-id="${id}"]`);
  if (!el) {
    controller.activateTab(id);
    return document.querySelector(`[data-tab-id="${id}"]`) as HTMLElement;
  }
  return el as HTMLElement;
}
