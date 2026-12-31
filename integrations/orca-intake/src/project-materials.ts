import path from 'node:path'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { regular, utf8, replaceText, limit, conflict } from './project-files.ts'
import { projectRounds, roundName, type Round } from './project-rounds.ts'
export { projectRoundPath } from './project-rounds.ts'
import { exists, pathKey, stale, workspace } from './archive-disk.ts'
import { flatten, sha } from './archive-input.ts'
import type { ArchiveRecord, Attachment, CaseInfo } from './case-types'
import type { Job } from './prepare-store'
import type { Deliveries } from './round-delivery'

const legacy = '# 需求说明\n\n请在 Orca 的「我的需求」查看本单原文、关联单和附件。\n原始材料保存在本机私有档案。下方可记录本单工作说明。\n'

// Only create new originals. A filename from BOS is a label, never a path.
// The content suffix keeps previous versions and repeated filenames distinct.
function attachmentName(a: Attachment) {
  const label = path.posix.basename(a.name.replaceAll('\\', '/')).normalize('NFC')
    .replace(/[<>:"/\\|?*#%\[\]()\p{Cc}\p{Cf}]/gu, '_').replace(/[. ]+$/, '')
  const ext = label.match(/\.[a-zA-Z0-9]{1,12}$/)?.[0] || ''
  const stem = Array.from(label.slice(0, label.length - ext.length)).slice(0, 54).join('').trim() || '附件'
  return '材料-' + stem + '-' + sha(JSON.stringify([a.sourceNumber, a.id, a.sha256])).slice(0, 12) + ext
}
function immutable(file: string, value: Uint8Array, hash: string) {
  const prior = regular(file, 20 * 1024 * 1024)
  if (prior) {
    if (sha(prior) !== hash) throw conflict()
    return
  }
  if (sha(value) !== hash) throw Error('附件内容校验失败。')
  writeFileSync(file, value, { flag: 'wx', flush: true, mode: 0o600 })
}
function literal(text: string) {
  // Keep HTML, Markdown links and embedded fences in the original as data.
  let width = 3
  for (const m of text.matchAll(/^[ \t]*(~+)/gm)) width = Math.max(width, m[1].length + 1)
  const fence = '~'.repeat(width)
  return fence + 'text\n' + text + '\n' + fence
}
function render(record: ArchiveRecord, files: Map<string, string>, round: Round, snapshot = false) {
  const lines = ['# 需求说明' + (snapshot ? ' · ' + round.name : ''), '',
    '医院　' + record.info.hospital + '　·　材料 v' + record.version, '',
    snapshot ? '本次请阅读 [修改说明](修改说明.md)，并检查 attachments/ 下的材料。各次修改沿用项目根目录的源码。' :
      '当前为 [' + round.name + '](requirements/' + round.name + '/README.md)，请同时阅读 [补充说明](补充说明.md)。',
    ...(snapshot && round.number > 1 ? ['', '[查看上一次修改](../' + roundName(round.number - 1) + '/README.md)'] : []),
    '', '导入的工作副本见项目根目录的源码清单。', '',
    '以下是单据原文与附件资料。附件仅以本版列出的文件为准。']
  function append(info: CaseInfo, main: boolean) {
    lines.push('', '## ' + (main ? '主单' : '关联单') + ' ' + info.number + ' · ' + info.title, '')
    lines.push([info.source === 'BOS' ? 'BOS' : '手工建档', info.bosStatus, info.group, info.acceptor, info.updatedAt]
      .filter(Boolean).join(' · '), '')
    if (info.summary && info.summary !== info.raw && info.raw) lines.push('正文（纯文本）', '', literal(info.summary), '')
    lines.push('需求原文', '', literal(info.raw || info.summary || '未提供原文'))
    if (info.attachments.length) lines.push('', '### 附件', '')
    for (const a of info.attachments) {
      const name = files.get(a.id)
      const label = a.name.replace(/([\\\[\]<>])/g, '\\$1')
      lines.push(name ? '- [' + label + '](<' + (snapshot ? 'attachments/' : '附件/') + name + '>)' :
        '- ' + label + (a.state === 'failed' ? '（下载失败）' : '（未下载）'))
    }
    for (const child of info.linked) append(child, false)
  }
  append(record.info, true)
  return lines.join('\n') + '\n'
}

function updateEntry(record: ArchiveRecord, body: string, write: typeof replaceText) {
  const target = path.join(record.root, '需求说明.md')
  const before = regular(target)
  if (!before) throw conflict()
  const marker = '<!-- orca-intake:' + record.id + ' -->'
  const text = utf8(before)
  if (text.split(/\r?\n/, 1)[0] !== marker) throw conflict()
  let tail = text.slice(marker.length).replace(/^\r?\n/, '')
  // Replace the previous generated section only. Keep free text written in old
  // workspaces, including anything appended below the generated section.
  const header = /^<!-- intake-body:([a-f0-9]{64}) -->\r?\n/.exec(tail)
  if (header) {
    const end = '<!-- /intake-body:' + header[1] + ' -->'
    const pos = tail.indexOf(end, header[0].length)
    if (pos >= 0 && sha(tail.slice(header[0].length, pos).replace(/\r\n/g, '\n')) === header[1]) {
      tail = tail.slice(pos + end.length).replace(/^\r?\n/, '')
    } else {
      const backup = '需求说明-手改备份-' + sha(before).slice(0, 12) + '.md'
      immutable(path.join(record.root, backup), before, sha(before))
      tail = '\n手工编辑过的原文件已保留在 [' + backup + '](' + backup + ')。\n'
    }
  } else {
    for (const prompt of [legacy, legacy.replace(/\n/g, '\r\n')]) {
      if (tail.startsWith(prompt)) tail = tail.slice(prompt.length)
    }
  }
  if (Buffer.byteLength(body + tail) > limit - 512) {
    const file = '需求原文-' + sha(body).slice(0, 12) + '.md'
    immutable(path.join(record.root, file), Buffer.from(body), sha(body))
    body = '# 需求说明\n\n[读取完整原文和附件清单](' + file + ')\n\n[补充说明](补充说明.md)\n'
  }
  const hash = sha(body.replace(/\r\n/g, '\n'))
  write(target, before, marker + '\n<!-- intake-body:' + hash + ' -->\n' + body +
    '<!-- /intake-body:' + hash + ' -->\n' + tail)
}

export type NoteEdit = { notes: unknown; stamp: unknown }
export function publishMaterials(record: ArchiveRecord, read: (hash: string) => Uint8Array, edit?: NoteEdit,
                                 editRound?: number, deliveries: Deliveries = {}, refreshOnly = false) {
  if (workspace(record).workspace) throw stale()
  const history = projectRounds(record, editRound, deliveries)
  const original = history.original
  const text = (value: Buffer) => utf8(value).replace(/^\uFEFF/, '')
  if (edit) {
    if (!history.view.rounds.length || history.view.stamp !== edit.stamp)
      throw Error('补充说明已在其他窗口或编辑器中修改，请重新读取后再保存。')
    if (typeof edit.notes !== 'string' || /[\0\uD800-\uDFFF]/u.test(edit.notes) || edit.notes.length > 60_000)
      throw Error('补充说明含无效字符或超过 60000 字。')
  }
  const all = flatten(record.info)
  const result = (state: typeof history) => ({
    ...state.view, notes: text(state.original), attachments: all.filter(a => a.sha256).length, total: all.length,
  })
  if (!edit && (refreshOnly || !history.latest) && history.view.rounds.length) return result(history)
  const files = new Map<string, string>()
  const dir = path.join(record.root, '附件')
  if (history.latest) for (const a of all) {
    if (!a.sha256) continue
    if (!exists(dir)) mkdirSync(dir, {mode: 0o700})
    const st = exists(dir)
    if (!st?.isDirectory() || st.isSymbolicLink() || pathKey(realpathSync.native(dir)) !== pathKey(dir)) throw conflict()
    const name = attachmentName(a)
    immutable(path.join(dir, name), read(a.sha256), a.sha256)
    files.set(a.id, name)
  }
  const data = edit && typeof edit.notes === 'string' && edit.notes !== text(original) &&
    edit.notes !== text(original).replace(/\r\n?/g, '\n') ? Buffer.from(edit.notes) : original
  const changed = history.publish(data, !!edit, files, read, round => render(record, files, round, true), (round, write) => {
    if (history.view.divergent && history.root && !history.root.equals(data) &&
        (edit || history.view.rounds.at(-1)?.version !== record.version)) {
      const hash = sha(history.root)
      immutable(path.join(record.root, '补充说明-手改备份-' + hash.slice(0, 12) + '.md'), history.root, hash)
    }
    updateEntry(record, render(record, files, round), write)
  })
  return result(changed ? projectRounds(record, editRound, deliveries) : history)
}

// Publish paths only for committed imports. Never expose credentials, internal
// task payloads or a local picker's absolute path in the project.
export function publishSources(record: ArchiveRecord, jobs: Job[]) {
  const lines = ['# 源码清单', '', '以下是导入时的工作副本路径与来源。以项目中的实际文件为准。']
  const seen = new Set<string>()
  for (const job of jobs) {
    if (job.archiveId !== record.id || job.root !== record.root || job.receipt?.status !== 'applied') continue
    for (const item of job.receipt.items) {
      if (!item.target || !['written','identical'].includes(item.state)) continue
      const file = item.target.replaceAll('\\', '/')
      if (seen.has(file.toLowerCase())) continue
      seen.add(file.toLowerCase())
      const origin = job.kind === 'hospital' ? '设备取码 · ' + job.target?.hospital :
        item.origin.startsWith('院端 · ')? item.origin.split(' · 任务 ')[0] :
        item.origin === '手工粘贴' ? item.origin : '本地文件'
      lines.push('', '- ' + file + (item.file === job.entry ? '（入口）' : '') + '　·　' + origin +
        (job.material === record.fingerprint ? '' : '　·　旧版需求导入'))
    }
  }
  if (workspace(record).workspace) throw stale()
  const file = path.join(record.root, '源码清单.md')
  const previous = regular(file)
  if (!previous && !seen.size) return
  const body = lines.join('\n') + '\n' + (seen.size ? '' : '\n当前无已导入的工作副本。\n')
  const start = '<!-- intake-files:' + record.id + ':'
  const next = start + sha(body) + ' -->\n' + body
  if (previous) {
    const old = utf8(previous)
    if (!old.startsWith(start + sha(old.slice(old.indexOf('\n') + 1)) + ' -->\n')) return
    replaceText(file, previous, next)
  } else writeFileSync(file, next, {mode: 0o600, flag: 'wx', flush: true})
}
