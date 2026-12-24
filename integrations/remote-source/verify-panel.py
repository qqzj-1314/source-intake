"""Run the existing panel's synthetic DOM fixture, using the actual local relay."""
import tempfile, json, subprocess, sys
from pathlib import Path
from simulate import running
import exchange, relay
plugin=Path(sys.argv[1]).resolve()
fixture=(plugin/"test"/"panel-clear-archive.test.mjs").read_text(encoding="utf8").split("\ntest('")[0]
test=r"""
const hooks=[];
try {
  const p=await createPanel({after(fn){hooks.push(fn)}},{bos:idleBos(async()=>[]),serverOptions:{remote:{configPath:cfg,allowTestBaseUrl:true}}});
  const elem=id=>p.elements.get(id);
  await p.input('root',join(p.fixture.root,'panel-smoke'));
  await p.input('requirement-title','模拟导入');
  await p.click('choose-files');
  await p.input('remote-req-project','DemoHospital');
  await p.input('remote-req-namespace','TEST');
  await p.input('remote-req-patterns','imedical/web/csp/dhcem*\nweb.Demo.cls');
  await p.click('remote-req-send');
  assert.ok(p.calls.find(e=>e.name==='panel_remote_request')?.response?.sent,elem('remote-req-status').textContent);
  await p.click('remote-refresh');
  assert.match(elem('remote-meta').textContent,/DemoHospital/);
  await p.input('remote-search','app.js');
  assert.equal(elem('remote-files').children.length,1);
  await p.click('remote-select-filtered');
  await p.input('remote-match-input','demo.cls');
  await p.click('remote-match');
  assert.equal(elem('remote-selected-count').textContent,'已选 2 项');
  await p.click('remote-pull');
  assert.equal(elem('source-count').textContent,'3 项',elem('remote-status').textContent);
  await p.click('preview');
  assert.equal(p.calls.find(e=>e.name==='panel_preview').args.sources.filter(x=>x.remote_utf8).length,2);
  assert.equal(elem('import').disabled,false,elem('status').textContent);
  await p.click('import');
  assert.ok(p.calls.find(e=>e.name==='panel_import')?.response?.ok);
  await p.click('clear-panel');
  assert.equal(elem('remote-controls').hidden,true);
  assert.equal(elem('source-count').textContent,'0 项');
  console.log('Panel: manual + filter + multiline select + remote pull + preview + import + clear OK');
} finally {
  for(const fn of hooks.reverse())await fn();
}
"""
roles,reader,locked=exchange.credentials("panel-demo")
token,key=exchange.unlock(locked,"panel-demo")
with tempfile.TemporaryDirectory() as tmp,running(relay.create(0,roles)) as server:
    cfg=Path(tmp)/"demo.json"
    reader["baseUrl"]=server+relay.ROOT
    cfg.write_bytes(exchange.pack(reader))
    session,_,raw=exchange.prepare(dict(project="DemoHospital",environment="Test",namespace="TEST"),{"web.Demo.cls":b"Class web.Demo Extends %RegisteredObject\n{\n}\n","/csp/test/app.js":b"let demo=1;\n","style.css":b"*{color:black;}"},key)
    exchange.transfer(token,session,raw,reader["baseUrl"])
    js="const cfg="+json.dumps(str(cfg))+";\n"+fixture+test
    subprocess.run(["node","--input-type=module"],cwd=plugin/"test",input=js.encode(),check=True,timeout=70)
    assert exchange.receive(dict(project="DemoHospital",namespace="TEST"),token,key,reader["baseUrl"])==["imedical/web/csp/dhcem*","web.Demo.cls"]
