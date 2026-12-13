import test from 'node:test';
import assert from 'node:assert/strict';
import {parseHubLocator} from '../lib/transports/types.mjs';
import {buildVirtualHubSnapshot,rehydrateSnapshot} from '../lib/transports/snapshot.mjs';

test('manifest-less streams promote flat Markdown, synthesize packs and preserve deterministic revisions',()=>{
  const locator=parseHubLocator('github:team/demo');
  assert.ok(locator);
  const files={'README.md':'ignore','test.md':'---\nmode: always\nid: team\nlocked: true\n---\n😀','other.md':'Other'};
  const first=buildVirtualHubSnapshot({locator,files});
  const second=buildVirtualHubSnapshot({locator,files:new Map(Object.entries(files).reverse())});
  assert.equal(first.revision,second.revision);
  assert.equal(first.manifest.synthesized,true);
  assert.equal(first.rulesByRel.get('test.md')?.slug,'team');
  assert.equal(first.rulesByRel.get('test.md')?.locked,true);
  assert.equal(first.rulesByRel.get('test.md')?.bytes,Buffer.byteLength(files['test.md']));
  assert.deepEqual(first.packsMap.get('base')?.rules,['other.md','test.md']);
  assert.throws(()=>buildVirtualHubSnapshot({locator,files:{'README.md':'ignore'}}),/neither/);
  for(const text of ['{','null','[]']){
    assert.throws(()=>buildVirtualHubSnapshot({locator,files:{'rulebook-hub.json':text}}),/Invalid JSON/);
  }
});

test('streamed hub metadata, pack references and policy diagnostics survive map rehydration',()=>{
  const locator=parseHubLocator('github:team/demo@stable');
  assert.ok(locator);
  const files={
    'rulebook-hub.json':JSON.stringify({name:'shared',description:'Team',synthesized:false,version:1,extra:true,
      defaultPacks:['main'],requiredPacks:['main','main'],extends:['','common','team:a,b',{},null,{name:'extra',include:['rules/x.md']},
        {name:'other',remote:'url',path:'local',ref:'stable',transport:'git',exclude:['rules/y.md'],packs:['base','base']}]}),
    'packs/main.json':JSON.stringify({name:'main',description:'Main',extends:['other'],rules:['rules/x.md'],policies:['policies/team','second.json']}),
    'packs/other.json':'{}',
    'rules/x.md':'---\nmode: always\n---\nNote',
    'policies/team.json':JSON.stringify({id:'team',description:'Policy',harnesses:['codex'],locked:true,rules:[{kind:'command',pattern:['format']}]}),
    'policies/second.json':'{','policies/empty.json':'{}',
  };
  const snap=buildVirtualHubSnapshot({locator,files,revision:'abc',etag:'tag',fetchedAt:'today'});
  assert.deepEqual(snap.manifest.extends.map(parent=>parent.name),['common','team','extra','other']);
  assert.deepEqual(snap.manifest.extends[1]?.packs,['a','b']);
  assert.deepEqual(snap.manifest.requiredPacks,['main']);
  assert.ok('extra' in snap.manifest && snap.manifest.extra);
  assert.deepEqual(snap.packsMap.get('main')?.rules,['x.md']);
  assert.deepEqual(snap.packsMap.get('main')?.policies,['team.json','second.json']);
  assert.equal(snap.policiesByRel.get('team.json')?.valid,true);
  assert.equal(snap.policiesByRel.get('second.json')?.valid,false);
  assert.equal(snap.policiesByRel.get('empty.json')?.valid,false);
  assert.equal(rehydrateSnapshot(snap),snap);
  const {packsMap,rulesByRel,policiesByRel,...wire}=snap;
  for(const packs of [[...packsMap],Object.fromEntries(packsMap)]){
    const copy=rehydrateSnapshot({...wire,packsMap:packs});
    assert.deepEqual(copy.packsMap,packsMap);
    assert.deepEqual(copy.rulesByRel,rulesByRel);
    assert.deepEqual(copy.policiesByRel,policiesByRel);
  }
  assert.equal(rehydrateSnapshot(wire).packsMap.size,0);
  const minimal=buildVirtualHubSnapshot({locator,files:{'rulebook-hub.json':'{}'},hubNameHint:'named'});
  assert.equal(minimal.hubName,'named');
  assert.equal(minimal.manifest.version,2);
});

test('empty streams report missing documents and ignore invalid virtual paths',()=>{
  const locator=parseHubLocator('github:team/demo');
  assert.ok(locator);
  assert.throws(()=>buildVirtualHubSnapshot({locator,files:null}),/neither/);
  const snap=buildVirtualHubSnapshot({locator:{...locator,hubNameHint:''},files:{'../x.md':'no','z.md':null,'a.md':'A','b.md':'B'}});
  assert.equal(snap.hubName,'remote-hub');
  assert.deepEqual(snap.rules.map(rule=>rule.relPath),['a.md','b.md','z.md']);
  assert.equal(snap.rulesByRel.get('z.md')?.raw,'');
});
