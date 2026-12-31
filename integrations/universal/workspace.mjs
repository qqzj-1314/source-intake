import {workspaceFile} from '../orca-intake/src/workspace.ts'
export {workspaceFile,inspectGitBaseline} from '../orca-intake/src/workspace.ts'

export async function openWorkspaceFile(root,relativePath,{host}={}){
  const {root:dir,relative}=await workspaceFile(root,relativePath)
  const result=await host.host.call('local.open',{root:dir,relative})
  if(!result?.opened)throw Error('未能在本机定位文件，请从项目目录打开。')
}
