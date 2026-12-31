import type {TeamPage} from './directory-map'
import type {Note} from './directory-types'

export type MapFields=Required<TeamPage>
export type MapEdit=MapFields & Note & {id:string}
export type SourceMapRow=MapEdit & {
  path:string;file:string;type:string;title:string;hash:string;state:string;flags:string[];references:number
  builtin:boolean;canEditIds:boolean;custom:boolean;defaults?:MapFields
}
export type SourceMapPage={rows:SourceMapRow[];total:number;stamp:string;origin:string;reference?:boolean}
