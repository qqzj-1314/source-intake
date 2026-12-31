import test from 'node:test'
import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { directWorker } from '../src/direct-worker.ts'
import type { Workspace } from '../src/workspace.ts'

// Only the directory existence check is real. Orca and all workspace actions
// are simulated, including focus requests that would otherwise change tabs.
const root = realpathSync(process.cwd())
const prompt = '仅改工作副本。\n读取 "本轮说明" & 相关附件'
const local = ['--environment','local','--json']
const chat = {kind:'structured',sessionId:'session-42',handle:'orca_session_id:session-42'}
const term = {kind:'terminal',handle:'term_42'}
const journaled = {outcome:chat,prompt:{outcome:'journaled'}}
const handed = {outcome:term,prompt:{outcome:'handed-to-terminal'}}

function fixture(kind: 'folder' | 'worktree' = 'folder') {
  const id = kind === 'folder' ? 'folder:42' : 'repo::' + root
  const selector = kind === 'folder' ? id : 'id:' + id
  const ws = {id,kind,path:root,selector,added:false} satisfies Workspace
  const row = {id,kind,path:root,hostId:'local',address:{environment:'local',worktree:selector}}
  const calls: string[][] = []
  const reveals: unknown[] = []
  const replies: Record<string, unknown> = {
    'worktree ps': {worktrees:[row],truncated:false},
    'worktree show': {worktree:row},
    'agent installed': {agents:[{id:'codex'}]},
    'agent launch': {launch:{...journaled,worktreeId:id}},
    'chat rename': {sessionId:chat.sessionId},
    'terminal switch': {focus:{navigated:true}},
    'workspace.open': {opened:true},
  }
  const runtime = directWorker({
    cli: async args => {
      calls.push(args)
      const result = replies[args.slice(0,2).join(' ')]
      if (!result) throw Error('Unexpected CLI request')
      return {ok:true,result}
    },
    host: {host:{async call(method, params) {
      reveals.push([method,params])
      return replies[method]
    }}},
  })
  return {runtime,ws,replies,calls,reveals}
}

test('preflight and launch target the verified local selector with one verbatim Codex prompt', async () => {
  for (const kind of ['folder','worktree'] as const) {
    const {runtime,ws,calls} = fixture(kind)
    const target = await runtime.prepare(root)
    assert.deepEqual(target,ws)
    assert.deepEqual(await runtime.launch(target,prompt), {
      status:'accepted',worker:{kind:'structured',id:chat.sessionId,workspace:ws.id},
    })
    assert.deepEqual(calls,[
      ['worktree','ps',...local],
      ['worktree','show','--worktree',ws.selector,...local],
      ['agent','installed','--worktree',ws.selector,...local],
      ['agent','launch','--agent','codex','--worktree',ws.selector,'--focus','--prompt',prompt,...local],
    ])
  }
})

test('preflight refuses a workspace without Codex instead of changing provider', async () => {
  const {runtime,replies,calls} = fixture()
  replies['agent installed'] = {agents:[{id:'other',default:true}]}
  await assert.rejects(runtime.prepare(root),/Codex/)
  assert.equal(calls.some(args => args[1] === 'launch'),false)
})

test('mismatched workspace IDs and invalid handles cannot become reopenable receipts', async () => {
  const {runtime,ws,replies} = fixture('worktree')
  for (const result of [
    {prompt:journaled.prompt},
    {...journaled,worktreeId:ws.selector},
    {worktreeId:'other',launch:{...journaled,worktreeId:ws.id}},
    {worktreeId:ws.id,launch:{...journaled,worktreeId:'other'}},
    {...journaled,outcome:{...chat,sessionId:'wrong/id'}},
    {...journaled,outcome:{kind:'structured',handle:'handle-only'}},
    {...handed,outcome:{...term,handle:'not-a-terminal'}},
  ]) {
    replies['agent launch'] = result
    assert.deepEqual(await runtime.launch(ws,prompt),{status:'unknown'})
  }
})

test('an existing tab alone does not prove delivery of its prompt', async () => {
  const {runtime,ws,replies} = fixture()
  for (const result of [
    {outcome:chat}, {...journaled,prompt:handed.prompt},
    {...handed,prompt:journaled.prompt}, {...handed,prompt:{outcome:'pending'}},
  ]) {
    replies['agent launch'] = result
    const receipt = await runtime.launch(ws,prompt)
    assert.equal(receipt.status,'unknown')
    assert.equal(receipt.worker?.id,result.outcome.kind === 'structured' ? chat.sessionId : term.handle)
  }
})

test('view a named chat via its original workspace, never launch again on failed focus or changed identity', async () => {
  const {runtime,ws,replies,calls,reveals} = fixture()
  const receipt = await runtime.launch(ws,prompt)
  replies['chat rename'] = {sessionId:'different'}
  await runtime.name(receipt.worker!,'错误标题')
  assert.equal(receipt.worker?.title,undefined)
  replies['chat rename'] = {sessionId:chat.sessionId}
  await runtime.name(receipt.worker!,'需求 42 · 直接开发')
  const view = await runtime.view(root,receipt)
  assert.equal(view.opened,true)
  assert.match(view.message,/需求 42 · 直接开发/)
  assert.deepEqual(reveals,[['workspace.open',{workspaceId:ws.id}]])
  replies['workspace.open'] = {opened:false}
  assert.equal((await runtime.view(root,receipt)).opened,false)
  receipt.worker!.workspace = 'folder:different'
  assert.equal((await runtime.view(root,receipt)).opened,false)
  assert.equal(reveals.length,2)
  assert.equal(calls.filter(args => args[0] === 'agent').length,1)
})

test('unwrapped terminal receipt reopens only the original handle and requires confirmed navigation', async () => {
  const {runtime,ws,replies,calls,reveals} = fixture()
  replies['agent launch'] = {...handed,worktreeId:ws.id}
  const receipt = await runtime.launch(ws,prompt)
  assert.deepEqual(receipt,{status:'accepted',worker:{kind:'terminal',id:term.handle,workspace:ws.id}})
  assert.equal((await runtime.view(root,receipt)).opened,true)
  replies['terminal switch'] = {focus:{navigated:false}}
  const failed = await runtime.view(root,receipt)
  assert.equal(failed.opened,false)
  assert.match(failed.message,/term_42/)
  const focus = ['terminal','switch','--terminal',term.handle,...local]
  assert.deepEqual(calls.slice(1).filter(args => args[0] !== 'worktree'),[focus,focus])
  assert.deepEqual(reveals,[])
})
