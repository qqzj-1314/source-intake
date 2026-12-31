import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, link, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { deskFixture } from './desk-fixture'
import type { Attachment } from '../src/case-types'

function att(id:string, sourceNumber='2101', name='方案.txt'): Attachment {
  return {id, name, state:'pending', sourceNumber, critical:true}
}

test('原文与关联单同名附件、补充说明、重复更新和并发编辑',async t=>{
  const f=await deskFixture(t)
  f.info.raw='<p>完整原文</p>\n~~~\n# 材料内的标题'
  f.info.attachments=[att('one'),att('none','2101','未勾选.png')]
  f.info.linked=[{...f.info,number:'2102',raw:'关联原文',attachments:[att('two','2102')],linked:[]}]
  const h=await f.archive(await f.select(),['one','two'])
  const [{root}]=(await f.call('recent')).rows
  const entry=join(root,'需求说明.md'), notes=join(root,'补充说明.md'), dir=join(root,'附件')
  const before=await readFile(entry,'utf8')
  assert.ok(before.includes(f.info.raw))
  assert.ok(before.includes('关联原文'))
  assert.match(before,/未勾选.png（未下载）/)
  const names=await readdir(dir)
  assert.equal(names.length,2)
  for (const name of names) {
    assert.ok(before.includes('附件/'+name))
    assert.deepEqual(await readFile(join(dir,name)),f.source.file)
  }
  const first=await f.call('projectNotes',h)
  assert.equal(first.attachments,2)
  assert.equal(first.total,3)
  const text='现场补充说明\n保留原有入口\n'
  const saved=await f.call('saveProjectNotes',{...h,stamp:first.stamp,notes:text})
  assert.equal(await readFile(notes,'utf8'),text)
  await assert.rejects(f.call('saveProjectNotes',{...h,stamp:first.stamp,notes:'旧页面'}),/其他窗口/)
  await writeFile(notes,'外部编辑')
  await assert.rejects(f.call('saveProjectNotes',{...h,stamp:saved.stamp,notes:'错误覆盖'}),/其他窗口/)
  assert.equal(await readFile(notes,'utf8'),'外部编辑')
  await appendFile(entry,'旧版用户手写内容')
  f.info.raw='BOS新内容'
  const next=await f.archive(await f.select(),['one','two'])
  assert.ok(next.version!>h.version!)
  await assert.rejects(f.call('projectNotes',h))
  await f.restart()
  assert.equal((await f.call('projectNotes',next)).notes,'外部编辑')
  const updated=await readFile(entry,'utf8')
  assert.ok(updated.includes('BOS新内容'))
  assert.ok(updated.endsWith('旧版用户手写内容'))
  assert.ok(!updated.includes('完整原文'))
  assert.deepEqual(await readdir(dir),names)
})

test('旧版打开补齐本机附件，不改手写内容，手工编辑过的生成区单独保留',async t=>{
  const f=await deskFixture(t)
  f.info.attachments=[att('old','2101','../../非法\\CON:路径.txt')]
  const h=await f.archive(await f.select(),['old'])
  const [{root}]=(await f.call('recent')).rows
  const entry=join(root,'需求说明.md'), dir=join(root,'附件')
  await rm(join(root,'补充说明.md'))
  await rm(dir,{recursive:true})
  await writeFile(entry,'<!-- orca-intake:'+h.archiveId+' -->\n# 需求说明\n\n请在 Orca 的「我的需求」查看本单原文、关联单和附件。\n原始材料保存在本机私有档案。下方可记录本单工作说明。\n旧备注\n')
  await f.call('projectNotes',h)
  const text=await readFile(entry,'utf8')
  assert.ok(text.endsWith('旧备注\n'))
  assert.doesNotMatch(text,/原始材料保存在本机私有档案/)
  const [name]=await readdir(dir)
  assert.doesNotMatch(name,/[\\/:]/)
  assert.deepEqual(await readFile(join(dir,name)),f.source.file)
  const modified=text.replace(f.info.summary,'本地改写部分')
  await writeFile(entry,modified)
  await f.call('projectNotes',h)
  const backup=(await readdir(root)).find(x=>x.startsWith('需求说明-手改备份-'))
  assert.ok(backup)
  assert.equal(await readFile(join(root,backup),'utf8'),modified)
  const restored=await readFile(entry,'utf8')
  assert.ok(restored.includes(backup))
  await f.call('projectNotes',h)
  assert.equal(await readFile(entry,'utf8'),restored)
})

test('拒绝附件重定向、补充说明硬链接和被替换的附件',async t=>{
  const f=await deskFixture(t)
  f.info.attachments=[att('one')]
  const h=await f.archive(await f.select(),['one'])
  const [{root}]=(await f.call('recent')).rows
  const dir=join(root,'附件'), copy=join(root,'备份'), outside=join(f.parent,'其他目录')
  await mkdir(outside)
  await rename(dir,copy)
  await symlink(outside,dir,'junction')
  await assert.rejects(f.call('projectNotes',h),/未覆盖/)
  assert.deepEqual(await readdir(outside),[])
  await rm(dir,{recursive:true})
  await rename(copy,dir)
  const file=join(dir,(await readdir(dir))[0])
  await writeFile(file,'本机替换')
  await assert.rejects(f.call('projectNotes',h),/未覆盖/)
  assert.equal(await readFile(file,'utf8'),'本机替换')
  await writeFile(file,f.source.file)
  const alias=join(outside,'链接.md')
  await link(join(root,'补充说明.md'),alias)
  await assert.rejects(f.call('projectNotes',h),/未覆盖/)
  assert.equal(await readFile(alias,'utf8'),'')
})

test('建档并导入下载本次勾选附件，工作区有可读取源码清单和主单正文',async t=>{
  const f=await deskFixture(t)
  f.info.attachments=[att('one'),att('two','2101','可选.pdf')]
  const h=await f.select()
  const entry='csp/test.csp'
  const picked=await f.call('preparePaste',{...h,revision:0,file:entry,text:'<title>合成</title>'})
  const params={...h,revision:picked.revision,entry}
  await assert.rejects(f.call('prepareImport',{...params,selected:['other']}),/不属于/)
  const view=await f.call('prepareImport',{...params,selected:['one']})
  const [{root}]=(await f.call('recent')).rows
  assert.equal(view.batches[0].state,'imported')
  assert.equal(view.batches[0].stale,false)
  assert.ok((await readFile(join(root,'需求说明.md'),'utf8')).includes(f.info.summary))
  assert.equal((await readdir(join(root,'附件'))).length,1)
  assert.match(await readFile(join(root,'源码清单.md'),'utf8'),/frontend\/csp\/test.csp（入口）.*手工粘贴/)
  await f.restart()
  const notes=await f.call('projectNotes',view.handle)
  assert.equal(notes.attachments,1)
  assert.equal(notes.total,2)
})
