import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {resolveTransportAdapter,parseHubLocator,buildVirtualHubSnapshot} from '../lib/transports/index.mjs';
import {createTarArchive,createZipArchive,extractAutoArchive} from '../lib/transports/archive.mjs';
import type {HubTransportAdapter,HubLocator,HubWriteChangeSet,HubWriteResult,VirtualHubSnapshot} from '../lib/transports/types.mjs';

interface Request {url:URL;method:string;body:unknown}
interface Script {requests:Request[];send(...responses:Response[]):void}
function fake(t:TestContext):Script {
  const requests:Request[]=[];
  const queue:Response[]=[];
  t.mock.method(globalThis,'fetch',async (input:string,init:RequestInit={}):Promise<Response>=>{
    requests.push({url:new URL(input),method:init.method??'GET',body:init.body});
    const result=queue.shift();
    assert.ok(result,'Unexpected '+requests.at(-1)?.method);
    return result;
  });
  t.after(()=>assert.equal(queue.length,0,'Unused fake response'));
  return {requests,send(...responses){queue.push(...responses);}};
}
const anonymous={RULEBOOK_DISABLE_KEYCHAIN_AUTH:'1'};
const env={...anonymous,RULEBOOK_GDRIVE_TOKEN:'fixture',RULEBOOK_GITHUB_TOKEN:'fixture',RULEBOOK_GITLAB_TOKEN:'fixture'};
const key={...anonymous,GOOGLE_API_KEY:'fixture'};
const folderType='application/vnd.google-apps.folder';
const folder={id:'folder',name:'rules',mimeType:folderType};
const file={id:'original',name:'sample.md',mimeType:'text/markdown'};
const sample={'rules/sample.md':'Sample','rules/old.md':'Old'};
const changes={message:'replace',upserts:{'rules/sample.md':'Updated','packs/new.json':'{}'},deletes:['rules/old.md']};
const bundle='gdrive:archive';
const drive='gdrive://folder/fixture';
const error=():Response=>new Response(null,{status:503});
const list=(...files:object[]):Response=>Response.json({files});
interface Adapter {locator:HubLocator;transport:HubTransportAdapter<HubLocator>;currentSnapshot:VirtualHubSnapshot}
function adapter(source:string):Adapter{
  const locator=parseHubLocator(source);
  assert.ok(locator);
  const transport=resolveTransportAdapter(locator);
  assert.ok(transport);
  const currentSnapshot=buildVirtualHubSnapshot({locator,files:sample});
  return {transport,locator,currentSnapshot};
}
async function fetchHub(source:string,environment:NodeJS.ProcessEnv=env):Promise<VirtualHubSnapshot>{
  const {locator,transport}=adapter(source);
  const result=await transport.fetchSnapshot(locator,{env:environment});
  assert.ok(!('notModified' in result));
  return result;
}
async function push(source:string,update:HubWriteChangeSet=changes):Promise<HubWriteResult>{
  const {locator,transport,currentSnapshot}=adapter(source);
  assert.ok(transport.pushChanges);
  return transport.pushChanges(locator,update,{env,currentSnapshot});
}

test('Drive reads paginated folders, subpaths, archive revisions and failed downloads',async t=>{
  const {send,requests}=fake(t);
  send(Response.json(folder),Response.json({files:[folder],nextPageToken:'two'}),list({...file,name:'skip.txt'}),list(file),new Response('Text'));
  const result=await fetchHub(drive,key);
  assert.equal(result.files['rules/sample.md'],'Text');
  assert.equal(requests[2]?.url.searchParams.get('pageToken'),'two');
  send(Response.json(folder),list({...folder,name:'sub'},file),list(folder),list(file),new Response('Nested'));
  assert.equal((await fetchHub(drive+'#sub')).files['rules/sample.md'],'Nested');
  send(Response.json({...file,md5Checksum:'rev'}),new Response(new Uint8Array(createZipArchive(sample))));
  assert.equal((await fetchHub(bundle,key)).revision,'rev');
  send(error());
  await assert.rejects(fetchHub(drive),/metadata/);
  send(Response.json(folder),Response.json({nextPageToken:'same'}),Response.json({nextPageToken:'same'}));
  await assert.rejects(fetchHub(drive),/Repeated/);
  send(Response.json(folder),error());
  await assert.rejects(fetchHub(drive),/listing/);
  send(Response.json(folder),list(file),error());
  await assert.rejects(fetchHub(drive),/stream/);
  send(Response.json(file),error());
  await assert.rejects(fetchHub(bundle),/download/);
  await assert.rejects(fetchHub(drive,anonymous),/requires/);
  send(error());
  await assert.rejects(fetchHub(bundle,anonymous),/shared download/);
});

test('archive writes retain unchanged files, remove deleted paths and propagate failures',async t=>{
  const {requests,send}=fake(t);
  for(const ext of ['zip','tar.gz']){
    send(Response.json({name:'hub.'+ext}),Response.json({id:'updated'}));
    assert.equal((await push(bundle)).revision,'updated');
    const request=requests.at(-1);
    assert.equal(request?.method,'PATCH');
    assert.ok(Buffer.isBuffer(request.body));
    const parsed=extractAutoArchive(request.body,{stripFirstComponent:false});
    assert.equal(parsed.files.has('rules/old.md'),false);
    assert.ok(parsed.files.has('rulebook-hub.json'));
    for(const [name,content] of Object.entries(changes.upserts))assert.equal(parsed.files.get(name),content);
    send(Response.json(file),error());
    assert.match((await push(bundle)).error??'',/archive update/);
  }
  send(error());
  assert.match((await push(bundle)).error??'',/lookup/);
  send(error());
  assert.match((await push('s3://example/hub.zip')).error??'',/uploading/);
});

test('Drive folder writes resolve existing parents once and distinguish updates, creation and failed writes',async t=>{
  const {requests,send}=fake(t);
  const update={message:'add',upserts:{'rules/sample.md':'Edit','rules/nested/new.md':'New','rules/nested/other.json':'{}','README.md':'Root'}};
  send(Response.json(folder),list(folder),list(file),new Response(),list(),Response.json({id:'nested'}),
    list(),new Response(),list(),new Response(),list(),new Response());
  assert.ok((await push(drive,update)).ok);
  assert.equal(requests[3]?.method,'PATCH');
  assert.equal(requests[3]?.body,'Edit');
  assert.match(String(requests[5]?.body),/nested/);
  assert.match(String(requests[7]?.body),/new.md/);
  assert.match(String(requests[9]?.body),/application\/json/);
  assert.match(String(requests[11]?.body),/README.md/);
  for(const [listing,pattern] of [[list(file),/updating/],[list(),/creating/]] as const){
    send(Response.json(folder),list(folder),listing,error());
    assert.match((await push(drive,update)).error??'',pattern);
  }
  send(Response.json(folder),list(),error());
  await assert.rejects(push(drive,update),/creating Drive folder/);
  send(Response.json(folder));
  assert.match((await push(drive)).error??'',/deletions/);
  send(Response.json(folder),list(),Response.json({}));
  await assert.rejects(push(drive,update),/identifier/);
});

test('S3 object updates and deletes include the requested subpath and surface failed operations',async t=>{
  const {requests,send}=fake(t);
  const source='s3://example/prefix#team';
  send(new Response(),new Response(),new Response());
  assert.ok((await push(source)).ok);
  assert.deepEqual(requests.map(r=>r.method),['PUT','PUT','DELETE']);
  assert.ok(requests[2]?.url.pathname.endsWith('/prefix/team/rules/old.md'));
  send(error());
  assert.match((await push(source)).error??'',/writing/);
  send(error());
  assert.equal((await push(source,{message:'remove',upserts:{},deletes:['rules/old.md']})).ok,false);
});

test('GitLab and Gist serialize creates, updates and deletes and report refused writes',async t=>{
  const {requests,send}=fake(t);
  for(const remote of ['gitlab:team/demo','gist:abcd1234']){
    send(error());
    assert.equal((await push(remote)).ok,false);
    send(Response.json({id:'done'}));
    assert.equal((await push(remote)).ok,true);
  }
  for(const op of ['create','update','delete'])assert.match(String(requests[0]?.body),new RegExp(op));
  assert.match(String(requests[2]?.body),/"rules__old.md":null/);
  send(Response.json({files:{'other.txt':{content:'skip'},'sample.md':{truncated:true,raw_url:'https://example.org/raw'}}}),new Response('Full'));
  assert.equal((await fetchHub('gist:abcd1234')).files['rules/sample.md'],'Full');
  send(Response.json({files:{'sample.md':{truncated:true,raw_url:'https://example.org/raw'}}}),error());
  await assert.rejects(fetchHub('gist:abcd1234'),/Gist file/);
});

test('GitHub keeps the cached snapshot when the branch resolves to the same revision',async t=>{
  const {send}=fake(t);
  const {transport,locator,currentSnapshot}=adapter('github:team/project');
  send(Response.json({}),Response.json({sha:'same'}));
  const previousSnapshot={...currentSnapshot,revision:'same'};
  const result=await transport.fetchSnapshot(locator,{env,previousSnapshot});
  assert.ok('notModified' in result && result.snapshot===previousSnapshot);
});

test('archive subprocess fallback uses isolated local fixtures and reports nonzero exits',async t=>{
  const {mkdtempSync,writeFileSync,rmSync}=await import('node:fs');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const root=mkdtempSync(join(tmpdir(),'archive-process-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const local=join(root,'local');
  writeFileSync(join(root,'sample.tar'),createTarArchive(sample));
  writeFileSync(local,'#!/bin/sh\n/bin/cat "$FIXTURE"\n',{mode:0o700});
  const environment={...anonymous,RULEBOOK_SSH_BIN:local,RULEBOOK_GIT_BIN:local,FIXTURE:join(root,'sample.tar')};
  const remote='ssh://example.org:2222/sample.git';
  assert.equal((await fetchHub(remote,environment)).files['rules/sample.md'],'Sample');
  writeFileSync(local,'#!/bin/sh\nexit 1\n');
  await assert.rejects(fetchHub(remote,environment),/exit 1/);
  writeFileSync(local,'#!/bin/sh\n/bin/cat >/dev/null\necho failed >&2\nexit 2\n');
  const {locator,transport}=adapter(remote);
  assert.ok(transport.pushChanges);
  const failed=await transport.pushChanges(locator,changes,{env:environment});
  assert.match(failed.error??'',/failed/);
  await assert.rejects(fetchHub(remote,{...environment,RULEBOOK_GIT_BIN:join(root,'missing')}),/ENOENT/);
});

test('bucket pages decode opaque cursors and reject incomplete listings before downloading objects',async t=>{
  const {requests,send}=fake(t);
  const page=(text:string)=>new Response('<ListBucketResult xmlns="example">'+text+'</ListBucketResult>');
  const next='<NextContinuationToken>a&amp;b+/=</NextContinuationToken>';
  const item='<Key>prefix/rules/a&amp;lt;b.md</Key>';
  const remote='s3://example/prefix';
  send(page(item+next),page(item+'<Key>outside/rules/skip.md</Key><Key>prefix/rules/two.md</Key>'),new Response('a'),new Response('b'));
  const snap=await fetchHub(remote,anonymous);
  assert.deepEqual(snap.rules.map(rule=>[rule.relPath,rule.body]),[['a&lt;b.md','a'],['two.md','b']]);
  assert.equal(requests[1]?.url.searchParams.get('continuation-token'),'a&b+/=');
  assert.equal(requests.length,4);
  send(page(item+next),page(next));
  await assert.rejects(fetchHub(remote),/Repeated bucket page token/);
  send(page(item+'<IsTruncated>true</IsTruncated>'));
  await assert.rejects(fetchHub(remote),/continuation token/);
  send(new Response('unexpected'));
  await assert.rejects(fetchHub(remote),/Invalid bucket listing/);
  send(page(item+next),error());
  await assert.rejects(fetchHub(remote),/Failed listing/);
  assert.equal(requests.filter(r=>!r.url.searchParams.has('list-type')).length,2);
});

test('root bucket scans keep at most eight object downloads in flight',async t=>{
  let active=0;
  let peak=0;
  const keys=Array.from({length:25},(_,i)=>'<Key>rules/'+i+'.md</Key>').join('');
  t.mock.method(globalThis,'fetch',async (url:string):Promise<Response>=>{
    if(url.includes('list-type'))return new Response('<ListBucketResult>'+keys+'</ListBucketResult>');
    peak=Math.max(peak,++active);
    await new Promise<void>(resolve=>setImmediate(resolve));
    active--;
    return new Response('text');
  });
  assert.equal((await fetchHub('s3://example',anonymous)).rules.length,25);
  assert.equal(peak,8);
});

test('static manifest listings retain shared references and tolerate absent optional packs',async t=>{
  const {requests,send}=fake(t);
  send(Response.json({name:'demo',defaultPacks:['base'],requiredPacks:['more'],packs:['absent','other:remote']}),error(),
    Response.json({extends:['more','other:base'],rules:['a.md'],policies:['demo.json']}),
    Response.json({extends:['base'],rules:['rules/a.md']}),new Response('a'),Response.json({id:'demo',rules:[]}));
  const result=await fetchHub('https://example.org/guide/',{...anonymous,RULEBOOK_HTTP_BEARER_TOKEN:'fixture'});
  assert.equal(result.files['rules/a.md'],'a');
  assert.equal(requests.length,6);
  assert.equal(requests[0]?.url.pathname,'/guide/rulebook-hub.json');
  assert.match(result.revision??'',/^[a-f0-9]{40}$/);
});

test('GitHub tarballs preserve explicit refs, anonymous HEAD fallback and archive validators',async t=>{
  const {send,requests}=fake(t);
  const remote='github:team/project';
  const tar=():Response=>new Response(new Uint8Array(createTarArchive({'root/rules/sample.md':'Sample'})));
  send(error(),error(),tar());
  const head=await fetchHub(remote,anonymous);
  assert.equal(head.ref,null);
  assert.match(head.revision??'',/^[a-f0-9]{40}$/);
  assert.equal(head.etag,null);
  assert.match(String(requests.at(-1)?.url),/tar.gz\/HEAD$/);
  const archive=tar();
  archive.headers.set('etag','"v1"');
  send(Response.json({}),archive);
  const pinned=await fetchHub(remote+'@stable');
  assert.equal(pinned.ref,'stable');
  assert.equal(pinned.etag,'"v1"');
  assert.equal(pinned.files['rules/sample.md'],'Sample');
  send(new Response(null,{status:404}));
  await assert.rejects(fetchHub(remote),/check repository access/);
});

test('anonymous Gist revisions and GitLab archive reads retain the chosen source',async t=>{
  const {send,requests}=fake(t);
  send(Response.json({files:{'sample.md':{truncated:true,raw_url:'https://example.org/raw'}}}),new Response('Read'));
  const {locator,transport}=adapter('gist:abcd1234');
  const read=await transport.fetchSnapshot({...locator,ref:'revision'},{env:anonymous});
  assert.ok(!('notModified' in read) && read.files['rules/sample.md']==='Read');
  assert.match(String(requests[0]?.url),/abcd1234\/revision$/);
  send(new Response(new Uint8Array(createTarArchive({'root/rules/sample.md':'Sample'}))));
  const gitlab=await fetchHub('gitlab:team/demo@tag',{...anonymous,RULEBOOK_GITLAB_API_URL:'https://example.org/v4/'});
  assert.match(gitlab.revision??'',/^[a-f0-9]{40}$/);
  assert.equal(requests.at(-1)?.url.hostname,'example.org');
  assert.equal(requests.at(-1)?.url.searchParams.get('sha'),'tag');
});

test('first writes do not require a prior snapshot and support empty files',async t=>{
  const {send,requests}=fake(t);
  const update={message:'',upserts:{'rules/empty.md':''}};
  for(const source of ['gitlab:team/demo','s3://example','gdrive:bundle']){
    const {locator,transport}=adapter(source);
    assert.ok(transport.pushChanges);
    if(source.startsWith('gdrive')) send(Response.json({name:'rules.zip'}));
    send(Response.json({}));
    const result=await transport.pushChanges(locator,update,{env});
    assert.ok(result.ok,JSON.stringify(result));
    if(source.startsWith('gitlab')) assert.match(String(requests.at(-1)?.body),/"create"/);
    if(source.startsWith('s3')) assert.match(String(requests.at(-1)?.url),/rules\/empty.md/);
  }
});

test('archive revision precedence uses ETags then content digests when metadata is absent',async t=>{
  const {send}=fake(t);
  for(const source of ['s3://example/demo.zip','https://example.org/demo.zip']){
    for(const etag of [null,'"snapshot"']){
      const response=new Response(new Uint8Array(createZipArchive(sample)));
      if(etag)response.headers.set('etag',etag);
      send(response);
      const snapshot=await fetchHub(source);
      assert.equal(snapshot.etag,etag);
      assert.match(snapshot.revision??'',etag?/^snapshot$/:/^[a-f0-9]{40}$/);
    }
  }
  send(Response.json({name:'minimal'},{headers:{etag:'"minimal"'}}),Response.json({rules:['one.md']}),new Response('One'));
  const minimal=await fetchHub('https://example.org/minimal/');
  assert.equal(minimal.revision,'minimal');
  assert.equal(minimal.files['rules/one.md'],'One');
  send(Response.json({}),new Response(new Uint8Array(createZipArchive(sample))));
  assert.match((await fetchHub(bundle)).revision??'',/^[a-f0-9]{40}$/);
});

test('Drive caps recursion for deeply nested and irrelevant folders',async t=>{
  const {send,requests}=fake(t);
  const other={...folder,name:'ignored'};
  send(Response.json({mimeType:folderType}),list(folder,other),
    ...Array.from({length:6},()=>list(folder)),...Array.from({length:3},()=>list(other)));
  await assert.rejects(fetchHub(drive),/neither rulebook-hub.json nor any canonical Markdown/);
  assert.equal(requests.length,11);
});

test('empty repositories accept a seed write without a commit object',async t=>{
  const {send,requests}=fake(t);
  const {locator,transport}=adapter('github:team/demo');
  assert.ok(transport.pushChanges);
  send(new Response(null,{status:409}),Response.json({}));
  const result=await transport.pushChanges({...locator,host:null},{branch:'main',message:'',upserts:{'rules/base.md':'Base'}},{env});
  assert.ok(result.ok);
  assert.equal(result.revision,null);
  assert.match(String(requests.at(-1)?.body),/initialize rulebook hub/);
});
