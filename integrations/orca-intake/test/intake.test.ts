import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, readdir, rm, writeFile, stat} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {intake} from '../src/intake';
import type {CaseInfo} from '../src/case-types';

async function fixture(t:TestContext,statuses:string[]=[]){
  const parent=await mkdtemp(join(tmpdir(),'desk-archive-'));
  t.after(async()=>{await rm(parent,{recursive:true,force:true})});
  const storage=new Map<string,unknown>(),vault=new Map<string,string>();
  const config={protection:'os-keyring',failure:'',calls:0,items:statuses.length||1,chosen:[] as string[]};
  const host={storage:{get:async(k:string)=>storage.get(k),set:async(k:string,v:unknown)=>{storage.set(k,v)}},
    host:{call:async(m:string,p:any)=>{
      if(m==='secrets.protection')return {status:config.protection}
      if(m==='secrets.set'){vault.set(p.key,p.value);return {ok:true}}
      if(m==='secrets.delete')return vault.delete(p.key)
      if(m==='secrets.get')return {value:vault.get(p.key)}
      throw Error('unexpected host call '+m)
    }}}
  const info:CaseInfo={source:'BOS',number:'107',acceptor:'甲',group:'东部',title:'测试标题',summary:'内容',hospital:'',raw:'<p>私有原始标识</p>',attachments:[{id:'a1',sourceNumber:'107',state:'pending',name:'材料.txt',critical:true}],linked:[]}
  const mock=()=>({
    list:async(owner:string)=>{config.calls++;assert.ok(owner);if(config.failure)throw Error(config.failure);return owner==='无' ? []:Array.from({length:config.items},(_,i)=>({...info,number:String(107+i),acceptor:owner,bosStatus:statuses[i]}))},
    detail:async()=>structuredClone(info),
    download:async()=>{if(config.failure)throw Error(config.failure);return Buffer.from('file1')},
    close:async()=>{}
  })
  const service=()=>intake(host as any,{home:join(parent,'data'),env:{IMEDWAY_GATEWAY_KEY:'test1',IMEDWAY_BOS_TOKEN:'test2'},bos:mock as any,pick:async()=>config.chosen})
  let worker=service()
  const baseDir=join(parent,'cases')
  const invoke=async(name:string,params:Record<string,unknown>={}):Promise<any>=>{
    const settings=await worker.actions.settings({}) as any;
    return worker.actions[name]({epoch:settings.epoch,...params});
  }
  const setup=async(account='个人',other:Record<string,unknown>={})=>invoke('saveSettings',{baseDir,account,acceptor:'甲',...other})
  const restart=()=>{worker=service()}
  return {config,storage,vault,invoke,setup,info,restart,baseDir,parent}
}
test('A06 接受人必填，切换账号令已看预览和缓存同时失效',async t=>{
  const f=await fixture(t)
  await assert.rejects(f.invoke('search'),/接受人/)
  assert.equal(f.config.calls,0)
  const settings=await f.setup()
  const list=await f.invoke('search',{query:'测试'})
  assert.equal(list.rows.length,1)
  assert.ok(!JSON.stringify(list).includes('私有原始标识'))
  const a=await f.invoke('detail',{number:'107'})
  assert.equal(a.info.raw,undefined)
  await assert.rejects(stat(f.baseDir),{code:'ENOENT'})
  await f.setup('另一个人')
  await assert.rejects(f.invoke('file',{key:a.key,hospital:'甲院'}),/已过期/)
  await assert.rejects(f.invoke('detail',{epoch:settings.epoch,number:'107'}),/已变化/)
  f.config.failure='初始化超时'
  await assert.rejects(f.invoke('search',{query:'测试'}),/初始化超时/)
})
test('A06 续页只能读取当前账号同一筛选的完整快照，更改条件和刷新后旧游标失效',async t=>{
  const f=await fixture(t)
  await f.setup()
  f.config.items=212
  const first=await f.invoke('search')
  assert.equal(first.rows.length,100)
  assert.equal(first.total,212)
  await assert.rejects(f.invoke('search',{query:'另一个',next:first.next}),/列表已更新/)
  const second=await f.invoke('search',{next:first.next})
  const last=await f.invoke('search',{next:second.next})
  assert.equal(last.next,undefined)
  assert.equal(new Set([...first.rows,...second.rows,...last.rows].map(r=>r.info.number)).size,212)
  assert.equal(f.config.calls,1)
  await f.invoke('search')
  await assert.rejects(f.invoke('search',{next:first.next}),/列表已更新/)
  await f.setup('切换账号')
  await assert.rejects(f.invoke('search',{next:second.next}),/列表已更新/)
})
test('A06 状态统计覆盖全量，筛选后再分页，快捷筛选和单个状态共用快照但不共用游标',async t=>{
  const f=await fixture(t,[...Array(100).fill('更新完成'),...Array(100).fill('分配'),'活动','待复核',''])
  await f.setup()
  const first=await f.invoke('search',{statusFilter:'work'})
  const {snapshot,next}=first
  assert.ok(snapshot && next)
  assert.equal(first.total,101)
  assert.equal(first.rows.length,100)
  assert.equal(first.rows[0].info.number,'207')
  assert.deepEqual(Object.fromEntries(first.statuses.map(s=>[s.value,s.count])),{
    work:101,all:203,'is:分配':100,'is:活动':1,'is:更新完成':100,'is:待复核':1,'is:未知':1,
  })
  const view=(statusFilter:string)=>f.invoke('search',{snapshot,statusFilter})
  const last=await f.invoke('search',{statusFilter:'work',next})
  assert.deepEqual(last.rows,(await view('is:活动')).rows)
  assert.equal(last.rows[0].info.number,'307')
  assert.equal(last.next,undefined)
  assert.equal((await view('is:待复核')).rows[0].info.number,'308')
  assert.equal((await view('is:未知')).rows[0].info.number,'309')
  assert.equal((await view('all')).total,203)
  await assert.rejects(f.invoke('search',{next,statusFilter:'all'}),/列表已更新/)
  await assert.rejects(f.invoke('search',{snapshot,query:'变更条件'}),/列表已更新/)
  assert.equal(f.config.calls,1)
  f.config.failure='查询超时'
  const stale=await f.invoke('search',{statusFilter:'is:活动'})
  assert.ok(stale.stale)
  assert.equal(stale.snapshot,snapshot)
  assert.deepEqual(stale.rows,last.rows)
  assert.deepEqual(stale.statuses,first.statuses)
  f.config.failure=''
  await f.invoke('search')
  await assert.rejects(view('work'),/列表已更新/)
  assert.equal(f.config.calls,3)
})
test('A07 空结果与超时分开，显示同一范围的旧时间，回显不泄露上游地址',async t=>{
  const f=await fixture(t)
  await f.setup('本地',{acceptor:'无'})
  const r=await f.invoke('search')
  assert.deepEqual(r.rows,[])
  f.config.failure='超时 https://example.invalid/token'
  const stale=await f.invoke('search')
  assert.equal(stale.at,r.at);assert.ok(stale.stale);assert.ok(!stale.error.includes('example.invalid'))
  await assert.rejects(f.invoke('search',{date:'2026-02-29'}))
  await assert.rejects(f.invoke('search',{query:'2'}))
})
test('A08/A09 反复点击与重启只留一单，下载失败再补，原文和附件进入工作区',async t=>{
  const f=await fixture(t)
  await f.setup()
  const view=await f.invoke('detail',{number:'107'})
  const plan={key:view.key,hospital:'甲院',remember:true,selected:['a1']}
  await assert.rejects(f.invoke('file',{...plan,selected:['other']}))
  f.config.failure='上游附件失败'
  const [a,b]=await Promise.all([f.invoke('file',plan),f.invoke('file',plan)])
  assert.equal(a.root,b.root);assert.equal(a.version,b.version)
  assert.equal(a.info.attachments[0].state,'failed')
  f.restart()
  const detail=await f.invoke('detail',{number:'107'})
  assert.equal(detail.suggested,'甲院')
  f.config.failure=''
  const ok=await f.invoke('file',{...plan,key:detail.key})
  assert.equal(ok.info.attachments[0].state,'stored')
  assert.equal(ok.version,2)
  assert.equal((await f.invoke('recent')).rows.length,1)
  assert.ok((await readFile(join(ok.root,'需求说明.md'),'utf8')).includes('<p>私有原始标识</p>'))
  await f.setup('其他')
  assert.equal((await f.invoke('recent')).rows.length,0)
  await assert.rejects(f.invoke('openCase',{archiveId:a.archiveId}),/当前账号/)
})
test('A10 旧档预览不跟随路径，没有确认不写目录，关联手工单保留原路径',async t=>{
  const f=await fixture(t)
  await f.setup()
  const old=join(f.parent,'requirement.json')
  const text=JSON.stringify({requirement:{id:'999',title:'旧材料',description:'描述'},sources:[{path:'../other'}]})
  await writeFile(old,text)
  assert.equal(await f.invoke('legacy'),null)
  f.config.chosen=[old]
  const row=await f.invoke('legacy')
  assert.equal(row.info.source,'manual');assert.equal(row.info.raw,undefined)
  assert.equal(await readFile(old,'utf8'),text)
  assert.deepEqual((await f.invoke('recent')).rows,[])
  await assert.rejects(readdir(f.baseDir))
  const manual=await f.invoke('manual',{hospital:'甲院',title:'手工内容',summary:'原文'})
  const a=await f.invoke('file',{hospital:'甲院',key:manual.key})
  const bos=await f.invoke('detail',{number:'107'})
  const b=await f.invoke('file',{hospital:'甲院',key:bos.key,linkId:a.archiveId})
  assert.equal(a.root,b.root);assert.equal(a.archiveId,b.archiveId)
  assert.equal((await f.invoke('recent')).rows.length,1)
})
test('系统密钥库不可用时拒绝保存，不写入普通配置和前台',async t=>{
  const f=await fixture(t)
  f.config.protection='unavailable'
  const cred={gateway:'fakePrivateOne',token:'fakePrivateTwo'}
  await assert.rejects(f.setup('本地',cred),/未提供/)
  assert.equal(f.vault.size,0)
  f.config.protection='os-keyring'
  const result=await f.setup('本地',cred)
  assert.equal(f.vault.size,1)
  assert.ok(!JSON.stringify([result,...f.storage.entries()]).includes('fakePrivate'))
  await f.setup('本地',{clearToken:true});assert.equal(f.vault.size,0)
})
