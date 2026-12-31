import { test } from 'node:test'
import assert from 'node:assert/strict'
import { projectSummary } from '../src/prepare-summary'
import type { BatchView, StageFile } from '../src/prepare-types'

function batch(id: string, entry: string, names: string[]): BatchView {
  return {
    id, entry, kind:'local', at:'', state:'opened', message:'', requested:names,
    items:names.map(file => ({file, state:'written', encoding:'UTF-8', origin:'test', bytes:1, sha256:'a'})),
    canOpen:true, canRevert:true, canRetry:false, canApply:false, canPoll:false, ready:false,
    missing:[], discovered:[], unresolved:[],
  }
}

function originals(text: Record<string,string>) {
  return {raw: async (items: StageFile[]) => items.map(i => ({...i, data:Buffer.from(text[i.file])}))}
}

test('静态脚本与已导入类优先，略过公共脚本、下拉选项和明细查询', async () => {
  const entry = 'csp/app.stats.csp', script = 'scripts/stats.js'
  const job = batch('first', entry, [entry, 'scripts/common.js', script, 'web.StatsQuery.cls'])
  const store = originals({
    [entry]:'<script src="../scripts/common.js"></script>\n<script src="../scripts/stats.js?v=3"></script>',
    [script]:[
      'url:link+"?ClassName=web.Util&MethodName=GetTypeList",',
      '// serverCall("web.StatsQuery","OldList")',
      'url:link+"?ClassName=web.StatsQuery&MethodName=GetDetailList",',
      'url:link+"?ClassName=web.StatsQuery&MethodName=GetList",',
    ].join('\n'),
  })
  assert.deepEqual(await projectSummary([job],store), {batch:'first',entry,script,method:'web.StatsQuery.GetList'})
})

test('补入脚本后沿用原页面，排除已撤回或过期的批次，候选并列时留空', async () => {
  const page = batch('page','Queue.csp',['Queue.csp'])
  const extra = batch('script','Queue.js',['Queue.js'])
  const store = originals({'Queue.csp':'<script src="Queue.js"></script>',
    'Queue.js':'serverCall("web.Queue","GetOneList")\nserverCall("web.Queue","GetTwoList")'})
  const result = await projectSummary([extra, page], store)
  assert.equal(result?.batch,'page')
  assert.equal(result?.entry,'Queue.csp')
  assert.equal(result?.script,'Queue.js')
  assert.equal(result?.method,undefined)
  for (const prior of [{...page,stale:true},{...page,canOpen:false}])
    assert.equal((await projectSummary([extra,prior],store))?.entry,'Queue.js')
})

test('仅有公共脚本或原件暂不可读时，保留入口，不猜测方法', async () => {
  const job = batch('one','List.csp',['List.csp','common.js'])
  const result = await projectSummary([job],originals({'List.csp':'<script src="common.js"></script>',
    'common.js':'serverCall("web.Common","GetList")'}))
  assert.equal(result?.script,undefined)
  assert.equal(result?.method,undefined)
  assert.equal((await projectSummary([job],originals({})))?.entry,'List.csp')
})
