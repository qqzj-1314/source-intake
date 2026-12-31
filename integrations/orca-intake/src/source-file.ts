// Shared by the indexer and the panel. The Worker still checks each name
// independently with sourceName before saving a case's pending files.
const blocked = /^(?:\.git|\.source-intake|\.harness|\.ssh|\.aws|node_modules|credentials?|secrets?)$/i;
export function safeSample(file: string): boolean {
  if (typeof file !== 'string' || file.length > 360 || file.includes('..') ||
      !/\.(?:csp|js|css|cls)$/i.test(file)) return false;
  return file.split('/').every(s => s.length > 0 && s.length <= 240 && !s.startsWith('.') && !s.endsWith('.') &&
    !blocked.test(s) && /^[\p{L}\p{N}_.$@+-]+$/u.test(s) &&
    !/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³])(?:\.|$)/i.test(s));
}

export function safeFile(file: string): boolean {
  return safeSample(file) && !(/\.cls$/i.test(file) && file.includes('/'));
}
