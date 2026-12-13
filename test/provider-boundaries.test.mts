import assert from 'node:assert/strict';
import test from 'node:test';
import {Worker} from 'node:worker_threads';
import {decodeReply,exchange,isWriteResult,isFetchResult} from '../lib/transports/bridge.mjs';
import {readGitHub,readGist,readMetadata,readDrivePage,readPackIndex,readManifestIndex} from '../lib/transports/provider-decode.mjs';
import {buildVirtualHubSnapshot,parseHubLocator,pushHubChanges,pushHubChangesSync,streamHubSnapshot,streamHubSnapshotSync,
  getSnapshotByVirtualUri,clearStreamSnapshotCache} from '../lib/transports/index.mjs';
import type {HubLocator} from '../lib/transports/types.mjs';

function parse(value:string):HubLocator {
  const result=parseHubLocator(value);
  assert.ok(result);
  return result;
}
const github=parse('github:team/sample');
const env={RULEBOOK_DISABLE_KEYCHAIN_AUTH:'1'};
const changes={message:'test',upserts:{'rules/test.md':'Test'},deletes:['rules/old.md']};

test('response decoders validate consumed fields and preserve provider extensions',async()=>{
  const repo={id:1,default_branch:'main',extra:true};
  assert.deepEqual(await readGitHub(Response.json(repo)),repo);
  assert.deepEqual(await readMetadata(Response.json({name:'demo'})),{name:'demo'});
  assert.deepEqual(await readGist(Response.json({})),{files:{}});
  assert.deepEqual(await readGist(Response.json({files:{readme:{content:'hello'}}})),{files:{readme:{content:'hello'}}});
  assert.deepEqual(await readDrivePage(Response.json({})),{files:[]});
  const page={files:[{name:'demo',id:'data',mimeType:'text/plain'}]};
  assert.deepEqual(await readDrivePage(Response.json(page)),page);
  for(const entry of [null,{}, {id:'a'},{id:'a',name:'b'}]){
    await assert.rejects(readDrivePage(Response.json({files:[entry]})),/Unexpected/);
  }
  await assert.rejects(readGist(Response.json({files:{foo:{truncated:1}}})),/Unexpected/);
  assert.throws(()=>readPackIndex('{"extends":[{}]}'),/Unexpected/);
  assert.deepEqual(readManifestIndex('{"extends":[{"name":"team"}]}'),{extends:[{name:'team'}]});
  assert.deepEqual(readPackIndex('{"rules":["x"]}'),{rules:['x']});
});

test('worker replies distinguish snapshots, unchanged snapshots, writes and invalid envelopes',()=>{
  const snapshot=buildVirtualHubSnapshot({locator:github,files:{'sample.md':'A'}});
  assert.ok(isFetchResult(snapshot));
  assert.ok(isFetchResult({notModified:true,snapshot}));
  assert.equal(isFetchResult(null),false);
  for(const item of [{}, {schemaVersion:1},{schemaVersion:1,virtualUri:'a'}, {...snapshot,packsMap:null},
    {...snapshot,policiesByRel:null},{...snapshot,rulesByRel:null}]) assert.equal(isFetchResult(item),false);
  const result={ok:true,transport:'github',revision:'a'};
  assert.deepEqual(decodeReply({ok:true,result},isWriteResult),{ok:true,result});
  assert.equal(isWriteResult({...result,revision:null}),true);
  assert.equal(isWriteResult({...result,revision:1}),false);
  assert.equal(isWriteResult({ok:true}),false);
  assert.equal(isWriteResult({ok:true,transport:'s3'}),false);
  const failure={ok:false,error:'offline'};
  assert.deepEqual(decodeReply(failure,isWriteResult),failure);
  for(const invalid of [null,{}, {ok:true,result:null},{ok:false,error:1}]){
    assert.deepEqual(decodeReply(invalid,isWriteResult),{ok:false,error:'Invalid hub transport worker reply'});
  }
});

test('isolated reply channels time out independently for fetch and push',async t=>{
  const worker=new Worker('setInterval(()=>{},1000)',{eval:true});
  t.after(async()=>{await worker.terminate()});
  const fetch=exchange(worker,{action:'fetch',env,locator:github,previousSnapshot:null},0,isFetchResult);
  const push=exchange(worker,{action:'push',env,locator:github,currentSnapshot:null,changeSet:changes},0,isWriteResult);
  assert.ok(!fetch.ok && fetch.error.includes('streaming hub'));
  assert.ok(!push.ok && push.error.includes('pushing changes'));
  assert.throws(()=>streamHubSnapshotSync(''),/Invalid/);
  await assert.rejects(streamHubSnapshot(''),/Invalid/);
  assert.equal(pushHubChangesSync('',changes).ok,false);
  assert.equal((await pushHubChanges('',changes)).ok,false);
  const readOnly='https://example.org/test.tgz';
  assert.equal((await pushHubChanges(readOnly,changes,{env})).ok,false);
  assert.match(pushHubChangesSync(readOnly,changes,{env}).error ?? '',/read-only/);
  assert.equal((await pushHubChanges(github,changes,{env})).ok,false);
  assert.equal(pushHubChangesSync(github,changes,{env}).ok,false);
  assert.throws(()=>streamHubSnapshotSync({...github,transport:'local'},{env}),/No streaming/);
  await assert.rejects(streamHubSnapshot({...github,transport:'local'},{env}),/Unsupported/);
});

test('manifest streams traverse parent packs once, preserve object parents and reuse cached snapshots',async t=>{
  clearStreamSnapshotCache();
  t.after(clearStreamSnapshotCache);
  const urls:string[]=[];
  t.mock.method(globalThis,'fetch',async (input:string):Promise<Response>=>{
    const path=new URL(input).pathname;
    urls.push(path);
    switch(path){
      case '/rulebook-hub.json':return Response.json({extends:[{name:'parent'}],packs:['one','other:pack'],defaultPacks:['one'],requiredPacks:['two'],rules:['note.md'],policies:['check.json']});
      case '/packs/one.json':return Response.json({extends:['two','one','other:pack'],rules:['rules/note.md'],policies:['policies/check','check.json']});
      case '/packs/two.json':return Response.json({});
      case '/rules/note.md':return new Response('Note');
      case '/policies/check.json':return Response.json({id:'check',rules:[{kind:'network',host:'example.org'}]});
      default:throw new Error(path);
    }
  });
  const remote='https://example.org/rulebook-hub.json';
  const first=await streamHubSnapshot(remote,{env});
  assert.equal(first.policies[0]?.valid,true);
  assert.equal(first.manifest.extends[0]?.name,'parent');
  assert.equal(urls.length,5);
  assert.equal(await streamHubSnapshot(remote,{env}),first);
  assert.equal(streamHubSnapshotSync(remote,{env,hubNameOverride:'local-name'}).hubName,'local-name');
  assert.equal(getSnapshotByVirtualUri(first.virtualUri)?.snapshot,first);
  assert.equal(getSnapshotByVirtualUri('invalid'),null);
  assert.equal(urls.length,5);
  clearStreamSnapshotCache();
  assert.equal(getSnapshotByVirtualUri(first.virtualUri),null);
});

test('GitHub writes stop at the first failed response and require each parent and tree identifier',async t=>{
  const mockEnv={...env,RULEBOOK_GITHUB_TOKEN:'test-fixture'};
  const chain=[{}, {object:{sha:'parent'}},{tree:{sha:'base'}},{sha:'tree'},{sha:'commit'},{}];
  let responses:Response[]=[];
  t.mock.method(globalThis,'fetch',async ():Promise<Response>=>{
    const response=responses.shift();
    assert.ok(response,'unexpected request');
    return response;
  });
  const send=()=>pushHubChanges(github,changes,{env:mockEnv});
  for(const i of chain.keys()){
    responses=chain.slice(0,i).map(body=>Response.json(body));
    responses.push(new Response('unavailable',{status:503}));
    const failure=await send();
    assert.equal(failure.ok,false);
    assert.match(failure.error ?? '',/503/);
    assert.equal(responses.length,0);
    if(i>0 && i<5){
      responses=chain.slice(0,i).map(body=>Response.json(body));
      responses.push(Response.json({}));
      await assert.rejects(send(),/Missing .*SHA/);
    }
  }
  responses=chain.map(body=>Response.json(body));
  assert.equal((await send()).revision,'commit');
  responses=[Response.json({}),new Response(null,{status:404}),Response.json({commit:{sha:'first'}})];
  assert.equal((await pushHubChanges(github,{...changes,deletes:[]},{env:mockEnv})).revision,'first');
  responses=[Response.json({}),new Response(null,{status:409}),new Response(null,{status:503})];
  assert.match((await send()).error ?? '',/initialize/);
});

test('streaming providers honor conditional responses, incomplete requests and read errors',async t=>{
  clearStreamSnapshotCache();
  t.after(clearStreamSnapshotCache);
  let status=304;
  t.mock.method(globalThis,'fetch',async ():Promise<Response>=>new Response(null,{status}));
  const remotes=['github:team/sample@main','gist:abcd1234','gitlab:team/demo@v1','s3://example/archive.zip',
    'https://example.org/archive.zip','https://example.org/rulebook-hub.json'];
  for(const remote of remotes){
    const locator=parse(remote);
    const adapter=(await import('../lib/transports/index.mjs')).resolveTransportAdapter(locator);
    assert.ok(adapter);
    const previousSnapshot=buildVirtualHubSnapshot({locator,files:{'rule.md':'Sample'},etag:'v1'});
    status=304;
    const cached=await adapter.fetchSnapshot(locator,{previousSnapshot,env});
    assert.ok('notModified' in cached && cached.snapshot===previousSnapshot);
    status=404;
    await assert.rejects(adapter.fetchSnapshot(locator,{env}),/404/);
  }
  status=401;
  await assert.rejects(streamHubSnapshot(github,{env}),/401/);
  status=503;
  await assert.rejects(streamHubSnapshot(github,{env}),/tarball/);
  for(const remote of ['gist:abcd1234','gitlab:team/demo','gdrive:folder-id']){
    assert.equal((await pushHubChanges(remote,changes,{env})).ok,false);
  }
  await assert.rejects(streamHubSnapshot('s3://example/prefix',{env}),/listing/);
});

test('object storage prefixes filter unrelated keys and propagate failed downloads',async t=>{
  clearStreamSnapshotCache();
  t.after(clearStreamSnapshotCache);
  let fail=false;
  const remote=parse('s3://example/group#team');
  t.mock.method(globalThis,'fetch',async (input:string):Promise<Response>=>{
    const url=new URL(input);
    if(url.searchParams.has('list-type')){
      return new Response('<ListBucketResult><Key>group/team/rules/test.md</Key><Key>group/team/ignore.txt</Key><Key>group/other.md</Key></ListBucketResult>');
    }
    assert.ok(url.pathname.endsWith('/team/rules/test.md'));
    return new Response('Sample',{status:fail?500:200});
  });
  const result=await streamHubSnapshot(remote,{env});
  assert.equal(result.rules[0]?.body,'Sample');
  fail=true;
  await assert.rejects(streamHubSnapshot(remote,{env,fetch:true}),/reading/);
});
