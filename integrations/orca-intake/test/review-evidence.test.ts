import { test } from 'node:test'
import assert from 'node:assert/strict'
import {readFile,mkdir,writeFile} from 'node:fs/promises'
import {formatSpecification} from '../src/review-report'
import {assess} from '../src/review-rules'
import {digest} from '../src/profile'
import {examples} from './review-examples'

test('A11-A15 五份脱敏规格、知识版本和引用依据应可从预标注样本重放',async()=>{
  const lines=['# P2A 脱敏规格与依据映射','',
    '共五个独立的合成场景，固定参考日取自各场景，不读取真实医院。按 test/review-examples.ts 的预标注结论逐条核对。','']
  const routes=new Set<string>()
  for(const [index,{ctx,draft,name,expected}] of examples.entries()){
    const assessment=assess(ctx,draft)
    assert.equal(assessment.conclusion,expected,name)
    routes.add(expected)
    const material=digest(JSON.stringify(ctx.info))
    const knowledge=digest(JSON.stringify(ctx.entries))
    const spec={revision:1,at:ctx.today+'T00:00:00Z',material,knowledge,draft,assessment}
    const v={...spec,digest:digest(JSON.stringify(spec))}
    lines.push('## 场景 '+(index+1)+'　'+name,'',
      '预期 '+expected+'，实测 '+assessment.conclusion+'。','',
      '原始要求　'+ctx.info.summary,'','### 知识来源与版本','')
    if(!ctx.entries.length)lines.push('本场景无有效知识条目。','')
    for(const e of ctx.entries)lines.push('- '+[e.title,e.key+' v'+e.revision,e.kind,e.source,e.campus,e.version,e.checkedAt+' 至 '+e.validUntil,e.retired?'废弃':'在用',e.content].join(' · '))
    lines.push('',formatSpecification(v,true).replace(/^#+ /gm,s=>'##'+s),'')
  }
  assert.equal(routes.size,5)
  const file='evidence/p2a-examples.md'
  const report=lines.join('\n').trimEnd()+'\n'
  if(process.env.UPDATE_REVIEW_EXAMPLES==='1'){
    await mkdir('evidence',{recursive:true})
    await writeFile(file,report)
  }
  assert.equal((await readFile(file,'utf8')).replaceAll('\r',''),report)
})
