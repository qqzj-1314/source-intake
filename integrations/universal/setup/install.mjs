// Copied to the root of the portable package. Only Node built-ins are available here.
import { isUtf8 } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import {
  lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync,
  rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const root = dirname(fileURLToPath(import.meta.url))
const entry = join(root, 'mcp.mjs')
const name = 'source_intake'
const spec = {command: process.execPath, args: [entry]}
const exported = {mcpServers: {[name]: spec}}
const targets = {
  workbuddy: ['.mcp.json', 'mcp.json'],
  qoder: ['settings.json', 'mcp.json'],
}
const guides = {
  workbuddy: 'WorkBuddy → 专家·技能·连接器 → 连接器 → 自定义连接器。按提示核对并信任，重启后新建会话。',
  qoder: 'Qoder → 扩展 → 连接器 → 添加自定义 MCP → JSON。旧版 IDE 在设置 → MCP → 我的服务器添加，CLI 可用 /mcp reload。',
}
const usage = 'node install.mjs --client workbuddy|qoder|all [--export-only | --uninstall] [--home 绝对路径]'
const note = s => console.error(s)
class SetupError extends Error {}
function check(ok, message) { if (!ok) throw new SetupError(message) }
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const json = object => JSON.stringify(object, null, 2) + '\n'
const isObject = obj => !!obj && typeof obj === 'object' && !Array.isArray(obj)
const same = (left, right) => left === right || !!(left && right && left.equals(right))
const invalid = '配置须为不含重复键的 UTF-8 JSON 对象。请保留原配置，通过客户端手动添加。'
const changed = '文件已被其他程序修改，请退出客户端后重试。'
const unsafe = '路径含链接、特殊文件或类型冲突，已停止操作。'

function exists(path) {
  const st = lstatSync(path, {throwIfNoEntry:false})
  check(!st?.isSymbolicLink(), unsafe)
  return st
}
function directory(path, create = false) {
  let st = exists(path)
  if (!st && create) {
    mkdirSync(path, {mode:0o700})
    st = exists(path)
  }
  if (!st) return false
  check(st.isDirectory() && relative(realpathSync.native(path), path) === '', unsafe)
  return true
}
function read(path) {
  const st = exists(path)
  if (!st) return null
  check(st.isFile() && st.nlink === 1 && st.size <= 16 * 1024 * 1024, unsafe)
  return readFileSync(path)
}
function parse(bytes) {
  check(isUtf8(bytes), invalid)
  try {
    const value = JSON.parse(bytes.toString().replace(/^\uFEFF/, ''))
    if (isObject(value)) return value
  } catch {}
  throw new SetupError(invalid)
}

// Work on the exact byte-equivalent UTF-8 text. Stringifying all settings would
// lose precision for large numeric identifiers and discard the client's formatting.
function members(text, offset = 0) {
  const rx = /"(?:[^"\\]|\\.)*"|[{}\[\],:]|[^\s,{}\[\]:"]+/g
  rx.lastIndex = offset
  const next = () => {
    const m = rx.exec(text)
    check(m, invalid)
    return {start:m.index, end:rx.lastIndex, token:m[0]}
  }
  const open = next()
  check(open.token === '{', invalid)
  const keys = new Map()
  let previous
  while (true) {
    const key = next()
    if (key.token === '}') break
    const field = JSON.parse(key.token)
    check(!keys.has(field) && next().token === ':', invalid)
    let value = next()
    const start = value.start
    let depth = 0
    for (;;) {
      if (value.token === '{' || value.token === '[') depth++
      if (value.token === '}' || value.token === ']') depth--
      if (!depth) break
      value = next()
    }
    const delimiter = next()
    keys.set(field, {start, end:value.end,
      removeFrom:previous?.start ?? key.start,
      removeTo:!previous && delimiter.token === ',' ? delimiter.end : value.end})
    if (delimiter.token === '}') break
    previous = delimiter
  }
  return {keys, insert:(field, value) => text.slice(0, open.end) +
    JSON.stringify(field) + ':' + JSON.stringify(value) + (keys.size ? ',' : '') + text.slice(open.end)}
}
const remove = (text, field) => text.slice(0, field.removeFrom) + text.slice(field.removeTo)
const ownedHash = server => digest(JSON.stringify([server?.command, server?.args]))
function registration(before, previous, uninstall) {
  if (!before && uninstall) return {}
  const source = before ?? Buffer.from('{}\n')
  const doc = parse(source)
  const text = source.toString()
  const outer = members(text)
  const container = outer.keys.get('mcpServers')
  if (container) check(isObject(doc.mcpServers), invalid)
  const servers = container && members(text, container.start)
  const own = servers?.keys.get(name)
  if (own) {
    const old = doc.mcpServers[name]
    check(previous && isObject(old) && Object.keys(old).length === 2 &&
      typeof old.command === 'string' && Array.isArray(old.args) && old.args.length === 1 &&
      typeof old.args[0] === 'string' && ownedHash(old) === previous.hash,
      '同名 source_intake 已存在或经过修改。保留原条目，请在客户端核对。')
    members(text, own.start) // Also reject ambiguous duplicate fields in our own entry.
    if (uninstall) {
      const only = servers.keys.size === 1
      const after = remove(text, only && previous.createdServers ? container : own)
      return {after:previous.createdFile && after === '{}\n' ? null : Buffer.from(after)}
    }
    if (previous.hash === ownedHash(spec)) return {record:previous}
    return {after:Buffer.from(text.slice(0, own.start) + JSON.stringify(spec) + text.slice(own.end)),
      record:{...previous, hash:ownedHash(spec)}}
  }
  if (uninstall) return {}
  const after = servers ? servers.insert(name, spec) : outer.insert('mcpServers', exported.mcpServers)
  return {after:Buffer.from(after), record:{hash:ownedHash(spec), createdFile:!before, createdServers:!servers}}
}

// Every destination is assembled from fixed names or entries encountered on
// disk. A receipt stores hashes, never arbitrary paths to modify or delete.
function skillFiles(base) {
  const files = new Map()
  function walk(dir) {
    for (const name of readdirSync(dir).sort()) {
      const file = join(dir, name)
      if (exists(file)?.isDirectory()) {
        check(directory(file), unsafe)
        walk(file)
      } else {
        const bytes = read(file)
        check(bytes, changed)
        files.set(relative(base, file), bytes)
      }
    }
  }
  walk(base)
  return files
}
function skillPlan(client, previous, uninstall, changes) {
  const parent = join(client, 'skills')
  const dest = join(parent, 'source-intake')
  const present = directory(parent) && directory(dest)
  const fingerprint = files => digest(JSON.stringify([...files].map(([path, data]) => [path, digest(data)])))
  if (present && !previous) {
    note('已有同名 Skill，保留用户版本。')
    return null
  }
  if (uninstall && !present) return null
  const current = present ? skillFiles(dest) : new Map()
  if (present && previous !== fingerprint(current)) {
    note('Skill 有本机变更，完整保留。需要时请手工核对 skills/source-intake。')
    return uninstall ? null : previous
  }
  const source = join(root, 'skill', 'source-intake')
  if (!uninstall) check(directory(join(root, 'skill')) && directory(source), '安装包缺少 skill/source-intake。')
  const desired = uninstall ? new Map() : skillFiles(source)
  check(uninstall || desired.has('SKILL.md'), '安装包缺少 SKILL.md。')
  for (const path of new Set([...current.keys(), ...desired.keys()])) {
    const before = current.get(path) ?? null
    const after = desired.get(path) ?? null
    if (!same(before, after)) changes.push({path:join(dest, path), before, after})
  }
  return uninstall ? null : fingerprint(desired)
}

function verifyParent(client, path, create) {
  check(directory(client), unsafe)
  let dir = client
  for (const part of relative(client, dirname(path)).split(sep).filter(Boolean)) {
    check(part !== '..' && !isAbsolute(part), unsafe)
    dir = join(dir, part)
    check(directory(dir, create), unsafe)
  }
}
const exclusive = {flag:'wx', mode:0o600}
function replace(client, path, before, after) {
  verifyParent(client, path, true)
  check(same(read(path), before), changed)
  if (after === null) return unlinkSync(path)
  if (before === null) return writeFileSync(path, after, exclusive)
  const tmp = path + '.' + randomUUID() + '.tmp'
  writeFileSync(tmp, after, exclusive)
  try {
    verifyParent(client, path, false)
    check(same(read(path), before), changed)
    renameSync(tmp, path)
  } catch (error) {
    try { unlinkSync(tmp) } catch {}
    throw error
  }
}
function commit(client, changes) {
  const applied = []
  try {
    for (const {path, before, backup} of changes) {
      if (!backup || !before) continue
      verifyParent(client, path, false)
      check(same(read(path), before), changed)
      const copy = path + '.source-intake-' + randomUUID() + '.bak'
      writeFileSync(copy, before, exclusive)
      note('原配置备份（可能含凭据，请勿分享） ' + copy)
    }
    for (const change of changes) {
      replace(client, change.path, change.before, change.after)
      applied.push(change)
    }
  } catch (error) {
    for (const {path, before, after} of applied.reverse()) {
      try { replace(client, path, after, before) }
      catch { note('无法自动回退，保留现场，请核对原配置备份。') }
    }
    throw error
  }
  // Never recursively delete client directories. Only try empty Skill folders.
  const base = join(client, 'skills', 'source-intake')
  for (const {path, after} of applied.reverse()) {
    if (after || !path.startsWith(base + sep)) continue
    for (let dir = dirname(path); dir === base || dir.startsWith(base + sep); dir = dirname(dir)) {
      try {
        if (!directory(dir)) continue
        rmdirSync(dir)
      } catch { break }
    }
  }
}

function configure(client, which, uninstall) {
  const receipt = join(client, '.source-intake-setup.json')
  const receiptBytes = read(receipt)
  const old = receiptBytes ? parse(receiptBytes) : {owner:name, version:1, configs:{}, skill:null}
  const names = targets[which]
  check(old.owner === name && old.version === 1 && isObject(old.configs) &&
    Object.keys(old.configs).every(file => names.includes(file)),
    '安装记录异常。保留当前配置，请手工核对。')
  if (uninstall && !receiptBytes) {
    note('未找到安装记录，保留现有配置。手动添加的连接器请在客户端移除。')
    return false
  }
  const changes = []
  const configs = {}
  // WorkBuddy 4.22 uses .mcp.json. Respect a lone legacy file on earlier versions.
  // Qoder Desktop and CLI document settings.json; retain existing IDE mcp.json.
  const present = names.filter(file => exists(join(client, file)))
  const manual = !uninstall && which === 'workbuddy' && present.length > 1
  const selected = uninstall || manual ? Object.keys(old.configs) :
    which === 'qoder' ? [...new Set(['settings.json', ...present])] : present.length ? present : [names[0]]
  for (const file of selected) {
    if (manual) {
      configs[file] = old.configs[file]
      continue
    }
    const path = join(client, file)
    const before = read(path)
    if (file === 'mcp.json' && before) {
      check(isObject(parse(before).mcpServers), '旧版 mcp.json 缺少 mcpServers，请先核对用途。')
    }
    const {record, after} = registration(before, old.configs[file], uninstall)
    if (record) configs[file] = record
    if (after !== undefined && !same(before, after)) changes.push({path, before, after, backup:true})
  }
  const skill = skillPlan(client, old.skill, uninstall, changes)
  const next = {owner:name, version:1, configs, skill}
  const after = uninstall || (!skill && !Object.keys(configs).length) ? null : Buffer.from(json(next))
  if (!same(receiptBytes, after)) changes.push({path:receipt, before:receiptBytes, after})
  commit(client, changes)
  if (manual) note('无法唯一确定 WorkBuddy 桌面版的 MCP 文件，未改 MCP 配置。请使用下方 JSON。')
  else if (uninstall) note('已移除本安装器登记的未改动条目。手动添加的连接器请在客户端移除。')
  else note((changes.length ? '已完成配置 ' : '配置已就绪，无需更改 ') + selected.map(f => join(client,f)).join('、'))
  if (skill && !uninstall) note('Skill 目录 ' + join(client, 'skills', 'source-intake'))
  return manual
}

function run() {
  let opts
  try {
    opts = parseArgs({options:{
      client:{type:'string'}, home:{type:'string'}, 'export-only':{type:'boolean'},
      uninstall:{type:'boolean'}, help:{type:'boolean', short:'h'},
    }}).values
  } catch { throw new SetupError(usage) }
  if (opts.help) return note(usage)
  const exporting = opts['export-only']
  const uninstall = opts.uninstall
  const which = opts.client ?? (exporting ? 'all' : undefined)
  check((which === 'all' || Object.hasOwn(targets, which)) && !(exporting && uninstall), usage)
  const clients = which === 'all' ? Object.keys(targets) : [which]
  const home = opts.home ?? homedir()
  if (!uninstall) {
    const [major, minor] = process.versions.node.split('.').map(Number)
    check(major > 22 || major === 22 && minor >= 19, '需要 Node.js 22.19 或更高版本。')
    check(read(entry)?.length, '请在解压完整的通用工作台目录运行安装器，缺少 mcp.mjs。')
  }
  if (!exporting) check(isAbsolute(home) && directory(resolve(home)), '请指定已存在的用户目录绝对路径。')
  let manual = exporting
  for (const client of clients) {
    if (!exporting) {
      try {
        const dir = resolve(home, '.' + client)
        if (!opts.home && client === 'qoder' && process.env.QODER_CONFIG_DIR) {
          check(!relative(dir, resolve(process.env.QODER_CONFIG_DIR)),
            '检测到非默认 QODER_CONFIG_DIR，请核对实际配置位置后手动添加。')
        }
        if (!directory(dir, !uninstall)) {
          note(client + ' 没有安装记录。')
          continue
        }
        const lock = join(dir, '.source-intake-setup.lock')
        writeFileSync(lock, String(process.pid), exclusive)
        try { manual = configure(dir, client, uninstall) || manual }
        finally { unlinkSync(lock) }
      } catch (error) {
        note(client + ' 配置未完成。' + reason(error))
        manual = !uninstall
        process.exitCode = 1
      }
    }
    if (!uninstall) note(guides[client])
  }
  if (manual) {
    note('仅合并 mcpServers 下的 source_intake，保留其他配置。手工添加后请在客户端卸载。')
    process.stdout.write(json(exported))
  }
}
function reason(error) {
  if (error instanceof SetupError) return error.message
  if (error.code === 'EEXIST') return '安装锁或目标文件已存在，请确认没有其他安装器在运行。'
  return '请检查本机文件权限、配置格式和客户端占用情况。' + (error.code || '')
}
try { run() }
catch (error) { note(reason(error)); process.exitCode = 1 }
