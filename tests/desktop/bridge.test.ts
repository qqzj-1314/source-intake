import { describe, expect, it, vi } from 'vitest';
import { PanelBridgeClient } from '../../src/renderer/src/bridge';

function messageEvent(data: unknown, source: Window | null): MessageEvent {
  return { data, source } as unknown as MessageEvent;
}

describe('PanelBridgeClient message bus isolation', () => {
  it('ignores legacy panel-bridge traffic and replies without the siBridge marker', async () => {
    const fakeWindow = { postMessage: vi.fn() } as unknown as Window;
    const onSnapshot = vi.fn();
    const client = new PanelBridgeClient(() => fakeWindow, onSnapshot, vi.fn());

    expect(client.handleWindowMessage(messageEvent({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {} }, fakeWindow))).toBe(false);
    expect(client.handleWindowMessage(messageEvent({ jsonrpc: '2.0', id: 'x', error: { code: -32601, message: 'Method not supported' } }, fakeWindow))).toBe(false);

    const requestPromise = client.request<{ ok: boolean }>('snapshot');
    const posted = (fakeWindow.postMessage as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as Record<string, unknown>;
    expect(posted.siBridge).toBe(true);
    expect(posted.method).toBeUndefined();

    // A colliding reply without siBridge marker (as emitted by legacy panel-bridge.js) must NOT settle our request.
    client.handleWindowMessage(messageEvent({ jsonrpc: '2.0', id: posted.id, error: { code: -32601, message: 'Method not supported' } }, fakeWindow));
    client.handleWindowMessage(messageEvent({ jsonrpc: '2.0', siBridge: true, id: posted.id, result: { ok: true } }, fakeWindow));

    await expect(requestPromise).resolves.toEqual({ ok: true });
    client.dispose();
  });

  it('handles bridge snapshot pushes and requests snapshots on ready', async () => {
    const fakeWindow = { postMessage: vi.fn() } as unknown as Window;
    const onSnapshot = vi.fn();
    const onReady = vi.fn();
    const client = new PanelBridgeClient(() => fakeWindow, onSnapshot, onReady);

    client.handleWindowMessage(messageEvent({ jsonrpc: '2.0', siBridge: true, type: 'changed', snapshot: { root: 'D:/demo' } }, fakeWindow));
    expect(onSnapshot).toHaveBeenCalledWith({ root: 'D:/demo' });

    client.handleWindowMessage(messageEvent({ jsonrpc: '2.0', siBridge: true, type: 'ready' }, fakeWindow));
    expect(onReady).toHaveBeenCalledWith(true);
    expect((fakeWindow.postMessage as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toMatchObject({ action: 'snapshot' });
    client.dispose();
  });
});
