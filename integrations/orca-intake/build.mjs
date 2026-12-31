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
await build({...bundle, entryPoints:['src/panel.ts','src/editor.ts'], platform:'browser', format:'iife', minify:true, outdir:dist});
const styles=await Promise.all(['editor','inbox','locator','prepare','directory','source-map'].map(name=>utf8('src/'+name+'.css')));
await writeFile(dist+'/editor.html', html('<main id="app"></main>',styles.join('\n'),'editor.js'));
await writeFile(dist+'/panel.html', html(
  '<button type="button"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M3 6h8l2 3h8v11H3zM8 12h8m-8 4h5"/></svg>打开我的需求<span>↗</span></button><output role="status"></output>',
  'body{margin:12px;color:var(--orca-foreground);font:13px var(--orca-font-sans,system-ui)} button{display:flex;width:100%;align-items:center;gap:9px;cursor:pointer;background:var(--orca-card);font:inherit;color:inherit;border:1px solid var(--orca-border);padding:10px;border-radius:7px} span{margin-left:auto} button:hover{background:var(--orca-accent)} button:focus-visible{outline:2px solid var(--orca-ring)} output{display:block;line-height:1.6;margin-top:12px;overflow-wrap:anywhere;color:var(--orca-muted-foreground)}',
  'panel.js'));
await copyFile('../../skill/source-intake/scripts/source_intake.py',dist+'/runtime/source_intake.py');
await copyFile('src/picker.py',dist+'/runtime/picker.py');
await copyFile('src/directory.py',dist+'/runtime/directory.py');
await writeFile(dist+'/LICENSE',await utf8('../../LICENSE'));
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
await writeFile(dist+'/我的需求.bosdesk','请在 Orca 桌面端启用「我的需求」插件，此文件只用于打开界面。\n');
await writeFile(dist+'/smoke.test.ts',await utf8('checks/smoke.test.ts'));
