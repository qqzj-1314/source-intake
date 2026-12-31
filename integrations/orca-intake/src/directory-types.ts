import type {Site} from './review-types'
import type {TeamPage} from './directory-map'

export type Kind = 'menu' | 'source'
export type EntryState = 'ready' | 'disabled' | 'broken' | 'dynamic' | 'report' | 'group' | 'unsupported'
export type Link = {file:string;line:number}
export type Trace=Link & {kind:'navigation'|'method'|'configuration';method?:string}
export type Signals={terms:string;traces:Trace[];limited?:boolean}
export type Clue=Link & {from:string;kind:'navigation'|'missing'|'ambiguous'|'configuration'|'call'|'reverse';method?:string}
export type Practice={caseId:string;batch:string;number:string;file:string;tokens:string;at:string}
export type PriorHit=Pick<Practice,'file'|'number'|'at'>
export type Entry = {
  id:string; kind:Kind; name:string; code:string; path:string; file:string; params:string
  state:EntryState; flags:string[]; permission:string; report:string
  row?:number; originalId?:string; hash?:string; refs?:Link[]; title?:string
  signals?:Signals
  team?:TeamPage
}
export type Note = {description:string;tags:string[]}
export type IndexStats = {
  rows:number; pages:number; distinct:number; disabled:number; unresolved:number
  reports:number; skipped:number; undecoded:number; utf16:number
  indexed?:number; indexedPages?:number; limited?:number
  teamVersion?:number; entries?:number; menuRows?:number; filtered?:number; reserved?:string[]
}
export type Batch = {kind:Kind; origin:string; stats:IndexStats; rows:Entry[]}
export type Summary = Omit<Batch,'rows'> & {site?:Site;revision:number;at:string}
export type Change = {kind:'新增'|'改动'|'移除'; name:string; before:string; after:string}
export type Preview = Omit<Batch,'rows'> & {
  token:string; site?:Site; added:number; updated:number; removed:number; unchanged:number
  examples:Change[]; matched:number; reportsMatched:number
}
export type DirectoryOverview = {sites:Summary[]; source?:Summary; annotated:number; remembered?:number}
export type Filter = 'all'|'team'|'menus'|'linked'|'source'|'review'|'reports'|'disabled'|'notes'|'pages'|'indirect'|'recommended'
export type Match = Omit<Entry,'refs'|'hash'|'signals'> & Note & {
  wire:string; repo:string; linked:number; reason:string; score:number; usable:boolean
  independent?:boolean; aliases?:number; evidence?:string[]
}
export type Dep = Link & {from:string;repo:string;depth:number}
export type Detail = {item:Match;deps:Dep[];more:boolean;unresolved:number;alternatives:string[];stamp:string
  clues?:Clue[];clueCount?:number;shortlist?:string[];menus?:{name:string;path:string;row?:number;permission:string;params:string;state:EntryState}[]
  linkedNote?:Note & {title:string}}
export type DirectoryPage = {
  rows:Match[]; count:number; offset:number; stamp:string
  matched:number; pages:number; distinct:number; reportsMatched:number; selectable:number
  localPages?:number; indexedPages?:number; indirect?:number; references?:number
}
export type DirectoryChoice = {id:string;stamp:string;files:string[];prefix?:string;verifiedPath?:boolean}
export type DirectoryPicks = {stamp:string;items:Match[];site:Site;total:number;hasMenus:boolean
  history?:PriorHit[];query?:string;needsIndex?:boolean}
