import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,readFile,realpath,rm,stat} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'

// Exercise the shipped worker, Python runtime and HTTP server together. No GUI,
// account credentials, real hospital connection or installed desktop host.
test('独立工作台通过 HTTP 建档、分轮、粘贴、重开和撤回，保留地图与项目资料',async t=>{
  const home=await realpath(await mkdtemp(join(tmpdir(),'intake-web-')))
  const saved=new Map(['LOCALAPPDATA','IMEDWAY_GATEWAY_KEY','IMEDWAY_BOS_TOKEN'].map(k=>[k,process.env[k]]))
  let app
  t.after(async()=>{
    try{await app?.close()}finally{
      for(const [k,value] of saved){
        if(value===undefined)delete process.env[k]
        else process.env[k]=value
      }
      await rm(home,{recursive:true,force:true,maxRetries:3})
    }
  })
  process.env.LOCALAPPDATA=home
  delete process.env.IMEDWAY_GATEWAY_KEY
  delete process.env.IMEDWAY_BOS_TOKEN
  const {startWorkbench}=await import('../../../universal/web.mjs')
  const opened=[]
  const openFile=async(root,relative)=>{opened.push([root,relative])}
  async function start(){
    app=await startWorkbench({openFile})
    const url=new URL(app.url)
    assert.equal(url.hostname,'127.0.0.1')
    const token=new URLSearchParams(url.hash.slice(1)).get('token')
    assert.ok(token)
    return async(name,input={})=>{
      const response=await fetch(url.origin+'/api/'+name,{
        method:'POST',redirect:'error',body:JSON.stringify(input),
        headers:{Origin:url.origin,Authorization:'Bearer '+token,'Content-Type':'application/json'}
      })
      const body=await response.json()
      assert.equal(response.status,200,name+' · '+(body.error||response.status))
      assert.equal(body.ok,true)
      return body.result
    }
  }
  let api=await start()
  const initial=await api('settings')
  assert.equal(initial.configured,false)
  const baseDir=join(home,'工作项目')
  const settings=await api('saveSettings',{epoch:initial.epoch,account:'合成账号',acceptor:'',baseDir})
  assert.equal(settings.baseDir,baseDir)
  const call=(name,data={})=>api(name,{...data,epoch:settings.epoch})
  assert.deepEqual((await call('recent')).rows,[])
  const {checks}=await call('diagnostics')
  for(const name of ['本机记录','源码导入']){
    const item=checks.find(item=>item.name===name)
    assert.ok(item?.ok,name+' · '+item?.detail)
  }
  async function map(){
    const first=await call('sourceMapList')
    assert.equal(first.reference,true)
    assert.equal(first.total,832)
    const rows=[...first.rows]
    while(rows.length<first.total){
      const page=await call('sourceMapList',{stamp:first.stamp,offset:rows.length})
      assert.equal(page.stamp,first.stamp)
      assert.ok(page.rows.length)
      rows.push(...page.rows)
    }
    assert.equal(new Set(rows.map(row=>row.path)).size,832)
    const row=rows.find(r=>r.ids.includes(60335))
    assert.equal(row.caption,'采血排队')
    return {row,stamp:first.stamp}
  }
  const {row,stamp}=await map()
  const {id,caption,area,terms,ids,variants,description}=row
  const edit={id,caption,area,terms,ids,variants,description,tags:['离线演示']}
  assert.equal((await call('sourceMapSave',{stamp,edits:[edit]})).changed,1)
  assert.equal((await call('directoryOverview')).source,undefined)

  const hospital='示例医院'
  const preview=await call('manual',{number:'LOCAL-01',hospital,title:'检索列表',summary:'按名称筛选'})
  const project=await call('file',{key:preview.key,hospital,projectName:'手工项目',selected:[]})
  const {root,archiveId,key,version}=project
  assert.equal(root,join(baseDir,hospital,'手工项目'))
  const handle={archiveId,version,key,hospital}
  const notes=await call('projectNotes',handle)
  const first=await call('saveProjectNotes',{...handle,stamp:notes.stamp,notes:'第一版需求'})
  const second=await call('saveProjectNotes',{...handle,stamp:first.stamp,notes:'第二版需求'})
  assert.deepEqual(second.rounds.map(item=>item.name),['第一次修改','第二次修改'])
  const read=(...parts)=>readFile(join(root,...parts),'utf8')
  assert.equal(await read('requirements','第一次修改','修改说明.md'),'第一版需求')
  assert.equal(await read('requirements','第二次修改','修改说明.md'),'第二版需求')
  await call('openCase',handle)
  await call('openProjectRound',{...handle,round:2})
  assert.deepEqual(opened,[[root,'需求说明.md'],[root,'requirements/第二次修改/README.md']])

  const file='csp/Example.csp',text='<title>示例列表</title>\r\n'
  const view=await call('prepareGet',handle)
  const draft=await call('preparePaste',{...handle,revision:view.revision,file,text})
  assert.equal(draft.local[0].origin,'手工粘贴')
  const previewFile=await call('prepareRead',{...handle,file,sha256:draft.local[0].sha256})
  assert.deepEqual(previewFile.lines,text.split('\r\n'))
  const imported=await call('prepareImport',{...handle,revision:draft.revision,entry:file})
  const batch=imported.batches[0]
  assert.equal(batch.state,'opened',batch.message)
  assert.equal(batch.kind,'local')
  const target='frontend/'+file
  assert.equal(await read(target),text)
  assert.deepEqual(opened.at(-1),[root,target])

  await app.close()
  api=await start()
  const restored=await api('settings')
  assert.equal(restored.baseDir,baseDir)
  assert.equal(restored.epoch,settings.epoch)
  assert.deepEqual((await map()).row.tags,edit.tags)
  assert.equal((await call('recent')).rows[0].archiveId,archiveId)
  assert.equal((await call('projectNotes',handle)).notes,'第二版需求')
  assert.equal((await call('prepareGet',handle)).batches[0].id,batch.id)
  const reverted=await call('prepareRevert',{...handle,batch:batch.id,confirmed:true})
  assert.equal(reverted.batches[0].state,'reverted')
  await assert.rejects(stat(join(root,target)),{code:'ENOENT'})
  assert.equal(await read('.source-intake','batches',batch.batchId,'originals','0001_0001.bin'),text)
  assert.equal(await read('requirements','第一次修改','修改说明.md'),'第一版需求')
  assert.equal(opened.length,3)
})
