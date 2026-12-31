// Shared by the preview and the Worker. Only the original local key is used
// for staging. The resolved key is the exact name sent to the paired device.
const reserved = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³])(?:\.|$)/i
function valid(path: string) {
  return path.length <= 360 && !path.includes('..') && path.split('/').every(part =>
    part.length <= 240 && !part.startsWith('.') && !part.endsWith('.') && !reserved.test(part) &&
    !/^(?:node_modules|credentials?|secrets?)$/i.test(part) && /^[\p{L}\p{N}_.$@+-]+$/u.test(part))
}

export function pullPath(file: string, prefix: string): string {
  if (typeof file !== 'string' || !valid(file) || !/\.(?:csp|js|css|cls)$/i.test(file))
    throw Error('请输入准确的 CSP、JS、CSS 相对路径或完整 CLS 类名，不支持通配符。')
  if (/\.cls$/i.test(file)) {
    if (file.includes('/')) throw Error('类文件请使用完整类名，例如 web.Visit.cls。')
    return file
  }
  const root = prefix.trim().replace(/\/$/, '')
  if (prefix.trim() && (!root || !valid(root))) throw Error('Web 前缀请填写相对目录，用 / 分隔。')
  let relative = file.replace(/^frontend\//i, '')
  if (!relative.includes('/')) {
    // Use the same conventional folders as the local importer's webTarget.
    const dir = /\.csp$/i.test(file) ? 'csp' :
      'scripts/dhcnewpro/dhcemc' + (/\.css$/i.test(file) ? '/css' : '')
    if (!root || /(?:^|\/)web$/i.test(root)) relative = dir + '/' + relative
  }
  const path = !root || relative.toLowerCase().startsWith(root.toLowerCase() + '/')
    ? relative : root + '/' + relative
  if (!valid(path) || !path.includes('/')) throw Error('请核对 Web 文件的完整相对路径，最长 360 个字符。')
  return path
}
