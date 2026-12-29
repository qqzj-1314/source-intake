import { lstat,readFile,realpath } from 'node:fs/promises';
import path from 'node:path';
import { digest,field } from './profile';
import type { CaseInfo } from './case-types';

export async function legacyPreview(file:string):Promise<CaseInfo>{
  if(path.basename(file).toLowerCase()!=='requirement.json'||!path.isAbsolute(file))throw Error('请选择旧档案里的 requirement.json。');
  const info=await lstat(file);
  if(!info.isFile()||info.isSymbolicLink()||info.size>2*1024*1024||path.relative(await realpath(file),file)!=='')throw Error('旧档案文件异常或超过 2 MiB。');
  const raw=(await readFile(file,'utf8')).replace(/^\uFEFF/,'');
  let record;
  try{record=JSON.parse(raw)?.requirement}catch{}
  if(!record||typeof record!=='object')throw Error('未识别旧版需求结构，请选择单据目录中的 requirement.json。');
  // Only explicit text fields. A path, URL or attachment name in the file is never followed.
  const number=String(record.id??'').trim();
  return {source:'manual',number:/^\d{1,20}$/.test(number)?number:'LOCAL-'+digest(raw).slice(0,12),
    title:field(record.title,'标题',500,true),hospital:'',
    summary:field(record.description,'需求原文',80_000),raw,linked:[],attachments:[]};
}
