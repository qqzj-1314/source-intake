export function statusTone(status: string): 'ok' | 'warn' | 'error' | 'muted' {
  if (['ready', 'written', 'completed', 'replaced'].includes(status)) return 'ok';
  if (['exists', 'same', 'skipped-same', 'skipped-existing'].includes(status)) return 'warn';
  if (['pending', 'conflict'].includes(status)) return 'warn';
  if (['invalid', 'failed', 'rollback-failed'].includes(status)) return 'error';
  return 'muted';
}
