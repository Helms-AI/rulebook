import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,statSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable,PassThrough} from 'node:stream';
import {handleRpc,serveMcp} from '../lib/mcp.mjs';
import type {Options,Response} from '../lib/mcp-contracts.mjs';
import {buildRulebookDashboardSnapshot,startDashboardServer,dashboardTab} from '../lib/dashboard.mjs';

interface Fixture extends Options {defaultCwd:string;env:NodeJS.ProcessEnv;hub:string}
function setup(t:TestContext):Fixture {
  const root=mkdtempSync(join(tmpdir(),'rpc-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const defaultCwd=join(root,'project');
  mkdirSync(join(defaultCwd,'.git'),{recursive:true});
  return {defaultCwd,hub:join(root,'team'),env:{HOME:root,RULEBOOK_HOME:join(root,'config'),
    RULEBOOK_NO_OPTIMIZE_HINTS:'1',RULEBOOK_NO_AUTO_BOOTSTRAP:'1',RULEBOOK_DASHBOARD_WORKER:'1',
    PATH:process.env['PATH']}};
}
function call(options:Fixture,name:string,args:object):Promise<Response|null>{
  return handleRpc({jsonrpc:'2.0',id:'sample',method:'tools/call',params:{name,arguments:args}},options);
}
async function invoke(options:Fixture,name:string,args:object,expectError=false):Promise<string>{
  const r=await call(options,name,args);
  assert.ok(r && 'result' in r,JSON.stringify(r));
  const body=r.result.content?.[0]?.text;
  assert.ok(body);
  assert.equal(r.result.isError,expectError,name+' '+body.slice(0,180));
  return body;
}

test('invalid MCP inputs are rejected before the command runs',async t=>{
  const f=setup(t);
  for(const [name,args] of [
    ['missing',{}],['rules_status',[]],['rules_read',{}],['rules_status',{other:true}],
    ['rules_init',{force:0}],['rules_init',{harnesses:'claude'}],['rules_init',{harnesses:[2]}],
    ['rules_init',{harnesses:['missing']}],['rules_read',{name:42}],['rules_read',{name:undefined}],
    ['docs_search',{query:'test',limit:1.2}],['rules_sync',{scope:'invalid'}],
    ['policy_manage',{action:'upsert'}],['policy_manage',{rules:[{kind:'bad'}]}],
    ['hub_store',{policy_rules:[false]}],
  ] as const){
    const reply=await call(f,name,args);
    assert.ok(reply && 'error' in reply,name+' '+JSON.stringify(reply));
    assert.equal(reply.id,'sample');
    assert.equal(reply.error.code,-32602);
  }
  assert.equal(await handleRpc({jsonrpc:'2.0',method:'ping'},f),null);
  for(const request of [false,{id:'request'},{jsonrpc:'2.0',id:[],method:'ping'},{id:1,params:5}]){
    const reply=await handleRpc(request,f);
    assert.ok(reply && 'error' in reply);
    assert.equal(reply.error.code,-32600);
  }
  for(const [method,code] of [['missing',-32601],['resources/read',-32002]] as const){
    const reply=await handleRpc({jsonrpc:'2.0',id:1,method,params:{uri:'missing'}},f);
    assert.ok(reply && 'error' in reply);
    assert.equal(reply.error.code,code);
  }
});

test('partial stdio frames, invalid JSON, notifications and size limits',async t=>{
  const f=setup(t);
  const output=new PassThrough();
  let text='';
  output.setEncoding('utf8').on('data',(chunk:string)=>{text+=chunk;});
  await serveMcp(Readable.from(['\n{bad}\n{"jsonrpc":"2.0","method":"ping"}\n{"json',Buffer.from('rpc":"2.0","method":"ping","id":4}\n')]),output,f);
  assert.deepEqual(text.trim().split('\n').map(line=>JSON.parse(line)),[
    {jsonrpc:'2.0',id:null,error:{code:-32700,message:'Invalid JSON'}},{jsonrpc:'2.0',id:4,result:{}},
  ]);
  for(const suffix of ['','\n']) await assert.rejects(serveMcp(Readable.from(['x'.repeat(2097153)+suffix]),output,f),/size limit/);
});

test('global and project commands preserve rule, policy and projection data',async t=>{
  const f=setup(t);
  const name='sample';
  const rules=[{kind:'network',host:'example.org',decision:'deny'}];
  for(const scope of ['global','project']){
    const target={scope,repo_path:f.defaultCwd};
    assert.match(await invoke(f,'rules_init',{...target,harnesses:['codex'],force:true}),/"ok": true/);
    const payload={...target,name,mode:'always',description:'Sample',body:'Check every edit.',priority:12,harnesses:['codex'],owner:'Ryan'};
    assert.match(await invoke(f,'rules_upsert',payload),/"ok": true/);
    assert.match(await invoke(f,'rules_list',target),/sample/);
    assert.match(await invoke(f,'rules_read',{...target,name}),/Check every edit/);
    assert.match(await invoke(f,'rules_read',{...target,name:'missing'},true),/not found/);
    for(const tool of ['rules_sync','rules_audit','rules_status','rules_explain','rules_restore']) await invoke(f,tool,tool==='rules_status'?{}:target);
    const policy={...target,id:'test',rules,action:'upsert'};
    assert.match(await invoke(f,'policy_manage',policy),/"ok": true/);
    assert.match(await invoke(f,'policy_manage',{...target,action:'check',url:'https://example.org'}),/deny/);
    await invoke(f,'policy_manage',{...target,action:'check',command:'echo ok'});
    await invoke(f,'policy_manage',{...policy,sync:false});
  }
  const snap=buildRulebookDashboardSnapshot(f);
  const ws=snap.workspaces.find(w=>w.scope==='project');
  assert.equal(ws?.agentsMdBytes,readFileSync(join(f.defaultCwd,'AGENTS.md')).length);
  assert.ok(ws.agentsMdBytes>0);
  assert.equal(snap.policies.length,2);
  for(const p of snap.policies) assert.equal(p.bytes,statSync(p.sourceUri).size);
  for(const scope of ['global','project']){
    assert.match(await invoke(f,'policy_manage',{scope,action:'remove',id:'test'}),/"ok": true/);
    assert.match(await invoke(f,'rules_remove',{scope,name}),/"ok": true/);
  }
});

test('hub choices and conditional arguments distinguish operational errors from RPC errors',async t=>{
  const f=setup(t);
  const hub_path=f.hub;
  await invoke(f,'rules_init',{});
  await invoke(f,'hub_init',{name:'team',hub_path,commit:false,git_init:false});
  await invoke(f,'hub_register',{action:'register',name:'team',hub_path,set_default:true});
  assert.match(await invoke(f,'hub_register',{}),/team/);
  assert.match(await invoke(f,'hub_register',{action:'transports'}),/gist/);
  assert.match(await invoke(f,'hub_sync',{push:true,hub_path:join(hub_path,'absent'),dry_run:true}),/does not exist/);
  await invoke(f,'hub_store',{hub_path,name:'example',mode:'always',body:'Check edits.',pack:'base',commit:false});
  assert.match(await invoke(f,'hub_browse',{hub_path,action:'read',rule_path:'example.md'}),/Check edits/);
  assert.match(await invoke(f,'hub_browse',{hub_path,action:'search',query:'example'}),/example/);
  await invoke(f,'hub_store',{hub_path,policy_id:'test',policy_rules:[{kind:'network',host:'example.org',decision:'deny'}],commit:false});
  await invoke(f,'hub_subscribe',{hub_path,hub_name:'team',pull:false});
  await invoke(f,'hub_subscribe',{action:'reorder',order:['team'],pull:false});
  await invoke(f,'hub_subscribe',{action:'unsubscribe',hub_name:'team',pull:false});
  await invoke(f,'hub_register',{action:'unregister',name:'team'});
  for(const [name,args] of [
    ['hub_init',{}],['hub_init',{from_global:true}],['hub_register',{action:'unregister'}],
    ['hub_browse',{hub_path,action:'search'}],['hub_browse',{hub_path,action:'read'}],
    ['hub_subscribe',{action:'reorder'}],['hub_subscribe',{action:'unsubscribe'}],
    ['policy_manage',{action:'check'}],['policy_manage',{action:'import'}],['policy_manage',{action:'remove'}],
  ] as const) assert.match(await invoke(f,name,args,true),/require/i);
});

test('dashboard validates standalone actions and tabs before mutation',async t=>{
  const f=setup(t);
  for(const tab of ['rules','workspaces','network','hubs'])assert.equal(dashboardTab(tab),tab);
  assert.equal(dashboardTab('other'),'network');
  const server=await startDashboardServer({...f,openBrowser:false});
  t.after(()=>server.close());
  for(const body of ['', 'null','[]','{','{}','{"action":"unknown"}']){
    const r=await fetch(server.url+'/api/action',{method:'POST',body});
    assert.equal(r.status,400);
    assert.match(await r.text(),/optimize_safe/);
  }
  assert.equal((await fetch(server.url+'/missing')).status,404);
  assert.match(await (await fetch(server.url+'/api/dashboard?tab=rules')).text(),/"tab":"rules"/);
  for(const action of ['sync','optimize_safe']){
    const r=await fetch(server.url+'/api/action',{method:'POST',body:JSON.stringify({action})});
    assert.equal(r.status,200);
    assert.match(await r.text(),action==='sync'?/No initialized scope/:/snapshot/);
  }
});

test('failed Starlark imports preserve existing policies across scopes',async t=>{
  const f=setup(t);
  const method='resources/templates/list';
  assert.deepEqual(await handleRpc({jsonrpc:'2.0',id:8,method},f),{jsonrpc:'2.0',id:8,result:{resourceTemplates:[]}});
  for(const scope of ['project','global']){
    await invoke(f,'rules_init',{scope});
    const request={scope,action:'import',id:'sample',starlark:"prefix_rule(pattern=['demo'], decision='prompt')"};
    assert.match(await invoke(f,'policy_manage',request),/"sync":/);
    const initial=await invoke(f,'policy_manage',{scope});
    assert.match(initial,/demo/);
    for(const starlark of ['# empty',request.starlark+"\nnetwork_rule(host='missing'",'prefix_rule(pattern=[)])']){
      assert.match(await invoke(f,'policy_manage',{...request,starlark}),/errors/);
      assert.equal(await invoke(f,'policy_manage',{scope}),initial);
    }
    assert.doesNotMatch(await invoke(f,'policy_manage',{...request,description:'testing',sync:false}),/"sync":/);
    assert.doesNotMatch(await invoke(f,'policy_manage',{scope,id:'sample',action:'remove',sync:false}),/"sync":/);
  }
});

test('SSE reconnect prioritizes UI reload over stale data and handles Last-Event-ID',async t=>{
  const f=setup(t);
  const opened:string[]=[];
  const server=await startDashboardServer({...f,launchBrowser:url=>opened.push(url)});
  t.after(()=>server.close());
  assert.deepEqual(opened,[server.url]);
  for(const [suffix,expected] of [['?ui=old&since=old','ui-reload'],['','snapshot']] as const){
    const response=await fetch(server.url+'/api/events'+suffix,{headers:{'Last-Event-ID':'old'},signal:AbortSignal.timeout(5000)});
    assert.equal(response.status,200);
    const reader=response.body?.pipeThrough(new TextDecoderStream()).getReader();
    assert.ok(reader);
    let text='';
    try {
      while(!text.includes('event: '+expected)){
        const part=await reader.read();
        assert.ok(!part.done);
        text+=part.value;
      }
      assert.match(text,/event: ready/);
      assert.ok(text.includes('event: '+expected));
      if(expected==='ui-reload')assert.doesNotMatch(text,/event: snapshot/);
      else assert.match(text,/"changedScope":"reconnect"/);
    } finally {await reader.cancel();}
  }
});

test('global MCP previews, missing hubs and invalid drafts return actionable responses',async t=>{
  const f=setup(t);
  delete f.env['RULEBOOK_NO_AUTO_BOOTSTRAP'];
  const stream=new PassThrough();
  await serveMcp(Readable.from(['{"jsonrpc":"2.0","method":"ping","id":1}\n']),stream,f);
  assert.equal(stream.readableLength>0,true);
  const global={scope:'global'};
  await invoke(f,'rules_init',{...global,force:true});
  await invoke(f,'rules_init',{force:true});
  for(const scope of ['project','global']){
    const options={scope,mode:'glob',name:'missing-paths',body:'Content'};
    assert.match(await invoke(f,'rules_upsert',options),/guidance/);
    assert.match(await invoke(f,'rules_restore',{scope,backup_id:'absent'}),/false/);
  }
  for(const tool of ['rules_migrate_config','rules_bootstrap','rules_adopt','rules_absorb']){
    assert.match(await invoke(f,tool,{...global,dry_run:true}),/dryRun|absorbedCount/);
  }
  await invoke(f,'rules_migrate',{dry_run:true});
  await invoke(f,'rules_simulate',{...global,harness:'codex'});
  await invoke(f,'hub_sync',{...global,check:true});
  await invoke(f,'hub_init',{from_global:true,hub_path:f.hub,dry_run:true});
  const remote='github:sample/example';
  await invoke(f,'hub_init',{from_global:true,remote,dry_run:true,pack:'base',include_policies:false,
    policy_ids:[],link_global:false,commit:false,default_branch:'next'});
  for(const tool of ['hub_extend','hub_browse','hub_store']){
    assert.match(await invoke(f,tool,{hub_name:'missing'}),/false/);
  }
  assert.match(await invoke(f,'docs_read',{uri:'missing'},true),/not found/);
  await invoke(f,'hub_init',{hub_path:f.hub,name:'team',git_init:false,commit:false});
  const team={hub_path:f.hub,hub_name:'team'};
  await invoke(f,'hub_extend',{...team,parent_name:'parent'});
  await invoke(f,'hub_store',{...team,from_repo_rule:'core',dry_run:true});
  await invoke(f,'hub_store',{...team,policy_id:'invalid',dry_run:true});
  await invoke(f,'hub_sync',{...team,push:true,dry_run:true});
  await invoke(f,'hub_subscribe',{...team,...global,pull:false});
  await invoke(f,'hub_subscribe',{...global,action:'reorder',order:['team']});
  await invoke(f,'hub_subscribe',{...global,action:'unsubscribe',hub_name:'team'});
});

import {writeFileSync} from 'node:fs';
import {saveGlobalConfig,saveProjectConfig} from '../lib/config.mjs';
import {formatDashboardSummaryText} from '../lib/dashboard.mjs';

test('dashboard relates inherited packs and include subscriptions despite invalid neighbors',t=>{
  const f=setup(t);
  const {env,defaultCwd,hub}=f;
  const parent=join(hub,'GitHub','example','parent');
  const child=join(hub,'child');
  const broken=join(hub,'broken');
  mkdirSync(broken,{recursive:true});
  for(const [dir,name] of [[parent,'parent'],[child,'child']] as const){
    for(const sub of ['rules','policies','packs'])mkdirSync(join(dir,sub),{recursive:true});
    writeFileSync(join(dir,'rulebook-hub.json'),JSON.stringify({name,version:2,defaultPacks:['base'],
      extends:name==='child'?[{name:'parent',path:parent,packs:['base']}]:[]}));
    writeFileSync(join(dir,'packs/base.json'),JSON.stringify({name:'base',extends:name==='child'?['parent:base']:[],rules:['sample.md']}));
    writeFileSync(join(dir,'rules/sample.md'),name==='child'?'---\nmode: glob\npaths: ["src/**"]\n---\nScoped':'Legacy');
    writeFileSync(join(dir,'policies/invalid.json'),'{');
  }
  const hubs=[{name:'parent',include:['sample.md']},{name:'child'},{name:'broken',enabled:false}];
  saveGlobalConfig({global:{installed:true,hubs},hubs:{parent:{path:parent},child:{path:child,remote:'gitlab:group/child'},broken:{path:broken}}},env);
  saveProjectConfig(defaultCwd,{hubs});
  const snap=buildRulebookDashboardSnapshot(f);
  assert.equal(snap.hubs.find(h=>h.name==='parent')?.org,'example');
  assert.equal(snap.hubs.find(h=>h.name==='child')?.org,'group');
  assert.equal(snap.hubs.find(h=>h.name==='broken')?.ok,false);
  const edges=snap.graph.edges;
  assert.ok(edges.some(e=>e.kind==='pack-extends' && e.from==='pack:parent:base'));
  assert.ok(edges.some(e=>e.kind==='hub-extends' && e.label==='base'));
  assert.ok(edges.some(e=>e.kind==='subscribes' && e.label==='1 includes'));
  assert.ok(edges.some(e=>e.kind==='subscribes' && e.label==='default'));
  assert.match(formatDashboardSummaryText(snap,{dashboardUrl:'http://localhost/'}),/Local Browser URL/);
});
