import type { OrcaWorkerApi } from 'orca/worker';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile, lstat } from 'node:fs/promises';
import { createEngine, textDiff } from './engine';
import { openWorkspaceFile, workspaceFile, type WorkspaceHost } from './workspace';
import { createOnce, ensureDirectory, privateHome, verifyState } from './local';
import { selectFiles } from './picker';
import {createGateway} from './gateway'
import {createPullReader} from './pull-reader'
import {createImporter} from './importer'
import {preparationActions} from './prepare'
import {readLocalFiles} from './locator-source'
import {locatorActions} from './locator'
import {directoryActions} from './directory'
import {reviewActions} from './review'
import { intake, inputObject } from './intake';
import { botActions } from './bot-send';
let session: ReturnType<typeof intake>|undefined;
export async function deactivate(){const previous=session;session=undefined;await previous?.close()}

const demos = [
  {id:'consult', number:'DEMO-01',title:'会诊明细增加会诊人筛选',hospital:'示例医院',summary:'列表按会诊人筛选，导出与查询结果保持一致。原有统计口径不变。',filename:'Consult.js',
   before:'function filterConsults(rows) {\n  return rows;\n}\n',after:'function filterConsults(rows, doctor) {\n  if (!doctor) return rows;\n  return rows.filter(row => row.doctor === doctor);\n}\n'},
  {id:'print',number:'DEMO-02',title:'打印前显示份数',hospital:'示例医院',summary:'预览时标明打印份数。没有选择时沿用原来的默认值。',filename:'PrintPreview.js',
   before:"function label() {\n  return '打印';\n}\n",after:"function label(copies = 1) {\n  return '打印 ' + copies + ' 份';\n}\n"},
  {id:'queue',number:'DEMO-03',title:'候诊列表显示等候时间',hospital:'练习门诊',summary:'在列表中增加等候时间，保留叫号顺序。',filename:'Queue.js',
   before:"function describe(row) {\n  return row.number;\n}\n",after:"function describe(row) {\n  return row.number + ' · ' + row.minutes + ' 分钟';\n}\n"}
];
function selected(input: unknown) {
  const value=demos.find(x=>x.id===(input as {id?:string})?.id);
  if(!value) throw Error('没有找到这条练习，请返回列表。');
  return value;
}
export function selection(input: unknown) {
  const v=input as Record<string,unknown>|null;
  return {id: demos.find(x=>x.id===v?.id)?.id||'',query:typeof v?.query==='string'?v.query.slice(0,150):'',
    scroll:typeof v?.scroll==='number'&&Number.isFinite(v.scroll)?Math.max(0,Math.min(v.scroll,1e6)):0};
}

export async function protectSecret(orca:OrcaWorkerApi,key:string,value:string) {
  const protection=await orca.host.call('secrets.protection',{});
  if(protection.status!=='os-keyring') throw Error('系统凭据保护不可用，未保存。');
  await orca.host.call('secrets.set',{key,value});
}

export function engine() {
  const script=fileURLToPath(new URL('./runtime/source_intake.py', import.meta.url));
  return createEngine({script});
}

async function diagnostics(orca:OrcaWorkerApi) {
  const root=privateHome();
  const checks:{name:string,ok:boolean,detail:string}[]=[];
  const check=async(name:string,fn:()=>Promise<string>,failed:string)=>{
    try {checks.push({name,ok:true,detail:await fn()})}
    catch {checks.push({name,ok:false,detail:failed})}
  };
  await check('工作区', async()=>{
    const result=await orca.host.call('workspace.list',{});
    if(result.truncated) throw Error();
    return '已连接本机 Orca · Node '+process.versions.node;
  },'工作区列表无法完整读取，请检查插件权限。');
  await check('本机记录',()=>verifyState(root),'当前运行时不能打开 SQLite，请检查目录权限和版本。');
  await check('凭据保护',async()=>{
    if((await orca.host.call('secrets.protection',{})).status!=='os-keyring') throw Error();
    return '系统密钥库可用';
  },'系统密钥库不可用，已禁止保存凭据。');
  await check('源码导入',async()=>{
    const result=await engine().selfTest(await ensureDirectory(path.join(root,'self-check')));
    if(!result.ok) throw Error();
    return result.detail;
  },'请检查 Python 3.10+、插件内的导入引擎和本地写入权限。');
  return {checks};
}
const starter='我的需求.bosdesk';
async function showDesk(orca:OrcaWorkerApi) {
  const root=path.join(privateHome(),'我的需求');
  await createOnce(root,starter,'请在 Orca 桌面端启用「我的需求」。此文件只用于打开界面。\n');
  await openWorkspaceFile(root,starter,{host:orca as unknown as WorkspaceHost,register:true});
  return {path:root};
}
function exampleRoot(id:string) {
  return path.join(privateHome(),'本地练习',id);
}

// Orca enforces JSON values even for optional fields of nested objects.
export function jsonReply(value:unknown) {
  const raw=JSON.stringify(value)
  if(!raw||Buffer.byteLength(raw)>1_000_000)throw Error('返回资料过多，请缩小范围或分段查看。')
  return JSON.parse(raw)
}
export default function activate(orca:OrcaWorkerApi) {
  session=intake(orca);
  const operations=preparationActions(session,{
    gateway:createGateway(),pullReader:createPullReader(),importer:createImporter(session.home,engine()),readLocal:readLocalFiles,
    open:async(root,file)=>{await openWorkspaceFile(root,file,{host:orca as unknown as WorkspaceHost,register:true})}
  })
  Object.assign(session.actions,reviewActions(session),locatorActions(session),directoryActions(session),operations,
    botActions(session,demos[0]));
  for (const [name,action] of Object.entries(session.actions)) {
    orca.panels.handle(name, async(input,{signal})=>jsonReply(await action(inputObject(input??{}),signal)));
  }
  orca.commands.register('openDesk',async()=>{await showDesk(orca);return '已打开我的需求'});
  orca.panels.handle('openDesk',()=>showDesk(orca));
  orca.panels.handle('desk',async()=>({
    items:demos.map(({before,after,...row})=>row),
    selection:selection(await orca.storage.get('practice.selection'))
  }));
  orca.panels.handle('remember',async input=>{
    await orca.storage.set('practice.selection',selection(input));
    return {ok:true};
  });
  orca.panels.handle('diff',async input=>{
    const row=selected(input);
    let current=row.after;
    const root=exampleRoot(row.id);
    const exists=await lstat(root).catch((err:NodeJS.ErrnoException)=>{
      if(err.code==='ENOENT') return null;
      throw Error('工作副本不可读，请核对目录权限。');
    });
    if(exists) {
      const f=await workspaceFile(root,row.filename);
      if((await lstat(f.absolute)).size > 256*1024) throw Error('请在工作区查看大文件。');
      current=await readFile(f.absolute,'utf8');
    }
    const lines=textDiff(row.before,current);
    if(lines.length>600) lines.splice(599,lines.length,{kind:'limit',before:null,after:null,text:'仅显示前 599 行，请在工作区查看原件。'});
    return {filename:row.filename,lines};
  });
  orca.panels.handle('openSample',async input=>{
    const row=selected(input);
    const folder=exampleRoot(row.id);
    await createOnce(folder,row.filename,row.after);
    await openWorkspaceFile(folder,row.filename,{host:orca as unknown as WorkspaceHost, register:true});
    return {path:path.join(folder,row.filename)};
  });
  orca.panels.handle('diagnostics',()=>diagnostics(orca));
  orca.panels.handle('pick',async(_input,{signal})=>{
    const samples=path.join(privateHome(),'本地练习','选源示例');
    for (const row of demos) await createOnce(samples,row.filename,row.before);
    const paths=await selectFiles(samples,signal);
    return {names:paths.map(f=>path.basename(f)),cancelled:!paths.length};
  });
}
