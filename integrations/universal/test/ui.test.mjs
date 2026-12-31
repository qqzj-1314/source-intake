import {test,before,after} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,readFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createRequire} from 'node:module'
import {buildUI} from '../ui-build.mjs'

const {JSDOM}=createRequire(new URL('../../orca-intake/package.json',import.meta.url))('jsdom')
let output,html,script,css
before(async()=>{
  output=await mkdtemp(join(tmpdir(),'intake-ui-'))
  await buildUI(output)
  ;[html,script,css]=await Promise.all(['index.html','editor.js','editor.css'].map(f=>readFile(join(output,f),'utf8')))
})
after(async()=>{if(output)await rm(output,{recursive:true,force:true})})
const token='synthetic_session-1'
const project='D:\\练习项目\\本地 示例'
const settings={account:'本机',epoch:'session-1',acceptor:'',baseDir:'D:\\练习项目',protected:true}
const row={key:'archive-1',archiveId:'1',root:project,version:1,info:{source:'manual',number:'LOCAL-1',
  title:'测试 <img src=x>',hospital:'练习医院',summary:'合成材料',linked:[],attachments:[]}}
const first={number:1,name:'第一次修改',version:1}
const second={number:2,name:'第二次修改',version:1}
const note={notes:'已保存',stamp:'draft-1',attachments:0,total:0,rounds:[first],saveAs:second.name}
const flush=()=>new Promise(resolve=>setImmediate(resolve))

async function mount(t,{hash='#token='+token,stored,denied=false,fail=false}={}){
  const dom=new JSDOM(html,{url:'http://127.0.0.1:32451/'+hash,runScripts:'outside-only',pretendToBeVisual:true})
  const {window}=dom
  t.after(()=>window.close())
  const {document}=window
  if(stored)window.sessionStorage.setItem('source-intake.session',stored)
  const calls=[],clipboard=[]
  Object.defineProperty(window.navigator,'clipboard',{value:{async writeText(text){
    if(denied)throw Error('declined')
    clipboard.push(text)
  }}})
  const handlers={
    settings:()=>settings,
    recent:()=>({account:settings.account,rows:[row]}),
    prepareGet:handle=>({handle,revision:0,targets:[],local:[],conflicts:[],batches:[],ready:false}),
    projectNotes:()=>note,
    saveProjectNotes:data=>({...note,stamp:'draft-2',notes:data.notes,rounds:[first,second],saveAs:'第三次修改'}),
    openCase:()=>({path:project}),
    desk:()=>({items:[{id:'consult',number:'DEMO-01',title:'示例单',hospital:'练习医院',filename:'demo.js',summary:'练习'}]}),
    sourceMapList:()=>({rows:[{id:'ref',file:'csp/test.csp',path:'src/csp/test.csp',type:'CSP',state:'reference',
      area:'示例',caption:'采血排队',ids:[60335],terms:[],variants:[],tags:[],description:'',canEditIds:true}],
      reference:true,total:1,origin:'内置参考地图',stamp:'stamp'})
  }
  window.fetch=async(path,options)=>{
    const name=path.slice(5)
    const data=JSON.parse(options.body)
    calls.push({path,options,data})
    if(fail)return {ok:false,status:401,json:async()=>({error:'unauthorized'})}
    return {ok:true,status:200,json:async()=>({ok:true,result:structuredClone(handlers[name](data))})}
  }
  window.eval(script)
  await flush()
  const get=label=>{
    const control=document.querySelector('[aria-label="'+label+'"]')
    assert.ok(control,'未找到 '+label+'。页面显示 '+document.body.textContent.slice(0,400))
    return control
  }
  async function click(label){get(label).click();await flush()}
  function type(label,value){
    const field=get(label)
    field.value=value
    field.dispatchEvent(new window.Event('input',{bubbles:true}))
  }
  return {window,document,calls,clipboard,get,click,type}
}

test('browser assets are standalone and omit the host bridge and dispatch code',async()=>{
  assert.match(html,/<script src="\.\/editor\.js" defer><\/script>/)
  assert.doesNotMatch(html,/<style|<script(?! src=)|\son\w+=/i)
  assert.doesNotMatch(script,/Orca|研发主管|botSend|botList|botOpen|发送给|globalThis\.orca|\.plugin\.request/)
  assert.doesNotMatch(css,/\.ib-bot/)
  assert.match(css,/prefers-color-scheme:dark/)
  assert.match(css,/\.desk/)
  assert.match(css,/\.sm-data/)
})

test('launch erases fragment, uses authenticated JSON POST, and keeps the map and source controls',async t=>{
  const {window,document,calls,get,click,type}=await mount(t,{stored:'expired-token'})
  assert.equal(window.location.hash,'')
  assert.equal(window.sessionStorage.getItem('source-intake.session'),token)
  assert.equal(window.localStorage.length,0)
  assert.equal(document.querySelector('img'),null)
  assert.deepEqual(calls[0].data,{})
  for(const label of ['手工建档','源码目录','继续处理','医院拉取','本地补入','粘贴代码','源码定位'])get(label)
  await click('继续处理')
  assert.ok(calls.some(c=>c.path==='/api/openCase'&&c.data.archiveId===row.archiveId))
  await click('源码地图')
  type('搜索源码地图','60335')
  assert.match(document.body.textContent,/内置参考地图/)
  assert.equal(get('名称 · csp/test.csp').value,'采血排队')
  for(const {path,options,data} of calls){
    assert.match(path,/^\/api\/[a-zA-Z]+$/)
    assert.equal(options.method,'POST')
    assert.equal(options.headers.Authorization,'Bearer '+token)
    assert.equal(options.headers['Content-Type'],'application/json')
    assert.equal(options.redirect,'error')
    assert.equal(options.mode,'same-origin')
    assert.equal(options.referrerPolicy,'same-origin')
    assert.ok(!options.body.includes(token))
    if(path!=='/api/settings')assert.equal(data.epoch,settings.epoch)
  }
})

test('copy uses the saved round only, skips unsaved notes and follows the next successful save',async t=>{
  const {clipboard,click,type,document,calls}=await mount(t)
  await click('复制项目路径')
  await click('复制开发指令')
  assert.equal(clipboard[0],project)
  assert.ok(clipboard[1].includes(project))
  assert.ok(clipboard[1].includes('requirements/第一次修改/'))
  type('补充说明','不可自动发送的草稿')
  await click('复制开发指令')
  assert.equal(clipboard.length,2)
  assert.match(document.body.textContent,/请先保存补充说明/)
  await click('保存说明')
  await click('复制开发指令')
  assert.ok(clipboard[2].includes('requirements/第二次修改/'))
  assert.ok(!clipboard[2].includes('不可自动发送的草稿'))
  assert.ok(!calls.some(c=>/bot|send/i.test(c.path)))
})

test('refresh can reuse this tab, blocked clipboard has a manual fallback, and practice has no dispatch',async t=>{
  const {document,click,get,type}=await mount(t,{hash:'',stored:token,denied:true})
  await click('复制开发指令')
  const field=get('手动复制开发指令')
  assert.ok(field.readOnly&&field.value.includes(project))
  assert.equal(field.selectionEnd,field.value.length)
  type('补充说明','新的修改')
  await click('保存说明')
  assert.ok(!field.isConnected)
  await click('本地练习')
  assert.match(document.body.textContent,/定位练习文件/)
  assert.doesNotMatch(document.body.textContent,/Bot|主管|发送给|Orca/)
})

test('missing and rejected sessions show a recovery message without leaking a token',async t=>{
  for(const hash of ['', '#token='+token]){
    const {window,calls,document}=await mount(t,{hash,fail:true})
    assert.equal(window.location.hash,'')
    assert.equal(calls.length,hash?1:0)
    assert.match(document.body.textContent,/使用启动窗口中的完整地址/)
    assert.ok(!document.body.textContent.includes(token))
  }
})
