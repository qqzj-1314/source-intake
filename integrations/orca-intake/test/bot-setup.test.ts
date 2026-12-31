import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { botSetup } from '../src/bot-setup.ts'

const profilesFile = resolve('dist/runtime/bot-profiles.json')
const roles = [
  { name:'研发主管', id:'bot-19', skill:'spec-coordination' },
  { name:'需求分析师', id:'bot-8', skill:'spec-analysis' },
  { name:'质量验收工程师', id:'bot-30', skill:'spec-verification' },
]
const skillFile = (skill:string) => join('skills',skill,'SKILL.md')
const text = (file:string) => readFile(file,'utf8')

// Detect unexpected files, edits and rewrites of otherwise identical files.
async function snapshot(root:string) {
  const entries = await readdir(root,{recursive:true})
  return Promise.all(entries.sort().map(async name => {
    const file = join(root,name)
    const stat = await lstat(file)
    return stat.isFile() ? [name,stat.mtimeMs,await text(file)] : [name]
  }))
}

async function fixture(t:TestContext, empty = false) {
  const base = await mkdtemp(join(await realpath(tmpdir()),'orca-bot-setup-'))
  t.after(() => rm(base,{recursive:true,force:true,maxRetries:3}))
  const home = join(base,'插件数据')
  const root = join(base,'.orca','bots')
  await mkdir(home)
  await mkdir(root,{recursive:true})
  const bots = (empty ? [] : roles).map(({name,id}) => ({id,name,agent:'codex',paused:false}))
  for (const bot of bots) {
    const folder = join(root,bot.id)
    await mkdir(folder)
    await writeFile(join(folder,'bot.json'),JSON.stringify({...bot,custom:'保留自定义配置'}))
  }
  const agents = [{id:'codex'}]
  const calls:string[][] = []
  const hooks:{beforeList?:() => Promise<void>} = {}
  const cli = async (args:string[]) => {
    calls.push(args)
    const key = args.join(' ')
    if (key === 'bot list --environment local --json') {
      await hooks.beforeList?.()
      return {ok:true,result:{bots,unreachable:[]}}
    }
    if (key === 'agent installed --environment local --json') return {ok:true,result:{agents}}
    throw Error('Unexpected command '+key)
  }
  t.after(() => {
    for (const args of calls) assert.match(args.join(' '),/^(bot list|agent installed) --environment local --json$/)
  })
  return {base,home,root,bots,agents,hooks,setup:botSetup(home,{cli},root,profilesFile)}
}

test('missing Bots are listed by role without provisioning accounts or sending messages', async t => {
  const {base,setup} = await fixture(t,true)
  const before = await snapshot(base)
  const check = await setup.check()
  assert.equal(check.codex,true)
  assert.deepEqual(check.roles.map(r => r.name).sort(),roles.map(r => r.name).sort())
  assert.ok(check.roles.every(r => r.state === 'missing' && r.detail))
  await assert.rejects(setup.apply(check.stamp))
  assert.deepEqual(await snapshot(base),before)
})

test('preview is read-only, apply preserves other files and backs up exactly the affected local paths', async t => {
  const {base,root,home,bots,setup} = await fixture(t)
  const lead = join(root,roles[0].id)
  const priorSkill = skillFile(roles[0].skill)
  const original = '原有角色设定\r\n'
  const instructions = '原有技能\r\n'
  await mkdir(join(lead,'skills',roles[0].skill),{recursive:true})
  await writeFile(join(lead,'SOUL.md'),original)
  await writeFile(join(lead,priorSkill),instructions)
  await writeFile(join(lead,'MEMORY.md'),'保留本地记忆')
  await mkdir(join(lead,'skills','custom'))
  await writeFile(join(lead,skillFile('custom')),'保留其他技能')
  const other = {id:'bot-2',name:'其他助手',agent:'codex',paused:false}
  bots.unshift(other)
  await mkdir(join(root,other.id))
  await writeFile(join(root,other.id,'bot.json'),JSON.stringify(other))
  await writeFile(join(root,other.id,'SOUL.md'),'其他角色')
  const before = await snapshot(base)
  const preview = await setup.check()
  assert.deepEqual(await snapshot(base),before)
  assert.equal(preview.roles.length,3)
  assert.ok(preview.roles.every(r => r.state === 'change'))
  const applied = await setup.apply(preview.stamp)
  assert.ok('backup' in applied && applied.backup && applied.backup.startsWith(home+sep))
  assert.equal(await text(join(applied.backup,roles[0].id,'SOUL.md')),original)
  assert.equal(await text(join(applied.backup,roles[0].id,priorSkill)),instructions)
  const saved = (await snapshot(applied.backup)).filter(entry => entry.length > 1).map(entry => entry[0])
  assert.deepEqual(saved.sort(),['changes.json',join(roles[0].id,'SOUL.md'),join(roles[0].id,priorSkill)].sort())
  assert.equal(applied.roles.length,3)
  assert.ok(applied.roles.every(r => r.state === 'ready'))
  for (const {id,skill} of roles) {
    for (const name of ['SOUL.md',skillFile(skill)]) {
      const expected = await text(join('bot-profiles',skill,name))
      assert.equal(await text(join(root,id,name)),expected.replaceAll('\r\n','\n'))
    }
  }
  const after = await snapshot(base)
  for (const item of before) {
    const file = String(item[0])
    if (file === join('.orca','bots',roles[0].id,'SOUL.md') ||
        file === join('.orca','bots',roles[0].id,priorSkill)) continue
    assert.deepEqual(after.find(([name]) => name === file),item)
  }
  const again = await setup.apply((await setup.check()).stamp)
  assert.ok(again.roles.every(r => r.state === 'ready'))
  assert.ok(!('backup' in again) || again.backup === undefined)
  assert.deepEqual(await snapshot(base),after)
})

for (const scenario of ['duplicate name','paused','mismatched id'] as const) {
  test('a single '+scenario+' prevents a partial update of the three roles', async t => {
    const {base,root,bots,setup} = await fixture(t)
    const last = bots[2]
    if (scenario === 'duplicate name') bots.push({...last,id:'bot-91'})
    if (scenario === 'paused') last.paused = true
    if (scenario === 'mismatched id') await writeFile(join(root,last.id,'bot.json'),JSON.stringify({...last,id:'bot-77'}))
    const before = await snapshot(base)
    const preview = await setup.check()
    assert.equal(preview.roles.find(r => r.name === last.name)?.state,'blocked')
    await assert.rejects(setup.apply(preview.stamp))
    assert.deepEqual(await snapshot(base),before)
  })
}

test('a user edit after preview invalidates approval even when the role still needs changes', async t => {
  const {root,base,setup} = await fixture(t)
  const soul = join(root,roles[2].id,'SOUL.md')
  await writeFile(soul,'修改前')
  const preview = await setup.check()
  await writeFile(soul,'修改后')
  const before = await snapshot(base)
  await assert.rejects(setup.apply(preview.stamp))
  await assert.rejects(setup.apply(undefined))
  assert.notEqual((await setup.check()).stamp,preview.stamp)
  assert.deepEqual(await snapshot(base),before)
})

for (const target of ['hard-linked SOUL','redirected skills directory'] as const) {
  test('refuses a '+target+' without touching the linked destination', async t => {
    const {base,root,setup} = await fixture(t)
    const role = roles[1]
    const dest = join(root,role.id)
    const outside = join(base,'external')
    await mkdir(outside)
    await writeFile(join(outside,'SOUL.md'),'不可改写')
    if (target === 'hard-linked SOUL') await link(join(outside,'SOUL.md'),join(dest,'SOUL.md'))
    else await symlink(outside,join(dest,'skills'),process.platform === 'win32' ? 'junction' : 'dir')
    const before = await snapshot(base)
    const preview = await setup.check()
    assert.equal(preview.roles.find(r => r.name === role.name)?.state,'blocked')
    await assert.rejects(setup.apply(preview.stamp))
    assert.deepEqual(await snapshot(base),before)
  })
}

test('the presence of a different installed agent does not count as Codex', async t => {
  const {base,agents,setup} = await fixture(t)
  agents[0].id = 'other'
  const before = await snapshot(base)
  const preview = await setup.check()
  assert.equal(preview.codex,false)
  assert.deepEqual(await snapshot(base),before)
  const applied = await setup.apply(preview.stamp)
  assert.equal(applied.codex,false)
  assert.ok(applied.roles.every(r => r.state === 'ready'))
})

test('failed post-write verification restores edited files and removes newly installed files', async t => {
  const {root,bots,hooks,setup} = await fixture(t)
  const edited = join(root,roles[0].id,'SOUL.md')
  await writeFile(edited,'保留原文')
  const preview = await setup.check()
  hooks.beforeList = async () => {
    if ((await text(edited)) !== '保留原文') bots[1].paused = true
  }
  await assert.rejects(setup.apply(preview.stamp),/备份目录/)
  assert.equal(bots[1].paused,true)
  assert.equal(await text(edited),'保留原文')
  for (const {id,skill} of roles) {
    const soul = join(root,id,'SOUL.md')
    if (soul !== edited) await assert.rejects(lstat(soul),{code:'ENOENT'})
    await assert.rejects(lstat(join(root,id,skillFile(skill))),{code:'ENOENT'})
  }
})
