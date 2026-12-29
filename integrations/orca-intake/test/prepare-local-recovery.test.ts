import {test,type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {mkdir,readFile,writeFile,stat,readdir} from 'node:fs/promises'
import {setupRig} from './prepare-rig'
import type {ReadView,StageFile} from '../src/prepare-types'
import type {CaseHandle} from '../src/review-types'

async function localSetup(t:TestContext) {
  const x=await setupRig(t)
  const file=async(dir:string,name:string,content:string|Buffer)=>{
    const folder=join(x.f.parent,dir)
    await mkdir(folder,{recursive:true})
    const full=join(folder,name)
    await writeFile(full,content)
    return full
  }
  const append=(paths:string[],h:CaseHandle=x.h)=>{
    x.f.source.paths=paths
    return x.prep(h,'preparePick')
  }
  const preview=(h:CaseHandle,i:StageFile,extra={})=>x.f.call<ReadView>('prepareRead',
    {...h,file:i.file,sha256:i.sha256,...extra})
  return {...x,file,append,preview}
}

test('A25 三个本地文件跨目录追加、取消、切换行号、去重、异名同内容、同名冲突及跨院隔离',async t=>{
  const x=await localSetup(t)
  const a=await x.file('甲','Queue.js','\ufeff// 中文\r\nconst a=1\r\n')
  const b=await x.file('乙','Clock.js','// second\nconst b=2\n')
  const c=await x.file('乙','Export.js','// third\nconst c=3\n')
  const one=await x.append([a])
  assert.equal(one.local.length,1)
  const three=await x.append([b,c])
  assert.equal(x.f.source.initial,join(x.f.parent,'甲'))
  assert.equal(three.local.length,3)
  const canceled=await x.append([])
  assert.equal(x.f.source.initial,join(x.f.parent,'乙'))
  assert.deepEqual(canceled.local,three.local)
  assert.equal(canceled.revision,three.revision)
  for(const [i,item] of three.local.entries()){
    const view=await x.preview(x.h,item,{line:2})
    assert.equal(view.origin,[a,b,c][i])
    assert.equal(view.lines[2-view.start],['const a=1','const b=2','const c=3'][i])
    assert.equal(view.encoding,i===0?'UTF-8 BOM':'UTF-8')
  }
  const repeat=await x.file('丙','Duplicate.js',await readFile(a))
  const deduped=await x.append([repeat])
  assert.equal(deduped.local.length,3)
  assert.match(deduped.message!,/重复/)
  const other=await x.file('丁','Queue.js','// differs')
  const conflict=await x.append([other])
  assert.equal(conflict.local.length,4)
  assert.match(conflict.conflicts[0],/同名/)
  await assert.rejects(x.prep(x.h,'prepareImport',{entry:'Queue.js',revision:conflict.revision}),/同名/)
  const remove={file:'Queue.js',sha256:conflict.local[3].sha256}
  await assert.rejects(x.prep(x.h,'prepareRemove',{...remove,revision:three.revision}),/变化/)
  const clean=await x.prep(x.h,'prepareRemove',{...remove,revision:conflict.revision})
  assert.deepEqual(clean.local,three.local)
  await x.restart()
  const again=await x.f.select()
  assert.deepEqual((await x.append([],again)).local,three.local)
  assert.equal(x.f.source.initial,join(x.f.parent,'丁'))
  x.f.info.hospital='另一测试医院'
  const next=await x.f.select()
  assert.equal((await x.append([],next)).local.length,0)
  assert.equal(x.f.source.initial,undefined)
  assert.equal(x.state.puts.length,0)
})

test('A26 未知编码只允许只读核对原始字节，拒绝建档、导入和越界预览',async t=>{
  const x=await localSetup(t)
  const a=await x.file('甲','Unknown.js',Buffer.from([0xef,0xbb,0xbf,0xff,0]))
  const list=await x.append([a])
  const meta=list.local[0]
  assert.equal(meta.state,'unknown')
  const view=await x.preview(x.h,meta)
  assert.match(view.issue!,/十六进制/)
  assert.equal(view.lines.join(''),'efbbbfff00')
  await assert.rejects(x.preview(x.h,meta,{file:'Other.js'}),/变化/)
  await assert.rejects(x.prep(x.h,'prepareImport',{entry:meta.file,revision:list.revision}),/编码/)
  assert.equal((await x.f.call('recent')).rows.length,0)
})

for(const crash of ['afterApply','afterImport','beforeOpen']){
  test('A27 本地导入在 '+crash+' 中断，重启只对账和打开，撤销后仍能找回原版',async t=>{
    const x=await localSetup(t)
    const bytes=Buffer.from('\ufeff// 测试中文\r\nconst marker = 8;\r\n')
    const a=await x.file('甲','Queue.js',bytes)
    const list=await x.append([a])
    const real=x.deps.importer.apply.bind(x.deps.importer)
    let applied=0
    x.deps.importer.apply=(...args)=>{applied++;return real(...args)}
    x.state.breakAt=crash
    await assert.rejects(x.prep(x.h,'prepareImport',{entry:'Queue.js',revision:list.revision}),new RegExp(crash))
    assert.equal(applied,1)
    assert.equal(x.state.opens.length,0)
    x.state.breakAt=''
    await x.restart()
    const recent=await x.f.call('recent')
    assert.equal(recent.rows.length,1)
    const row=recent.rows[0]
    const h={epoch:x.h.epoch,key:row.key,hospital:row.info.hospital,archiveId:row.archiveId,version:row.version}
    const before=await x.prep(h)
    assert.ok(!before.ready&&before.batches[0].canRetry)
    const j=before.batches[0]
    const target=join(row.root,j.items[0].target!)
    const previous=await stat(target,{bigint:true})
    const opts={batch:j.id}
    const resumed=await x.prep(h,'prepareResume',opts)
    const b=resumed.batches[0]
    assert.equal(b.state,'opened',b.message)
    assert.ok(b.canRevert)
    assert.equal(applied,1)
    assert.equal(x.state.opens.length,1)
    assert.equal(x.state.puts.length,0)
    assert.equal((await stat(target,{bigint:true})).mtimeNs,previous.mtimeNs)
    assert.deepEqual(await readFile(target),bytes)
    assert.equal((await readdir(join(row.root,'.source-intake','batches'))).length,1)
    await x.prep(h,'prepareResume',opts)
    assert.equal(applied,1)
    assert.equal(x.state.opens.length,1)
    const same=await x.preview(h,b.items[0],{...opts,mode:'diff'})
    assert.match(same.issue!,/字节相同/)
    await assert.rejects(x.prep(h,'prepareRevert',opts),/确认/)
    const reverted=await x.prep(h,'prepareRevert',{...opts,confirmed:true})
    assert.equal(reverted.batches[0].state,'reverted')
    await assert.rejects(stat(target),{code:'ENOENT'})
    assert.deepEqual(await readFile(a),bytes)
    assert.deepEqual(await readFile(join(row.root,'.source-intake','batches',b.batchId!,'originals','0001_0001.bin')),bytes)
    assert.match((await x.preview(h,b.items[0],opts)).lines[0],/测试中文/)
  })
}

test('A27 导入后手动改动，差异可查，撤销拒绝移动修改，原文件保留',async t=>{
  const x=await localSetup(t)
  const a=await x.file('甲','Queue.js','const version = 1;\n')
  const list=await x.append([a])
  const r=await x.prep(x.h,'prepareImport',{entry:'Queue.js',revision:list.revision})
  const b=r.batches[0]
  assert.equal(b.state,'opened',b.message)
  const target=join(r.root!,b.items[0].target!)
  await writeFile(target,'const version = 2;\n')
  const v=await x.preview(r.handle,b.items[0],{batch:b.id,mode:'diff'})
  assert.match(JSON.stringify(v.diff),/version = 2/)
  const stop=await x.prep(r.handle,'prepareRevert',{batch:b.id,confirmed:true})
  assert.equal(stop.batches[0].state,'blocked')
  assert.ok(!stop.ready)
  assert.equal(await readFile(target,'utf8'),'const version = 2;\n')
  assert.equal(await readFile(a,'utf8'),'const version = 1;\n')
})
