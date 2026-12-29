import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {JSDOM} from 'jsdom'
import {deskFixture,readyDraft} from './desk-fixture'
import {jsonReply} from '../src/worker'

test('A11/A14 打包页直连真实 Worker 服务，最近档案打开已存结论、修订与历史版本',async t=>{
  const f=await deskFixture(t)
  const first=await f.get()
  await f.store(first,readyDraft(first))
  const h=await f.archive()
  await f.restart()
  const dom=new JSDOM(readFileSync('dist/editor.html','utf8'),{runScripts:'outside-only',pretendToBeVisual:true})
  t.after(()=>dom.window.close())
  const {window}=dom
  const doc=window.document
  const errors:string[]=[]
  const request=async(name:string,data:any={})=>{
    try{return jsonReply(await f.session.actions[name](JSON.parse(JSON.stringify(data))))}
    catch(e){errors.push(name+': '+String(e));throw e}
  }
  Object.assign(window,{orca:{plugin:{request},document:{get:async()=>({text:'test'})}}})
  window.eval(readFileSync('dist/editor.js','utf8'))
  const wait=async(selector:string,text='')=>{
    const deadline=Date.now()+7500
    while(Date.now()<deadline){
      const found=doc.querySelector<HTMLElement>(selector)
      if(found?.textContent?.includes(text))return found
      await new Promise<void>(resolve=>setTimeout(resolve,10))
    }
    assert.fail([selector,text,errors.join(','),doc.body.textContent?.slice(0,500)].join('\n'))
  }
  const click=async(label:string)=>(await wait('button[aria-label="'+label+'"]')).click()
  ;(await wait('.case-row')).click()
  await wait('.rv-top','需开发')
  await click('核对需求')
  const input=await wait('textarea[aria-label="本次范围"]') as HTMLTextAreaElement
  input.value+='，同时将筛选应用到导出'
  input.dispatchEvent(new window.Event('input',{bubbles:true}))
  assert.equal(doc.querySelector('.rv-next'),null)
  await click('预览结论')
  await wait('.rv-form','核对预览')
  assert.equal((await f.get(h)).revision,1)
  await click('保存核对')
  await wait('.rv-form','已保存规格 v2')
  assert.equal((await f.get(h)).assessment.conclusion,'pending')
  await click('查看核对单 v1')
  const report=await wait('[aria-label="核对单 v1"]') as HTMLTextAreaElement
  assert.ok(report.readOnly&&report.value.includes('历史或已失效'))
  assert.deepEqual(errors,[])
})
