import {button,describe,el,status,warning} from '../../orca-intake/src/inbox-dom'

function instruction(root:string,round:{name:string;round:number}){
  if(!Number.isSafeInteger(round.round)||round.round<1||!/^第[零一二三四五六七八九十百千0-9]+次修改$/.test(round.name))
    throw Error('请重新读取当前修改记录。')
  return [
    '请在项目「'+root+'」中继续开发，本轮目录为 requirements/'+round.name+'/。',
    '先阅读本轮 README.md、requirement.json、修改说明.md 和相关附件，检查已有 handoffs/，再对照当前项目源码确认修改范围。',
    '按本轮需求实施并验证，保留已有修改和原始材料。在 handoffs/ 追加本轮变更、验证结果与待确认事项。'
  ].join('\n')
}

export function copyActions(root:string,snapshot:()=>{name:string;round:number}){
  const box=el('div','web-copy')
  const actions=el('div','ib-line')
  const feedback=el('div')
  feedback.setAttribute('aria-live','polite')
  let revision=0
  async function copy(label:string,getText:()=>string){
    const ticket=++revision
    feedback.replaceChildren()
    let text:string
    try{text=getText()}catch(error){
      feedback.replaceChildren(warning(describe(error)))
      return
    }
    try{
      await navigator.clipboard.writeText(text)
      if(ticket===revision)feedback.replaceChildren(status('已复制'+label))
    }catch{
      if(ticket!==revision)return
      const field=el('textarea','ib-input')
      field.readOnly=true
      field.rows=label==='项目路径'?2:5
      field.setAttribute('aria-label','手动复制'+label)
      field.value=text
      feedback.replaceChildren(status('浏览器无法写入剪贴板，请按 Ctrl+C 复制。'),field)
      field.focus()
      field.select()
    }
  }
  actions.append(button('复制项目路径',()=>void copy('项目路径',()=>root),'secondary','folder'),
    button('复制开发指令',()=>void copy('开发指令',()=>instruction(root,snapshot())),'secondary','file'))
  box.append(actions,feedback)
  return {box,clear(){revision++;feedback.replaceChildren()}}
}
