// One local server per origin. A new launch always supersedes a previous token.
const key='source-intake.session'
function session(){
  const fragment=new URLSearchParams(location.hash.slice(1))
  if(location.hash)history.replaceState(null,'',location.pathname+location.search)
  if(fragment.has('token')){
    const token=fragment.get('token')||''
    try{sessionStorage.setItem(key,token)}catch{/* Private browsing can disable storage. */}
    return token
  }
  try{return sessionStorage.getItem(key)||''}catch{return ''}
}
const token=session()
const expired='本地工作台会话无效。请使用启动窗口中的完整地址重新打开。'

export async function request<T>(name:string,data?:unknown):Promise<T>{
  if(!token)throw Error(expired)
  if(!/^[A-Za-z][A-Za-z0-9]*$/.test(name))throw Error('工作台操作名无效。')
  let response:Response
  try{
    response=await fetch('/api/'+name,{
      // The local service requires the real Origin on POST. Override the page's
      // no-referrer policy for this same-origin API only. Never follow redirects.
      method:'POST',redirect:'error',mode:'same-origin',referrerPolicy:'same-origin',credentials:'omit',cache:'no-store',
      headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},
      body:JSON.stringify(data??{}),signal:AbortSignal.timeout(120_000)
    })
  }catch(error){
    if(error instanceof Error&&error.name==='TimeoutError')
      throw Error('操作未及时返回，请先核对当前状态。')
    throw Error('无法连接本地工作台，请确认启动窗口仍在运行，并核对当前操作状态。')
  }
  if(response.status===401)throw Error(expired)
  const value=await response.json().catch(()=>null)
  if(!response.ok||value?.ok!==true)
    throw Error(typeof value?.error==='string'&&value.error?value.error:'本地工作台未返回有效结果，请先核对当前状态。')
  return value.result
}
