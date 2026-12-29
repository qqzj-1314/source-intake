import type {EngineRequest,EnginePlan,DiffLine} from './engine'
import type {CaseHandle} from './review-types'
export type RawSource={file:string;data:Uint8Array;sha256:string;origin:string}
export type StageFile={file:string;origin:string;sha256:string;bytes:number;encoding:string;target?:string;state:'ready'|'identical'|'conflict'|'unknown'|'written'|'reverted';issue?:string}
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
export type BatchView={
  id:string;planId?:string;kind:'local'|'hospital';at:string;state:TrackState;message:string;requested:string[]
  items:StageFile[];missing:string[];discovered:string[];unresolved:string[];parent?:string
  task?:string;ack?:RemoteStatus;entry?:string;batchId?:string;canOpen:boolean;canRevert:boolean;canPoll:boolean
  canApply:boolean;canRetry:boolean;ready:boolean;stale?:boolean;device?:string
}
export type DisplayTarget=Pick<RemoteTarget,'id'|'label'|'namespace'|'environment'|'online'>
export type PreparationView={
  handle:CaseHandle;targets:DisplayTarget[];targetId?:string;targetLabel?:string;message?:string;root?:string
  revision:number;local:StageFile[];batches:BatchView[];conflicts:string[];selected?:string;ready:boolean
}
export type ReadView={file:string;sha256:string;origin:string;encoding:string;start:number;lines:string[];total:number;diff?:DiffLine[];issue?:string
  changeHash?:string;practice?:{recorded:boolean;scope:string;review:string}}
