import type {CaseInfo} from './case-types'

// Retrieval context must never become a work order, an approved clause or a remote request.
export function directoryQuery(record:CaseInfo,approved=''){
  const unique=new Set<string>()
  const add=(s:string)=>{
    const clean=s.replace(/(?:https?|ftp):\/\/[^\s，；]+|(?:[a-z]:[\\/])\S+|[\w.-]+@[\w.-]+\.\w+|(?:\+?\d[ -]?){10,}/gi,' ')
      .replace(/(?:password|token|authorization|api[_-]?key|密钥|密码)\s*[:=：]\s*[^\s，；]+|Bearer\s+\S+/gi,' ')
      .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/g,' ').trim()
    if(clean.length>1)unique.add(clean)
  }
  const records:CaseInfo[]=[]
  const walk=(v:CaseInfo)=>{records.push(v);for(const link of v.linked||[])walk(link)}
  walk(record)
  // Reserve space for the approved scope and each linked title before verbose background.
  const slice=Math.max(80,Math.floor(1500/records.length))
  for(const r of records)add(r.title.slice(0,slice))
  if(approved)add(approved.slice(0,1250))
  const budget=Math.max(160,Math.floor((3900-[...unique].join('，').length)/records.length))
  for(const r of records){
    const body=r.summary.replace(/(?:【(?:需求)?提出人】|\[(?:需求)?提出人\])\s*[:：]?[^【\[\r\n]*/g,' ')
    const env=/(?:【使用环境】|\[使用环境\])\s*[:：]?\s*([^\r\n]{1,240}?)(?=【(?:需求目标|现状\/问题|复现过程|需求内容|预期结果)】|\r|\n|$)/.exec(body)
    if(env)add(env[1])
    add(body.replace(/[【\[](?:需求背景|使用环境|现状[\/／]问题|现状|问题|需求目标|复现过程|需求内容|预期结果|业务背景|需求描述|附件说明)[】\]]\s*[:：]?/g,'，').slice(0,budget))
  }
  return [...unique].join('，').slice(0,4000)
}
