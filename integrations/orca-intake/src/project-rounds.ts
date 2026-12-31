import path from 'node:path'
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { exists, pathKey } from './archive-disk.ts'
import { flatten, sha } from './archive-input.ts'
import { conflict, limit, regular, replaceText, utf8 } from './project-files.ts'
import type { ArchiveRecord, CaseInfo } from './case-types'

export type Round = { number: number; name: string; version: number; createdAt: string }
const metadataLimit = 4 * 1024 * 1024
const roundConflict = () => Error('修改目录已被占用、缺失或归属异常，请核对 requirements 下的记录。未覆盖已有文件。')

export function roundName(n: number) {
  if (n > 9999) return '第' + n + '次修改'
  const digits = '零一二三四五六七八九'
  let label = ''
  for (const [i, char] of [...String(n)].entries()) {
    const digit = Number(char)
    const unit = String(n).length - i - 1
    if (!digit) {
      if (n % 10 ** unit && !label.endsWith('零')) label += '零'
    } else {
      if (!(i === 0 && digit === 1 && unit === 1)) label += digits[digit]
      label += ['', '十', '百', '千'][unit]
    }
  }
  return '第' + label + '次修改'
}

function directory(dir: string) {
  const stat = exists(dir)
  if (!stat?.isDirectory() || stat.isSymbolicLink() || pathKey(realpathSync.native(dir)) !== pathKey(dir))
    throw roundConflict()
}

function readRound(record: ArchiveRecord, number: number) {
  const name = roundName(number)
  const dir = path.join(record.root, 'requirements', name)
  directory(dir)
  const file = path.join(dir, 'requirement.json')
  const data = regular(file, metadataLimit)
  if (!data) throw roundConflict()
  let meta
  try { meta = JSON.parse(utf8(data)) } catch { throw roundConflict() }
  const info = meta?.orca
  if (info?.archiveId !== record.id || info.number !== number || !Number.isSafeInteger(info.version) ||
      info.version < 1 || info.version > record.version || typeof meta.created_at !== 'string' ||
      !Number.isFinite(Date.parse(meta.created_at)) || typeof info.notesHash !== 'string' ||
      !/^[a-f0-9]{64}$/.test(info.notesHash)) throw roundConflict()
  const round: Round = { number, name, version: info.version, createdAt: meta.created_at }
  return { round, dir, file, data, meta }
}

// Only open a known package owned by this archive. No paths come from the panel.
export function projectRoundPath(record: ArchiveRecord, number: number) {
  directory(path.join(record.root, 'requirements'))
  const { dir, round } = readRound(record, number)
  if (!regular(path.join(dir, 'README.md'), 32 * 1024 * 1024)) throw roundConflict()
  return 'requirements/' + round.name + '/README.md'
}

function describe(info: CaseInfo) {
  return { system: info.source, id: info.number, title: info.title, description: info.summary || info.raw || '',
    hospital: info.hospital, updated_at: info.updatedAt || '' }
}

function metadata(meta: {requirement: {description: string; linked_requirements: {description: string}[]}}) {
  const json = () => JSON.stringify(meta, null, 2) + '\n'
  let data = json()
  if (Buffer.byteLength(data) <= metadataLimit) return data
  // Large multi-ticket bodies are still preserved verbatim in README.md.
  for (const item of [meta.requirement, ...meta.requirement.linked_requirements])
    item.description = item.description.slice(0, 2048)
  data = json()
  if (Buffer.byteLength(data) > metadataLimit) throw Error('本次说明过大，请先整理后重试。')
  return data
}

function snapshot(stage: string, record: ArchiveRecord, round: Round, notes: Buffer, draft: boolean, body: string,
                  files: Map<string, string>, read: (hash: string) => Uint8Array) {
  const write = (file: string, data: string | Uint8Array) =>
    writeFileSync(path.join(stage, file), data, { flag: 'wx', flush: true, mode: 0o600 })
  mkdirSync(path.join(stage, 'attachments'), { mode: 0o700 })
  const attachments = []
  for (const a of flatten(record.info)) {
    if (!a.sha256) continue
    const name = files.get(a.id)
    if (!name) throw conflict()
    const data = read(a.sha256)
    if (sha(data) !== a.sha256) throw conflict()
    const relative_path = 'attachments/' + name
    write(relative_path, data)
    attachments.push({ name: a.name, relative_path, requirement_id: a.sourceNumber, size: data.byteLength, sha256: a.sha256 })
  }
  const linked = (info: CaseInfo): ReturnType<typeof describe>[] =>
    info.linked.flatMap(child => [describe(child), ...linked(child)])
  const requirement = { ...describe(record.info), prompt: utf8(notes).replace(/^\uFEFF/, ''),
    linked_requirements: linked(record.info) }
  const orca = { archiveId: record.id, number: round.number, version: record.version,
    notesHash: sha(notes), draft }
  const manifest = { created_at: round.createdAt, orca, requirement, attachments }
  if (round.number === 1) {
    const original = regular(path.join(record.root, '需求说明.md'))
    if (original && utf8(original).split(/\r?\n/).slice(1).join('').trim()) {
      write('原需求说明.md', original)
      body += '\n[升级前的需求说明原件](原需求说明.md)\n'
    }
  }
  write('README.md', body)
  write('修改说明.md', notes)
  write('requirement.json', metadata(manifest))
}

// The package directories are the history. A material version and a user's
// revision are independent. All callers hold the archive's SQLite writer lock.
export function projectRounds(record: ArchiveRecord) {
  const base = path.join(record.root, 'requirements')
  const rounds: Round[] = []
  let last: ReturnType<typeof readRound> | undefined
  if (exists(base)) {
    directory(base)
    const count = readdirSync(base).filter(name => /^第[零一二三四五六七八九十百千0-9]+次修改$/.test(name)).length
    for (let n = 1; n <= count; n++) {
      last = readRound(record, n)
      rounds.push(last.round)
    }
  }
  const prompt = last && path.join(last.dir, '修改说明.md')
  const saved = prompt && regular(prompt)
  if (last && !saved) throw roundConflict()
  // Starting a handoff seals an empty package without editing its contents.
  // The editor's stamp must stay usable for the next save and for other roles.
  const placeholder = last && last.round.version === record.version && last.meta.orca.draft === true &&
    last.meta.requirement?.prompt === '' && last.meta.orca.notesHash === sha('') && !saved?.length
  const draft = placeholder && !exists(path.join(last!.dir, 'handoffs'))
  const previous = last?.meta.orca.notesHash
  const revision = [rounds.length, previous, placeholder, saved && sha(saved)]
  const restore = () => {
    if (saved && sha(saved) !== previous) throw roundConflict()
    return saved || Buffer.alloc(0)
  }
  function publish(notes: Buffer, files: Map<string, string>, read: (hash: string) => Uint8Array,
                   render: (round: Round) => string, update: (round: Round, write: typeof replaceText) => void) {
    const changed = !last || last.round.version !== record.version || sha(notes) !== previous
    const create = changed && !draft
    // An intentional clear is a saved revision, never an empty placeholder.
    const pending = create ? !notes.length && last?.round.version !== record.version : !!draft && !changed
    const number = rounds.length + (create ? 1 : 0)
    const round = create ? {number, name: roundName(number), version: record.version, createdAt: new Date().toISOString()} :
      last!.round
    const target = path.join(base, round.name)
    let stage: string | undefined
    const undo: (() => void)[] = []
    function write(file: string, before: Buffer, value: string | Buffer, max = limit) {
      const after = Buffer.from(value)
      if (before.equals(after)) return
      replaceText(file, before, after, max)
      undo.push(() => replaceText(file, after, before, max))
    }
    try {
      if (create) {
        if (!exists(base)) mkdirSync(base, {mode: 0o700})
        directory(base)
        if (exists(target)) throw roundConflict()
        stage = mkdtempSync(path.join(record.root, '.intake-round-'))
        snapshot(stage, record, round, notes, pending, render(round), files, read)
      } else if (changed && last && prompt && saved) {
        // Only the untouched, empty placeholder created on filing can be filled.
        last.meta.orca.draft = false
        last.meta.orca.notesHash = sha(notes)
        last.meta.requirement.prompt = utf8(notes).replace(/^\uFEFF/, '')
        write(prompt, saved, notes)
        write(last.file, last.data, metadata(last.meta), metadataLimit)
      }
      update(round, write)
      if (stage) {
        directory(base)
        if (exists(target)) throw roundConflict()
        renameSync(stage, target)
        stage = undefined
        rounds.push(round)
      }
    } catch (e) {
      let failed = false
      for (const revert of undo.reverse()) {
        try { revert() } catch { failed = true }
      }
      if (failed) throw Error('保存中断，部分文件已在别处更改。请核对项目说明和修改记录后重新读取。')
      throw e
    } finally {
      if (stage && path.dirname(stage) === record.root && pathKey(realpathSync.native(stage)) === pathKey(stage))
        rmSync(stage, {recursive:true, force:true})
    }
    return { rounds, saveAs: roundName(pending ? number : number + 1),
      revision: changed ? [number, sha(notes), !!pending, sha(notes)] : revision }
  }
  return { publish, revision, restore }
}
