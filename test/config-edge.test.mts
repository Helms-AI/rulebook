import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {mkdtempSync,rmSync,writeFileSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {normalizeConfig,normalizeGlobalConfig,normalizeHubSubscription,normalizeHubSubscriptions,normalizeOverrideTarget,normalizeRuleRelPath,isInitialized,validateConfig,validateGlobalConfig,configPath} from '../lib/config.mjs';
import {tokenizeCommand,splitCompoundShellCommands,computeClaudeSettingsPermissions,evaluateNetworkAgainstPolicies,parseStarlarkPolicy,validatePolicyDocument} from '../lib/policy.mjs';

test('canonical rule names, override shorthands and repository initialization',t=>{
  const repo=mkdtempSync(join(tmpdir(),'rule-name-'));
  t.after(()=>rmSync(repo,{recursive:true,force:true}));
  assert.equal(isInitialized(repo),false);
  mkdirSync(join(repo,'.rules'));
  writeFileSync(configPath(repo),'{}');
  assert.equal(isInitialized(repo),true);
  for(const name of ['','  ','a//b','a/.hidden','a/../b','REadme.md','./file','/'])assert.throws(()=>normalizeRuleRelPath(name));
  assert.equal(normalizeRuleRelPath('/.rules/feature.md'),'feature.md');
  assert.equal(normalizeRuleRelPath('stacks/ui'),'stacks/ui.md');
  for(const invalid of [null,1,{},'  '])assert.equal(normalizeOverrideTarget(invalid),null);
  for(const target of ['/.rules/hub/team/rules/sample','hub/team/sample.md','team/rules/sample.md','team/sample']){
    assert.equal(normalizeOverrideTarget(target),'hub/team/sample.md');
  }
  assert.equal(normalizeOverrideTarget('short'),'hub/short.md');
});

test('local and global configurations diagnose conflicting subscriptions and legacy options',()=>{
  assert.equal(normalizeHubSubscription(null),undefined);
  assert.deepEqual(normalizeHubSubscriptions(undefined),[]);
  const hubs=[{name:'team',path:'here',remote:'local',ref:'main',transport:'local',
    include:['rules/one','one'],exclude:['rules/two','two'],packs:['base','base']},{name:'team'},{},{enabled:false}];
  const config=normalizeConfig({harnesses:[],hubs,agentsMdMode:'bad',claudeOnDemand:'bad',claudeManual:'bad'});
  assert.deepEqual(config.hubs[0],{name:'team',path:'here',remote:'local',transport:'local',ref:'main',enabled:true,include:['one'],exclude:['two'],packs:['base']});
  const project=validateConfig(config).join('\n');
  for(const key of ['non-empty','agentsMdMode','claudeOnDemand','claudeManual','requires at least','Duplicate hub'])assert.ok(project.includes(key),key);
  assert.match(validateConfig(normalizeConfig({harnesses:['unknown']})).join(),/Unsupported harness/);
  const global=normalizeGlobalConfig({global:{hubs}});
  const errors=validateGlobalConfig(global,{global:{hub:{name:'team'}}}).join('\n');
  assert.match(errors,/Legacy singular/);
  assert.match(errors,/Duplicate hub/);
  assert.match(errors,/requires at least/);
});

test('command tokenization respects quoted whitespace, escapes and literal separators',()=>{
  const text=String.raw`echo 'literal | text' "one \"two\"" plain\ space`;
  const expected=['echo','literal | text','one "two"','plain space'];
  assert.deepEqual(tokenizeCommand(text),expected);
  assert.deepEqual(splitCompoundShellCommands(text+' ; echo more || echo last'),[expected,['echo','more'],['echo','last']]);
  assert.deepEqual(splitCompoundShellCommands(' ; | '),[]);
  const perms=computeClaudeSettingsPermissions([{id:'demo',rules:[{kind:'command',pattern:['format',['check','print']],decision:'allow'}]}]);
  assert.deepEqual(perms.allow,['Bash(format check*)','Bash(format print*)']);
  assert.equal(evaluateNetworkAgainstPolicies('http://[').matched,false);
  assert.equal(parseStarlarkPolicy('!prefix_rule(pattern = [)], decision = "allow")').ok,false);
});

test('policy document checks cover each rule family and malformed examples',()=>{
  for(const rule of [null,{}, {kind:'command',pattern:[''],decision:'bad'}, {kind:'command',pattern:[true]},
    {kind:'command',pattern:[['ok',1]]}, {kind:'command',pattern:['ok'],match:1},
    {kind:'command',pattern:['ok'],not_match:1},{kind:'command',pattern:['ok'],match:['different'],decision:'allow'},
    {kind:'command',pattern:['ok'],not_match:['ok'],decision:'allow'},
    {kind:'network',host:3,protocol:1,decision:false},{kind:'file_write',paths:[1],justification:false},
    {kind:'host_executable',name:'',paths:[]}]){
    const result=validatePolicyDocument({id:'example',rules:[rule]});
    assert.equal(result.ok,false,JSON.stringify(rule));
    assert.ok(result.errors.length);
  }
});

test('Starlark rejects incomplete calls without constructing a partial rule',()=>{
  for(const [fragment,message] of [
    ['(',/expected \)/],['(pattern=[',/expected \]/],['(pattern=[1])',/unexpected character/],
    ['(pattern=)',/expected value/],['(pattern=',/expected value/],['(bad)',/named argument/],
    ['(pattern=["abc])',/unterminated/],['(pattern=["abc" "def"])',/comma/],
    ['(pattern=["abc"]',/comma/],['(pattern=["abc"], pattern=[])',/duplicate/],
  ] as const){
    const parsed=parseStarlarkPolicy('prefix_rule'+fragment,'input.rules');
    assert.equal(parsed.ok,false,fragment);
    assert.deepEqual(parsed.rules,[]);
    assert.match(parsed.errors.join(),/^input.rules: prefix_rule:/);
    assert.match(parsed.errors.join(),message);
  }
  assert.deepEqual(parseStarlarkPolicy("prefix_rule(pattern=['a', ['left','right',],],)").rules,
    [{kind:'command',pattern:['a',['left','right']],decision:'allow'}]);
});
