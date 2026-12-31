import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js'
import {z} from 'zod'
import {createUniversalServer} from '../../plugin/universal-server.mjs'

const read={readOnlyHint:true,destructiveHint:false,openWorldHint:false}
const pagination={offset:z.number().int().min(0).default(0),limit:z.number().int().min(1).max(50).default(20)}
const fold=value=>value.normalize('NFKC').toLowerCase()
async function mapSearch(request,{query,offset,limit},signal){
  const terms=fold(query).split(/\s+/).filter(Boolean)
  const {epoch}=await request('settings')
  const {rows,total,stamp,origin,reference}=await request('sourceMapList',{epoch},signal)
  const matches=[]
  let count=0,seen=0,page=rows
  for(;;){
    for(const r of page){
      const {path,file,area,caption,ids,terms:aliases,variants,type,title,flags,tags,description}=r
      const text=fold([path,file,area,caption,...ids,...aliases,...variants,title,...tags,description].join(' '))
      if(!terms.every(term=>text.includes(term)))continue
      if(count++>=offset&&matches.length<limit)
        matches.push({path,file,area,caption,ids,aliases,variants,type,title,flags,tags,description})
    }
    seen+=page.length
    if(seen>=total)break
    signal?.throwIfAborted()
    page=(await request('sourceMapList',{epoch,stamp,offset:seen},signal)).rows
    if(!page.length)throw Error('地图已更新，请重新搜索。')
  }
  return {origin,reference,total,count,offset,rows:matches}
}

export async function serve(desk,launch){
  const server=await createUniversalServer({bos:desk.bos,...await desk.runtime()})
  function tool(name,description,fields,handler,annotations=read){
    server.registerTool(name,{description,inputSchema:z.object(fields).strict(),annotations},async(args,extra)=>{
      try{
        const data=await handler(args,extra.signal)
        return {structuredContent:data,content:[{type:'text',text:JSON.stringify(data)}]}
      }catch(e){
        return {isError:true,content:[{type:'text',text:e?.constructor===Error&&!e.code?e.message:'本机工作台操作失败，请检查工作目录和账号设置。'}]}
      }
    })
  }
  tool('intake_source_map','按业务名称、别名、菜单 ID 或文件名查当前账号源码地图。空查询可分页浏览。内置地图仅为参考，不能证明本院有文件或取码权限。',
    {query:z.string().max(500).default(''),...pagination},(args,signal)=>mapSearch(desk.request,args,signal))
  tool('intake_directory_search','按需求或文件名检索已索引的本组源码与静态引用线索。无索引时可用 intake_source_map 查内置参考地图。',
    {term:z.string().trim().min(1).max(4000),offset:pagination.offset},async(args,signal)=>{
      const {epoch}=await desk.request('settings')
      const page=await desk.request('directorySearch',{...args,epoch,filter:'all'},signal)
      return {count:page.count,offset:page.offset,rows:page.rows.map(({name,file,path,reason,team,title})=>({name,file,path,reason,team,title}))}
    })
  tool('intake_recent','查「我的需求」当前账号最近 100 个已建档项目的标题、编号和路径。用 intake_list_requirements 继续定位具体轮次。',
    {query:z.string().max(200).default(''),...pagination},async({query,offset,limit},signal)=>{
      const {epoch}=await desk.request('settings')
      const page=await desk.request('recent',{epoch},signal)
      const hits=page.rows.filter(r=>fold([r.info.number,r.info.title,r.projectName].join(' ')).includes(fold(query.trim())))
      return {count:hits.length,offset,notice:page.error||'',rows:hits.slice(offset,offset+limit).map(({info,projectName,root,workspace})=>
        ({number:info.number,title:info.title,projectName,root,workspace:workspace||'active'}))}
    })
  tool('intake_open_workbench','仅在用户要求打开「我的需求」时启动本机浏览器工作台。在页面中建档、粘贴、配对取码或维护地图。不会传递会话令牌。',
    {},async()=>{await launch();return {launched:true,message:'已请求打开浏览器。如未显示，请双击通用包的 start.cmd。'}},
    {readOnlyHint:false,destructiveHint:false,openWorldHint:false})
  const transport=new StdioServerTransport()
  await server.connect(transport)
  const onclose=transport.onclose
  transport.onclose=()=>{onclose?.();void desk.close()}
}
