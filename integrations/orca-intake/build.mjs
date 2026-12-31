import { build } from 'esbuild';
import { readdir, readFile, writeFile, mkdir, copyFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('.', import.meta.url)));
const dist = 'dist';
await mkdir(dist + '/runtime', {recursive:true});
const utf8 = async file => (await readFile(file, 'utf8')).replaceAll('\r\n','\n');
const manifest = JSON.parse(await utf8('orca-plugin.json'));
if (manifest.version !== JSON.parse(await utf8('package.json')).version) throw Error('版本不匹配');
const html = (content, css, js) =>
  '<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>我的需求</title><style>'
  + css + '</style></head><body>' + content + '<script src="./' + js + '"></script></body></html>';
const bundle = {absWorkingDir:process.cwd(),bundle:true, target:'es2022', charset:'utf8', logLevel:'warning', legalComments:'inline'};
// Keep the multibyte tables separate. Orca caps each transpiled file at 1 MiB.
const codec=await build({...bundle,metafile:true,platform:'node',format:'esm',minify:true,
  stdin:{contents:"export {createMultibyteDecoder,createMultibyteEncoder} from '@exodus/bytes/multi-byte.js'",resolveDir:process.cwd()},
  outfile:dist+'/runtime/encodings.mjs'});
const worker=await build({...bundle, metafile:true, entryPoints:['src/worker.ts'], platform:'node', format:'esm',minify:true,
  plugins:[{name:'codec',setup(ctx){
    ctx.onResolve({filter:/^@exodus\/bytes\/multi-byte\.js$/},()=>({path:'./runtime/encodings.mjs',external:true}))
  }}],
  outfile:dist+'/worker.mjs', banner:{js:"import {createRequire as _intakeRequire} from 'node:module';const require=_intakeRequire(import.meta.url);"}});
await build({...bundle, entryPoints:{panel:'src/editor.ts'}, platform:'browser', format:'iife', minify:true, outdir:dist});
const styles=await Promise.all(['editor','inbox','locator','prepare','directory','source-map'].map(name=>utf8('src/'+name+'.css')));
await writeFile(dist+'/panel.html', html('<main id="app"></main>',styles.join('\n'),'panel.js'));
await copyFile('../../skill/source-intake/scripts/source_intake.py',dist+'/runtime/source_intake.py');
await copyFile('src/picker.py',dist+'/runtime/picker.py');
await copyFile('src/directory.py',dist+'/runtime/directory.py');
// Ship the reviewed role instructions only. Orca owns IDs, chats, memory and bot.json.
const roles = JSON.parse(await utf8('bot-profiles/profiles.json'));
const expected = ['研发主管/spec-coordination','需求分析师/spec-analysis','质量验收工程师/spec-verification'];
if (roles.length !== expected.length) throw Error('需要三份 Bot 配置');
const profiles = await Promise.all(roles.map(async ({name,skill,agent,avatar},i) => {
  if (name+'/'+skill !== expected[i] || agent !== 'codex' || !/^mascot:[A-Z]1$/.test(avatar))
    throw Error('Bot 角色清单与交办入口不符');
  const base = 'bot-profiles/'+skill+'/';
  const soul = await utf8(base+'SOUL.md');
  const instructions = await utf8(base+'skills/'+skill+'/SKILL.md');
  if (!soul.includes('skills/'+skill+'/SKILL.md') || !instructions.startsWith('---\nname: '+skill+'\n'))
    throw Error('Bot 角色与技能不匹配 '+name);
  return {name,agent,avatar,skill,soul,instructions};
}));
await writeFile(dist+'/runtime/bot-profiles.json',JSON.stringify(profiles,null,2)+'\n');
await writeFile(dist+'/LICENSE',await utf8('../../LICENSE'));
await writeFile(dist+'/README.md',await utf8('docs/Git安装.md'));
const roots=new Set();
for(const output of [...Object.values(worker.metafile.outputs),...Object.values(codec.metafile.outputs)]) {
  if(output.bytes>1024*1024)throw Error('插件 Worker 或编码组件超出宿主单文件上限。')
}
for(const f of Object.keys({...worker.metafile.inputs,...codec.metafile.inputs})){
  const m=f.replaceAll('\\','/').match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//);
  if(m)roots.add(m[1]);
}
const notices=[];
for(const root of [...roots].sort()){
  const pkg=JSON.parse(await utf8(root+'/package.json'));
  notices.push(pkg.name+' '+pkg.version+' · '+pkg.license);
  const fields=(await readdir(root)).filter(f=>/^(LICEN[SC]E|COPYING|NOTICE)(?:$|[.-])/i.test(f));
  for(const name of fields)notices.push((await utf8(root+'/'+name)).trim());
  if(!fields.length)console.warn('核对许可文件 '+pkg.name);
}
await writeFile(dist+'/THIRD-PARTY.txt',notices.join('\n\n').replaceAll('\r\n','\n').replace(/[ \t]+$/gm,'')+'\n');
await copyFile('orca-plugin.json',dist+'/orca-plugin.json');
await writeFile(dist+'/smoke.test.ts',await utf8('checks/smoke.test.ts'));
