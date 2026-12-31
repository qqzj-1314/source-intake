import {createRequire} from 'node:module'
import {basename,dirname,join,relative,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {lstat,mkdir,mkdtemp,readdir,readFile,realpath,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {buildUI} from './ui-build.mjs'

const here=fileURLToPath(new URL('.',import.meta.url))
const root=resolve(here,'../..')
const src=join(root,'integrations/orca-intake/src')
const {build}=createRequire(join(src,'../package.json'))('esbuild')
const output=join(root,'universal')
const verify=process.argv[2]==='--verify'
if(process.argv.length>(verify?3:2))throw Error('Usage: node integrations/universal/build.mjs [--verify]')
const stage=await mkdtemp(join(tmpdir(),'intake-build-'))
const normalize=s=>s.replaceAll('\r\n','\n').replace(/[ \t]+$/gm,'')
const read=async file=>(await readFile(file,'utf8')).replaceAll('\r\n','\n')
const put=async(file,data)=>{
  const dest=join(stage,file)
  await mkdir(dirname(dest),{recursive:true})
  await writeFile(dest,data)
}

// Adapt host-only imports and labels while leaving the Orca sources and binary intact.
const edits={
  'worker.ts':[
    ["import { botActions } from './bot-send';",''],
    [',operations,\n    botActions(session,demos[0])',',operations'],
    ['已连接本机 Orca','本地工作台'],
    ['系统密钥库可用','Windows 当前用户加密保护可用'],
    ['系统密钥库不可用，已禁止保存凭据。','当前用户加密保护不可用，已禁止保存凭据。'],
    ["  orca.commands.register('openDesk',async()=>{await showDesk(orca);return '已打开我的需求'});",''],
    ["  orca.panels.handle('openDesk',()=>showDesk(orca));",''],
    ["'./runtime/source_intake.py'","'./skill/source-intake/scripts/source_intake.py'"],
    ['createEngine({script})','createEngine({script,python:process.env.SOURCE_INTAKE_PYTHON})']
  ],
  'universal-server.mjs':[
    ["import.meta.url.endsWith('/bin/universal-server.mjs') ? 'standalone' : 'source'","'standalone'"],
    ["'work-handoff']","'work-handoff', 'workbench', 'source-map', 'directory-search', 'recent']"],
    ['只读显示服务端两个 BOS 环境变量是否均已配置','只读显示当前账号 BOS 配置是否完整']
  ],
  'local.ts':[['SourceIntakeOrca','SourceIntakeUniversal']],
  'directory-input.ts':[['pythonRuntime(path.dirname(script))','pythonRuntime(path.dirname(script),process.env.SOURCE_INTAKE_PYTHON)']],
  'picker.ts':[['pythonRuntime(path.dirname(script))','pythonRuntime(path.dirname(script),process.env.SOURCE_INTAKE_PYTHON)']],
  'profile.ts':[['Orca需求','我的需求-通用版']],
  'prepare-import.ts':[
    ['待打开工作区','待定位文件'],['正在打开正确的工作区','正在定位工作副本'],
    ['工作区未打开。请重试打开','文件未定位。请重试定位'],['已打开。','已请求定位。']
  ]
}
const adapters={name:'desktop-adapter',setup(ctx){
  ctx.onResolve({filter:/^\.\/workspace(?:\.ts)?$/},()=>({path:join(here,'workspace.mjs')}))
  ctx.onLoad({filter:/\.(?:ts|mjs)$/},async({path})=>{
    const name=basename(path)
    if(!Object.hasOwn(edits,name)||dirname(path)!==(name.endsWith('.ts')?src:join(root,'plugin')))return
    let contents=await read(path)
    for(const [before,after] of edits[name]){
      if(contents.split(before).length!==2)throw Error(name+' 的适配点有变化 '+before)
      contents=contents.replace(before,after)
    }
    return {contents,loader:name.endsWith('.ts')?'ts':'js'}
  })
}}

async function bundle(entry,filename){
  const result=await build({
    absWorkingDir:root,entryPoints:['integrations/universal/'+entry],outfile:join(stage,filename),
    nodePaths:[join(root,'plugin/node_modules')],platform:'node',target:'node22.19',format:'esm',
    bundle:true,minify:true,charset:'utf8',metafile:true,legalComments:'inline',plugins:[adapters],
    banner:{js:"import {createRequire as _req} from 'node:module';const require=_req(import.meta.url);"}
  })
  const files=Object.keys(result.metafile.inputs)
  if(files.some(file=>/\/(bot-send|bot-chat)\.ts$/.test(file)))throw Error('发布包不得包含 Bot 模块。')
}
async function collect(dir,prefix=''){
  const items=[]
  for(const entry of await readdir(dir,{withFileTypes:true})){
    if(entry.isSymbolicLink())throw Error('构建目录不允许链接 '+entry.name)
    if(entry.isDirectory())items.push(...await collect(join(dir,entry.name),prefix+entry.name+'/'))
    else if(entry.isFile())items.push(prefix+entry.name)
    else throw Error('构建目录出现非常规条目')
  }
  return items.sort()
}
async function publish(){
  const files=await collect(stage)
  if(!verify)await mkdir(output,{recursive:true})
  if(relative(output,await realpath(output)))throw Error('发布目录被重定向')
  const prior=await collect(output)
  for(const file of prior){
    if(!files.includes(file)||(await lstat(join(output,file))).nlink!==1)throw Error('未声明的发布文件或链接 '+file)
  }
  for(const file of files){
    const expected=await readFile(join(stage,file))
    const target=join(output,file)
    if(!verify){
      await mkdir(dirname(target),{recursive:true})
      await writeFile(target,expected)
    }
    const matches=file.endsWith('.cmd')?(await read(target))===expected.toString():(await readFile(target)).equals(expected)
    if(!matches)throw Error('分发文件与源码不一致 '+file)
  }
  console.log(JSON.stringify({files:files.length,verified:true}))
}
try{
  await buildUI(join(stage,'ui'))
  await bundle('desk.mjs','worker.mjs')
  await bundle('mcp-core.mjs','runtime/mcp-core.mjs')
  for(const file of ['web.mjs','mcp.mjs'])await put(file,await read(join(here,file)))
  for(const file of ['check.mjs','install.mjs','install.cmd','start.cmd'])await put(file,await read(join(here,'setup',file)))
  for(const file of ['picker.py','directory.py'])await put('runtime/'+file,await read(join(src,file)))
  for(const file of ['LICENSE','bin/THIRD_PARTY_NOTICES.md','orca/THIRD-PARTY.txt'])
    await put(basename(file),normalize(await read(join(root,file))))
  await put('plugin/package.json',JSON.stringify({name:'source-intake-universal',version:'1.0.0',private:true},null,2)+'\n')
  await put('.gitattributes','* text eol=lf\n*.cmd text eol=crlf\n')
  const skill='skill/source-intake/'
  for(const file of ['scripts/source_intake.py','scripts/requirement_context.py','scripts/requirement_index.py',
    'scripts/requirement_handoff.py','scripts/handoff_store.py','references/cli.md','references/handoff.md','LICENSE'])
    await put(skill+file,normalize(await read(join(root,skill,file))))
  await put(skill+'SKILL.md',await read(join(here,'SKILL.md')))
  await put('README.md',await read(join(here,'README.md')))
  await publish()
}finally{await rm(stage,{recursive:true,force:true,maxRetries:3})}
