import { posix } from 'node:path';
import { excluded, fold, key, parseSource, rank, safeFile, safeSample, type Node } from './locator-graph.ts';
import type {
  Candidate, Edge, Hit, LocatedFile, LocateInput, LocateQuery, LocateResult, LocatorSource, Menu,
} from './locator-types.ts';

export { safeFile };

const same = (a: string, b: string) => fold(a) === fold(b);
const unsupported = /\.(?:raq|mac|inc|csr|html?)\b/i;
const dynamic = /\$\{|#\(|##|<%|\{\{|\bjavascript:|[()]/i;
const filename = (menu: Menu) => menu.file.split(/[?#]/, 1)[0];
const parameter = (s: string) => s.trim().replace(/^"([\s\S]*)"$/, '$1').replace(/^[?&]+/, '').replaceAll('\\|', '|').trim();

function parameters(menu: Menu) {
  const raw = menu.file.split('?')[1]?.split('#')[0] ?? '';
  const a = parameter(raw), b = parameter(menu.params);
  return a && b && a !== b ? a + '&' + b : a || b;
}

function index(nodes: Node[], keyOf: (n: Node) => string) {
  const map = new Map<string, Node[]>();
  for (const node of nodes) {
    const k = fold(keyOf(node));
    const group = map.get(k) ?? [];
    group.push(node);
    map.set(k, group);
  }
  return map;
}

function resolveReferences(nodes: Node[]) {
  const paths = index(nodes, n => n.file);
  const names = index(nodes, n => n.name);
  const resolve = (from: Node, ref: Node['refs'][number]): Edge => {
    const edge = { from: from.file, ...ref };
    if (ref.issue) return edge;
    const raw = ref.reference;
    if (unsupported.test(raw)) return { ...edge, issue: '报表或资源不在自动取码范围' };
    const relative = raw.replace(/^\.\//, '');
    if (!safeFile(relative)) return { ...edge, issue: '引用越界、动态或路径不受支持' };
    const target = /\.cls$/i.test(relative) ? relative : posix.join(posix.dirname(from.file), relative);
    if (!safeFile(target)) return { ...edge, issue: '引用不在授权源码范围' };
    const direct = paths.get(fold(target)) ?? [];
    if (direct.length > 1) return { ...edge, issue: '同一路径存在多个候选，请核对大小写和目录' };
    if (direct.length === 1) return { ...edge, to: direct[0].file };
    if (!relative.includes('/') && names.has(fold(relative))) {
      return { ...edge, issue: '仅有其他目录的同名文件，不能推断为本次依赖' };
    }
    return { ...edge, to: target, issue: '授权样本缺件，请确认精确路径后补取' };
  };
  return { paths, names, resolve };
}

function matches(menu: Menu, q: LocateQuery) {
  if (q.menuId) return menu.id === q.menuId;
  if (q.entry) return same(filename(menu), q.entry);
  const query = key(q.query);
  const phrases = q.query.split(/[，,。；;！!？?\r\n]+/).map(key).filter(Boolean);
  if (!query) return false;
  return [menu.name, menu.path, ...menu.aliases, filename(menu)].some(value => {
    const word = key(value);
    return word && !excluded(query, word) &&
      (word === query || (word.length >= 4 && phrases.some(p => p.includes(word))));
  });
}

function accessible(menu: Menu, input: LocateInput) {
  const { site, query } = input;
  return menu.enabled === true && menu.hospital === site.hospital && menu.campus === site.campus &&
    menu.version === site.version && (!menu.permission || menu.permission === query.permission);
}

type Choice = { entry: string; menu?: Menu; reason: string; line: number };
function select(input: LocateInput, nodes: Node[], result: LocateResult): Choice | undefined {
  const q = input.query;
  const reject = (why: string) => { result.issues.push(why); return undefined; };
  if (q.entry && !safeFile(q.entry)) return reject('入口必须为支持的精确相对文件名。');
  const matchesMenu = input.menus.filter(m => matches(m, q));
  // An unavailable/disabled menu must not silently fall through to title or filename matching.
  if (matchesMenu.length || q.menuId || q.params) {
    const scoped = matchesMenu.filter(menu => accessible(menu, input));
    if (!scoped.length) return reject('未找到当前医院、院区、版本和权限下可用的菜单，请核对入口。');
    const candidates = scoped.map((menu): Candidate => {
      const file = filename(menu);
      const eligible = safeFile(file) && (!q.entry || same(q.entry, file)) &&
        (!q.params || parameter(q.params) === parameters(menu));
      return { id: menu.id, name: menu.name, menu, file, line: 1, eligible,
        reason: '菜单 ' + menu.id + ' · ' + menu.path + ' · ' + (parameters(menu) || '未指定参数') };
    });
    result.candidates = candidates.slice(0, 30);
    const matched = candidates.filter(c => (!q.params || parameter(q.params) === parameters(c.menu!)) &&
      (!q.entry || same(q.entry, c.file)));
    if (matched.length > 1) return reject('匹配多个菜单，请按路径、权限组和完整参数选择业务入口。');
    const usable = candidates.filter(c => c.eligible);
    if (!usable.length) return reject('菜单文件或参数与所选入口不一致，请核对原始记录。');
    if (usable.length !== 1 || (q.menuId && scoped.length !== 1)) {
      return reject('匹配多个菜单，请按路径、权限组和完整参数选择业务入口。');
    }
    const selected = usable[0];
    return { entry: selected.file, menu: selected.menu, reason: selected.reason, line: 1 };
  }
  if (q.entry) {
    // An explicit origin is allowed on a cold start, but not as a fallback to a
    // same-named file in an unrelated directory of an existing index.
    const files = nodes.filter(n => same(n.file, q.entry));
    if (files.length > 1 || (!files.length && !q.entry.includes('/') && (nodes.some(n => same(n.name, q.entry)) ||
        input.menus.some(m => same(posix.basename(filename(m)), q.entry))))) {
      return reject('同名入口或目录不唯一，请指定完整的相对路径。');
    }
    const entry = files[0]?.file ?? q.entry;
    return { entry, reason: '本人指定的精确入口', line: 1 };
  }
  const plain = fold(q.query.trim()), query = key(q.query);
  if (!query) return reject('请输入业务名称或已知的精确入口。');
  const phrases = q.query.split(/[，,。；;！!？?\r\n]+/).map(key).filter(Boolean);
  const scored = nodes.map(node => ({ node, ...rank(node, query, plain, phrases) }))
    .filter(c => c.score > 0).sort((a, b) => b.score - a.score || a.node.file.localeCompare(b.node.file));
  result.candidates = scored.slice(0, 12).map(c => ({
    id: c.node.file, name: c.node.title, file: c.node.file, line: c.line, reason: c.reason, eligible: c.exact,
  }));
  const exact = scored.filter(c => c.exact);
  if (!exact.length) return reject(scored.length ? '只有相近结果，请人工确认入口。' : '无匹配入口，请提供授权样本或手工指定文件。');
  if (exact.length !== 1) return reject('多个同名或不同业务入口均匹配，请明确选择。');
  const match = exact[0];
  if (input.menus.some(m => same(filename(m), match.node.file))) {
    return reject('文件关联业务菜单，请先确认具体菜单及权限。');
  }
  return {entry: match.node.file, reason: match.reason, line: match.line};
}

export function locate(input: LocateInput): LocateResult {
  const result: LocateResult = {
    entry: '', candidates: [], files: [], links: [], issues: [], regression: [], complete: false, firstRound: false,
  };
  const q = input.query;
  const nodes = input.sources.filter(s => safeFile(s.file)).map(s=>parseSource(s));
  const choice = select(input, nodes, result);
  if (!choice) return result;
  const { paths, names, resolve } = resolveReferences(nodes);
  const found = paths.get(fold(choice.entry)) ?? [];
  if (found.length > 1 || (!found.length && !choice.entry.includes('/') && names.has(fold(choice.entry)))) {
    result.issues.push('存在同名入口，请核对原始路径。');
    return result;
  }
  const entry = found[0]?.file ?? choice.entry;
  // A directory-based local class may have a matching declaration. Never
  // silently translate its path into a server-side class name or borrow its hash.
  const nestedClasses = new Map<string, string>();
  for (const sample of input.sources) {
    if (!safeSample(sample.file) || !sample.file.includes('/') || !/\.cls$/i.test(sample.file) ||
        sample.unknownEncoding) continue;
    const name = /^\s*Class\s+([\w.]+)\b/im.exec(sample.text)?.[1];
    if (name) nestedClasses.set(fold(name + '.cls'), sample.file);
  }
  const menu = choice.menu;
  const issues = new Set<string>();
  const regression = new Set<string>();
  const seen = new Map<string, LocatedFile>();
  const exclude = new Set(q.excluded.filter(safeFile).map(fold));
  const text = key(q.query);
  let bytes = 0;
  result.entry = entry;
  if (menu) result.selected = menu.id;
  const todo: { node: Node; depth: number }[] = [];

  function include(file: string, role: LocatedFile['role'], line: number, reason: string, depth: number) {
    if (!safeFile(file)) {
      issues.add('存在不支持或越界的精确路径，未加入取码清单。');
      return;
    }
    const id = fold(file);
    const group = paths.get(id) ?? [];
    if (group.length > 1 || (!group.length && !file.includes('/') && names.has(id))) {
      issues.add('不能仅以同名文件确定路径 · ' + file);
      return;
    }
    const node = group[0];
    const labels = [posix.basename(file), node?.title, role === 'entry' && menu?.name];
    const userExcluded = labels.some(label => label && key(label) && excluded(text, key(label)));
    const omitted = exclude.has(id) || userExcluded;
    const required = role === 'entry' || role === 'dependency';
    if (omitted && required) issues.add('已排除入口或必要依赖，请复核范围 · ' + file);
    if (seen.has(id)) return;
    if (seen.size >= 40 || depth > 5) {
      issues.add('依赖范围超过 40 个文件或 5 层，请分批核实。');
      return;
    }
    const item: LocatedFile = {
      file: node?.file ?? file, role, line,
      purpose: omitted ? 'excluded' : role === 'consumer' ? 'reference' : 'fetch',
      reason: omitted ? '本人已排除 · ' + reason : reason, ...(node ? {sha256: node.digest} : {}),
    };
    result.files.push(item);
    seen.set(id, item);
    if (item.purpose !== 'fetch') return;
    if (!node) {
      if (found.length) issues.add('待核实的缺件 · ' + file);
      if (nestedClasses.has(id)) issues.add('本地子目录中的类仅供手工核查，不能替代院端类名 · ' + nestedClasses.get(id));
      return;
    }
    bytes += node.size;
    todo.push({node, depth});
  }
  function edge(e: Edge, depth: number) {
    if (result.links.length >= 160) { issues.add('引用超过 160 条，需人工核对。'); return; }
    result.links.push(e);
    if (e.issue) issues.add(e.from + ' 第 ' + e.line + ' 行 · ' + e.issue + ' · ' + e.reference);
    if (e.to) include(e.to, 'dependency', e.line, e.from + ' 第 ' + e.line + ' 行引用 ' + e.reference, depth);
  }
  include(entry, 'entry', choice.line, choice.reason, 0);
  if (menu) {
    const params = parameters(menu);
    const script = menu.script.trim();
    if (unsupported.test(params)) {
      edge({from: entry, line: 1, reference: params, issue: '菜单参数指向报表模板或其他不支持的资源'}, 1);
    } else if (dynamic.test(params)) {
      edge({from: entry, line: 1, reference: '菜单 ' + menu.id, issue: '菜单参数为动态表达式，请人工核对'}, 1);
    }
    if (script) {
      const path = script.split(/[?#]/, 1)[0];
      const staticScript = safeFile(path) && /\.js$/i.test(path) && !dynamic.test(script);
      edge({from: entry, line: 1, reference: '菜单 ' + menu.id + ' 脚本',
        ...(staticScript ? {to: path} : {issue: '菜单脚本含动态调用或不可解析路径'})}, 1);
    }
  }
  for (const file of q.extras) {
    if (!found.length && !seen.has(fold(file))) {
      issues.add('冷启动首轮只允许明确入口及菜单静态脚本。');
      continue;
    }
    include(file, 'additional', 1, '本人追加的精确文件', 0);
  }
  for (const {node, depth} of todo) {
    for (const issue of node.issues) issues.add(node.file + ' · ' + issue);
    for (const ref of node.refs) edge(resolve(node, ref), depth + 1);
  }
  if (bytes > 16 * 1024 * 1024) issues.add('取码文件超过单批 16 MiB，请缩小范围。');

  // One incoming hop only. Consumers are regression subjects, not authorization
  // to recursively fetch their sources or the rest of the project.
  const fetched = new Set(result.files.filter(f => f.purpose === 'fetch').map(f => fold(f.file)));
  for (const node of nodes) {
    if (fetched.has(fold(node.file))) continue;
    for (const ref of node.refs) {
      const e = resolve(node, ref);
      if (!e.to || e.issue || !fetched.has(fold(e.to))) continue;
      if (result.links.length >= 160) { issues.add('反向引用超过清单上限，请人工核对。'); break; }
      result.links.push(e);
      include(node.file, 'consumer', ref.line, '调用 ' + e.to + '，仅供回归参考', 0);
      regression.add(node.file + ' 第 ' + ref.line + ' 行使用 ' + e.to);
    }
  }
  for (const sibling of input.menus) {
    if (!accessible(sibling, input) || sibling.id === menu?.id) continue;
    if (!fetched.has(fold(filename(sibling)))) continue;
    regression.add('共享入口 ' + sibling.name + ' · ' + sibling.id + ' · ' + (parameters(sibling) || '未指定参数'));
  }
  for (const file of q.excluded) {
    if (!seen.has(fold(file))) include(file, 'additional', 1, '排除清单', 0);
  }
  result.regression = [...regression];
  result.issues = [...issues];
  result.firstRound = !found.length && !issues.size && fetched.has(fold(entry));
  result.complete = !!found.length && !issues.size && fetched.has(fold(entry)) &&
    result.files.filter(f => f.purpose === 'fetch').every(f => !!f.sha256);
  return result;
}

export function searchSources(sources: LocatorSource[], query: string): Hit[] {
  const needle = query.trim();
  if (!needle || needle.length > 200 || /[\r\n]/.test(needle)) return [];
  const hits: Hit[] = [];
  for (const source of sources) {
    if (!safeSample(source.file) || source.unknownEncoding || !source.text.includes(needle)) continue;
    const lines = source.text.split(/\r\n?|\n/);
    for (const [index, line] of lines.entries()) {
      const pos = line.indexOf(needle);
      if (pos < 0) continue;
      const start = Math.max(0, pos - 60);
      hits.push({ file: source.file, line: index + 1, sha256: source.sha256, excerpt: line.slice(start, start + 320) });
      if (hits.length >= 100) return hits;
    }
  }
  return hits;
}
