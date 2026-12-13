import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {realpathSync,mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import os from 'node:os';
import fs from 'node:fs';
import {homeWorkspaces} from '../lib/workspace-scan.mjs';
import {buildRulebookDashboardSnapshot,loadDashboardBundleState} from '../lib/dashboard.mjs';
import {collectUiWatchSpecs} from '../lib/watcher.mjs';

test('snapshot and watch discovery agree on bounded home scans, isolated homes and explicit paths',t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'workspace-scan-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const env={HOME:root,HARNESS_SPI_HOME:join(root,'spi')};
  const reads=t.mock.method(fs,'readdirSync');
  assert.deepEqual(homeWorkspaces(env),[]);
  assert.equal(reads.mock.callCount(),1,'missing GitHub directory ends the scan');
  reads.mock.restore();
  const projects=['single','org/repo','org/repo/too-deep','.hidden/repo','org/.private','other/project'];
  for(const name of projects){
    const dir=join(root,'GitHub',name,'.rules');
    mkdirSync(dir,{recursive:true});
    writeFileSync(join(dir,'config.json'),'{"version":3,"initialized":true}');
  }
  mkdirSync(join(root,'GitHub','empty','.rules'),{recursive:true});
  writeFileSync(join(root,'GitHub','note'),'file');
  for(const name of ['.claude','.codex','.gemini','.config/rulebook']) mkdirSync(join(root,name),{recursive:true});
  const fallback=t.mock.method(os,'homedir',()=>join(root,'missing'));
  const expected=['single','org/repo','other/project'].map(n=>join(root,'GitHub',n)).sort();
  assert.deepEqual(homeWorkspaces({USERPROFILE:root}).sort(),expected);
  assert.deepEqual(homeWorkspaces({HOME:root,USERPROFILE:join(root,'other')}).sort(),expected);
  fallback.mock.mockImplementation(()=>root);
  for(const vars of [env,{USERPROFILE:root},{}]) assert.deepEqual(homeWorkspaces(vars).sort(),expected);
  assert.deepEqual(homeWorkspaces({...env,RULEBOOK_HOME:root}),[]);
  const explicit=join(root,'GitHub','.hidden','repo');
  const options={env,defaultCwd:root,scanDirs:[explicit,'']};
  const specs=collectUiWatchSpecs(options);
  for(const dir of [...expected,explicit])assert.ok(specs.some(s=>s.dir===dir));
  for(const spec of specs){
    if(!spec.filter)continue;
    for(const file of ['CLAUDE.md','settings.json','rules','AGENTS.md','plugins.json','ignore.tmp']){
      const selected=spec.filter(file);
      if(file==='ignore.tmp') assert.equal(selected,false);
    }
  }
  const snapshot=buildRulebookDashboardSnapshot(options);
  assert.deepEqual(snapshot.workspaces.map(ws=>ws.path).sort(),[...expected,explicit].sort());
  assert.ok(snapshot.workspaces.some(ws=>ws.org==='org'));
  assert.equal(loadDashboardBundleState({RULEBOOK_DASHBOARD_HTML:root}).uiRevision,'ui-none');
});
