/** The document is a launcher. Never parse its contents or run document-provided actions. */
interface Frame {
  plugin: { request(name: string, data?: unknown, options?: { timeoutMs: number }): Promise<unknown> };
  document?: { get(): Promise<unknown> };
}
const host = (globalThis as unknown as { orca?: Frame }).orca;
if (host?.document) void host.document.get().catch(() => undefined);

export async function request<T = unknown>(name: string, data?: unknown): Promise<T> {
  if (!host) throw new Error('请从 Orca 的「我的需求」打开此页。');
  try {
    return await host.plugin.request(name, data, { timeoutMs: 120_000 }) as T;
  } catch (err) {
    // A Worker error can come from another realm and fail instanceof Error.
    const message = err && typeof err === 'object' && 'message' in err && typeof err.message === 'string'
      ? err.message : '';
    if (/timeout|timed out/i.test(message)) throw new Error('操作未及时返回，请先核对当前状态。');
    throw new Error(message || '本地插件未能响应。请在插件设置中检查「我的需求」。');
  }
}
