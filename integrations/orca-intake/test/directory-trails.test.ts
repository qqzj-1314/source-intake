import {test, type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {JSDOM} from 'jsdom'
import {trails} from '../src/directory-ui'
import type {Clue,Detail} from '../src/directory-types'

function render(t:TestContext,clues:Clue[],clueCount=clues.length){
  const dom=new JSDOM()
  const previous=Object.getOwnPropertyDescriptor(globalThis,'document')
  Object.defineProperty(globalThis,'document',{value:dom.window.document,configurable:true})
  t.after(()=>{
    if(previous)Object.defineProperty(globalThis,'document',previous)
    else Reflect.deleteProperty(globalThis,'document')
    dom.window.close()
  })
  const searched:string[]=[],added:string[]=[]
  const box=trails({clues,clueCount} as Detail,name=>searched.push(name),file=>added.push(file))
  return {box,searched,added,rows:[...box.querySelectorAll<HTMLElement>('.dx-ref')]}
}

test('后台调用按完整类名合并，每个来源保留方法、行号和一次查找入口',t=>{
  const file='web.Common.cls',from='csp/Stats.csp'
  const {box,rows,searched,added}=render(t,[
    {kind:'call',file,from,line:43,method:'GetVersion'},
    {kind:'call',file:'other.Common.cls',from,line:31,method:'GetVersion'},
    {kind:'call',file:'WEB.Common.CLS',from,line:44,method:'GetFlag'},
    {kind:'call',file,from:'scripts/Stats.js',line:4,method:'GetVersion'}
  ])
  assert.equal(box.querySelector('summary')?.textContent,'后台调用 · 2 组（4 条线索）')
  assert.equal(rows.length,2)
  assert.equal(rows[0].querySelector('code')?.textContent,file)
  assert.deepEqual([...rows[0].querySelectorAll('.ib-hint')].map(x=>x.textContent),
    [from+' · GetVersion 第 43 行、GetFlag 第 44 行','scripts/Stats.js · GetVersion 第 4 行'])
  assert.equal(rows[0].querySelectorAll('button').length,1)
  rows[0].querySelector('button')!.click()
  assert.deepEqual(searched,[file])
  assert.deepEqual(added,[])
})

test('缺件多处引用只出现一次手工补入，保留其余来源及原始上限提示，相同类不同状态分列',t=>{
  const file='web.Missing.cls',from='scripts/Main.js'
  const clues:Clue[]=Array.from({length:58},(_,i)=>({kind:'missing',file,from,line:i+1,method:i?'Op'+i:undefined}))
  clues.push({kind:'ambiguous',file,from,line:88,method:'Compare'},{kind:'call',file,from,line:90,method:'List'})
  const {box,rows,added}=render(t,clues,67)
  assert.match(box.textContent!,/共 67 条线索.*前 60 条/)
  assert.deepEqual(rows.map(r=>r.querySelector('.dx-chip')?.textContent),['本组缺件','存在同名','后台调用'])
  const more=rows[0].querySelector('details')!
  assert.equal(more.open,false)
  more.querySelector('summary')!.click()
  assert.equal(more.open,true)
  assert.match(more.textContent!,/Main\.js · 第 1 行、Op1 第 2 行.*Op57 第 58 行/)
  assert.match(rows[1].textContent!,/web\.Missing\.cls · Compare/)
  const actions=box.querySelectorAll<HTMLButtonElement>('[aria-label="作为手工补入候选"]')
  assert.equal(actions.length,1)
  assert.deepEqual(added,[])
  actions[0].click()
  assert.deepEqual(added,[file])
})

test('同名不同目录的跳转和反向来源分开，配置不触发查找，无方法的缺件不生成补入入口',t=>{
  const file='csp/Main.csp',from='scripts/Go.js'
  const {rows,searched}=render(t,[
    {kind:'navigation',file:'csp/a/Go.csp',from,line:1},
    {kind:'navigation',file:'csp/b/Go.csp',from,line:2},
    {kind:'reverse',file,from,line:3},
    {kind:'reverse',file,from:'scripts/Edit.js',line:4},
    {kind:'configuration',file:'ChartBook',from,line:5},
    {kind:'missing',file:'web.Other.cls',from,line:6}
  ])
  assert.equal(rows.length,6)
  assert.match(rows[4].textContent!,/页签簿与当前安全组/)
  assert.equal(rows[4].querySelector('button'),null)
  for(const row of rows)for(const button of row.querySelectorAll('button'))button.click()
  assert.deepEqual(searched,['csp/a/Go.csp','csp/b/Go.csp',from,'scripts/Edit.js','web.Other.cls'])
  assert.equal(rows[5].querySelectorAll('button').length,1)
})
