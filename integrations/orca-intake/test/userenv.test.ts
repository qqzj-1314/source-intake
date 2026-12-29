import {test} from 'node:test'
import assert from 'node:assert/strict'
import {profiles,parseUserVariable} from '../src/profile'

test('A06 只读取显式开启的当前用户环境变量，不保存和回显凭据，关闭后立即停止',async()=>{
  let count=0,stored:any
  const fake={storage:{get:async()=>stored,set:async(_:string,v:any)=>{stored=v}},host:{call:async()=>({status:'none'})}}
  const p=profiles(fake as any,{},async()=>{count++;return {gateway:'synthetic-key',token:'synthetic-token'}})
  const a=await p.current()
  assert.equal(count,0)
  assert.equal(a.settings.configured,false)
  const b=await p.update({epoch:a.settings.epoch,useUserEnv:true})
  assert.ok(b.configured&&b.useUserEnv&&b.fromEnvironment)
  assert.ok(!JSON.stringify([b,stored]).includes('synthetic'))
  assert.ok(count>0)
  await assert.rejects(p.update({epoch:b.epoch,useUserEnv:true,gateway:'key',token:'t'}),/留空/)
  const c=await p.update({epoch:b.epoch,useUserEnv:false})
  assert.equal(c.configured,false)
  const reads=count
  await p.current()
  assert.equal(reads,count)
  const none=profiles(fake as any,{},async()=>({gateway:'',token:'t'}))
  await assert.rejects(none.update({epoch:c.epoch,useUserEnv:true}),/未能读取/)
  assert.equal((await p.current()).settings.epoch,c.epoch)
})
test('A06 只认单个名称匹配的完整值，类型和格式歧义全部拒绝',()=>{
  const key='IMEDWAY_BOS_TOKEN'
  const reg='HKEY_CURRENT_USER\\Environment\r\n    IMEDWAY_BOS_TOKEN    REG_SZ    test+123%/=\r\n'
  assert.equal(parseUserVariable(key,reg),'test+123%/=')
  assert.equal(parseUserVariable('IMEDWAY_GATEWAY_KEY',reg),'')
  for(const x of [reg+reg,reg.replace('REG_SZ','REG_BINARY'),reg.replace('test','test extra'),reg.replace(key,key+'_OLD')])
    assert.equal(parseUserVariable(key,x),'')
})
