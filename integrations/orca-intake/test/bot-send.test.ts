import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { botActions } from '../src/bot-send'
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
  const faults = {loseReceipt:false, failFocus:false}
  const cli = async (args:string[]) => {
    assert.deepEqual(args.slice(-3),['--environment','local','--json'])
    const arg = (flag:string) => args[args.indexOf(flag)+1]
    function respond() {
      switch (args.slice(0,2).join(' ')) {
        case 'bot list': return {bots}
        case 'worktree ps': return {worktrees:folders,truncated:false}
        case 'repo add':
          folders.push({path:arg('--path'),address:{environment:'local',worktree:'folder:'+folders.length}})
          return {added:true}
        case 'worktree show': return {worktree:folders.find(w=>w.address.worktree===arg('--worktree'))}
        case 'terminal create': {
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
            orcaSessionId:chat,chat:{sessionId:chat},delivery:'admitted_submitted'}}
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
  return {f,file,folders,chats,messages,focused,terminals,faults,get api(){return botActions(f.session,demo,{cli})}}
}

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
  assert.match(r.messages[2].text,/独立验收/)
  assert.match(r.messages[2].text,/不派工、不改文件/)
})

test('连续交办、聚焦失败及重启后只打开原会话，空白首轮已交办后继续保存会生成第二轮',async t=>{
  const r = await rig(t)
  const {p} = await r.file('2183',true)
  r.faults.failFocus = true
  const [first,duplicate] = await Promise.all([r.api.botSend(p),r.api.botSend(p)])
  assert.equal(first.status,'accepted')
  assert.equal(first.opened,false)
  assert.equal(duplicate.opened,false)
  r.faults.failFocus = false
  await r.f.restart()
  assert.equal((await r.api.botOpen(p)).opened,true)
  assert.equal((await r.api.botSend(p)).opened,true)
  assert.equal(r.messages.length,1)
  const updated = await r.f.call('saveProjectNotes',{...p,notes:'保留导出'})
  assert.equal(updated.rounds.at(-1).number,2)
  await assert.rejects(r.api.botSend(p),/轮次已变化/)
  const next = {...p,stamp:updated.stamp,round:2}
  assert.equal((await r.api.botSend(next)).status,'accepted')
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
  const {stamp} = await r.f.call('projectNotes',p)
  const updated = await r.f.call('saveProjectNotes',{...p,stamp,notes:'待处理'})
  await assert.rejects(r.api.botSend({...p,stamp:updated.stamp,round:2}),/待核实/)
  assert.equal(r.messages.length,1)
  assert.equal(r.chats.length,1)
  assert.deepEqual(r.focused,Array(3).fill('chat-0'))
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
