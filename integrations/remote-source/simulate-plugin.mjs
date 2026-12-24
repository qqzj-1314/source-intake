// Executed by simulate.py with an isolated project and synthetic inputs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fixture, previewArgs } from './test/helpers.mjs';
const callbacks=[];
const {call}=await fixture({after(fn){callbacks.push(fn)}},{server:{remote:{configPath:params.configPath,allowTestBaseUrl:params.local}}});
async function invoke(name,args={}){
  const r=await call(name,args);
  if(r.isError) throw Error(name+': '+r.content[0].text.slice(0,250));
  return r.structuredContent;
}
try {
  const list=await invoke('panel_remote_manifest');
  const count=Object.keys(params.expected).length;
  assert.equal(list.files.length,count);
  const downloaded=await invoke('panel_remote_fetch',{session:list.session,ids:list.files.map(f=>f.id)});
  assert.equal(downloaded.items.length,count);
  for(const item of downloaded.items){
    assert.equal(createHash('sha256').update(await readFile(item.path)).digest('hex'),params.expected[item.name]);
  }
  const args=previewArgs(params.root,downloaded.items.map(({path,filename})=>({path,filename,remote_utf8:true})));
  const preview=await invoke('panel_preview',args);
  assert.equal(preview.plan.summary.ready,count);
  const result=await invoke('panel_import',{preview_id:preview.preview_id,conflict:'skip'});
  assert.ok(result.ok);
  const again=await invoke('panel_preview',args);
  assert.equal(again.plan.summary.same,count);
  console.log('MCP: manifest + '+count+' hashes + preview + import + repeat skipped OK');
} finally {
  for(const fn of callbacks.reverse()) await fn();
}
