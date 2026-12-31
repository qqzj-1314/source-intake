import type {EngineRequest,EnginePlan,DiffLine} from './engine'
import type {CaseHandle} from './review-types'
// Legacy direct Worker requests. Orca's editor has a much smaller 64 KiB frame.
export const PASTE_JSON_BYTES = 960_000
export const PASTE_MAX_BYTES = 16 * 1024 * 1024
// 36 KiB of UTF-8 becomes 48 KiB of base64, leaving space for the envelope.
export const PASTE_PART_BYTES = 36 * 1024
export type RawSource={file:string;data:Uint8Array;sha256:string;origin:string;hospital?:true}
export type StageFile={file:string;origin:string;sha256:string;bytes:number;encoding:string;hospital?:true;working?:{encoding:'UTF-8';sha256:string;bytes:number};target?:string;state:'ready'|'identical'|'conflict'|'unknown'|'written'|'reverted';issue?:string}
export type Prepared={root:string;operation:string;items:StageFile[];request?:EngineRequest;plan?:EnginePlan;digest:string}
export type Applied={root:string;operation:string;items:StageFile[];batchId?:string;status:'applied'|'blocked'|'reverted'|'partial';issue?:string}
export type GatewaySite={hospital:string;campus:string;version:string;baseDir:string;root:string}
export type RemoteTarget={id:string;label:string;hospital:string;routeId:string;deviceId:string;namespace:string;environment:string;policy:string;online:boolean}
export type RemoteBinding={target:RemoteTarget;root:string;signature:string;site:GatewaySite}
export type RemoteContext={taskId:string;routeId:string;deviceId:string;namespace:string;projectRoot:string;patterns:string[];expiresAt:number;[k:string]:unknown}
export type Guard=()=>Promise<void>
export type RemoteResult={ok:boolean;files:RawSource[];issue?:string}
export type RemoteStatus='waiting'|'confirmed'|'expired'|'unknown'|'failed'
export interface Gateway {
  targets(site:GatewaySite,signal?:AbortSignal):Promise<RemoteTarget[]>
  bind(site:GatewaySite,target:RemoteTarget,guard:Guard,signal?:AbortSignal):Promise<RemoteBinding>
  submit(binding:RemoteBinding,files:string[],record:(context:RemoteContext)=>Promise<void>,guard:Guard,signal?:AbortSignal):Promise<void>
  poll(binding:RemoteBinding,context:RemoteContext,persist:(result:RemoteResult)=>Promise<void>,ackOnly:boolean,guard:Guard,signal?:AbortSignal):Promise<RemoteStatus>
}
export interface Importer {
  preview(root:string,operation:string,files:RawSource[]):Promise<Prepared>
  apply(prepared:Prepared,guard:Guard):Promise<Applied>
  reconcile(prepared:Prepared):Promise<Applied|undefined>
  revert(receipt:Applied,guard:Guard):Promise<Applied>
  original(receipt:Applied,file:string):Promise<Uint8Array>
  current(receipt:Applied,file:string):Promise<Uint8Array>
}
export type TrackState='draft'|'submitting'|'waiting'|'staged'|'blocked'|'applying'|'imported'|'opening'|'opened'|'reverting'|'reverted'|'uncertain'|'quarantined'|'offline'
export type ProjectSummary={batch:string;entry:string;script?:string;method?:string}
export type BatchView={
  project?:ProjectSummary
  id:string;planId?:string;kind:'local'|'hospital';at:string;state:TrackState;message:string;requested:string[]
  items:StageFile[];missing:string[];discovered:string[];unresolved:string[];parent?:string
  task?:string;ack?:RemoteStatus;entry?:string;batchId?:string;canOpen:boolean;canRevert:boolean;canPoll:boolean
  canApply:boolean;canRetry:boolean;ready:boolean;stale?:boolean;device?:string
}
export type DisplayTarget=Pick<RemoteTarget,'id'|'label'|'namespace'|'environment'|'online'>
export type PullTarget={id:string;label:string;online:boolean;matches:boolean}
export type PreparationView={
  pullTargets?:PullTarget[];pullPending?:{files:string[];label:string;task:string}
  handle:CaseHandle;targets:DisplayTarget[];targetId?:string;targetLabel?:string;message?:string;root?:string
  revision:number;local:StageFile[];candidates?:string[];batches:BatchView[];conflicts:string[];selected?:string;ready:boolean
}
export type ReadView={file:string;sha256:string;origin:string;encoding:string;start:number;lines:string[];total:number;diff?:DiffLine[];issue?:string
  changeHash?:string;practice?:{recorded:boolean;scope:string;review:string}}
