import {type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {join,resolve} from 'node:path'
import {readFile} from 'node:fs/promises'
import {digest} from '../src/profile'
import {createEngine} from '../src/engine'
import {createImporter} from '../src/importer'
import {readLocalFiles,decodeSource} from '../src/locator-source'
import {locatorStore} from '../src/locator-store'
import {preparationActions} from '../src/prepare'
import {resolveCase} from '../src/case-context'
import type {Gateway,PreparationView,RawSource,RemoteTarget,RemoteContext} from '../src/prepare-types'
import type {Dependencies} from '../src/prepare-core'
import type {LocateHandle,LocatorView} from '../src/locator-types'
import type {CaseHandle} from '../src/review-types'
import {locatorFixture} from './locator-fixture'
import {js,page,cls,xls,deny,more} from './prepare-cases'

export function raw(file:string,body:string){
  const data=Buffer.from(body)
  return {file,data,origin:'演练目标 · DEVICE1 · MED',sha256:digest(data)}
}
export async function setupRig(t:TestContext){
  const initial=await locatorFixture(t)
  const {f,menu}=initial
  const c=await resolveCase(f.session,initial.h)
  const site={hospital:menu.hospital,campus:menu.campus,version:menu.version}
  const catalog=locatorStore(f.home,c.identity.profile.scope,site)
  const source=new Map([
    [js,"function queue(){return '等候';}\r\n"],
    [page,'<title>列表显示检查提示</title>\n<script src="Queue.js"></script>'],
    [cls,'Class web.Queue Extends %RegisteredObject\n{\n}\n'],
    [xls,'#(##class(web.Queue).Export())#'],
    [more,'function clock(){return 1;}'],
    [deny,'// 不允许取得此文件']
  ])
  const selected:RemoteTarget={id:digest('device scoped'),label:'设备甲',routeId:'a'.repeat(16),deviceId:'b'.repeat(32),
    hospital:f.hospital,namespace:'MED',environment:'测试',policy:digest('test'),online:true}
  const state={target:structuredClone(selected),puts:[] as string[][],reads:[] as string[],acks:0,ackChecks:0,opens:[] as string[],
    breakAt:'',missing:new Set<string>(),extra:false,corrupt:false,forgetAck:false,disconnect:false,denyOpen:false,swapBeforePut:false}
  const fail=(code:string)=>{throw Object.assign(Error(code),{code})}
  const check=(target:RemoteTarget)=>{
    const current=state.target
    if(!current.online)fail('DEVICE_OFFLINE')
    if(current.id!==target.id||current.namespace!==target.namespace||current.deviceId!==target.deviceId||
      current.policy!==target.policy||current.routeId!==target.routeId)fail('TARGET_CHANGED')
  }
  const gateway:Gateway={
    targets:async()=>[structuredClone(state.target)],
    async bind(site,target,guard){
      await guard()
      check(target)
      return {site,target,root:site.root,signature:digest(JSON.stringify([site,target]))}
    },
    async submit(binding,patterns,record,guard){
      await guard()
      check(binding.target)
      if(state.swapBeforePut)fail('TARGET_CHANGED')
      const task:RemoteContext={deviceId:binding.target.deviceId,routeId:binding.target.routeId,projectRoot:binding.root,
        namespace:binding.target.namespace,taskId:(state.puts.length+1).toString().padStart(32,'0'),expiresAt:Date.now()+600000,patterns}
      await record(task)
      await guard()
      check(binding.target)
      state.puts.push([...patterns])
      if(state.disconnect)fail('UNKNOWN')
    },
    async poll(binding,context,persist,ackOnly,guard){
      await guard()
      check(binding.target)
      assert.equal(context.projectRoot,binding.root)
      if(ackOnly){state.ackChecks++;return 'confirmed'}
      state.reads.push(context.taskId)
      const files:RawSource[]=context.patterns.filter(x=>!state.missing.has(x)).map(name=>raw(name,source.get(name)!))
      if(state.extra)files.push(raw(deny,source.get(deny)!))
      if(state.corrupt)files[0].sha256='0'.repeat(64)
      await persist({ok:true,files})
      state.acks++
      if(state.forgetAck)fail('UNKNOWN')
      return 'confirmed'
    }
  }
  const deps:Dependencies={gateway,readLocal:readLocalFiles,importer:createImporter(f.home,createEngine({script:resolve('dist/runtime/source_intake.py')})),
    open:async(root,file)=>{
      if(state.denyOpen)throw Error('injected')
      await readFile(join(root,file));state.opens.push(file)
    },checkpoint:phase=>{if(state.breakAt===phase)throw Error('simulated restart at '+phase)}
  }
  const inspect=deps.importer.preview
  deps.importer.preview=async(...args)=>{
    try{return await inspect(...args)}
    catch(e){t.diagnostic('preview '+String(e)+' '+(e as Error).stack?.split('\n').slice(0,4).join(' '));throw e}
  }
  const attach=()=>Object.assign(f.session.actions,preparationActions(f.session,deps))
  attach()
  const restart=async()=>{await f.restart();attach()}
  const prep=async(h:CaseHandle,name='prepareGet',opts:Record<string,unknown>={})=>f.call<PreparationView>(name,{...h,...opts})
  const mapped=async(entry:string,files:string[],h:LocateHandle=initial.h)=>{
    const old=await catalog.catalog()
    if(files.includes(cls))source.set(js,'tkMakeServerCall("web.Queue","List");\nwindow.open("QueueXls.csp");')
    if(files.length)await catalog.append({sources:files.map(x=>decodeSource(x,Buffer.from(source.get(x)!)))},old.revision)
    const first=await initial.call('locateGet',{},h)
    const analysis=await initial.call('locateAnalyze',{catalogDigest:first.catalog.digest,query:{...first.query,entry}},h)
    return {analysis,confirm:async()=>initial.call<LocatorView>('locateFreeze',{revision:analysis.revision,query:analysis.query,
      analysis:analysis.analysis,confirmed:true},h)}
  }
  const authorize=async(entry=js,files=[js],handle:LocateHandle=initial.h)=>{
    const {analysis,confirm}=await mapped(entry,files,handle)
    assert.ok(analysis.result.complete,JSON.stringify(analysis.result.issues))
    const verified=await confirm()
    assert.ok(verified.frozen)
    const targets=await prep(handle,'prepareTargets')
    const targetId=targets.targets[0].id
    await prep(handle,'prepareBind',{targetId})
    const params={targetId,reviewDigest:handle.reviewDigest,planId:verified.frozen.id}
    return {handle,plan:verified.frozen,params,start:()=>prep(handle,'prepareStart',params)}
  }
  return {...initial,source,catalog,state,deps,attach,restart,prep,mapped,authorize}
}
