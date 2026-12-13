import test from 'node:test';
import assert from 'node:assert/strict';
import {resolvePackRules,resolvePackPolicies,resolvePackRulesAcrossGraph,resolvePackPoliciesAcrossGraph,sanitizeHubName} from '../lib/hub-packs.mjs';
import type {Pack} from '../lib/hub-packs.mjs';

test('pack composition keeps the first occurrence in parent order and identifies members by hub',()=>{
  let visits=0;
  const packsMap=new Map<string,Pack>([
    ['base',{extends:[],get rules(){visits++;return ['rules/a.md','a.md']},policies:['policies/p','p.json']}],
    ['left',{extends:['base'],rules:['b.md']}],
    ['right',{extends:['base'],rules:['rules/c.md']}],
    ['top',{extends:['left','Team: base','right'],rules:['a.md','d.md'],policies:['q']}],
  ]);
  assert.deepEqual(resolvePackRules(packsMap,'top'),['a.md','b.md','c.md','d.md']);
  assert.equal(visits,1);
  assert.deepEqual(resolvePackPolicies(packsMap,'top'),['p.json','q.json']);
  const nodes=new Map([['home',{packsMap}],['team',{packsMap}]]);
  const result=resolvePackRulesAcrossGraph(nodes,'home','top');
  assert.deepEqual(result.map(row=>row.hubName+'/'+row.relPath),['home/a.md','home/b.md','team/a.md','home/c.md','home/d.md']);
  assert.equal(visits,3);
  assert.deepEqual(resolvePackPoliciesAcrossGraph(nodes,'home','top').map(row=>row.hubName+'/'+row.relPath),
    ['home/p.json','team/p.json','home/q.json']);
});

test('pack diagnostics include the inheritance path and missing reference',()=>{
  const packsMap=new Map<string,Pack>([['a',{extends:['b'],rules:[]}],['b',{extends:['a'],rules:[]}],['x',{extends:['team:y'],rules:[]}]]);
  const graph=new Map([['home',{packsMap}]]);
  assert.throws(()=>resolvePackRules(packsMap,'a'),/a -> b -> a/);
  assert.throws(()=>resolvePackRules(packsMap,'none'),/Unknown hub pack "none"$/);
  assert.throws(()=>resolvePackRulesAcrossGraph(graph,'home','x'),/team.*not declared/);
  assert.throws(()=>resolvePackPoliciesAcrossGraph(graph,'gone','x'),/Unknown hub "gone"/);
  assert.throws(()=>resolvePackPoliciesAcrossGraph(graph,'home','none'),/in hub "home"/);
  assert.throws(()=>resolvePackPoliciesAcrossGraph(graph,'home','a'),/home:a -> home:b -> home:a/);
  assert.throws(()=>sanitizeHubName('---'),/alphanumeric/);
  assert.throws(()=>sanitizeHubName(null),/alphanumeric/);
});

test('deep inheritance does not depend on the JavaScript call stack',()=>{
  const packs=new Map<string,Pack>();
  for(let i=0;i<12000;i++) packs.set(String(i),{extends:i?[String(i-1)]:[],rules:['common.md']});
  assert.deepEqual(resolvePackRules(packs,'11999'),['common.md']);
});

test('normalize names without collapsing internal separators or stripping nested folder names',()=>{
  assert.equal(sanitizeHubName('  ---Acme_2.a +++ Front--End---  '),'acme_2.a-front--end');
  const packs = new Map<string,Pack>([
    ['all',{extends:[':local'],rules:['shared/rules/a.md'],policies:['shared/policies/a']}],
    [':local',{extends:[],rules:['local.md']}],
  ]);
  assert.deepEqual(resolvePackRules(packs,'all'),['shared/rules/a.md']);
  assert.deepEqual(resolvePackPolicies(packs,'all'),['shared/policies/a.json']);
  assert.deepEqual(resolvePackRulesAcrossGraph(new Map([['team',{packsMap:packs}]]),'team','all'),[
    {hubName:'team',relPath:'local.md'},{hubName:'team',relPath:'shared/rules/a.md'},
  ]);
});

test('report only active ancestors and exclude finished siblings for both selectors',()=>{
  const packs=new Map<string,Pack>([
    ['ok',{extends:[],rules:[]}],
    ['top',{extends:['ok','top'],rules:[]}],
  ]);
  const graph=new Map([['org',{packsMap:packs}]]);
  for(const resolve of [resolvePackRules,resolvePackPolicies]){
    assert.throws(()=>resolve(packs,'top'),{message:'Circular pack inheritance detected: top -> top'});
  }
  for(const resolve of [resolvePackRulesAcrossGraph,resolvePackPoliciesAcrossGraph]){
    assert.throws(()=>resolve(graph,'org','top'),{message:'Circular pack inheritance detected: org:top -> org:top'});
  }
});
