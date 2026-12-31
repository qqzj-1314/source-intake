import { randomUUID } from 'node:crypto'
import { lstat, readFile, readdir, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureDirectory } from './local'
import { digest } from './profile'
import { callOrca, type WorkspaceOptions } from './workspace'

type Profile = {name:string; agent:string; skill:string; soul:string; instructions:string}
type Identity = {name:string; id:string; agent:string}
type Role = {name:string; state:'missing'|'blocked'|'ready'|'change'; detail:string}
type Change = {folder:string; file:string; before?:Buffer; after:Buffer}
const skills = new Map([
  ['研发主管','spec-coordination'], ['需求分析师','spec-analysis'], ['质量验收工程师','spec-verification'],
])
const stale = () => Error('Bot 或配置文件已变化，请重新检查。')
const optional = async (file:string) => lstat(file).catch((e:NodeJS.ErrnoException) => {
  if (e.code !== 'ENOENT') throw e
  return undefined
})

// A check must never create a bot home, follow a junction or read unrelated bot data.
async function directory(dir:string) {
  const info = await optional(dir)
  if (!info) return false
  if (!info.isDirectory() || info.isSymbolicLink() || path.relative(dir,await realpath(dir))) throw stale()
  return true
}
async function readLocal(root:string,file:string) {
  let dir = root
  if (!await directory(dir)) return
  for (const part of path.dirname(file).split(path.sep)) {
    dir = path.join(dir,part)
    if (!await directory(dir)) return
  }
  const full = path.join(root,file)
  const info = await optional(full)
  if (!info) return
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > 1024*1024) throw stale()
  return readFile(full)
}
async function identities(root:string) {
  const rows: (Identity & {folder:string})[] = []
  if (!await directory(root)) return rows
  for (const entry of await readdir(root,{withFileTypes:true})) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    try {
      const raw = await readLocal(root,path.join(entry.name,'bot.json'))
      if (!raw) continue
      const {id,name,agent} = JSON.parse(raw.toString('utf8'))
      rows.push({folder:entry.name,id,name,agent})
    } catch { /* An unreadable folder cannot be selected. */ }
  }
  return rows
}
const same = (a?:Buffer,b?:Buffer) => a ? !!b && a.equals(b) : !b

async function replace(root:string,change:Change,undo=false) {
  const {file,after,before} = change
  const old = undo ? after : before
  const data = undo ? before : after
  const full = path.join(root,file)
  const dir = await ensureDirectory(path.dirname(full))
  if (!same(await readLocal(root,file),old)) throw stale()
  if (!data) return unlink(full)
  if (!old) return writeFile(full,data,{flag:'wx',mode:0o600})
  const stage = path.join(dir,'.intake-'+randomUUID()+'.tmp')
  await writeFile(stage,data,{flag:'wx',mode:0o600})
  try {
    if (!same(await readLocal(root,file),old)) throw stale()
    await rename(stage,full)
  } catch (err) {
    await unlink(stage).catch(() => {})
    throw err
  }
}

// Neither file paths nor role contents come from the panel. Only accept a snapshot
// of the local identities and exact files inspected before the user chose Apply.
export function botSetup(home:string, options:WorkspaceOptions, botsRoot=path.join(homedir(),'.orca','bots'),
  profilesFile=fileURLToPath(new URL('./runtime/bot-profiles.json',import.meta.url))) {
  async function inspect() {
    const profiles:Profile[] = JSON.parse(await readFile(profilesFile,'utf8'))
    if (!Array.isArray(profiles) || profiles.length !== skills.size ||
        new Set(profiles.map(p => p.name)).size !== skills.size ||
        profiles.some(p => p.agent !== 'codex' || !p.skill || skills.get(p.name) !== p.skill ||
          !p.soul?.includes('skills/'+p.skill+'/SKILL.md') || !p.instructions?.startsWith('---\nname: '+p.skill+'\n')))
      throw Error('插件内的 Bot 配置不完整，请重新安装。')
    const [list,installed,local] = await Promise.all([
      callOrca(options,['bot','list'],'读取 Bot') as Promise<{bots:(Identity & {paused:boolean})[]}>,
      callOrca(options,['agent','installed'],'检测 Codex').catch(() => null) as Promise<{agents: {id:string}[]}|null>,
      identities(botsRoot),
    ])
    if (!Array.isArray(list.bots)) throw Error('本机 Bot 清单不完整，请核对 Orca。')
    const codex = Array.isArray(installed?.agents) && installed.agents.some(a => a.id === 'codex')
    const roles:Role[] = []
    const changes:Change[] = []
    const snapshot:string[] = [digest(JSON.stringify(profiles))]
    for (const {name,skill,soul,instructions} of profiles) {
      const matches = list.bots.filter(row => row.name === name)
      const folders = local.filter(row => row.name === name)
      const block = (detail:string) => roles.push({name,state:'blocked',detail})
      if (!matches.length && !folders.length) {
        roles.push({name,state:'missing',detail:'请在本机新建同名 Codex Bot。'})
        continue
      }
      if (matches.length !== 1 || folders.length !== 1) {
        block('请检查同名 Bot、所在设备及本机目录，确保只有一个。')
        continue
      }
      const bot = matches[0]
      const {folder,id,agent} = folders[0]
      if (typeof id !== 'string' || !id || bot.id !== id || local.filter(b=>b.id===id).length !== 1 ||
          list.bots.filter(b=>b.id===id).length !== 1) {
        block('本机目录与 Orca 身份不一致，请核对后重试。')
        continue
      }
      if (bot.paused !== false || agent !== 'codex' || bot.agent !== agent) {
        block('请在 Orca 恢复运行并选择 Codex。')
        continue
      }
      snapshot.push(name,id,folder)
      const pending:string[] = []
      try {
        for (const [relative,content] of [['SOUL.md',soul],[path.join('skills',skill,'SKILL.md'),instructions]]) {
          const file = path.join(folder,relative)
          const before = await readLocal(botsRoot,file)
          snapshot.push(file,before ? digest(before) : 'absent')
          if (before?.toString('utf8').replaceAll('\r\n','\n') === content) continue
          pending.push(relative)
          changes.push({folder,file,before,after:Buffer.from(content)})
        }
        roles.push(pending.length ? {name,state:'change',detail:'待应用 '+pending.join('、')} :
          {name,state:'ready',detail:'职责和专属技能已匹配。'})
      } catch { block('文件不可读、过大或经过链接，请核对原目录。') }
    }
    const stamp = digest(JSON.stringify([roles,snapshot]))
    return {view:{roles,codex,stamp},changes}
  }

  async function check() { return (await inspect()).view }
  async function apply(stamp:unknown) {
    const {view,changes} = await inspect()
    if (view.stamp !== stamp || view.roles.some(row => row.state !== 'ready' && row.state !== 'change')) throw stale()
    if (!changes.length) return view
    const backup = await ensureDirectory(path.join(home,'bot-backups',randomUUID()))
    const applied:Change[] = []
    try {
      for (const {file,before} of changes) {
        if (!before) continue
        const target = path.join(backup,file)
        await ensureDirectory(path.dirname(target))
        await writeFile(target,before,{flag:'wx',mode:0o600})
        if (!same(await readLocal(backup,file),before)) throw stale()
      }
      const manifest = changes.map(({file,before,after})=>({file,before:before ? digest(before) : null,after:digest(after)}))
      await writeFile(path.join(backup,'changes.json'),JSON.stringify(manifest,null,2),{flag:'wx',mode:0o600})
      // Check the exact preview again after backing up and before touching any role.
      if ((await check()).stamp !== stamp) throw stale()
      for (const change of changes) {
        await replace(botsRoot,change)
        applied.push(change)
      }
      const result = await check()
      if (result.roles.some(row => row.state !== 'ready')) throw stale()
      return {...result,backup}
    } catch {
      let failed = false
      for (const change of applied.reverse()) {
        try { await replace(botsRoot,change,true) } catch { failed = true }
      }
      throw Error('配置未完成。'+(failed ? '部分文件未能还原，请核对备份。' : '请重新检查。')+'备份目录 '+backup)
    }
  }
  return {check,apply}
}
