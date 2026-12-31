import {test,type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync,existsSync} from 'node:fs'
import {rename,writeFile,readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {JSDOM} from 'jsdom'
import {deskFixture} from './desk-fixture'

async function inbox(t:TestContext,f:Awaited<ReturnType<typeof deskFixture>>) {
  const dom=new JSDOM(readFileSync('dist/editor.html','utf8'),{runScripts:'outside-only',pretendToBeVisual:true})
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
  window.eval(readFileSync('dist/editor.js','utf8'))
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

test('打包页面在上次说明上继续编辑，保存与 Ctrl+S 分次留档，重启后仍可接续',async t=>{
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
  await until(()=>target()?.includes('第二次修改'))
  assert.equal(editor().value,original)
  const before=await readFile(join(first,'README.md'))
  const oldNotes=await readFile(join(first,'修改说明.md'),'utf8')
  assert.ok(oldNotes.includes(original))
  assert.equal(existsSync(second),false)
  const next=original+'\n增加明细查询。'
  type(next)
  editor().dispatchEvent(new window.KeyboardEvent('keydown',{key:'s',ctrlKey:true,bubbles:true,cancelable:true}))
  await until(()=>target()?.includes('第三次修改'))
  assert.ok(button('保存说明')!.disabled)
  assert.equal(await readFile(join(saved.root,'补充说明.md'),'utf8'),next)
  assert.ok((await readFile(join(second,'修改说明.md'),'utf8')).includes(next))
  assert.ok(existsSync(join(second,'README.md')))
  assert.deepEqual(await readFile(join(first,'README.md')),before)
  assert.equal(await readFile(join(first,'修改说明.md'),'utf8'),oldNotes)
  await f.restart()
  const reopened=await inbox(t,f)
  await reopened.until(()=>reopened.button('打开第二次修改'))
  assert.ok(reopened.button('打开第一次修改'))
  assert.equal(reopened.doc.querySelector<HTMLTextAreaElement>('.ib-notes textarea')!.value,next)
  assert.equal(existsSync(join(saved.root,'requirements','第三次修改')),false)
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
