export type BridgeSend = <T = unknown>(action: string, args?: Record<string, unknown>) => Promise<T>;

export function statusTone(status: string): 'ok' | 'warn' | 'error' | 'muted' {
  if (['ready', 'written', 'completed'].includes(status)) return 'ok';
  if (['exists', 'same', 'skipped-same', 'skipped-existing'].includes(status)) return 'muted';
  if (['pending', 'conflict'].includes(status)) return 'warn';
  if (['invalid', 'failed', 'rollback-failed'].includes(status)) return 'error';
  return 'muted';
}
