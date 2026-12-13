import test from 'node:test';
import assert from 'node:assert/strict';
import {parseFlags,standard,optimization,defined,splitCsv} from '../lib/cli-options.mjs';

test('argument profiles distinguish switches, positional values and repeated selectors',()=>{
  const ordinary=parseFlags(['--global','item','--repo','one','--repo=two','--harness=codex','--harness','cursor','--dry-run','--','--other'],standard);
  assert.deepEqual(ordinary,{positionals:['item','--other'],flags:{global:true,repo:'two',harness:['codex','cursor'],'dry-run':true}});
  const many=parseFlags(['rules','--repo','one','--repo=two','--domain','rules,storage','--action=first','--action=second'],optimization);
  assert.deepEqual(many.flags.repo,['one','two']);
  assert.deepEqual(many.flags.action,['first','second']);
  assert.deepEqual(splitCsv(many.flags.domain),['rules','storage']);
  assert.deepEqual(splitCsv(' claude,,codex , '),['claude','codex']);
  assert.equal(splitCsv(undefined),undefined);
  assert.deepEqual(defined({a:null,b:false,c:0,d:undefined,e:'',f:[]}),{a:null,b:false,c:0,e:'',f:[]});
  assert.deepEqual(parseFlags(['--unknown','--apply=false','--global=1','--force=0'],standard).flags,{apply:false,global:true,force:false});
  assert.throws(()=>parseFlags(['--apply=maybe'],standard),/boolean/);
  assert.throws(()=>parseFlags(['--harness'],standard),/value/);
  assert.throws(()=>parseFlags(['--repo','--global'],standard),/value/);
});
