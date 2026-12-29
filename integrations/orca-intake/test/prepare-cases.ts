// Locked expected sets for the ten P2C scenarios. The test never computes its
// oracle from a parser result, filesystem listing or a gateway response.
export const js='csp/med/Queue.js'
export const page='csp/med/Queue.csp'
export const cls='web.Queue.cls'
export const xls='csp/med/QueueXls.csp'
export const deny='csp/med/Other.js'
export const more='csp/med/Clock.js'
export type Scenario={id:string;description:string;files:string[];entry:string;expect:string;forbidden:string[]}
export const scenarios:Scenario[]=[
  {id:'N1',description:'单 JS',files:[js],entry:js,expect:'opened',forbidden:[page,cls,xls,deny]},
  {id:'N2',description:'页面和脚本',files:[page,js],entry:page,expect:'opened',forbidden:[cls,xls,deny]},
  {id:'N3',description:'页面、脚本、后台及共享导出',files:[page,js,cls,xls],entry:page,expect:'opened',forbidden:[deny]},
  {id:'N4',description:'同院已有档案续办',files:[js],entry:js,expect:'opened',forbidden:[page,cls,xls,deny]},
  {id:'E1',description:'同名不同参数',files:[],entry:'',expect:'choose',forbidden:[page,js,cls,xls,deny]},
  {id:'E2',description:'无索引首轮',files:[],entry:js,expect:'confirm',forbidden:[page,js,cls,xls,deny]},
  {id:'E3',description:'已选设备后离线',files:[],entry:js,expect:'offline',forbidden:[page,js,cls,xls,deny]},
  {id:'E4',description:'返回缺件，只补一个脚本',files:[page,js],entry:page,expect:'missing',forbidden:[cls,xls,deny]},
  {id:'E5',description:'本地目标已有修改',files:[js],entry:js,expect:'blocked',forbidden:[page,cls,xls,deny]},
  {id:'E6',description:'提交前目标变化',files:[],entry:js,expect:'blocked',forbidden:[page,js,cls,xls,deny]}
]
