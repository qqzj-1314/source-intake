import type {Site,CaseHandle} from './review-types'
import type {DirectoryChoice,DirectoryPicks} from './directory-types'
export type LocatorSource={file:string;text:string;sha256:string;bytes:number;truncated?:boolean;unknownEncoding?:boolean}
export type Menu=Site & {id:string;name:string;path:string;file:string;params:string;script:string;permission:string;enabled:boolean;aliases:string[]}
export type LocateQuery={query:string;entry:string;menuId:string;params:string;permission:string;extras:string[];excluded:string[];directory?:DirectoryChoice}
export type Candidate={id:string;name:string;file:string;line:number;reason:string;eligible:boolean;menu?:Menu}
export type FilePurpose='fetch'|'reference'|'excluded'
export type LocatedFile={file:string;purpose:FilePurpose;role:'entry'|'dependency'|'additional'|'consumer';line:number;reason:string;sha256?:string}
export type Edge={from:string;to?:string;line:number;reference:string;issue?:string}
export type LocateResult={entry:string;selected?:string;candidates:Candidate[];files:LocatedFile[];links:Edge[];issues:string[];regression:string[];complete:boolean;firstRound:boolean}
export type LocateInput={site:Site;sources:LocatorSource[];menus:Menu[];query:LocateQuery;directoryTerm?:string;caseId?:string}
export type Hit={file:string;line:number;excerpt:string;sha256:string}
export type Catalog={revision:number;menus:Menu[];sources:LocatorSource[];digest:string;at:string}
export type FileMeta=Omit<LocatorSource,'text'>
export type LocateContext={site:Site;digest:string;development:string[]}
export type Plan={sourceOnly?:true;id:string;revision:number;at:string;reviewDigest:string;catalog:string;site:Site;query:LocateQuery;result:LocateResult;files:string[];entry:string;previous?:string;reason:string;development:string[]}
export type LocatorView={catalog:{revision:number;at:string;digest:string;menus:Menu[];files:FileMeta[]};query:LocateQuery;result:LocateResult;frozen?:Plan;stale:boolean;revision:number;history:Plan[];analysis:string;directory?:DirectoryPicks}
export type LocateHandle=CaseHandle & {reviewDigest:string}
export type SourceExcerpt={file:string;sha256:string;start:number;total:number;lines:string[]}
