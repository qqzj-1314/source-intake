import type {Site} from './review-types'

export type Kind = 'menu' | 'source'
export type EntryState = 'ready' | 'disabled' | 'broken' | 'dynamic' | 'report' | 'group' | 'unsupported'
export type Link = {file:string;line:number}
export type Entry = {
  id:string; kind:Kind; name:string; code:string; path:string; file:string; params:string
  state:EntryState; flags:string[]; permission:string; report:string
  row?:number; originalId?:string; hash?:string; refs?:Link[]; title?:string
}
export type Note = {description:string;tags:string[]}
export type IndexStats = {
  rows:number; pages:number; distinct:number; disabled:number; unresolved:number
  reports:number; skipped:number; undecoded:number; utf16:number
}
export type Batch = {kind:Kind; origin:string; stats:IndexStats; rows:Entry[]}
export type Summary = Omit<Batch,'rows'> & {site?:Site;revision:number;at:string}
export type Change = {kind:'新增'|'改动'|'移除'; name:string; before:string; after:string}
export type Preview = Omit<Batch,'rows'> & {
  token:string; site?:Site; added:number; updated:number; removed:number; unchanged:number
  examples:Change[]; matched:number; reportsMatched:number
}
export type DirectoryOverview = {sites:Summary[]; source?:Summary; annotated:number}
export type Filter = 'all'|'menus'|'linked'|'source'|'review'|'reports'|'disabled'|'notes'
export type Match = Omit<Entry,'refs'|'hash'> & Note & {
  wire:string; repo:string; linked:number; reason:string; score:number; usable:boolean
}
export type Dep = Link & {from:string;repo:string;depth:number}
export type Detail = {item:Match;deps:Dep[];more:boolean;unresolved:number;alternatives:string[];stamp:string
  linkedNote?:Note & {title:string}}
export type DirectoryPage = {
  rows:Match[]; count:number; offset:number; stamp:string
  matched:number; pages:number; distinct:number; reportsMatched:number; selectable:number
}
export type DirectoryChoice = {id:string;stamp:string;files:string[];prefix?:string}
export type DirectoryPicks = {stamp:string;items:Match[];site:Site;total:number;hasMenus:boolean}
