import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {verifyState, createOnce} from '../src/local';
import {protectSecret, selection} from '../src/worker';
import {validateSelection} from '../src/picker';
test('拒绝没有系统保护的凭据，保护正常时仅交给密钥库',async()=>{
  let protection='unavailable';
  const actions:string[]=[];
  const host={host:{call:async (method:string)=>{actions.push(method);return {status:protection}}}} as any;
  await assert.rejects(protectSecret(host,'trial','demo'));
  assert.deepEqual(actions,['secrets.protection']);
  protection='os-keyring';
  await protectSecret(host,'trial','demo');
  assert.deepEqual(actions.slice(1),['secrets.protection','secrets.set']);
});
test('选择只保存已知编号及可显示状态',()=>{
  assert.deepEqual(selection({id:'../',query:42,scroll:Infinity,run:'noop'}),{id:'',query:'',scroll:0});
});
test('SQLite 复读、首次创建保护、多选去重和取消',async(t)=>{
  const home=await mkdtemp(path.join(tmpdir(),'orca-desk-unit-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  await verifyState(home);
  const a=await createOnce(home,'一.js','original'), b=await createOnce(home,'b.js','test');
  await writeFile(a,'changed');
  await createOnce(home,'一.js','replacement');
  assert.equal(await readFile(a,'utf8'),'changed');
  assert.deepEqual(await validateSelection([a,b,a]),[a,b]);
  assert.deepEqual(await validateSelection([]),[]);
  await assert.rejects(validateSelection(['../a']));
  await assert.rejects(createOnce(home,'..',''));
});
