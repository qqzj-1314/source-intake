import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {join} from 'node:path'
import {readFile,writeFile} from 'node:fs/promises'
import {deskFixture} from './desk-fixture'
import {setupRig} from './prepare-rig'
import {PASTE_JSON_BYTES,PASTE_PART_BYTES as partSize,type PreparationView,type ReadView} from '../src/prepare-types'

const page='csp/dhcem.consultstatis.csp'
const script='scripts/dhcnewpro/dhcem/consultstatis.js'
const cls='web.DHCEMConsultStatisQuery.cls'
const css='styles/consult.css'
const missing='web.SessionEvents.cls'
const declaration='\ufeffClass web.DHCEMConsultStatisQuery Extends %RegisteredObject\r\n{\r\n}\r\n'

function transfers(f:Awaited<ReturnType<typeof deskFixture>>){
  async function begin(bytes:number,file=page){
    const params={...f.handle,revision:0,file}
    const {upload}=await f.call<{upload:string}>('preparePasteBegin',{...params,bytes})
    assert.ok(typeof upload==='string'&&upload)
    return {...params,upload}
  }
  async function send(data:Buffer,file=page){
    const pending=await begin(data.length,file)
    for(let offset=0;offset<data.length;offset+=partSize){
      const chunk=data.subarray(offset,offset+partSize)
      const result=await f.call('preparePastePart',{upload:pending.upload,offset,data:chunk.toString('base64')})
      assert.equal(result.next,offset+chunk.length)
    }
    return pending
  }
  return {begin,send}
}

test('粘贴分片按字节拼接，保留 BOM、跨片字符和换行，只能提交一次',async t=>{
  const f=await deskFixture(t)
  const data=Buffer.from('\ufeff'+'a'.repeat(partSize-4)+'中🙂\r\n')
  const pending=await transfers(f).send(data)
  assert.deepEqual((await f.call('prepareGet',f.handle)).local,[])
  const staged=await f.call<PreparationView>('preparePaste',pending)
  assert.equal(staged.local.length,1)
  const [item]=staged.local
  assert.equal(item.encoding,'UTF-8 BOM')
  assert.equal(item.bytes,data.length)
  assert.equal(item.sha256,createHash('sha256').update(data).digest('hex'))
  await assert.rejects(f.call('preparePaste',{...pending,revision:staged.revision}))
  assert.equal((await f.call('prepareGet',f.handle)).revision,staged.revision)
})

test('缺片、乱序、非法编码、超长分片或取消后不能加入清单',async t=>{
  const f=await deskFixture(t)
  const {begin,send}=transfers(f)
  const data=Buffer.alloc(partSize,97).toString('base64')
  const half=await begin(partSize+1)
  await f.call('preparePastePart',{upload:half.upload,offset:0,data})
  await assert.rejects(f.call('preparePaste',half))
  // YR== 与 YQ== 解码结果相同，前者不是规范 Base64。
  for(const [bytes,offset,chunk] of [[partSize*2,partSize,data],[partSize+1,0,data+'YQ=='],[1,0,'YR==']] as const){
    const {upload}=await begin(bytes)
    await assert.rejects(f.call('preparePastePart',{upload,offset,data:chunk}))
  }
  const cancelled=await send(Buffer.from('cancel'))
  await f.call('preparePasteCancel',{upload:cancelled.upload})
  await assert.rejects(f.call('preparePaste',cancelled))
  assert.deepEqual((await f.call('prepareGet',f.handle)).local,[])
})

test('分片绑定文件、单据、医院和清单版本，不能改投或套用新版本',async t=>{
  const f=await deskFixture(t)
  const {send}=transfers(f)
  const data=Buffer.from('original')
  await assert.rejects(f.call('preparePaste',{...await send(data),file:script}))
  for(const field of ['number','hospital'] as const){
    const pending=await send(data)
    const prior=f.info[field]
    f.info[field]+='2'
    const other=await f.select()
    await assert.rejects(f.call('preparePaste',{...pending,...other}))
    assert.deepEqual((await f.call('prepareGet',other)).local,[])
    f.info[field]=prior
  }
  const stale=await send(data)
  const current=await f.call('prepareCandidates',{...f.handle,revision:0,files:[script]})
  await assert.rejects(f.call('preparePaste',{...stale,revision:current.revision}))
  const view=await f.call('prepareGet',f.handle)
  assert.deepEqual(view.local,[])
  assert.deepEqual(view.candidates,[script])
})

test('分片粘贴仍校验字节上限、UTF-8、控制字符、路径和类声明',async t=>{
  const f=await deskFixture(t)
  const {begin,send}=transfers(f)
  for(const bytes of [0,1.5,16*1024*1024+1])await assert.rejects(begin(bytes))
  await assert.rejects(f.call('preparePaste',{...await send(Buffer.from('source')),text:'other'}))
  for(const [file,data] of [[page,Buffer.from([0xc3,0x28])],[page,Buffer.from('a\0b')],
    ['../bad.js',Buffer.from('oops')],[cls,Buffer.from('Class web.Other\n{}')]] as const){
    await assert.rejects(async()=>f.call('preparePaste',await send(data,file)))
  }
  assert.deepEqual((await f.call('prepareGet',f.handle)).local,[])
})

test('无设备和开发核对时可保存本单待补路径，重启后仍能逐个粘贴并预览',async t=>{
  const f=await deskFixture(t)
  const files=[page,script,cls,missing]
  const names=await f.call<PreparationView>('prepareCandidates',{...f.handle,revision:0,files:[...files,cls.toLowerCase()]})
  assert.deepEqual(names.candidates,files)
  assert.deepEqual(names.local,[])
  await assert.rejects(f.call('prepareImport',{...f.handle,revision:names.revision,entry:page}),/已选文件/)
  const text=' \r\n\t<title>会诊统计</title>\r\n   '
  const one=await f.call<PreparationView>('preparePaste',{...f.handle,revision:names.revision,file:page,text,origin:'C:/bogus'})
  const two=await f.call<PreparationView>('preparePaste',{...f.handle,revision:one.revision,file:'',text:declaration})
  assert.deepEqual(two.local.map(i=>i.file),[page,cls])
  assert.deepEqual(two.local.map(i=>i.origin),['手工粘贴','手工粘贴'])
  assert.deepEqual(two.local.map(i=>i.encoding),['UTF-8','UTF-8 BOM'])
  await f.restart()
  const h=await f.select()
  const stored=await f.call<PreparationView>('prepareGet',h)
  assert.deepEqual(stored.local,two.local)
  assert.deepEqual(stored.candidates,files)
  const preview=await f.call<ReadView>('prepareRead',{...h,file:page,sha256:stored.local[0].sha256})
  assert.deepEqual(preview.lines,text.split('\r\n'))
  assert.equal((await f.call('recent')).rows.length,0)
  const cleared=await f.call<PreparationView>('prepareCandidates',{...h,revision:stored.revision,files:[]})
  assert.deepEqual(cleared.candidates,[])
  assert.deepEqual(cleared.local,stored.local)
})

test('本机选择与粘贴共同导入，原件与工作副本保持字节，未补项和冲突不丢失',async t=>{
  const x=await setupRig(t)
  const files=[page,script,cls,css,missing]
  let list=await x.prep(x.h,'prepareCandidates',{revision:0,files})
  const code=['\ufeff<title>会诊统计</title>\r\n','  // 中 文\r\nconst a = 1;\r\n',declaration,'.a { color: red; }\n']
  const picked=join(x.f.parent,'example.js')
  await writeFile(picked,'// from disk')
  x.f.source.paths=[picked]
  list=await x.prep(x.h,'preparePick')
  for(const [i,file] of [page,script,'DHCEMConsultStatisQuery.cls',css].entries()){
    list=await x.prep(x.h,'preparePaste',{revision:list.revision,file,text:code[i]})
  }
  x.f.source.paths=[]
  await x.prep(x.h,'preparePick')
  assert.equal(x.f.source.initial,x.f.parent)
  const result=await x.prep(x.h,'prepareImport',{entry:page,revision:list.revision})
  const b=result.batches[0]
  assert.equal(b.state,'opened',b.message)
  assert.equal(b.kind,'local')
  assert.deepEqual(x.state.opens,['frontend/'+page])
  assert.deepEqual(b.requested,['example.js',page,script,cls,css])
  assert.deepEqual(result.local,[])
  assert.deepEqual(result.candidates,[missing])
  for(const [i,item] of b.items.slice(1).entries()){
    const expected=['frontend/'+page,'frontend/'+script,'backend/web/'+cls,'frontend/'+css][i]
    assert.equal(item.target,expected)
    assert.equal(item.origin,'手工粘贴')
    assert.deepEqual(await readFile(join(result.root!,item.target!)),Buffer.from(code[i]))
    const slot=String(i+2).padStart(4,'0')
    assert.deepEqual(await readFile(join(result.root!,'.source-intake','batches',b.batchId!,'originals',slot+'_'+slot+'.bin')),Buffer.from(code[i]))
  }
  const current=join(result.root!,'frontend',script)
  await writeFile(current,'// modified')
  const again=await x.prep(result.handle,'prepareCandidates',{files:[script,missing],revision:result.revision})
  const newer=await x.prep(result.handle,'preparePaste',{file:script,text:'// new',revision:again.revision})
  const blocked=await x.prep(result.handle,'prepareImport',{entry:script,revision:newer.revision})
  assert.equal(blocked.batches[0].state,'blocked')
  assert.deepEqual(blocked.candidates,[script,missing])
  assert.equal(await readFile(current,'utf8'),'// modified')
  assert.deepEqual(x.state.puts,[])
})

test('不接受无效路径、控制符、错误类声明、超长粘贴或过期版本，保留原选择',async t=>{
  const f=await deskFixture(t)
  const h={...f.handle,revision:0}
  for(const file of ['../bad.js','C:/bad.js','scripts/CON.js','.git/demo.js','/tmp/test.js','a.ts','dir/web.Cl.cls']){
    await assert.rejects(f.call('prepareCandidates',{...h,files:[page,file]}))
    await assert.rejects(f.call('preparePaste',{...h,file,text:declaration}))
  }
  await assert.rejects(f.call('prepareCandidates',{...h,files:Array.from({length:41},(_,i)=>i+'.csp')}),/40/)
  for(const text of ['',' \t\n','a\0b','\uD800','// \u202e','测'.repeat(PASTE_JSON_BYTES/3)])
    await assert.rejects(f.call('preparePaste',{...h,file:page,text}))
  await assert.rejects(f.call('preparePaste',{...h,file:'',text:'<title>Page</title>'}),/文件名/)
  await assert.rejects(f.call('preparePaste',{...h,file:cls,text:'Class web.Other\n{}'}),/声明不一致/)
  await assert.rejects(f.call('preparePaste',{...h,file:cls,text:declaration+'Class web.Other\n{}'}),/唯一/)
  const one=await f.call<PreparationView>('preparePaste',{...h,file:page,text:'ok'})
  await assert.rejects(f.call('prepareCandidates',{...h,files:[script]}),/变化/)
  await assert.rejects(f.call('preparePaste',{...h,file:script,text:'stale'}),/变化/)
  await assert.rejects(f.call('preparePaste',{...h,epoch:'expired',revision:one.revision,file:script,text:'stale'}))
  assert.deepEqual((await f.call('prepareGet',f.handle)).local,one.local)
})

test('同路径重复粘贴去重，异路径同内容可并存，同名冲突可移除',async t=>{
  const f=await deskFixture(t)
  const paste=(revision:number,file:string,text:string)=>f.call<PreparationView>('preparePaste',{...f.handle,revision,file,text})
  const one=await paste(0,script,'// same')
  const again=await paste(one.revision,script,'// same')
  assert.deepEqual(again.local,one.local)
  const pair=await paste(again.revision,'other/consultstatis.js','// same')
  assert.equal(pair.local.length,2)
  const conflict=await paste(pair.revision,script,'// different')
  assert.match(conflict.conflicts[0],/同名/)
  await assert.rejects(f.call('prepareImport',{...f.handle,entry:script,revision:conflict.revision}),/同名/)
  const duplicate=await paste(conflict.revision,script.toUpperCase(),'// same')
  assert.deepEqual(duplicate.local,conflict.local)
  const clean=await f.call<PreparationView>('prepareRemove',{...f.handle,file:script,sha256:conflict.local[2].sha256,revision:duplicate.revision})
  assert.deepEqual(clean.local,pair.local)
  assert.deepEqual(clean.conflicts,[])
})

test('不同单据、医院和材料隔离，更新候选和新增粘贴不会重新挂接旧材料',async t=>{
  const f=await deskFixture(t)
  const names=await f.call<PreparationView>('prepareCandidates',{...f.handle,files:[page],revision:0})
  const first=await f.call<PreparationView>('preparePaste',{...f.handle,file:page,text:'original',revision:names.revision})
  for(const field of ['number','hospital'] as const){
    const prior=f.info[field]
    f.info[field]+='2'
    const other=await f.call<PreparationView>('prepareGet',await f.select())
    assert.deepEqual(other.local,[])
    assert.deepEqual(other.candidates,[])
    f.info[field]=prior
  }
  f.info.summary+=' 新要求'
  const h=await f.select()
  const changed=await f.call<PreparationView>('prepareGet',h)
  assert.deepEqual(changed.local,[])
  assert.deepEqual(changed.candidates,[])
  await assert.rejects(f.call('prepareRead',{...h,file:page,sha256:first.local[0].sha256}),/材料/)
  const fresh=await f.call<PreparationView>('prepareCandidates',{...h,revision:changed.revision,files:[script]})
  assert.deepEqual(fresh.local,[])
  assert.deepEqual(fresh.candidates,[script])
  f.info.summary+=' 再次更新'
  const final=await f.call<PreparationView>('preparePaste',{...await f.select(),file:css,text:'h1{}',revision:fresh.revision})
  assert.deepEqual(final.candidates,[])
  assert.deepEqual(final.local.map(i=>i.file),[css])
})
