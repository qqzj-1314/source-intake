// Shared by worker actions and standalone Node readers. Do not load the app or archive here.
import {field} from './profile.ts'

export function singleLine(value:unknown,label:string,limit=120,required=false){
  const v=field(value,label,limit,required).normalize('NFC')
  if(/[\r\n\t]/.test(v))throw Error(label+'不能换行。')
  return v
}
export function integer(value:unknown,label:string,min=0){
  if(typeof value!=='number'||!Number.isSafeInteger(value)||value<min)throw Error(label+'无效。')
  return value
}
export const inputObject=(input:unknown):Record<string,unknown>=>{
  if(input===null||typeof input!=='object'||Array.isArray(input))throw Error('请求内容无效。')
  return input as Record<string,unknown>
}
