import {test} from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {mkdir,stat,readFile,writeFile} from 'node:fs/promises'
import {performance} from 'node:perf_hooks'
import {setupRig} from './prepare-rig'
import {js,page,cls,scenarios} from './prepare-cases'

test('A28 预标注的 4 条正常和 6 条异常，端到端回放',{timeout:280000},async t=>{
  const log=[] as Record<string,unknown>[]
  for(const input of scenarios)await t.test(input.id+' '+input.description,async sub=>{
    const x=await setupRig(sub)
    const {id,files,entry,expect,forbidden}=input
    let start=performance.now(),actual='',steps=0,ready=false
    const existing=id==='N4'||id==='E5'
    const archive=existing?await x.f.archive():undefined
    const handle={...archive??x.h,reviewDigest:x.h.reviewDigest}
    if(id==='E1'){
      const one={...x.menu,file:page,script:'',name:'列表显示检查提示',permission:''}
      await x.call('locateMenus',{catalogRevision:0,menus:[one,{...one,id:'second',params:'type=2'}]})
      const matches=await x.get()
      assert.equal(matches.result.candidates.length,2)
      assert.equal(matches.result.entry,'')
      assert.equal(matches.frozen,undefined)
      actual='choose'
    }else if(id==='E2'){
      const {analysis}=await x.mapped(js,[])
      assert.ok(!analysis.result.complete&&analysis.result.firstRound)
      await assert.rejects(x.freeze(analysis),/核对/)
      actual='confirm'
    }else{
      const op=await x.authorize(entry,files.length?files:[js],handle)
      const prior=(await x.f.call('recent')).rows
      assert.equal(prior.length,existing?1:0)
      const edit='// 本机已有修改，禁止覆盖'
      if(id==='E5'){
        await mkdir(join(prior[0].root,'frontend/csp/med'),{recursive:true})
        await writeFile(join(prior[0].root,'frontend',js),edit)
      }
      if(id==='E3')x.state.target.online=false
      if(id==='E4')x.state.missing.add(js)
      if(id==='E6')x.state.target.namespace='WRONG'
      start=performance.now()
      steps++
      const r=await op.start()
      assert.ok(r.root,'单击开始后必须留档')
      const batch=r.batches[0]
      actual=batch.state
      ready=r.ready
      assert.equal((await x.f.call('recent')).rows.length,1)
      if(existing)assert.equal(r.root,prior[0].root)
      if(id.startsWith('N')){
        assert.equal(r.ready,true,JSON.stringify(batch))
        assert.equal(x.state.opens.length,1)
        assert.equal(x.state.opens[0],'frontend/'+entry)
        assert.equal(x.state.puts.length,1)
        assert.equal(batch.ack,'confirmed')
        assert.deepEqual(new Set(batch.items.map(i=>i.file)),new Set(files))
        for(const name of files){
          const dest=name===cls?'backend/web/'+cls:'frontend/'+name
          assert.equal(await readFile(join(r.root,dest),'utf8'),x.source.get(name))
        }
        assert.ok(batch.batchId)
        await stat(join(r.root,'.source-intake','batches',batch.batchId,'manifest.json'))
      }else{
        assert.ok(!ready)
        if(id==='E5')assert.equal(await readFile(join(r.root,'frontend',js),'utf8'),edit)
        if(id==='E4'){
          assert.deepEqual(batch.missing,[js])
          actual='missing'
          x.state.missing.clear()
          await assert.rejects(x.prep(r.handle,'prepareSupplement',{batch:batch.id,files:[page],confirmed:true}),/缺项/)
          const filled=await x.prep(r.handle,'prepareSupplement',{batch:batch.id,files:[js],confirmed:true})
          assert.deepEqual(x.state.puts[1],[js])
          assert.equal(filled.batches.length,2)
          assert.equal(filled.batches[0].parent,batch.id)
          assert.ok(filled.ready,JSON.stringify(filled.batches))
        }else assert.equal(x.state.opens.length,0)
      }
    }
    assert.equal(actual,expect)
    assert.equal(x.state.puts.flat().some(name=>forbidden.includes(name)),false)
    assert.deepEqual(new Set(x.state.puts[0]??[]),new Set(files))
    if(!files.length)assert.equal(x.state.puts.length,0)
    if(id.startsWith('N'))assert.equal(steps,1)
    log.push({...input,actual,ready,starts:steps,requests:x.state.puts,opened:x.state.opens,elapsedMs:Math.round(performance.now()-start)})
  })
  assert.equal(log.length,10)
  if(process.env.RECORD_TRIAL_EVIDENCE==='1'){
    await writeFile('evidence/p2c-replay.json',JSON.stringify({source:'synthetic',transport:'injected',
      note:'使用本地真实导入引擎、隔离客户端替身和文件存在性检查。耗时不代表院端速度。',cases:log},null,2)+'\n')
  }
})
