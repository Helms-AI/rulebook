import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeConfig, projectSource, globalSource, manifestSource, lockSource, localSource } from '../lib/config-decode.mjs';

test('decoders preserve additional settings while rejecting invalid nested fields and malformed JSON', () => {
  const valid = {scope:'project', custom:{editor:true}, hubs:[{name:'demo',enabled:false,packs:['base']}],budgets:{agentsMdMaxBytes:1}};
  assert.deepEqual(decodeConfig(JSON.stringify(valid),projectSource),valid);
  for (const invalid of [null, [], {hubs:[null]}, {hubs:[{packs:[2]}]}, {harnesses:'auto'}, {codexIndex:'no'},
    {version:'3'}, {budgets:{agentsMdMaxBytes:Infinity}}, {scope:1}]) assert.equal(projectSource(invalid),false);
  assert.throws(()=>decodeConfig('{',globalSource), SyntaxError);
  assert.throws(()=>decodeConfig('[]',globalSource), /Unexpected/);
  assert.equal(globalSource({defaultHub:null,global:{harnesses:'auto'},hubs:{demo:{registeredAt:'2026'}}}),true);
  assert.equal(globalSource({defaultHub:'demo',global:{harnesses:['codex']}}),true);
  assert.equal(globalSource({global:{harnesses:'unknown'}}),false);
  assert.equal(globalSource({hubs:[]}),false);
  assert.equal(localSource({hubLocalPaths:{local:1}}),false);
  assert.equal(lockSource({files:{one:{locked:'yes'}}}),false);
  assert.equal(lockSource({commit:'abc',files:{one:{hub:null}},hubs:{base:{direct:true,via:[]}}}),true);
  assert.equal(manifestSource({claudeShim:'rules',files:[]}),true);
  assert.equal(manifestSource({claudeShim:'root',files:['AGENTS.md']}),true);
  assert.equal(manifestSource({claudeShim:'other'}),false);
  assert.equal(manifestSource({managedSettingsEntries:{test:{allow:[1]}}}),false);
});

test('configuration maps validate every entry, including optional origin and lock fields',()=>{
  assert.equal(globalSource({hubs:{}}),true);
  for(const value of ['text',{defaultHub:false},{autoInit:{allowedOrgs:'team'}},
    {hubs:{good:{},bad:{defaultBranch:false}}},{hubs:{bad:{remote:15}}}]){
    assert.equal(globalSource(value),false);
  }
  assert.equal(projectSource({hubs:[{path:123}]}),false);
  assert.equal(lockSource({hubs:{a:{commit:null},b:{via:'origin'}}}),false);
  assert.equal(lockSource({hubs:{a:{commit:42}}}),false);
});
