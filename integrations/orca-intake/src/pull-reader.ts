import {dirname, join} from 'node:path'
import {nameKey, sha} from './archive-input'
import {pairedTransfers, type GatewayOptions} from './gateway'
import {caseSignature, check, fail, pairing, profiles, rejectSafely, siteSnapshot, snapshot, routeDevices} from './gateway-target'
import {createRemoteV2Client, defaultRemoteV2Dir, type Profile, type Route} from './managed/remote-v2-client.mjs'
import type {GatewaySite, PullTarget, RemoteBinding} from './prepare-types'

// scope_v2.paired_source_policy, canonical JSON. Older managed policies
// must continue to use the reviewed plan and project binding workflow.
export const pairedPolicy = sha(JSON.stringify({classes:[], maxBytes:16*1024*1024, maxFiles:40,
  mode:'paired-exact', packages:[], version:2, webDirs:[]}))
type Family = 'personal' | 'team'
export type PairedBinding = RemoteBinding & {family:Family}
type Choice = {view:PullTarget; binding:PairedBinding}
type Options = GatewayOptions & {teamDir?:string; waitMs?:number}
const families: Family[] = ['personal','team']

function choices(site:GatewaySite, family:Family, row:Route, profile:Profile,
                 state:Awaited<ReturnType<typeof snapshot>>): Choice[] {
  const hospital=row.standardName || row.hospital
  if (row.status!=='active' || row.policySha256!==pairedPolicy || typeof hospital!=='string' ||
      /[A-Za-z0-9+/_-]{40}|bearer\s|[\u202a-\u202e\u2066-\u2069]/i.test(hospital)) return []
  const campus=row.campus==='-'?'':row.campus || ''
  const matches=nameKey(hospital)===nameKey(site.hospital) &&
    (!site.campus || !campus || nameKey(campus)===nameKey(site.campus))
  // The case is the destination. Use the selected route's identity as
  // the source, keeping both identities in the signed task context.
  const targets=routeDevices({...site,hospital,campus},row,profile,state)
  return targets.map(target=>{
    const signature=caseSignature(profile,site,target,family)
    const label=[hospital, campus && campus!==hospital ? campus : '', target.environment, target.namespace,
      family==='team'?'团队版':'个人版','设备 '+target.deviceId.slice(-8)].filter(Boolean).join(' · ')
    return {view:{id:sha(signature),label,online:target.online,matches},
      binding:{site,root:site.root,target,signature,family}}
  })
}

// No route credentials, raw exceptions or unreviewed server labels leave the Worker.
// Unlike a managed project, an intake draft need not have an archive directory yet.
export function createPullReader(options: Options = {}) {
  const personal=options.configDir ?? defaultRemoteV2Dir()
  const dirs={personal,team:options.teamDir ?? join(dirname(dirname(personal)),'team-v1','routes')}
  const timeoutMs=options.timeoutMs ?? 8000
  async function scope(site:GatewaySite) {
    // Include existing bindings in the selection fingerprint to detect
    // changes in flight. They never select or restrict the manual source.
    const [a,b]=await Promise.all(families.map(k=>snapshot(dirs[k],site,false)))
    if (a.owner!==b.owner) fail()
    return {owner:a.owner,roots:[...a.roots,...b.roots]}
  }
  async function discover(input: GatewaySite,signal?: AbortSignal) {
    const site=siteSnapshot(input)
    const state=await scope(site)
    let unavailable=0
    const groups=await Promise.all(families.map(async family=>{
      try {
        const configDir=dirs[family]
        const list=await profiles(configDir)
        if (!list.length) return []
        const client=createRemoteV2Client({configDir,profileSnapshot:list,timeoutMs,fetchImpl:options.fetchImpl})
        try {
          const status=await client.status({signal})
          const live=await profiles(configDir)
          return status.routes.flatMap(row=>{
            const profile=list.find(p=>p.routeId===row.routeId)
            if (row.error || !profile || !live.some(p=>pairing(p)===pairing(profile))) {
              unavailable++
              return []
            }
            return choices(site,family,row,profile,state)
          })
        } finally { await client.close() }
      } catch { unavailable++; return [] }
    }))
    if (signal?.aborted) fail('CANCELLED')
    const all=groups.flat().sort((a,b)=>Number(b.view.online)-Number(a.view.online) ||
      Number(b.view.matches)-Number(a.view.matches))
    return {all,unavailable}
  }

  const transfers=pairedTransfers({...options,configDir:personal,timeoutMs},async (input,guard,signal)=>{
    const {family,site,target,signature,root}=input as PairedBinding
    if (!families.includes(family) || root!==siteSnapshot(site).root) fail()
    const current=async ()=>(await profiles(dirs[family])).find(p=>p.routeId===target.routeId) ?? fail()
    const profile=await current()
    async function verify(row?:Route,online=false) {
      await check(guard,signal)
      if (pairing(await current())!==pairing(profile) ||
          caseSignature(profile,site,target,family)!==signature) fail()
      const state=await scope(site)
      if (row) {
        const choice=choices(site,family,row,profile,state).find(c=>c.binding.signature===signature)
        if (!choice) fail()
        if (online && !choice.view.online) fail('DEVICE_OFFLINE')
      }
    }
    await verify()
    return {profile,verify,async readCaseBinding(){
      await verify()
      return {root,routeId:target.routeId,signature}
    }}
  },options.waitMs)
  return {
    async list(site:GatewaySite,signal?:AbortSignal) {
      try {
        const {all,unavailable}=await discover(site,signal)
        return {targets:all.slice(0,100).map(c=>c.view),unavailable}
      } catch (e) { return rejectSafely(e,signal) }
    },
    async select(site:GatewaySite,id:string,signal?:AbortSignal) {
      try {
        const {all}=await discover(site,signal)
        const selected=all.filter(c=>c.view.id===id)
        if (selected.length!==1) fail()
        if (!selected[0].view.online) fail('DEVICE_OFFLINE')
        return {binding:selected[0].binding,label:selected[0].view.label}
      } catch (e) { return rejectSafely(e,signal) }
    },
    ...transfers,
  }
}
export type PullReader=ReturnType<typeof createPullReader>
