import {createRequire} from 'node:module'
import {mkdir,readFile,writeFile} from 'node:fs/promises'
import {basename,dirname,isAbsolute,join} from 'node:path'
import {fileURLToPath} from 'node:url'

const {build,transform}=createRequire(new URL('../orca-intake/package.json',import.meta.url))('esbuild')
const shared=fileURLToPath(new URL('../orca-intake/src',import.meta.url))
const web=fileURLToPath(new URL('./ui',import.meta.url))
const read=async file=>(await readFile(file,'utf8')).replaceAll('\r\n','\n')

// These substitutions affect only the browser build. Fail on upstream drift instead
// of accidentally shipping a host-only call or a second set of business screens.
const hostImport="import { botButton } from './inbox-bot'"
const changes={
  'editor.ts':[
    [hostImport,''],
    [`    if (item.number === 'DEMO-01') {
      body.append(el('p', 'ib-bot-hint', '默认由一个 Codex Worker 直接修改并自测。可从下拉菜单选择研发主管进行 Spec 协作。仅使用练习副本，不发送所选文件。'))
      footer.append(botButton({ archiveId: item.number, feedback }).group)
    }`,''],
    ['正在打开工作区…','正在定位练习文件…'],['打开工作区','定位练习文件'],['已打开 ','已请求定位 ']
  ],
  'inbox-detail.ts':[
    [hostImport,"import {copyActions} from 'web-copy-actions'"],
    ['const notes = projectNotes(article, ctx, row, () => bot?.roundChanged())',
      'const notes = projectNotes(article, ctx, row, () => copies?.clear())'],
    ['const bot = row.archiveId && row.root ? botButton({ archiveId: row.archiveId, feedback, project: { ctx, ...notes } }) : undefined',
      'const copies = row.archiveId && row.root ? copyActions(row.root, notes.snapshot) : undefined\n    if (copies) location.append(copies.box)'],
    ['if (bot) footer.append(bot.group)','',2],
    ["const label = source ? '打开需求说明' : '继续处理'","const label = '继续处理'"],
    ['正在打开工作区…','正在定位项目文件…'],['已打开 ','已请求定位 ']
  ],
  'inbox-notes.ts':[
    ['再发送本轮需求','再复制本轮开发指令'],
    [`return { version: row.version, stamp: current.stamp, round: round.number }
  }
  function sealed() {
    if (current?.sentCount !== undefined) void read(selection.editRound, true)
  }
  return {snapshot, sealed, legacy, version: row.version}`,`return { round: round.number, name: round.name }
  }
  return {snapshot}`],
    ['正在打开「','正在定位「'],['已打开「','已请求定位「'],["button('打开' + round.name","button('定位' + round.name"]
  ],
  'inbox.ts':[
    ["import { botSetupButton } from './inbox-bot-setup'",''],
    ["if (mode === 'recent' && !keyword) empty.append(botSetupButton(detail, configure))",'']
  ],
  'inbox-forms.ts':[
    ["import { botSetupPane } from './inbox-bot-setup'",''],
    ['article.append(botSetupPane(), group)','article.append(group)'],
    ['清除本机密钥库中的两项凭据','清除本机保存的两项凭据'],
    ['仅保存在系统密钥库。','凭据由 Windows 当前用户加密保护。'],
    ['系统密钥库不可用','Windows 当前用户加密保护不可用']
  ],
  'prepare-ui-batches.ts':[
    ['尚未打开','尚未定位'],['打开结果待核实','定位结果待核实'],['已打开','已请求定位'],
    ['打开入口','定位入口',2],['在 Orca 打开','在资源管理器中定位']
  ],
  'prepare-ui-files.ts':[['打开文件','定位文件',2],['导入后打开','导入后定位',2]],
  'prepare-ui.ts':[['正在打开工作副本','正在定位工作副本']]
}
function adapt(file,code){
  for(const [from,to,expected=1] of changes[file]){
    const parts=code.split(from)
    if(parts.length!==expected+1)throw Error('请核对通用工作台与共享界面的差异 '+file+' · '+from)
    code=parts.join(to)
  }
  return code
}

export async function buildUI(outDir){
  if(!isAbsolute(outDir))throw Error('通用工作台构建需要绝对路径。')
  await mkdir(outDir,{recursive:true})
  const options={target:'es2022',charset:'utf8',minify:true}
  const output=await build({...options,bundle:true,platform:'browser',format:'iife',write:false,metafile:true,
    absWorkingDir:shared,entryPoints:['editor.ts'],plugins:[{name:'browser-host',setup(ctx){
      ctx.onResolve({filter:/^\.\/bridge(?:\.ts)?$/},()=>({path:join(web,'bridge.ts')}))
      ctx.onResolve({filter:/^web-copy-actions$/},()=>({path:join(web,'copy-actions.ts')}))
      ctx.onLoad({filter:/\.ts$/},async({path})=>{
        const file=basename(path)
        if(dirname(path)===shared&&Object.hasOwn(changes,file))
          return {contents:adapt(file,await read(path)),loader:'ts'}
      })
    }}]})
  const script=output.outputFiles[0].text
  if(Object.keys(output.metafile.inputs).some(file=>basename(file)==='inbox-bot.ts')||
      /Orca|研发主管|botSend|botList|botOpen|发送给/.test(script))throw Error('通用工作台仍含宿主专用入口。')
  const styles=await Promise.all(['editor','inbox','locator','prepare','directory','source-map']
    .map(name=>read(join(shared,name+'.css'))))
  const css=styles.join('\n').replace(/[^{}]*\.ib-bot[^{}]*\{[^{}]*\}/g,'')+'\n'+await read(join(web,'theme.css'))
  const result=await transform(css,{...options,loader:'css'})
  if(result.warnings.length)throw Error(result.warnings[0].text)
  await Promise.all([
    writeFile(join(outDir,'index.html'),await read(join(web,'index.html'))),
    writeFile(join(outDir,'editor.js'),script),
    writeFile(join(outDir,'editor.css'),result.code)
  ])
}
