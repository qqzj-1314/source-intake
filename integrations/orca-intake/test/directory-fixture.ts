import {mkdir,writeFile} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {pythonRuntime} from '../src/engine'
import {directoryActions} from '../src/directory'
import {readDirectoryInput} from '../src/directory-input'
import type {Intake} from '../src/intake'
import type {Site} from '../src/review-types'
import type {Kind} from '../src/directory-types'
import {js,page} from './prepare-cases'

export const fakeSite:Site={hospital:'测试医院',campus:'东院区',version:'V1'}
export const sampleMenus=[
  ['1','业务中心','','','root'],
  ['2','列表显示检查提示','1','Queue.csp','overview','&Model=2'],
  ['3','普通列表','1','Queue.csp','normal','&Model=1'],
  ['4','普通列表-停用','1','Old.csp','disabled'],
  ['5','院内报表','1','Report.csp','report','"&reportName=Report.raq"'],
  ['6','重复','7','Queue.csp','cycle'],
  ['7','重复','6','Queue.csp','cycle2'],
  ['8','缺父','999','Queue.csp','missing'],
  ['9','外部入口','1','https://example.invalid/file.csp','external'],
  ['10','动态入口','1','Queue.csp','dynamic','&token=notStored'],
  ['11','临时入口','1','Queue.csp','restricted','&Model=1','组甲'],
  ['12','已停用','','','disabled-root'],
  ['13','旧版入口','12','Queue.csp','old'],
]

export async function workbook(root:string,records=sampleMenus,flag=''){
  const dest=join(root,'menus.xlsx')
  const script=`
import json,sys,zipfile,html
data=json.loads(sys.argv[2])
strings=['ID','Caption','SubMenuOf','LinkUrl','Name','ValueExpression','MenuGroup']
dec='http://schemas.openxmlformats.org'
s=dec+'/spreadsheetml/2006/main'
r=dec+'/officeDocument/2006/relationships'
with zipfile.ZipFile(sys.argv[1],'w',compression=8) as z:
 z.writestr('xl/workbook.xml',f'<workbook xmlns="{s}" xmlns:r="{r}"><sheets><sheet name="Sheet1" r:id="s1"/></sheets></workbook>')
 z.writestr('xl/_rels/workbook.xml.rels',f'<Relationships><Relationship Id="s1" Type="{r}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>')
 z.writestr('xl/sharedStrings.xml','<sst xmlns="'+s+'">'+''.join('<si><t>'+v+'</t></si>' for v in strings)+'</sst>')
 rows=['<row r="1">'+''.join(f'<c r="{chr(65+i)}1" t="s"><v>{i}</v></c>' for i in range(len(strings)))+'</row>']
 for n,record in enumerate(data,2):
  cells=[]
  for i,v in enumerate(record):
   f='<f>1+2</f>' if i==1 and sys.argv[3]=='formula' else ''
   cells.append(f'<c r="{chr(65+i)}{n}" t="inlineStr">{f}<is><t>{html.escape(v)}</t></is></c>')
  rows.append(f'<row r="{n}">'+''.join(cells)+'</row>')
 xml=f'<worksheet xmlns="{s}"><sheetData>'+''.join(rows)+'</sheetData></worksheet>'
 if sys.argv[3]=='dtd':xml='<!DOCTYPE root>'+xml
 z.writestr('xl/worksheets/sheet1.xml',xml)
`
  const runtime=await pythonRuntime(root)
  await promisify(execFile)(runtime.path,['-I','-B','-S','-X','utf8','-c',script,dest,JSON.stringify(records),flag],{windowsHide:true})
  return dest
}

export async function checkout(root:string){
  const repo=join(root,'example')
  const create=async(name:string,text:string|Buffer)=>{
    const out=join(repo,name)
    await mkdir(join(out,'..'),{recursive:true})
    await writeFile(out,text)
  }
  await create('src/frontend/one/'+page, Buffer.from('\ufeff<title>列表显示检查提示</title>\n<script src="Queue.js"></script>\n<script src="../../../../../Secret.js"></script>','utf16le'))
  await create('src/frontend/one/'+js,'// url:LINK_CSP+"?ClassName=web.Denied&MethodName=Test"\nconst target = LINK_CSP+"?ClassName=web.Queue&MethodName=List";')
  await create('src/backend/one/web/Queue.cls','Class web.Queue Extends %RegisteredObject\n{\n}\n')
  await create('src/backend/one/web/Denied.cls','Class web.Denied Extends %RegisteredObject\n{}')
  await create('file-center/Report.rpx','template-not-for-storage')
  await create('src/frontend/node_modules/csp/Secret.js','secret-not-for-storage')
  await create('src/frontend/.git/csp/Bad.js','secret-not-for-storage')
  return repo
}

export const read=(kind:Kind,path:string,signal?:AbortSignal)=>readDirectoryInput(kind,path,signal,resolve('dist/runtime/directory.py'))
export async function attach(f:{session:Intake;parent:string;source:{paths:string[]}}){
  const folder=await checkout(f.parent)
  f.source.paths=[await workbook(f.parent)]
  Object.assign(f.session.actions,directoryActions(f.session,{folder:async()=>[folder],load:read}))
}
export async function importRows(call:(name:string,p:Record<string,unknown>)=>Promise<any>,kind:Kind,site=fakeSite){
  const {token}=await call('directoryPick',{kind,site})
  const preview=await call('directoryInspect',{token})
  await call('directoryApply',{token,site,confirmed:true})
  return preview
}
