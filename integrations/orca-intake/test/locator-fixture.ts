import {type TestContext} from 'node:test'
import {deskFixture,readyDraft} from './desk-fixture'
import {locatorActions} from '../src/locator'
import type {LocateHandle,LocateQuery,LocatorView,Menu} from '../src/locator-types'
import {join} from 'node:path'
import {writeFile,mkdir} from 'node:fs/promises'

export async function locatorFixture(t:TestContext){
  const f=await deskFixture(t)
  const v=await f.get()
  const draft=readyDraft(v)
  const view=await f.store(v,draft)
  const {hospital,campus,version}=draft
  const h:LocateHandle={...f.handle,reviewDigest:view.digest!}
  const connect=()=>Object.assign(f.session.actions,locatorActions(f.session))
  connect()
  const call=async<T=LocatorView>(name:string,p:Record<string,unknown>={},key=h)=>f.call<T>(name,{...key,...p})
  const get=()=>call('locateGet')
  const suggest=(v:LocatorView,fields:Partial<LocateQuery>)=>call('locateAnalyze',{catalogDigest:v.catalog.digest,query:{...v.query,...fields}})
  const freeze=(v:LocatorView,p:Record<string,unknown>={})=>call('locateFreeze',{revision:v.revision,query:v.query,analysis:v.analysis,...p})
  const pick=async(v:LocatorView,files:Record<string,string>,replace=false)=>{
    f.source.paths=[]
    for(const [file,body] of Object.entries(files)){
      const src=join(f.parent,'authorised',file)
      await mkdir(join(src,'..'),{recursive:true})
      await writeFile(src,body)
      f.source.paths.push(src)
    }
    return call('locatePick',{catalogRevision:v.catalog.revision,replace})
  }
  const menu:Menu={id:'M-1',name:'急诊查询',path:'急诊/查询',file:'List.csp',params:'type=1',script:'List.js',permission:'值班医生',
    enabled:true,aliases:[],hospital,campus,version}
  return {f,h,connect,call,get,suggest,freeze,pick,menu}
}
