import type {OrcaWorkerApi} from 'orca/worker';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import path from 'node:path';
import type { Settings,Profile } from './case-types';

const store='intake.profile.v1';
export const digest=(s:string|Uint8Array)=>createHash('sha256').update(s).digest('hex');
export const epochError=()=>new Error('账号或设置已变化，请刷新后再操作。');
export function field(value:unknown,label:string,limit=140,required=false) {
  if(value===undefined||value===null) value='';
  if(typeof value!=='string'||value.length>limit||/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value))throw Error(label+'内容无效或过长。');
  const text=value.trim();
  if(required&&!text) throw Error('请填写'+label+'。');
  return text;
}
type Saved={account:string;acceptor:string;baseDir:string;generation:string;slot?:string;useUserEnv?:boolean};
type Pair={gateway:string;token:string};
export type Identity={settings:Settings;profile:Profile;pair:Pair;slot?:string};
function directory(value:unknown){
  const s=field(value,'归档目录',240)||path.join(homedir(),'Documents','Orca需求');
  const win=process.platform==='win32';
  if(!path.isAbsolute(s)||path.parse(s).root===path.resolve(s)||/[\r\n]/.test(s)||
      (win&&(!/^[a-z]:[\\/]/i.test(s)||/[:"<>|*?]/.test(s.slice(2))))||
      s.slice(path.parse(s).root.length).split(/[\\/]/).some(p=>/[. ]$/.test(p)||/^(\.git|\.source-intake|con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(p)))
    throw Error('请选择本机专用归档目录，不能使用磁盘根目录或相对路径。');
  return path.normalize(s);
}
// The Orca worker may start with a filtered environment. Only opt-in profiles
// use these two named user variables. No password appears on the command line.
export function parseUserVariable(name:'IMEDWAY_GATEWAY_KEY'|'IMEDWAY_BOS_TOKEN',stdout:string){
  const match=stdout.split(/\r?\n/).map(row=>row.trim()).filter(row=>row.startsWith(name+' ')||row.startsWith(name+'\t'))
  if(match.length!==1)return ''
  const value=match[0].slice(name.length).match(/^\s+REG_(?:EXPAND_)?SZ\s+([\x21-\x7e]{1,16384})$/)?.[1]
  return value??''
}
async function windowsPair():Promise<Pair>{
  const variable=(key:'IMEDWAY_GATEWAY_KEY'|'IMEDWAY_BOS_TOKEN')=>new Promise<string>(resolve=>{
    if(process.platform!=='win32'){resolve('');return}
    const system=process.env.SystemRoot||'C:\\Windows'
    const program=path.join(system,'System32','reg.exe')
    if(!path.isAbsolute(program)){resolve('');return}
    execFile(program,['query','HKCU\\Environment','/v',key],{windowsHide:true,timeout:4000,maxBuffer:32000},
      (error,stdout)=>resolve(!error?parseUserVariable(key,stdout):''))
  })
  const [gateway,token]=await Promise.all([variable('IMEDWAY_GATEWAY_KEY'),variable('IMEDWAY_BOS_TOKEN')])
  return {gateway,token}
}
export function profiles(host:OrcaWorkerApi, env:NodeJS.ProcessEnv=process.env, readUser=windowsPair) {
  async function current():Promise<Identity>{
    const config=await host.storage.get(store) as Saved|null;
    const account=field(config?.account,'账号别名',80)||'本机';
    const baseDir=directory(config?.baseDir);
    const acceptor=field(config?.acceptor,'接受人',100);
    const protectedAtRest=await host.host.call('secrets.protection',{}).then(r=>r.status==='os-keyring',()=>false);
    const slot=config?.slot;
    let pair:Pair={gateway:'',token:''};
    if(config?.useUserEnv===true)pair=await readUser();
    else if(slot) {
      if(protectedAtRest){
        const value=(await host.host.call('secrets.get',{key:slot})).value;
        if(value) {
          const saved=JSON.parse(value) as Pair;
          if(typeof saved.gateway==='string'&&typeof saved.token==='string')pair=saved;
        }
      }
    }else pair={gateway:env.IMEDWAY_GATEWAY_KEY||'',token:env.IMEDWAY_BOS_TOKEN||''};
    const scope=digest(JSON.stringify(['BOS:imedway',account,digest(pair.token),digest(pair.gateway)]));
    const epoch=digest(JSON.stringify([scope,baseDir,acceptor,config?.generation||'initial']));
    return {settings:{useUserEnv:config?.useUserEnv===true,account,acceptor,baseDir,epoch,hasGateway:!!pair.gateway,hasToken:!!pair.token,protected:protectedAtRest,configured:!!pair.gateway&&!!pair.token,fromEnvironment:(config?.useUserEnv===true||!slot)&&!!(pair.gateway||pair.token)},profile:{scope,acceptor,baseDir},slot,pair};
  }
  async function requireCurrent(epoch:unknown){
    const identity=await current();
    if(identity.settings.epoch!==epoch)throw epochError();
    return identity;
  }
  async function update(input:Record<string,unknown>){
    const old=await requireCurrent(input.epoch);
    const account=field(input.account,'账号别名',80)||'本机';
    const acceptor=field(input.acceptor,'接受人',100);
    if(/[\r\n]/.test(account+acceptor))throw Error('账号与接受人不能换行。');
    const record:Saved={account,acceptor,baseDir:directory(input.baseDir),generation:randomUUID()};
    const gateway=field(input.gateway,'网关密钥',16384);
    const token=field(input.token,'BOS 令牌',16384);
    if(input.useUserEnv===true){
      if(token||gateway)throw Error('已选择 Windows 用户环境变量，请将两项凭据输入框留空。');
      const pair=await readUser();
      if(!pair.gateway||!pair.token)throw Error('未能读取 Windows 当前用户的两项 BOS 环境变量，请核对后重试。');
      record.useUserEnv=true;
      if(old.slot && !input.clearToken)record.slot=old.slot;
    }else if(token||gateway){
      if(!token||!gateway||input.clearToken||/[\r\n]/.test(token+gateway))throw Error('请同时填写网关密钥与 BOS 令牌，或同时留空。');
      if(!old.settings.protected)throw Error('系统未提供密钥保护，凭据没有保存。');
      record.slot='bos.'+randomUUID();
      await host.host.call('secrets.set',{key:record.slot,value:JSON.stringify({gateway,token})});
    }else if(old.slot && !input.clearToken)record.slot=old.slot;
    try {
      await host.storage.set(store,record);
    }catch{
      if(record.slot && record.slot!==old.slot)await host.host.call('secrets.delete',{key:record.slot}).catch(()=>{});
      throw Error('设置写入失败，已保留原设置。');
    }
    if(old.slot && record.slot!==old.slot)await host.host.call('secrets.delete',{key:old.slot});
    return (await current()).settings;
  }
  return {current,update,requireCurrent};
}
