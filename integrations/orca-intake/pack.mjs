import {createHash} from 'node:crypto'
import {lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, writeFile} from 'node:fs/promises'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

const project = fileURLToPath(new URL('.',import.meta.url))
const release = path.resolve(project,'../../release')
const gitPackage = path.resolve(project,'../../orca')
const mode=process.argv[2]
if(process.argv.length>3||mode&&!['--verify','--check','--git','--verify-git'].includes(mode))
  throw Error('只支持 --check、--verify、--git 或 --verify-git')
const portable=mode==='--git'||mode==='--verify-git'
const version = JSON.parse(await readFile(path.join(project,'package.json'),'utf8')).version
if(!/^\d+\.\d+\.\d+$/.test(version))throw Error('发行版本不合法')
const final = path.join(release,'Orca-'+version)
const packages = [
  'orca-plugin.json', '我的需求.bosdesk', 'worker.mjs',
  'panel.html','panel.js','editor.html','editor.js','smoke.test.ts',
  'runtime/source_intake.py','runtime/picker.py','runtime/directory.py','runtime/encodings.mjs',
  'LICENSE','THIRD-PARTY.txt',
]
const prefix=portable?'':'我的需求/'
const entries = new Map(packages.map(file=>[prefix+file,'dist/'+file]))
if(!portable)entries.set('使用与验收.html','docs/使用与验收.html')
const digest = data => createHash('sha256').update(data).digest('hex')
const optional = file => lstat(file).catch(e=>{if(e.code!=='ENOENT')throw e})
async function regular(base, name) {
  const file=path.join(base,name)
  const st=await lstat(file)
  if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||path.relative(await realpath(file),file)!=='')
    throw Error('拒绝打包链接或替代路径 '+name)
  return readFile(file)
}
async function tree(root,prefix=''){
  const files=[]
  for(const item of await readdir(path.join(root,prefix),{withFileTypes:true})){
    const name=prefix+item.name
    if(item.isSymbolicLink())throw Error('包中不能包含链接 '+name)
    if(item.isDirectory()) {
      if(portable?name!=='runtime':name!=='我的需求'&&name!=='我的需求/runtime')throw Error('额外目录 '+name)
      files.push(...await tree(root,name+'/'))
    }
    else files.push(name)
  }
  return files
}
const source=new Map()
for(const [name,file] of entries){
  const content=await regular(project,file)
  if(!content.length||content.length>1024*1024)throw Error('运行文件为空或超过 1 MiB '+file)
  source.set(name,content)
}
const manifest=source.get(prefix+'orca-plugin.json')
const metadata=JSON.parse(manifest)
if(metadata.id!=='source-intake'||metadata.execution!=='trusted-worker'||
   metadata.version!==JSON.parse(await regular(project,'package.json')).version||
   !manifest.equals(await regular(project,'orca-plugin.json'))||
   metadata.capabilities.map(c=>c.kind).sort().join(',')!=='secrets:own,storage:own,workspace:read,workspace:write')
  throw Error('清单、版本或能力声明与预期不符')
const hashes=Array.from(source,([name,data])=>digest(data)+'  '+name).join('\n')+'\n'
if(!portable)source.set('SHA256SUMS.txt',Buffer.from(hashes))
async function verify(root){
  if(path.relative(await realpath(root),root)!=='')throw Error('发布路径已重定向')
  const files=await tree(root)
  if(files.length!==source.size||files.some(f=>!source.has(f)))throw Error('发布目录有缺失或未声明的文件')
  for(const [name,data] of source)if(!(await regular(root,name)).equals(data))throw Error('发布内容不一致 '+name)
}
if(portable){
  // Commit just the installable plugin. Never copy an entire dist or release tree.
  if(mode==='--git'){
    for(const folder of [gitPackage,path.join(gitPackage,'runtime')]){
      if(!await optional(folder))await mkdir(folder)
      if(path.relative(await realpath(folder),folder)!=='')throw Error('Git 发布目录已重定向')
    }
    for(const file of await tree(gitPackage)){
      if(!source.has(file))throw Error('Git 发布目录有未声明的文件 '+file)
      await regular(gitPackage,file)
    }
    for(const [name,data] of source)await writeFile(path.join(gitPackage,name),data)
  }
  await verify(gitPackage)
}else if(mode!=='--check'){
  const root=await optional(release)
  if(!root) {
    if(process.argv[2]==='--verify')throw Error('没有可校验的发布目录')
    await mkdir(release)
  }
  if(path.relative(await realpath(release),release)!=='')throw Error('发布父目录已重定向')
  if(process.argv[2]!=='--verify'&&!await optional(final)){
    const stage=await mkdtemp(path.join(release,'.orca-intake-'))
    await mkdir(path.join(stage,'我的需求','runtime'),{recursive:true})
    for(const [name,data] of source)await writeFile(path.join(stage,name),data,{flag:'wx'})
    await verify(stage)
    await rename(stage,final)
  }
  await verify(final)
}
console.log(JSON.stringify({version:metadata.version,packageFiles:packages.length,outputFiles:source.size,
  bytes:Array.from(source.values()).reduce((n,b)=>n+b.length,0),manifest:digest(hashes),verified:process.argv[2]!=='--check'}))
