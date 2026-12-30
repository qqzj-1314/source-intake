import {type TestContext} from 'node:test'
import {mkdtemp,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {intake,type Params} from '../src/intake'
import {preparationActions} from '../src/prepare'
import {createImporter} from '../src/importer'
import {createEngine} from '../src/engine'
import {readLocalFiles} from '../src/locator-source'
import {resolve} from 'node:path'
import {locatorActions} from '../src/locator'
import {reviewActions} from '../src/review'
import type {CaseHandle,ReviewView,SpecDraft} from '../src/review-types'
import type {CaseInfo,CaseRow,Settings} from '../src/case-types'

export async function deskFixture(t:TestContext){
  const parent=await mkdtemp(join(tmpdir(),'orca-spec-'))
  const home=join(parent,'profile')
  const baseDir=join(parent,'cases')
  const storage=new Map<string,unknown>()
  const host={storage:{get:async(k:string)=>storage.get(k),set:async(k:string,v:any)=>storage.set(k,v)},
    host:{call:async(m:string)=>{
      if(m==='secrets.protection')return {status:'none'}
      throw Error('本测试不允许隐式调用宿主 '+m)
    }}}
  const hospital='测试医院'
  const info:CaseInfo={source:'BOS',bosStatus:'分配',hospital,number:'2101',title:'列表显示检查提示',
    group:'试验组',summary:'列表显示检查提示，导出保持不变。',attachments:[],linked:[]}
  const source={file:Buffer.from('这是合成资料。'),paths:[] as string[],initial:undefined as string|undefined}
  const mock=()=>({detail:async()=>structuredClone(info),download:async()=>source.file,
    list:async()=>[structuredClone(info)],close:async()=>{}})
  const start=()=>{
    const s=intake(host as any,{home,env:{IMEDWAY_GATEWAY_KEY:'fixture-key',IMEDWAY_BOS_TOKEN:'fixture-token'},bos:mock as any,pick:async initial=>{source.initial=initial;return source.paths}})
    const forbidden=async()=>{throw Error('合成环境禁止真实网关和工作区调用')}
    const prepare=preparationActions(s,{
      gateway:{targets:forbidden,bind:forbidden,submit:forbidden,poll:forbidden},
      open:forbidden,readLocal:readLocalFiles,importer:createImporter(home,createEngine({script:resolve('dist/runtime/source_intake.py')}))
    })
    Object.assign(s.actions,reviewActions(s),locatorActions(s),prepare)
    return s
  }
  let session=start()
  const restart=async()=>{await session.close();session=start();return session}
  t.after(async()=>{await session.close();await rm(parent,{recursive:true,force:true,maxRetries:4,retryDelay:60})})
  const settings=await session.actions.settings({}) as Settings
  const {epoch}=await session.actions.saveSettings({epoch:settings.epoch,account:'合成',acceptor:'测试人',baseDir}) as Settings
  const call=async<T=any>(name:string,p:Params={})=>session.actions[name]({epoch,...p}) as Promise<T>
  const select=async()=>{const row=await call<CaseRow>('detail',{number:info.number});return {epoch,hospital:info.hospital,key:row.key,archiveId:row.archiveId,version:row.version}}
  const handle=await select()
  const get=(h:CaseHandle=handle)=>call<ReviewView>('reviewGet',h)
  const store=(v:ReviewView,draft:SpecDraft,h:CaseHandle=handle)=>call<ReviewView>('reviewSave',{...h,material:v.material,revision:v.revision,draft})
  const archive=async(h:CaseHandle=handle,selected:string[]=[])=>{
    const r=await call<CaseRow>('file',{...h,selected})
    return {key:r.key,hospital:r.info.hospital,version:r.version,epoch,archiveId:r.archiveId}
  }
  return {parent,home,baseDir,hospital,info,source,epoch,call,handle,host,start,get session(){return session},restart,select,get,store,archive}
}
export function readyDraft(v:ReviewView):SpecDraft{
  const draft=structuredClone(v.draft)
  draft.confirmedBy='测试经办人'
  draft.reason='合成验收样例按本院配置和核验记录确认，需要增加列表的提示字段。'
  draft.campus='东院区'
  draft.version='V1'
  for(const line of draft.clauses){
    Object.assign(line,{route:'development',verified:true,basis:'2026 年经测试环境复现，当前版本和角色已有显示权限，未提供此字段的开关，配置不能实现。',siteVersion:true,permission:true,setting:true,owner:'测试经办人',
      acceptance:'打开列表后，符合条件的每行显示检查提示，导出内容与原版一致。',next:'增加提示并验证导出不变',rollback:'恢复原版'})
  }
  return draft
}
