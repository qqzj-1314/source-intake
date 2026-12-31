import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {JSDOM} from 'jsdom'
import {deskFixture,readyDraft} from './desk-fixture'
import {jsonReply} from '../src/worker'

test('A11/A14 打包页直连真实 Worker 服务，最近档案直接定位、保留原核对记录',async t=>{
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
  await wait('.pr-top','源码定位')
  assert.equal(doc.querySelector('.rv'),null)
  assert.equal(doc.querySelector('.lc'),null)
  await click('源码定位')
  await wait('.lc-top','取码清单')
  assert.equal((await f.get(h)).revision,1)
  assert.equal((await f.get(h)).assessment.conclusion,'development')
  assert.equal(doc.querySelector('[aria-label="本次范围"]'),null)
  assert.deepEqual(errors,[])
})
