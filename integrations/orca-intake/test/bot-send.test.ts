import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { cp, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { JSDOM } from 'jsdom'
import { botActions } from '../src/bot-send'
import { openState } from '../src/local'
import { digest } from '../src/profile'
import { readDeliveries } from '../src/round-delivery'
import { deskFixture } from './desk-fixture'

const lead = {botId:'lead', botName:'研发主管'}
const qa = {botId:'qa', botName:'质量验收工程师'}
const demo = {number:'DEMO-01',title:'离线演练',summary:'合成资料',before:'function filterConsults(rows) { return rows }\n'}

// Real intake, account changes, on-disk archives, revision publishing and SQLite.
// Only the Orca CLI is simulated. Do not use any installed Orca sessions.
async function rig(t: TestContext) {
  const f = await deskFixture(t)
  const bots = [lead,qa].map(b => ({id:b.botId,name:b.botName,paused:false}))
  const folders: {path:string; address:{environment:string; worktree:string}}[] = []
  const chats: {id:string; bot:string; worktree:string; home:boolean; closed:boolean}[] = []
  const messages: {chat:string; text:string}[] = []
  const focused: string[] = []
  const terminals = new Map<string,string>()
  const launches: string[][] = []
  const calls: string[] = []
  const faults = {loseReceipt:false, failFocus:false, queued:false, failCreate:false, noCodex:false}
  const cli = async (args:string[]) => {
    assert.deepEqual(args.slice(-3),['--environment','local','--json'])
    const arg = (flag:string) => args[args.indexOf(flag)+1]
    calls.push(args.slice(0,2).join(' '))
    function respond() {
      switch (args.slice(0,2).join(' ')) {
        case 'agent installed': return {agents:faults.noCodex ? [] : [{id:'codex'}]}
        case 'agent launch':
          launches.push(args)
          if (faults.loseReceipt) throw Error('lost launch response')
          return {worktreeId:arg('--worktree'),outcome:{kind:'structured',sessionId:'direct-'+launches.length},
            prompt:{outcome:'journaled'}}
        case 'bot list': return {bots}
        case 'worktree ps': return {worktrees:folders,truncated:false}
        case 'repo add':
          folders.push({path:arg('--path'),address:{environment:'local',worktree:'folder:'+folders.length}})
          return {added:true}
        case 'worktree show': return {worktree:folders.find(w=>w.address.worktree===arg('--worktree'))}
        case 'terminal create': {
          if (faults.failCreate) throw Error('cannot create chat')
          const handle = 'term_'+chats.length
          terminals.set(handle,arg('--worktree'))
          return {terminal:{handle}}
        }
        case 'terminal close': return {closed:terminals.delete(arg('--terminal'))}
        case 'orchestration send': {
          assert.equal(arg('--chat'),'new')
          assert.doesNotMatch(arg('--body'),/requirements|项目目录|合成隐私/)
          const id = 'chat-'+chats.length
          const worktree = terminals.get(arg('--from'))
          assert.ok(worktree)
          chats.push({id,bot:arg('--to').slice(4),worktree,home:false,closed:false})
          return {message:{to_handle:'orca_session_id:'+id,from_handle:arg('--from'),subject:arg('--subject')}}
        }
        case 'chat rename': return {sessionId:arg('--session')}
        case 'bot chats': {
          const bot = bots.find(b=>b.id===arg('--bot'))!
          const owned = chats.filter(c=>c.bot===bot.id)
          if (args[2] !== 'open') return {bot:bot.name,chats:owned}
          assert.ok(owned.some(c=>c.id===args[3]))
          focused.push(args[3])
          return {bot:bot.name,chatId:args[3],sessionId:args[3],focused:!faults.failFocus}
        }
        case 'agent send': {
          const chat = args[2].replace(/^orca_session_id:/,'')
          messages.push({chat,text:args[3]})
          if (faults.loseReceipt) throw Error('lost CLI response after delivery')
          return {status:'accepted',receipt:{kind:'chat',requestId:'req-'+messages.length,
            orcaSessionId:chat,chat:{sessionId:chat},delivery:faults.queued?'admitted_queued':'admitted_submitted'}}
        }
        default: throw Error('unexpected command '+args.slice(0,2).join(' '))
      }
    }
    return {ok:true,result:respond()}
  }
  async function file(number:string,empty=false) {
    f.info.number = number
    f.info.title = '合成需求'+number
    f.info.summary = '合成隐私原文'
    const {archiveId,version,root} = await f.call('file',await f.select())
    const original = await f.call('projectNotes',{archiveId,version})
    const view = empty ? original : await f.call('saveProjectNotes',{archiveId,version,stamp:original.stamp,notes:'合成隐私补充'})
    const p = {epoch:f.epoch,archiveId,version,stamp:view.stamp,round:1,...lead}
    return {p,root}
  }
  return {f,file,folders,chats,messages,focused,terminals,faults,launches,calls,get api(){return botActions(f.session,demo,{cli})}}
}

const direct = ({botId,botName,...p}: Record<string,unknown>) => ({...p,mode:'direct'})

test('打包面板直连交办服务，保存补充说明后默认发送一次，重进同单不会再次启动',async t=>{
  const r = await rig(t)
  const {root} = await r.file('2200',true)
  const actions = Object.assign(r.f.session.actions,r.api)
  const html = await readFile('dist/panel.html','utf8')
  const js = await readFile('dist/panel.js','utf8')
  async function mount() {
    const {window} = new JSDOM(html,{runScripts:'outside-only',pretendToBeVisual:true})
    t.after(()=>window.close())
    const doc = window.document
    const request = async (name:string,data = {}) => actions[name](JSON.parse(JSON.stringify(data)))
    Object.assign(window,{orca:{plugin:{request}}})
    window.eval(js)
    const wait = async (selector:string, text='')=>{
      const until = Date.now()+15000
      while (Date.now()<until) {
        const el = doc.querySelector<HTMLElement>(selector)
        if (el?.textContent?.includes(text)) return el
        await new Promise(resolve=>setTimeout(resolve,15))
      }
      assert.fail(selector+' '+text+' '+doc.querySelector('footer')?.textContent)
    }
    ;(await wait('.case-row')).click()
    await wait('.ib-note-head','已交办')
    const send = await wait('.ib-bot-send','发送给开发 Worker')
    return {window,wait,send}
  }
  const first = await mount()
  const notes = await first.wait('textarea[aria-label="补充说明"]') as HTMLTextAreaElement
  notes.value = '仅在列表增加提示'
  notes.dispatchEvent(new first.window.Event('input',{bubbles:true}))
  ;(await first.wait('button[aria-label="保存说明"]')).click()
  await first.wait('.ib-notes','已保存到项目')
  assert.equal(r.calls.length,0)
  first.send.click()
  await first.wait('.ib-bot-send','查看开发 Worker')
  await first.wait('.ib-note-head','已交办 1 次')
  const args = r.launches[0]
  const prompt = args[args.indexOf('--prompt')+1]
  const context = JSON.parse(prompt.split('\n').find(line=>line.startsWith('{'))!)
  assert.equal(context.项目目录,root)
  assert.equal(await readFile(join(root,context.本轮,'修改说明.md'),'utf8'),notes.value)
  assert.equal(await readFile(join(root,'补充说明.md'),'utf8'),notes.value)
  assert.match(await readFile(join(root,context.本轮,'README.md'),'utf8'),/合成隐私原文/)
  assert.doesNotMatch(prompt,/合成隐私原文|仅在列表增加提示/)
  const second = await mount()
  second.send.click()
  await second.wait('footer','未重复派工')
  assert.equal(r.launches.length,1)
  assert.equal(r.calls.includes('bot list'),false)
})

test('直接开发只在本单工作区启动一名 Codex，重入和重启只查看原会话，同轮可验收但不重复开发',async t=>{
  const r = await rig(t)
  const {p,root} = await r.file('2201')
  const target = direct(p)
  await assert.rejects(r.api.botOpen(target),/未找到/)
  const [sent,again] = await Promise.all([r.api.botSend(target),r.api.botSend(target)])
  assert.equal(sent.status,'accepted')
  assert.match(again.message!,/未重复派工/)
  await r.f.restart()
  for (const inspect of [r.api.botOpen,r.api.botSend])
    assert.match((await inspect(target)).message!,/2201 · 直接开发 · 第一次修改/)
  assert.equal(r.launches.length,1)
  assert.deepEqual(r.folders.map(x=>x.path),[await realpath(root)])
  assert.equal(r.calls.some(c=>/^(bot |orchestration |terminal |agent send)/.test(c)),false)
  const args = r.launches[0]
  const prompt = args[args.indexOf('--prompt')+1]
  assert.equal(args[args.indexOf('--agent')+1],'codex')
  assert.equal(args[args.indexOf('--worktree')+1],'folder:0')
  assert.ok(prompt.includes(JSON.stringify(root)) && prompt.includes(p.archiveId))
  assert.match(prompt,/唯一的 Codex Worker.*自测.*无需编写 Spec.*不派工/)
  assert.match(prompt,/需求说明\.md.*补充说明\.md/)
  assert.match(prompt,/requirements\/第一次修改/)
  assert.match(prompt,/以本轮修改说明\.md 为准/)
  assert.match(prompt,/不改原件.*不上传、提交、推送、部署/)
  assert.doesNotMatch(prompt,/合成隐私|fixture-token|fixture-key|按主管技能|不派工、不改文件/)
  await assert.rejects(r.api.botSend(p),/已交给开发 Worker/)
  await r.api.botSend({...p,...qa})
  assert.deepEqual(r.chats.map(c=>c.bot),['qa'])
  const view = await r.f.call('projectNotes',p)
  assert.equal(view.sentCount,1)
  assert.equal(view.rounds[0].locked,true)
  const next = await r.f.call('saveProjectNotes',{...p,stamp:view.stamp,notes:'本轮走 Spec'})
  const second = {...p,round:2,stamp:next.stamp}
  assert.equal((await r.api.botSend(second)).status,'accepted')
  assert.match(r.messages.at(-1)!.text,/协调需求分析师形成 Spec.*独立核验/)
  await assert.rejects(r.api.botSend(direct(second)),/已交给研发主管/)
  assert.equal((await r.f.call('projectNotes',second)).sentCount,2)
  assert.equal(r.launches.length,1)
})

test('直接开发拒绝混用角色、过期说明和不可用的 Codex，不封存未发草稿；新轮次使用新说明',async t=>{
  const r = await rig(t)
  const {p,root} = await r.file('2202')
  const target = direct(p)
  await assert.rejects(r.api.botSend({...p,mode:'direct'}),/不能同时/)
  await assert.rejects(r.api.botSend({...p,mode:'invalid'}),/未知交办/)
  await assert.rejects(r.api.botSend({...target,stamp:'stale'}),/轮次已变化/)
  r.faults.noCodex = true
  await assert.rejects(r.api.botSend(target),/没有可用的 Codex/)
  assert.equal((await r.f.call('projectNotes',p)).rounds[0].locked,false)
  assert.equal(r.launches.length,0)
  r.faults.noCodex = false
  await r.api.botSend(target)
  const next = await r.f.call('saveProjectNotes',{...p,notes:'下一轮更正'})
  await r.api.botSend({...target,round:2,stamp:next.stamp})
  assert.equal(r.launches.length,2)
  assert.match(r.launches[1].join(' '),/requirements\/第二次修改/)
  assert.equal(await readFile(join(root,'requirements','第一次修改','修改说明.md'),'utf8'),'合成隐私补充')
  assert.equal((await r.f.call('projectNotes',p)).sentCount,2)
})

test('直接开发丢失启动回执时保留待核实，重启、切模式及下一轮均不补派',async t=>{
  const r = await rig(t)
  const {p} = await r.file('2203')
  r.faults.loseReceipt = true
  assert.equal((await r.api.botSend(direct(p))).status,'unknown')
  await r.f.restart()
  r.faults.loseReceipt = false
  assert.equal((await r.api.botSend(direct(p))).status,'unknown')
  await assert.rejects(r.api.botSend(p),/已交给开发 Worker/)
  const view = await r.f.call('projectNotes',p)
  assert.equal(view.sentCount,0)
  assert.equal(view.rounds[0].delivery,'unknown')
  const next = await r.f.call('saveProjectNotes',{...p,notes:'新草稿'})
  await assert.rejects(r.api.botSend({...direct(p),round:2,stamp:next.stamp}),/待核实/)
  assert.equal(r.launches.length,1)
  assert.equal(r.messages.length,0)
})

test('旧版主管回执可防止升级后直接开发重复派工',async t=>{
  const r = await rig(t)
  const {p} = await r.file('2204')
  await r.api.botSend(p)
  const db = await openState(r.f.home)
  try { db.exec("DELETE FROM metadata WHERE key GLOB 'development/v1/*'") }
  finally { db.close() }
  await r.f.restart()
  await assert.rejects(r.api.botSend(direct(p)),/已交给研发主管/)
  assert.equal(r.launches.length,0)
  assert.equal(r.messages.length,1)
})

test('不同单同 Bot、同单不同 Bot 按档案和角色分别建会话，任务仅含定位信息',async t=>{
  const r = await rig(t)
  const a = await r.file('2181'), b = await r.file('2182')
  for (const target of [a.p,b.p,{...a.p,...qa}]) {
    const sent = await r.api.botSend(target)
    assert.equal(sent.status,'accepted')
    assert.equal(sent.opened,true)
  }
  assert.deepEqual(r.folders.map(x=>x.path),[await realpath(a.root),await realpath(b.root)])
  assert.deepEqual(r.chats.map(c=>[c.bot,c.worktree]),[['lead','folder:0'],['lead','folder:1'],['qa','folder:0']])
  assert.deepEqual(r.messages.map(m=>m.chat),['chat-0','chat-1','chat-2'])
  assert.deepEqual(r.focused,['chat-0','chat-1','chat-2'])
  assert.equal(r.terminals.size,0)
  for (const [i,target] of [a,b,a].entries()) {
    const text = r.messages[i].text
    assert.ok(text.includes(JSON.stringify(target.root)) && text.includes(target.p.archiveId))
    assert.doesNotMatch(text,/合成隐私|fixture-token|fixture-key/)
  }
  assert.match(r.messages[0].text,/本轮总结\.md.*开发经验\.md/)
  assert.match(r.messages[0].text,/以本轮修改说明\.md 为准/)
  assert.match(r.messages[2].text,/独立验收/)
  assert.match(r.messages[2].text,/不派工、不改文件/)
  for (const {p} of [a,b]) {
    const view = await r.f.call('projectNotes',p)
    assert.equal(view.sentCount,1)
    assert.equal(view.rounds[0].delivery,'accepted')
    assert.equal(view.rounds[0].locked,true)
  }
})

test('连续交办、聚焦失败及重启后只打开原会话，空白首轮已交办后继续保存会生成第二轮',async t=>{
  const r = await rig(t)
  const {p,root} = await r.file('2183',true)
  r.faults.failFocus = true
  const [first,duplicate] = await Promise.all([r.api.botSend(p),r.api.botSend(p)])
  assert.equal(first.status,'accepted')
  assert.equal(first.opened,false)
  assert.equal(duplicate.opened,false)
  r.faults.failFocus = false
  await r.f.restart()
  assert.equal((await r.f.call('projectNotes',p)).sentCount,1)
  assert.ok(!(await readdir(join(root,'requirements','第一次修改'))).includes('handoffs'))
  assert.equal((await r.api.botOpen(p)).opened,true)
  assert.equal((await r.api.botSend(p)).opened,true)
  assert.equal(r.messages.length,1)
  const updated = await r.f.call('saveProjectNotes',{...p,notes:'保留导出'})
  assert.equal(updated.rounds.at(-1).number,2)
  assert.equal(updated.sentCount,1)
  await assert.rejects(r.api.botSend(p),/轮次已变化/)
  const next = {...p,stamp:updated.stamp,round:2}
  assert.equal((await r.api.botSend(next)).status,'accepted')
  assert.equal((await r.f.call('projectNotes',next)).sentCount,2)
  assert.equal(r.chats.length,1)
  assert.deepEqual(r.messages.map(m=>m.chat),['chat-0','chat-0'])
  assert.match(r.messages[0].text,/requirements\/第一次修改/)
  assert.match(r.messages[1].text,/requirements\/第二次修改/)
  assert.deepEqual(r.focused,Array(5).fill('chat-0'))
})

test('拒绝过期材料、伪造角色和其他账号的档案，不打开或投递任何会话',async t=>{
  const r = await rig(t)
  const {p} = await r.file('2184')
  await assert.rejects(r.api.botSend({...p,stamp:'stale'}),/轮次已变化/)
  await assert.rejects(r.api.botSend({...p,botName:qa.botName}),/Bot/)
  const {epoch} = await r.f.call('saveSettings',{baseDir:r.f.baseDir,account:'另一账号',acceptor:'测试人'})
  await assert.rejects(r.api.botSend(p),/账号或设置已变化/)
  await assert.rejects(r.api.botSend({...p,epoch}),/本单或项目目录已变化|当前账号下找不到/)
  assert.deepEqual([r.chats,r.messages,r.focused,r.folders],[[],[],[],[]])
})

test('发送后丢失回执，重启仍可打开会话核对，同轮不重发、次轮不自动续派',async t=>{
  const r = await rig(t)
  const {p} = await r.file('2185')
  r.faults.loseReceipt = true
  assert.equal((await r.api.botSend(p)).status,'unknown')
  await r.f.restart()
  r.faults.loseReceipt = false
  assert.equal((await r.api.botSend(p)).status,'unknown')
  assert.equal((await r.api.botOpen(p)).opened,true)
  const {stamp,sentCount,rounds} = await r.f.call('projectNotes',p)
  assert.equal(sentCount,0)
  assert.equal(rounds[0].locked,true)
  assert.equal(rounds[0].delivery,'unknown')
  const updated = await r.f.call('saveProjectNotes',{...p,stamp,notes:'待处理'})
  await assert.rejects(r.api.botSend({...p,stamp:updated.stamp,round:2}),/待核实/)
  assert.equal(r.messages.length,1)
  assert.equal(r.chats.length,1)
  assert.deepEqual(r.focused,Array(3).fill('chat-0'))
})

test('反复保存和交办前失败都不计次，排队后一次，同轮其他角色丢失回执不会撤销已确认的交办',async t=>{
  const r = await rig(t)
  const {p,root} = await r.file('2186')
  for (const notes of ['先看源码','补充查询范围','确认保存和回显']) {
    const saved = await r.f.call('saveProjectNotes',{...p,notes})
    assert.equal(saved.sentCount,0)
    assert.equal(saved.rounds.length,1)
    assert.equal(saved.rounds[0].locked,false)
    p.stamp = saved.stamp
  }
  r.faults.failCreate = true
  await assert.rejects(r.api.botSend(p))
  const failed = await r.f.call('projectNotes',p)
  assert.equal(failed.sentCount,0)
  assert.equal(failed.rounds[0].locked,false)
  assert.equal(r.messages.length,0)
  r.faults.failCreate = false
  r.faults.queued = true
  assert.equal((await r.api.botSend(p)).status,'queued')
  r.faults.loseReceipt = true
  assert.equal((await r.api.botSend({...p,...qa})).status,'unknown')
  await r.f.restart()
  const view = await r.f.call('projectNotes',p)
  assert.equal(view.sentCount,1)
  assert.equal(view.rounds[0].delivery,'queued')
  assert.equal(view.rounds[0].locked,true)
  assert.deepEqual(await readdir(join(root,'requirements')),['第一次修改'])
  const draft = await r.f.call('saveProjectNotes',{...p,stamp:view.stamp,notes:'补充新范围'})
  assert.equal(draft.sentCount,1)
  assert.equal(draft.rounds.length,2)
  assert.equal(draft.rounds[1].locked,false)
  assert.equal(await readFile(join(root,'requirements','第一次修改','修改说明.md'),'utf8'),'确认保存和回显')
})

test('外部续写后旧戳不能交办，读取不覆盖说明，实际交办前同步本轮文件',async t=>{
  const r = await rig(t)
  const {p,root} = await r.file('2187')
  const first = join(root,'requirements','第一次修改')
  const raw = '\uFEFF外部保存\r\n请核对回显\r\n'
  const meta = () => readFile(join(first,'requirement.json'),'utf8')
  const before = await meta()
  await writeFile(join(first,'修改说明.md'),raw)
  await assert.rejects(r.api.botSend(p),/轮次已变化/)
  const view = await r.f.call('projectNotes',p)
  assert.equal(view.sentCount,0)
  assert.equal(view.needsSync,true)
  assert.equal(view.notes,raw.slice(1))
  assert.equal(await meta(),before)
  assert.equal(r.messages.length,0)
  assert.equal((await r.api.botSend({...p,stamp:view.stamp})).status,'accepted')
  assert.equal(JSON.parse(await meta()).requirement.prompt,raw.slice(1))
  assert.equal(await readFile(join(first,'修改说明.md'),'utf8'),raw)
  assert.equal((await r.f.call('projectNotes',p)).sentCount,1)
  assert.equal(r.messages.length,1)
  assert.doesNotMatch(r.messages[0].text,/外部保存|请核对回显/)
})

test('旧版同一材料的多份草稿允许选第一份交办，后续已有交办时不能回发更早的草稿',async t=>{
  const r = await rig(t)
  const {p,root} = await r.file('2188')
  const first = join(root,'requirements','第一次修改')
  const second = join(root,'requirements','第二次修改')
  await cp(first,second,{recursive:true})
  const file = join(second,'requirement.json')
  const meta = JSON.parse(await readFile(file,'utf8'))
  meta.orca.number = 2
  await writeFile(file,JSON.stringify(meta))
  const view = await r.f.call('projectNotes',{...p,editRound:1})
  assert.equal(view.sentCount,0)
  assert.equal((await r.api.botSend({...p,stamp:view.stamp})).status,'accepted')
  assert.match(r.messages[0].text,/requirements\/第一次修改/)
  const next = await r.f.call('projectNotes',{...p,editRound:2})
  assert.equal(next.sentCount,1)
  assert.equal((await r.api.botSend({...p,stamp:next.stamp,round:2})).status,'accepted')
  const old = await r.f.call('projectNotes',{...p,editRound:1})
  assert.equal(old.sentCount,2)
  await assert.rejects(r.api.botSend({...p,...qa,stamp:old.stamp}),/轮次已变化/)
  assert.equal(r.messages.length,2)
})

test('收据按账号和档案隔离，旧路由再次发送只补记结果，单独打开不会写收据',async t=>{
  const r = await rig(t)
  const {p} = await r.file('2189')
  const {identity} = await r.f.session.state(p.epoch)
  const scope = digest(identity.profile.scope)
  await r.api.botSend(p)
  const db = await openState(r.f.home)
  try {
    assert.deepEqual(readDeliveries(db,scope,p.archiveId),{1:'accepted'})
    assert.deepEqual(readDeliveries(db,'其他账号',p.archiveId),{})
    assert.deepEqual(readDeliveries(db,scope,'其他档案'),{})
    db.exec("DELETE FROM metadata WHERE key GLOB 'round-delivery/v1/*'")
    await r.api.botOpen(p)
    assert.deepEqual(readDeliveries(db,scope,p.archiveId),{})
    await r.api.botSend(p)
    assert.deepEqual(readDeliveries(db,scope,p.archiveId),{1:'accepted'})
    assert.equal(r.messages.length,1)
  } finally { db.close() }
})

test('主动核对多个旧 Bot 的本单回执只计一轮，不发送、不打开会话、不改文件',async t=>{
  const r=await rig(t)
  const {p,root}=await r.file('2191')
  const other=await r.file('2192')
  const file=join(root,'requirements','第一次修改','requirement.json')
  const manifest=JSON.parse(await readFile(file,'utf8'))
  delete manifest.orca.editableNotes
  await writeFile(file,JSON.stringify(manifest))
  const before=await readFile(file)
  p.stamp=(await r.f.call('projectNotes',p)).stamp
  await r.api.botSend(p)
  await r.api.botSend({...p,...qa})
  await r.api.botSend(other.p)
  const db=await openState(r.f.home)
  try { db.exec("DELETE FROM metadata WHERE key GLOB 'round-delivery/v1/*'") }
  finally { db.close() }
  const view=await r.f.call('projectNotes',p)
  assert.equal(view.legacy,true)
  assert.equal(view.sentCount,0)
  const count=r.messages.length, focus=r.focused.length
  assert.equal((await r.api.botReceipts(p)).matched,2)
  assert.equal((await r.api.botReceipts(p)).matched,2)
  assert.equal((await r.f.call('projectNotes',p)).sentCount,1)
  assert.equal((await r.f.call('projectNotes',other.p)).sentCount,0)
  assert.equal(r.messages.length,count)
  assert.equal(r.focused.length,focus)
  assert.deepEqual(await readFile(file),before)
})

test('交办状态写入失败时一并回滚会话路由，不投递，修复后可以重新发送',async t=>{
  const r = await rig(t)
  const {p} = await r.file('2190')
  const db = await openState(r.f.home)
  try {
    db.exec(`CREATE TRIGGER stop_delivery BEFORE INSERT ON metadata
      WHEN NEW.key GLOB 'round-delivery/v1/*' BEGIN SELECT RAISE(ABORT,'模拟故障'); END`)
    await assert.rejects(r.api.botSend(p),/模拟故障/)
    assert.equal(r.messages.length,0)
    assert.equal(db.prepare("SELECT * FROM metadata WHERE key GLOB 'bot-chat/v1/*'").get(),undefined)
    assert.equal((await r.f.call('projectNotes',p)).rounds[0].locked,false)
    db.exec('DROP TRIGGER stop_delivery')
    assert.equal((await r.api.botSend(p)).status,'accepted')
    assert.equal(r.messages.length,1)
    assert.equal((await r.f.call('projectNotes',p)).sentCount,1)
  } finally { db.close() }
})

test('DEMO-01 创建独立练习副本，再次发送只打开原会话并保留已修改的代码',async t=>{
  const r = await rig(t)
  const p = {archiveId:demo.number,...lead}
  assert.equal((await r.api.botSend(p)).opened,true)
  const root = join(r.f.session.home,'本地练习','Bot协作',demo.number)
  assert.deepEqual(r.folders.map(w=>w.path),[await realpath(root)])
  const file = join(root,'Consult.js')
  const initial = await readFile(file,'utf8')
  assert.ok(initial.startsWith(demo.before))
  assert.equal(await readFile(join(root,'baseline','Consult.js'),'utf8'),initial)
  await writeFile(file,'// 已经开发')
  assert.equal((await r.api.botSend(p)).opened,true)
  assert.equal(await readFile(file,'utf8'),'// 已经开发')
  assert.equal(r.messages.length,1)
  assert.equal(r.chats.length,1)
  assert.deepEqual(r.focused,['chat-0','chat-0'])
})
