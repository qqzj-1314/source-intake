// Adapted from desktop src/main/intake/knowledge/graph.ts. Input is an already
// authorized snapshot. The parser never follows filesystem or network links.
import { posix } from 'node:path';
import type { Edge, LocatorSource } from './locator-types.ts';

type Ref = Pick<Edge, 'line' | 'reference' | 'issue'>;
export type Label = { text: string; line: number };
export type Node = {
  file: string; name: string; size: number; digest: string; title: string; line: number;
  labels: Label[]; refs: Ref[]; issues: string[];
};

// Same excluded path segments as locator-source.sourceName (including its
// blanket rejection of dot-prefixed segments), without importing the OS picker.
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

export const fold = (s: string) => s.normalize('NFKC').toLowerCase();
export const key = (s: string) => fold(s).replace(/[\s，。；、：:【】“”「」《》()（）\-_/]/gu, '');
const compact = (s: string) => s.replace(/<[^>]{0,120}>/g, ' ').replace(/\s+/g, ' ').trim();
const titleTags = /<(title|h[12]|caption|legend)\b[^>]{0,300}>([^<]{2,100})<\/\1\s*>|(?:document\.title|(?:data-)?(?:title|menu(?:name)?|caption))\s*[:=]\s*["']([^"']{2,100})["']/gi;
const codeSymbol = /(?:^\s*(?:ClassMethod|Method|Query|Class)\s+|\bfunction\s+)([%\w.]{2,96})/gi;
const quotedFile = /["'\x60]([^"'\x60<>\r\n]{1,360}?\.(?:csp|js|css|cls|raq|mac|inc|html?|csr))(?:[?#][^"'\x60]{0,240})?["'\x60]/gi;
const classCall = /##class\s*\(\s*([%\w.]+)\s*\)|\b(?:tkMakeServerCall|tkMakeServerCallAsync|serverCall|callClassMethod)\s*\(\s*['"]([%\w.]+)['"]\s*(?=[,)])/gi;
const server = /(?:\b(?:tkMakeServerCall|tkMakeServerCallAsync|serverCall|callClassMethod)|##class)\s*\(\s*([^\s])/gi;

// Keep string literals for src/href extraction, but remember their boundaries
// so a call written inside a help string cannot become a live source request.
export function scanner(file: string) {
  let block = '';
  let template = false;
  return (line: string) => {
    const chars = line.split('');
    const literal = new Uint8Array(chars.length);
    let quote = template ? '\x60' : '';
    for (let i = 0; i < chars.length; i++) {
      const c = chars[i];
      if (block) {
        chars[i] = ' ';
        if (line.startsWith(block, i)) {
          chars.fill(' ', i, i + block.length);
          i += block.length - 1;
          block = '';
        }
      } else if (quote) {
        literal[i] = 1;
        if (c === '\\') literal[++i] = 1;
        else if (c === quote) quote = '';
      } else if (c === '"' || c === "'" || c === '\x60') quote = c;
      else if (line.startsWith('/*', i) || line.startsWith('<!--', i)) {
        block = c === '/' ? '*/' : '-->';
        chars[i] = ' ';
      } else if (line.startsWith('//', i) || (c === ';' && /\.cls$/i.test(file))) {
        chars.length = i;
        break;
      }
    }
    template = quote === '\x60';
    return { code: chars.join(''), literal };
  };
}

function staticFileContext(before: string) {
  return /(?:\bwindow\.open|\bimport|\brequire|\burl|\bloadScript)\s*\(\s*$/i.test(before) ||
    /(?:\b(?:import|from)|@import)\s*$/i.test(before) ||
    /(?:<(?:script|link|a|frame|iframe|form)\b[^>]*\b(?:src|href|action)|\.(?:src|href|location))\s*=\s*$/i.test(before);
}

export function parseSource({file, text, sha256: digest, bytes: size, truncated, unknownEncoding}: LocatorSource,
    directoryHints = false): Node {
  const name = posix.basename(file);
  const refs: Ref[] = [], labels: Label[] = [], issues = new Set<string>(), seen = new Set<string>();
  const add = (line: number, raw: string, issue?: string) => {
    const reference = raw.trim();
    if (reference.length > 360) { issues.add('引用长度超过可核对范围'); return; }
    const identity = [line, reference, issue].join('#');
    if (!reference || seen.has(identity)) return;
    if (refs.length >= 80) { issues.add('引用超过 80 条，请人工补齐'); return; }
    seen.add(identity);
    refs.push({ line, reference, issue });
  };
  const label = (line: number, value: string) => {
    const s = compact(value);
    if (labels.length < 36 && s.length >= 2 && !/[<$#{}]|(?:token|password|secret|密钥|口令)/i.test(s) &&
        !labels.some(l => l.text === s)) labels.push({ text: s, line });
  };
  if (truncated) issues.add('授权源码已截断，静态解析不完整');
  if (unknownEncoding) issues.add('编码无法确认，未解析该文件');
  const lines = unknownEncoding ? [] : text.split(/\r\n?|\n/, 40_001);
  if (lines.length > 40_000) { lines.length = 40_000; issues.add('源码超过 40,000 行，静态解析已截断'); }
  let title = '', location = 1, className = '';
  const scan = scanner(file);
  for (let i = 0; i < lines.length; i++) {
    const line = i + 1, raw = lines[i];
    if (raw.length > 12000) issues.add('含超长行，静态解析不完整');
    const {code: s, literal} = scan(raw.slice(0, 12000).trim());
    if (!s.trim()) continue;
    for (const m of s.matchAll(titleTags)) {
      if (literal[m.index!]) continue;
      const before = labels.length;
      label(line, m[2] || m[3]);
      if (!title && labels.length > before) { title = labels[before].text; location = line; }
    }
    for (const m of s.matchAll(codeSymbol)) if (!literal[m.index!]) label(line, m[1]);
    if (/\.cls$/i.test(name)) className ||= /^Class\s+([%\w.]+)/i.exec(s)?.[1] || '';
    const count = refs.length;
    // Additional repository clues may be suggested for review, never followed by
    // the automatic sample resolver. Only literal class names are useful.
    if (directoryHints) {
      for (const m of s.matchAll(/\brunClassMethod(?:Async)?\s*\(\s*["']([a-z_][\w.]+)["']\s*,|(?:["']?ClassName["']?\s*:\s*["'])([a-z_][\w.]+)["']\s*[,}]|["'](?:[\w./-]*\.csp)?[?&]ClassName=([a-z_][\w.]+)&MethodName=[\w]+/gi)) {
        if (!literal[m.index!]) add(line, (m[1] || m[2] || m[3]) + '.cls');
      }
      for (const m of s.matchAll(/<csp:include\s+page\s*=\s*["']([\w./-]+\.csp)["']/gi)) {
        if (!literal[m.index!]) add(line,m[1]);
      }
    }
    for (const m of s.matchAll(quotedFile)) {
      const ref = m[1];
      const dynamic = /[{}*]|\$\{|#\(/.test(ref) || /\+\s*$/.test(s.slice(0, m.index)) ||
        /^\s*\+/.test(s.slice(m.index! + m[0].length));
      const resource = /\.(?:raq|mac|inc|csr|html?)$/i.test(ref);
      const isStatic = !literal[m.index!] && staticFileContext(s.slice(0, m.index));
      add(line, ref, dynamic ? '动态路径' : resource ? '报表或资源不在自动取码范围'
        : isStatic ? undefined : '字符串仅提及文件，需人工核实是否为真实依赖');
    }
    for (const m of s.matchAll(classCall)) {
      if (literal[m.index!]) add(line, '调用文字 L' + line, '字符串中的示例调用，需核对');
      else add(line, (m[1] || m[2]) + '.cls');
    }
    for (const m of s.matchAll(server)) {
      if (literal[m.index!]) continue;
      const isStatic = /^##class/i.test(m[0]) ? /^##class\s*\(\s*[%\w.]+\s*\)/i : /^[\w]+\s*\(\s*['"][%\w.]+['"]\s*[,)]/i;
      if (!isStatic.test(s.slice(m.index))) add(line, '动态后台调用 L' + line, '需人工确认后台类');
    }
    if (/\${3}[A-Za-z_]|#(?:include|import)\b|\b(?:do|goto)\s+\w*\^[\w%]+/i.test(s))
      add(line, '宏或例程 L' + line, '宏、INC 或 MAC 例程需人工核对');
    if (/#server\s*\(/i.test(s))
      add(line, '服务端调用 L' + line, 'CSP 服务端调用需人工核对');
    if (/\bwindow\.open\s*\(\s*[^'"\s]|(?:\b(?:src|href)\s*=|\bwindow\.open\s*\()\s*['"][^'"]*['"]\s*\+/i.test(s))
      add(line, '动态页面 L' + line, '需人工确认跳转路径');
    for (const m of s.matchAll(/\burl\s*\(\s*([^\s'")]{1,360}\.(?:css|js|csp|raq|mac|inc))\s*\)/gi))
      add(line, m[1], literal[m.index!] ? '字符串中的资源地址，需核对' : undefined);
    for (const m of s.matchAll(/(?:^|[=&/\\\s])([\p{L}\p{N}_.-]{1,240}\.(?:raq|mac|inc|csr|html?))(?=[&#"'\s)]|$)/giu))
      add(line, m[1], '报表或资源不在自动取码范围');
    if (/<(?:script|link)\b[^>]*\b(?:src|href)\s*=\s*(?:[^'"\s]|['"][^"']*(?:\$\{|#\(|<%|\{\{))/i.test(s) ||
        /\b(?:import|require)\s*\(\s*[^'"\s]/.test(s))
      add(line, '动态资源 L' + line, '需人工确认资源路径');
    if (refs.length === count && /\.(?:js|css|csp|cls)\b/i.test(s))
      add(line, '文件文字 L' + line, '文件名仅在正文中出现，需确认是否引用');
  }
  if (className && fold(name) !== fold(className + '.cls')) issues.add('类声明与文件名不符，请核对 ' + className);
  if (/\.cls$/i.test(name) && !className) issues.add('未解析到类声明');
  return { file, name, size, digest, title: title || className || name, line: location, labels, refs, issues: [...issues] };
}

// A short fragment, a name combined across sentences or a field explicitly
// excluded by the requester can be a useful lead, never an automatic ticket.
export function excluded(text: string, phrase: string) {
  for (let i=text.indexOf(phrase);i!==-1;i=text.indexOf(phrase,i+phrase.length)) {
    const left=text.slice(Math.max(0,i-16),i), right=text.slice(i+phrase.length,i+phrase.length+14);
    if (/(?:排除|忽略|不涉及|不包含|不是|无关|只参考|仅参考|参照|(?:无需|不要|不必|禁止|不用|不需要|请勿|不|不能)(?:再|去|对)?(?:改|改动|变更|调整|动|修改|处理|取|拉取|下载)?)(?:文件|界面|页面|模块|菜单)?$/.test(left) ||
        /^(?:页面|界面|模块|文件)?(?:仅供参考|保持不变|不需要修改|不改动|不修改|不涉及|无需调整|无需修改|不要改|请勿修改|不在范围)/.test(right)) return true;
  }
  return false;
}

export function rank(node: Node, query: string, plain: string, phrases: string[]) {
  const precise = (term:string) => {
    if (term === query && phrases.length === 1) return true;
    if (term.length < 4 || !phrases.some(s=>s.includes(term)) || excluded(query,term)) return false;
    if (!/^[a-z0-9]+$/i.test(term)) return true;
    // A code such as HISUI inside a longer identifier is not the menu itself.
    for (let i=plain.indexOf(term); i!==-1; i=plain.indexOf(term, i+term.length)) {
      if (!/[a-z0-9_]/i.test(plain[i-1] || '') && !/[a-z0-9_]/i.test(plain[i+term.length] || '')) return true;
    }
    return false;
  };
  const filename = fold(node.name);
  // A suffix in "otherConsult.js" or a prefix in "Consult.js.bak" is not
  // permission to stage Consult.js, nor is a name under a different path.
  for (let i = plain.indexOf(filename); i >= 0; i = plain.indexOf(filename, i + 1)) {
    const before = plain.slice(0, i), after = plain.slice(i + filename.length);
    if (/[a-z0-9_.%$-]$/i.test(before) || /^[a-z0-9_.%$-]/i.test(after)) continue;
    const prefix = before.replaceAll('\\', '/').match(/[\p{L}0-9_./%$-]+\/$/iu)?.[0];
    if (prefix && (prefix + filename).replace(/^\//, '') !== fold(node.file)) continue;
    const exact = !excluded(query, key(filename));
    return { score: exact ? 105 : 65, exact, reason: '文件名 ' + node.name, line: node.line };
  }
  let best = { score: 0, exact: false, reason: '', line: node.line };
  for (const label of node.labels) {
    const token = key(label.text);
    if (token.length < 2) continue;
    const inText = query.includes(token), full = token === query;
    const exact = inText && node.title === label.text && precise(token);
    let score = exact ? (full ? 100 : 95) : inText || token.includes(query) ? 65 : 0;
    if (!score && /[\u3400-\u9fff]/.test(token)) {
      const grams = new Set(Array.from(token.slice(1), (_, i) => token.slice(i, i + 2)));
      const hits = Array.from(grams).filter(g => query.includes(g)).length;
      if (hits >= 2) score = Math.round(hits * 54 / grams.size);
    }
    if (score > best.score) best = { score, exact, reason: (exact ? '页面标题' : '相近标签或方法') + '「' + label.text + '」', line: label.line };
  }
  if (best.score === 0 && fold(node.file).includes(plain)) best = { score: 45, exact: false, reason: '路径包含检索词', line: 1 };
  return best;
}
