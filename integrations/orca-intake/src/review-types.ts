import type {CaseInfo,Attachment} from './case-types'
export type Disposition='configuration'|'collaboration'|'development'|'pending'
export type Conclusion=Disposition|'partial'
export type Site={hospital:string;campus:string;version:string}
export type EvidenceKey={key:string;revision:number}
export type KnowledgeEntry=EvidenceKey & Site & {
  title:string;kind:'manual'|'configuration'|'dependency'|'verification'
  source:string;checkedAt:string;validUntil:string;content:string;retired:boolean
}
export type EvidenceEvent={key:string;revision:number;action:'import'|'retire'|'restore';at:string;actor:string;from?:number}
export type Handling={
  route:Disposition
  basis:string;reference?:EvidenceKey;verified:boolean
  siteVersion:boolean;permission:boolean;setting:boolean
  next:string;rollback:string
}
export function pendingHandling():Handling {
  return {route:'pending',basis:'',verified:false,siteVersion:false,permission:false,setting:false,next:'',rollback:''}
}
// Old versions keep their individual decisions and the exact approved subset.
export type Clause=Handling & {
  id:string;requirement:string;acceptance:string;owner:string
}
export type SpecDraft=Site & {
  scope:string;excluded:string;preserve:string;confirmedBy:string;reason:string
  handling?:Handling;clauses:Clause[];attachments:string[]
}
export type DecisionLine={id:string;result:Disposition;issues:string[];sources:string[]}
export type Assessment={
  invalidated?:string[];
  conclusion:Conclusion;lines:DecisionLine[];development:string[];issues:string[]
  checklist:string[];coordination:string[];changes:string[];recheck:string[]
}
export type SpecVersion={
  revision:number;at:string;material:string;draft:SpecDraft;assessment:Assessment
  digest:string;knowledge:string
}
export type ReviewContext={material?:string;info:CaseInfo;site:Site;entries:KnowledgeEntry[];previous?:SpecVersion;today:string}
export type ReviewView={
  attachments?:Attachment[];
  draft:SpecDraft;revision:number;material:string;assessment:Assessment;stale:boolean
  entries:KnowledgeEntry[];events:EvidenceEvent[];history:SpecVersion[];digest?:string
}
export type CaseHandle={key:string;archiveId?:string;version?:number;hospital:string;epoch:string;projectName?:string}
