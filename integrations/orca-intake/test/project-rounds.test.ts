import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { mkdir, readdir, readFile, rename, symlink, writeFile } from 'node:fs/promises'
import { deskFixture } from './desk-fixture'
import { roundName } from '../src/project-rounds'

const text = (dir:string, file:string) => readFile(join(dir,file),'utf8')
async function contents(dir:string) {
  const names = await readdir(dir, {recursive:true,withFileTypes:true})
  return Object.fromEntries(await Promise.all(names.filter(n=>n.isFile()).map(async n=>{
    const file = join(n.parentPath,n.name)
    return [file,await readFile(file)]
  })))
}

test('同一材料多次保存，主分支可以检索和读取各次需求包，手添材料与源码保持原样',async t=>{
  const f=await deskFixture(t)
  f.info.raw='原始需求\n原始范围'
  f.info.attachments=[{id:'one',name:'需求.txt',sourceNumber:f.info.number,state:'pending',critical:true}]
  const h=await f.archive(await f.select(),['one'])
  const [{root}]=(await f.call('recent')).rows
  const dir=join(root,'requirements'), first=join(dir,'第一次修改'), second=join(dir,'第二次修改')
  const read=()=>f.call('projectNotes',h)
  const save=(stamp:string,notes:string)=>f.call('saveProjectNotes',{...h,stamp,notes})
  const empty=await read()
  assert.equal(empty.saveAs,'第一次修改')
  const initial='  第一版\n只显示汇总。\n'
  const saved=await save(empty.stamp,initial)
  assert.equal(saved.saveAs,'第二次修改')
  assert.equal((await save(saved.stamp,initial)).stamp,saved.stamp)
  await writeFile(join(first,'attachments','手工补图.png'),'手工')
  await mkdir(join(first,'handoffs'))
  await writeFile(join(first,'handoffs','原记录.md'),'交接')
  await writeFile(join(root,'current.js'),'修改过的工作副本')
  const before=await contents(first)
  const more=initial+'增加明细。'
  const latest=await save(saved.stamp,more)
  await assert.rejects(save(saved.stamp,'另一个窗口'),/其他窗口/)
  assert.deepEqual(latest.rounds.map((r:any)=>r.name),['第一次修改','第二次修改'])
  assert.deepEqual(latest.rounds.map((r:any)=>r.version),[1,1])
  assert.equal(await text(second,'修改说明.md'),more)
  assert.equal(await text(root,'current.js'),'修改过的工作副本')
  assert.equal(await text(root,'补充说明.md'),more)
  assert.match(await text(root,'需求说明.md'),/requirements\/第二次修改\/README.md/)
  const doc=await text(second,'README.md')
  assert.match(doc,/原始范围/)
  assert.match(doc,/第一次修改\/README.md/)
  const meta=JSON.parse(await text(second,'requirement.json'))
  assert.equal(meta.requirement.prompt,more)
  assert.equal(meta.requirement.id,f.info.number)
  assert.equal(meta.attachments.length,1)
  assert.ok(doc.includes(meta.attachments[0].relative_path))
  assert.deepEqual(await readFile(join(second,meta.attachments[0].relative_path)),f.source.file)
  await f.restart()
  assert.deepEqual(await read(),latest)
  const cli=(name:string,...args:string[])=>JSON.parse(execFileSync(process.platform==='win32'?'python':'python3',
    [resolve('../../skill/source-intake/scripts',name+'.py'),...args],{windowsHide:true,encoding:'utf8'}))
  const list=cli('requirement_index','--root',root,'--query',f.info.number)
  assert.equal(list.matches,2)
  assert.ok(list.items.every((r:any)=>r.material_status==='archived'&&r.prompt_present))
  const context=cli('requirement_context','--directory',second)
  assert.equal(context.prompt,more)
  assert.equal(context.readme,doc)
  assert.equal(context.attachments[0].requirement_id,f.info.number)
  assert.equal(context.requirement.id,f.info.number)
  assert.deepEqual(context.warnings,[])
  assert.deepEqual(await contents(first),before)
  const clear=await save(latest.stamp,'')
  assert.equal(clear.saveAs,'第四次修改')
  assert.equal((await save(clear.stamp,'再次填写')).rounds.length,4)
  assert.equal(await text(join(dir,'第三次修改'),'修改说明.md'),'')
  assert.equal(await text(second,'修改说明.md'),more)
})

test('旧项目未进详情就更新 BOS，先保留根目录旧说明和旧附件，再独立建立新版',async t=>{
  const f=await deskFixture(t)
  f.info.raw='旧原文'
  f.info.attachments=[{id:'one',name:'需求.txt',sourceNumber:f.info.number,state:'pending',critical:true}]
  const h=await f.archive(await f.select(),['one'])
  const [{root}]=(await f.call('recent')).rows
  const base=join(root,'requirements')
  await rename(base,join(f.parent,'移开新版目录模拟旧项目'))
  const original='<!-- orca-intake:'+h.archiveId+' -->\r\n旧需求及手写说明\r\n'
  const notes='\uFEFF第一次修改\r\n'
  await writeFile(join(root,'需求说明.md'),original)
  await writeFile(join(root,'补充说明.md'),notes)
  const previous=f.source.file
  f.source.file=Buffer.from('更新后的附件')
  f.info.raw='更新的原文'
  const fresh=await f.archive(await f.select(),['one'])
  const view=await f.call('projectNotes',fresh)
  assert.deepEqual(view.rounds.map((r:any)=>r.version),[1,2])
  const first=join(base,'第一次修改'), second=join(base,'第二次修改')
  assert.equal(await text(first,'原需求说明.md'),original)
  assert.equal(await text(first,'修改说明.md'),notes)
  assert.match(await text(first,'README.md'),/旧原文/)
  assert.match(await text(second,'README.md'),/更新的原文/)
  const attachment=async (dir:string)=>readFile(join(dir,'attachments',(await readdir(join(dir,'attachments')))[0]))
  assert.deepEqual(await attachment(first),previous)
  assert.deepEqual(await attachment(second),f.source.file)
  f.info.bosStatus='测试'
  await f.archive(await f.select(),['one'])
  assert.equal((await f.call('projectNotes',fresh)).rounds.length,2)
})

test('旧版补充说明继承为第一次，外部改动先保留，历史只能打开本单普通目录',async t=>{
  const f=await deskFixture(t)
  const h=await f.archive()
  const [{root}]=(await f.call('recent')).rows
  const base=join(root,'requirements')
  await rename(base,join(f.parent,'移开新版目录模拟旧项目'))
  await writeFile(join(root,'补充说明.md'),'旧的第一次')
  const prior=await f.call('projectNotes',h)
  assert.equal(prior.saveAs,'第二次修改')
  await writeFile(join(root,'补充说明.md'),'外部修改')
  await assert.rejects(f.call('saveProjectNotes',{...h,stamp:prior.stamp,notes:'旧页面'}),/其他窗口/)
  const current=await f.call('projectNotes',h)
  assert.equal(current.saveAs,'第三次修改')
  await f.call('saveProjectNotes',{...h,stamp:current.stamp,notes:'正常修改'})
  assert.equal(await text(join(base,'第一次修改'),'修改说明.md'),'旧的第一次')
  assert.equal(await text(join(base,'第二次修改'),'修改说明.md'),'外部修改')
  let opened=''
  f.host.host.call=async(method:string,p:any)=>{
    if(method==='workspace.list')return {truncated:false,workspaces:[{id:'local',path:root,kind:'folder',hostId:'local'}]}
    if(method==='editor.open')opened=p.path
    return {opened:true}
  }
  const open=(round:unknown)=>f.call('openProjectRound',{...h,round})
  await open(1)
  assert.equal(opened,'requirements/第一次修改/README.md')
  await assert.rejects(open('../'))
  await assert.rejects(open(4))
  const other=join(f.parent,'外部目录')
  await rename(join(base,'第一次修改'),other)
  await symlink(other,join(base,'第一次修改'),'junction')
  await assert.rejects(open(1),/未覆盖/)
  await assert.rejects(f.call('projectNotes',h),/未覆盖/)
})

test('拒绝同名外部文件夹与目录联接，失败时不覆盖当前说明',async t=>{
  const f=await deskFixture(t)
  const h=await f.archive()
  const [{root}]=(await f.call('recent')).rows
  const base=join(root,'requirements')
  const before=await f.call('projectNotes',h)
  const saved=await f.call('saveProjectNotes',{...h,stamp:before.stamp,notes:'第一版'})
  const next=join(base,'第二次修改')
  await mkdir(next)
  await writeFile(join(next,'修改说明.md'),'不属于插件')
  const attempt=()=>f.call('saveProjectNotes',{...h,stamp:saved.stamp,notes:'新修改'})
  await assert.rejects(attempt(),/未覆盖/)
  assert.equal(await text(next,'修改说明.md'),'不属于插件')
  await rename(base,join(f.parent,'历史'))
  const other=join(f.parent,'外部')
  await mkdir(other)
  await symlink(other,base,'junction')
  await assert.rejects(attempt(),/未覆盖/)
  assert.deepEqual(await readdir(other),[])
  assert.equal(await text(root,'补充说明.md'),'第一版')
  assert.equal(roundName(10),'第十次修改')
  assert.equal(roundName(21),'第二十一次修改')
  assert.equal(roundName(101),'第一百零一次修改')
})
