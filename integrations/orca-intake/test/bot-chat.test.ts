import assert from 'node:assert/strict'
import test from 'node:test'
import { botRuntime } from '../src/bot-chat.ts'

const bot = {id:'11111111-1111-4111-8111-111111111111', name:'研发主管', paused:false}
const id = '22222222-2222-4222-8222-222222222222'
const chat = {id, home:false, closed:false}
const handle = 'term_test_sender'
const selector = 'folder:selected'
const title = 'DEMO-01 · 会诊筛选'
const task = '第一次修改\n项目目录含空格 & 引号 "'
const lookup = ['bot','chats','--bot',bot.id,'--all']
const close = ['terminal','close','--terminal',handle]
const send = ['agent','send','orca_session_id:'+id,task]
const open = ['bot','chats','open',id,'--bot',bot.id,'--focus']
const focus = {bot:bot.name, chatId:id, sessionId:id, focused:true}
const receipt = {kind:'chat', orcaSessionId:id, requestId:'request-42', delivery:'admitted_submitted', chat:{sessionId:id}}

// Record raw argv so a CLI error (including optional cleanup) cannot hide a wrong target.
function mock(reply: (args: string[]) => unknown) {
  const calls: string[][] = []
  const api = botRuntime({async cli(args) {
    calls.push(args)
    return {ok:true, result:reply(args.slice(0,-3))}
  }})
  return {api, commands() {
    for (const args of calls) assert.deepEqual(args.slice(-3), ['--environment','local','--json'])
    return calls.map(args => args.slice(0,-3))
  }}
}

test('bot list exposes only routing fields and rejects ambiguous or malformed entries', async () => {
  const other = {id:'another', name:'任务分发', paused:true}
  const {api,commands} = mock(() => ({bots:[{...bot,specialty:'private',chats:[chat]},other]}))
  assert.deepEqual(await api.list(), [bot,other])
  assert.deepEqual(commands(), [['bot','list']])
  for (const bad of [bot, {...other,id:'--bot'}, {...other,name:'假\n名'}, {...other,paused:0}]) {
    await assert.rejects(mock(() => ({bots:[bot,bad]})).api.list())
  }
})

function bootstrap(chats: unknown, patch: Record<string,unknown> = {}) {
  return mock(args => {
    switch (args.slice(0,2).join(' ')) {
      case 'terminal create': return {terminal:{handle}}
      case 'orchestration send': return {message:{
        from_handle:handle, to_handle:'orca_session_id:'+id, subject:args[args.indexOf('--subject')+1], ...patch,
      }}
      case 'bot chats': return chats
      case 'chat rename': return {sessionId:id}
      case 'terminal close': return {closed:true}
      default: throw Error('unexpected command')
    }
  })
}

test('new chat uses an isolated sender and receipt, not the title or Home Chat', async () => {
  const {api,commands} = bootstrap({bot:bot.name, chats:[
    {id:'home',home:true,closed:false,title}, {id:'another',home:false,closed:false,title}, chat,
  ]})
  assert.equal(await api.create(bot, selector, title), id)
  const [start,mail,verify,rename,cleanup,...extra] = commands()
  assert.deepEqual(start.slice(0,4), ['terminal','create','--worktree',selector])
  assert.deepEqual(mail.slice(0,10), ['orchestration','send','--from',handle,'--to','bot:'+bot.id,'--chat','new','--type','handoff'])
  assert.ok(mail.includes('--subject') && mail.includes('--body') && mail.includes('--full'))
  assert.doesNotMatch(mail.join(' '), /DEMO-01|会诊筛选|folder:selected/)
  assert.deepEqual(verify, lookup)
  assert.deepEqual(rename, ['chat','rename','--session',id,'--name',title])
  assert.deepEqual(cleanup, close)
  assert.deepEqual(extra, [])
})

test('a mismatched bot or chat never falls back to Home or another chat', async () => {
  for (const result of [
    {bot:'需求分析师',chats:[chat]}, {bot:bot.name,chats:[chat,chat]},
    {bot:bot.name,chats:[{...chat,id:'other'}]}, {bot:bot.name,chats:[{...chat,home:true}]},
    {bot:bot.name,chats:[{...chat,closed:true}]},
    {bot:bot.name,chats:[{id,home:false}]}, {bot:bot.name,chats:[{id,closed:false}]},
  ]) {
    const {api,commands} = bootstrap(result)
    await assert.rejects(api.create(bot, selector, title))
    assert.deepEqual(commands().slice(2), [lookup,close])
  }
})

test('bad sender, recipient or subject aborts and closes only the dedicated sender', async () => {
  for (const patch of [{from_handle:'term_user'}, {to_handle:'term_user'}, {subject:'other'}]) {
    const {api,commands} = bootstrap({bot:bot.name,chats:[chat]}, patch)
    await assert.rejects(api.create(bot, selector, title))
    assert.deepEqual(commands().slice(2), [close])
  }
  const invalid = mock(() => ({terminal:{handle:'orca_session_id:'+id}}))
  await assert.rejects(invalid.api.create(bot, selector, title))
  assert.equal(invalid.commands().length, 1)
})

test('send checks both session IDs, admission, kind and request ID; no retries on uncertainty', async () => {
  for (const [delivery,status] of [['admitted_submitted','accepted'],['admitted_queued','queued']]) {
    const {api,commands} = mock(() => ({status:'accepted',receipt:{...receipt,delivery}}))
    assert.deepEqual(await api.send(id,task), {status,requestId:receipt.requestId})
    assert.deepEqual(commands(), [send])
  }
  for (const result of [
    {status:'accepted'}, {status:'failed',receipt},
    ...[{kind:'terminal'}, {requestId:''}, {orcaSessionId:'other'}, {chat:{sessionId:'other'}}, {delivery:'pending'}]
      .map(patch => ({status:'accepted',receipt:{...receipt,...patch}})),
  ]) {
    const {api,commands} = mock(() => result)
    assert.deepEqual(await api.send(id,task), {status:'unknown'})
    assert.deepEqual(commands(), [send])
  }
  const lost = mock(() => {throw Error('private message')})
  await assert.rejects(lost.api.send(id,task), e => e instanceof Error && !e.message.includes('private'))
  assert.deepEqual(lost.commands(), [send])
})

test('only a matching focused bot chat counts as opened', async () => {
  for (const patch of [{}, {bot:'其他'}, {chatId:'other'}, {sessionId:'other'}, {focused:false}]) {
    const {api,commands} = mock(() => ({...focus,...patch}))
    assert.equal(await api.open(bot,id), Object.keys(patch).length === 0)
    assert.deepEqual(commands(), [open])
  }
})
