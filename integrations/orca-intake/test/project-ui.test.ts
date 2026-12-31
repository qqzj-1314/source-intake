import {test,type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync,existsSync} from 'node:fs'
import {cp,rename,writeFile,readFile,readdir} from 'node:fs/promises'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {JSDOM} from 'jsdom'
import {deskFixture} from './desk-fixture'

async function inbox(t:TestContext,f:Awaited<ReturnType<typeof deskFixture>>) {
  const dom=new JSDOM(readFileSync('dist/panel.html','utf8'),{runScripts:'outside-only',pretendToBeVisual:true})
  const {window}=dom
  const doc=window.document
  const calls:string[]=[]
  t.after(()=>window.close())
  Object.assign(window,{orca:{plugin:{request:async(name:string,p={})=>{
    calls.push(name)
    if(['detail','search'].includes(name))throw Error('禁止隐式请求 BOS')
    try{return structuredClone(await f.call(name,structuredClone(p)))}
    catch(e){throw new window.Error((e as Error).message)}
  }}}})
  window.eval(readFileSync('dist/panel.js','utf8'))
  const button=(label:string)=>doc.querySelector<HTMLButtonElement>('button[aria-label="'+label+'"]')
  const name=()=>doc.querySelector<HTMLInputElement>('input[aria-label="项目名称"]')!
  const until=async(predicate:()=>unknown)=>{
    const deadline=Date.now()+12000
    while(!predicate()){
      if(Date.now()>deadline)assert.fail('界面未更新 '+doc.body.textContent?.slice(0,650))
      await wait(20)
    }
  }
  const click=async(label:string)=>{
    await until(()=>button(label)&&!button(label)!.disabled&&!doc.querySelector<HTMLElement>('.desk')!.inert)
    button(label)!.click()
  }
  function type(value:string){
    name().value=value
    name().dispatchEvent(new window.Event('input',{bubbles:true}))
    name().dispatchEvent(new window.Event('change',{bubbles:true}))
  }
  return {doc,window,button,click,until,name,type,calls}
}

test('建档后在打包页面保存补充说明，文件可直接读取，重开能看到手工调整',async t=>{
  const f=await deskFixture(t)
  const saved=await f.call('file',f.handle)
  const path=join(saved.root,'补充说明.md')
  const {doc,window,button,click,until,calls}=await inbox(t,f)
  const note=()=>doc.querySelector<HTMLTextAreaElement>('.ib-notes textarea')
  await until(()=>note()?.readOnly===false)
  assert.equal(button('核对需求'),null)
  assert.ok((await readFile(join(saved.root,'需求说明.md'),'utf8')).includes(f.info.summary))
  assert.equal(note()!.value,'')
  const text='现场补充\n参考列表中的导出按钮。\n'
  note()!.value=text
  note()!.dispatchEvent(new window.Event('input',{bubbles:true}))
  await click('保存说明')
  await until(()=>doc.querySelector('.ib-notes .status')?.textContent?.includes('已保存'))
  assert.equal(await readFile(path,'utf8'),text)
  await writeFile(path,'Orca 中手工调整')
  await click('刷新')
  await until(()=>note()?.value==='Orca 中手工调整')
  assert.equal(calls.filter(x=>x==='saveProjectNotes').length,1)
  assert.ok(!calls.includes('reviewSave')&&!calls.includes('detail')&&!calls.includes('search'))
})

test('打包页面保存与 Ctrl+S 反复续写同一草稿，重启后仍为 0 次交办',async t=>{
  const f=await deskFixture(t)
  const saved=await f.call('file',f.handle)
  const first=join(saved.root,'requirements','第一次修改')
  const second=join(saved.root,'requirements','第二次修改')
  const {doc,window,button,click,until}=await inbox(t,f)
  const editor=()=>doc.querySelector<HTMLTextAreaElement>('.ib-notes textarea')!
  const type=(value:string)=>{
    editor().value=value
    editor().dispatchEvent(new window.Event('input',{bubbles:true}))
  }
  const target=()=>doc.querySelector('.ib-save-to')?.textContent
  await until(()=>target()?.includes('第一次修改'))
  const original='沿用现有查询条件。'
  type(original)
  await click('保存说明')
  await until(()=>doc.querySelector('.ib-notes .status')?.textContent?.includes('已保存'))
  assert.equal(editor().value,original)
  const before=await readFile(join(first,'README.md'))
  const oldNotes=await readFile(join(first,'修改说明.md'),'utf8')
  assert.ok(oldNotes.includes(original))
  assert.equal(existsSync(second),false)
  const next=original+'\n增加明细查询。'
  type(next)
  editor().dispatchEvent(new window.KeyboardEvent('keydown',{key:'s',ctrlKey:true,bubbles:true,cancelable:true}))
  await until(()=>doc.querySelector('.ib-notes .status')?.textContent?.includes('已保存'))
  assert.ok(button('保存说明')!.disabled)
  assert.match(target()!,/第一次修改.*保存不计次/)
  assert.equal(await readFile(join(saved.root,'补充说明.md'),'utf8'),next)
  assert.equal(existsSync(second),false)
  assert.deepEqual(await readFile(join(first,'README.md')),before)
  assert.equal(await readFile(join(first,'修改说明.md'),'utf8'),next)
  await f.restart()
  const reopened=await inbox(t,f)
  await reopened.until(()=>reopened.button('打开第一次修改'))
  assert.equal(reopened.button('打开第二次修改'),null)
  assert.match(reopened.doc.querySelector('.ib-note-head')!.textContent!,/已交办 0 次/)
  assert.equal(reopened.doc.querySelector<HTMLTextAreaElement>('.ib-notes textarea')!.value,next)
  assert.equal(existsSync(second),false)
})

test('切换真实打包页面的需求和说明目录只读，重获焦点保留草稿并对比外部文件',async t=>{
  const f=await deskFixture(t)
  f.info.number='3102'
  f.info.title='其他医院需求'
  const other=await f.call('file',await f.select())
  const saved=await f.call('file',f.handle)
  const base=join(saved.root,'requirements'), first=join(base,'第一次修改'), second=join(base,'第二次修改')
  await cp(first,second,{recursive:true})
  const file=join(first,'修改说明.md'), manifest=join(second,'requirement.json')
  const meta=JSON.parse(await readFile(manifest,'utf8'))
  meta.orca.number=2
  await writeFile(manifest,JSON.stringify(meta))
  await writeFile(file,'第一次的外部补充')
  await writeFile(join(second,'修改说明.md'),'第二份')
  const {doc,window,button,click,until,calls}=await inbox(t,f)
  const editor=()=>doc.querySelector<HTMLTextAreaElement>('.ib-notes textarea')!
  const picker=()=>doc.querySelector<HTMLSelectElement>('.ib-note-head select')!
  const select=(n:string)=>{
    picker().value=n
    picker().dispatchEvent(new window.Event('change'))
  }
  const type=(s:string)=>{
    editor().value=s
    editor().dispatchEvent(new window.Event('input',{bubbles:true}))
  }
  const open=(id:string)=>doc.querySelector<HTMLButtonElement>('.case-row[data-key="'+id+'"]')!.click()
  await until(()=>editor()?.value==='第二份')
  assert.equal(picker().value,'2')
  type('第二份未保存')
  select('1')
  await until(()=>editor()?.value==='第一次的外部补充')
  await writeFile(file,'外部再次补全')
  window.dispatchEvent(new window.Event('focus'))
  await until(()=>editor()?.value==='外部再次补全')
  type('第一份未保存')
  open(other.archiveId)
  await until(()=>doc.querySelector('.ib-location code')?.textContent===other.root && editor()?.readOnly===false)
  open(saved.archiveId)
  await until(()=>editor()?.value==='第一份未保存')
  assert.equal(picker().value,'1')
  assert.equal(await readFile(file,'utf8'),'外部再次补全')
  await writeFile(file,'外部第三版')
  window.dispatchEvent(new window.Event('focus'))
  await until(()=>doc.querySelector('.ib-notes pre')?.textContent==='外部第三版')
  assert.equal(editor().value,'第一份未保存')
  assert.ok(button('保存说明')!.disabled)
  assert.equal(calls.filter(n=>n==='saveProjectNotes').length,0)
  await click('继续编辑草稿')
  type('第一份合并完成')
  await click('保存说明')
  await until(()=>doc.querySelector('.ib-notes .status')?.textContent?.includes('第一次修改'))
  assert.equal(await readFile(file,'utf8'),'第一份合并完成')
  select('2')
  await until(()=>editor()?.value==='第二份未保存')
  assert.equal(await readFile(join(second,'修改说明.md'),'utf8'),'第二份')
  assert.equal((await readdir(base)).length,2)
  assert.equal(calls.filter(n=>n==='saveProjectNotes').length,1)
  assert.ok(!calls.some(n=>n.startsWith('bot')))
})

test('列表垃圾桶独立可用，取消无写入，删除后自动选中待处理，改名重建不联网',async t=>{
  const f=await deskFixture(t)
  const saved=await f.call('file',f.handle)
  await writeFile(join(saved.root,'自己的工作.txt'),'手工修改')
  const {doc,button,click,until,name,type,calls}=await inbox(t,f)
  const trash='删除项目 '+saved.info.number
  await until(()=>button(trash))
  assert.equal(button(trash)!.closest('.case-row'),null)
  await click(trash)
  await until(()=>button('确认删除并转待处理'))
  assert.equal(doc.querySelector('.ib-discard code')?.textContent,saved.root)
  assert.match(doc.querySelector('.ib-discard')!.textContent!,/工作台回收站/)
  await click('取消')
  assert.ok(existsSync(saved.root))
  assert.ok(!calls.includes('discardArchive'))
  await click(trash)
  await click('确认删除并转待处理')
  await until(()=>button('重新建档'))
  assert.equal(button('待处理')?.getAttribute('aria-pressed'),'true')
  assert.equal(doc.querySelectorAll('.ib-delete').length,0)
  assert.equal(doc.querySelectorAll('.case-row').length,1)
  assert.equal(name().value,f.info.title)
  assert.equal(button('继续处理'),null)
  assert.equal(existsSync(saved.root),false)
  const path=doc.querySelector('.ib-restart code')!.textContent!
  assert.equal(await readFile(join(path,'自己的工作.txt'),'utf8'),'手工修改')
  await click('最近处理')
  await until(()=>doc.querySelector('.rows .empty'))
  await click('待处理')
  await until(()=>button('重新建档'))
  type('../非法项目')
  await click('重新建档')
  assert.ok(!calls.includes('refile'))
  assert.ok(doc.querySelector('.ib-project .failure'))
  type('我的新项目')
  const fresh=join(f.baseDir,f.hospital,'我的新项目')
  assert.equal(doc.querySelector('.ib-project code')!.textContent,fresh)
  await click('重新建档')
  await until(()=>doc.querySelector('.ib-location code')?.textContent===fresh)
  assert.equal(doc.querySelectorAll('.case-row').length,1)
  assert.equal(button('最近处理')?.getAttribute('aria-pressed'),'true')
  assert.equal(calls.filter(x=>x==='discardArchive').length,1)
  assert.equal(calls.filter(x=>x==='refile').length,1)
  assert.ok(!calls.includes('detail')&&!calls.includes('search'))
  assert.ok(existsSync(join(fresh,'需求说明.md')))
  await click('待处理')
  await until(()=>doc.querySelector('.rows .empty'))
})

test('切回面板发现手动删除，只展示一次重新建档，亦可从最近处理直接转待处理',async t=>{
  const f=await deskFixture(t)
  const r=await f.call('file',f.handle)
  const {window,doc,button,click,until,calls}=await inbox(t,f)
  await until(()=>button('继续处理'))
  await rename(r.root,join(f.parent,'已移出工作区'))
  window.dispatchEvent(new window.Event('focus'))
  await until(()=>button('重新建档'))
  assert.equal(button('继续处理'),null)
  assert.equal(doc.querySelectorAll('.ib-restart').length,1)
  assert.equal(doc.querySelectorAll('.failure').length,0)
  assert.ok(!calls.includes('refile'))
  await click('删除项目 '+r.info.number)
  await until(()=>button('转为待处理'))
  assert.match(doc.querySelector('.ib-discard')!.textContent!,/原目录已不存在/)
  await click('转为待处理')
  await until(()=>button('重新建档'))
  assert.equal(button('待处理')?.getAttribute('aria-pressed'),'true')
  await click('重新建档')
  await until(()=>button('继续处理'))
  assert.equal(doc.querySelector('.ib-location code')?.textContent,r.root)
  assert.ok(existsSync(r.root))
  assert.ok(existsSync(join(f.parent,'已移出工作区','需求说明.md')))
})
