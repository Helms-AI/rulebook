import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';

interface Cli {
  readonly repo: string;
  readonly home: string;
  run(args: readonly string[], match: RegExp, input?: string): void;
  reject(args: readonly string[], match: RegExp): void;
}
function sandbox(t: TestContext): Cli {
  const home = mkdtempSync(join(tmpdir(), 'rulebook-cli-'));
  const repo = join(home, 'project');
  mkdirSync(join(repo, '.git'), { recursive: true });
  t.after(() => rmSync(home, { recursive: true, force: true }));
  function check(args: readonly string[], status: number, match: RegExp, input = ''): void {
    const result = spawnSync(process.execPath, [resolve('scripts/rulebook.mjs'), ...args], {
      cwd: repo, encoding: 'utf8', input,
      env: { HOME: home, USERPROFILE: home, PATH: process.env['PATH'], NODE_V8_COVERAGE: process.env['NODE_V8_COVERAGE'], RULEBOOK_HOME: join(home, 'config'),
        HARNESS_SPI_HOME: join(home, 'spi'), GIT_AUTHOR_NAME: 'Test User', GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test User', GIT_COMMITTER_EMAIL: 'test@example.com' },
    });
    assert.equal(result.status, status, args.join(' ') + '\n' + result.stdout + result.stderr);
    assert.match(result.stdout, match, args.join(' ') + '\n' + result.stdout);
  }
  return { repo, home, run: (args, match, input) => check(args, 0, match, input),
    reject: (args, match) => check(args, 1, match) };
}

test('CLI help, local docs, search and reference matrices', t => {
  const { run, reject } = sandbox(t);
  for (const args of [[], ['--help'], ['hub', 'help'], ['optimize', 'help']]) run(args, /rulebook simulate/);
  run(['docs', 'list', '--provider=codex'], /agents-md/);
  run(['docs', 'read', '--uri', 'rulebook:\/\/docs\/codex\/agents-md'], /AGENTS.md/);
  run(['docs', 'search', 'agents', '--limit', '2'], /results/);
  run(['docs', 'matrix'], /claude/);
  run(['providers'], /harness-discovery/);
  for (const args of [['docs'], ['docs', 'search'], ['config'], ['read'], ['upsert'], ['remove'], ['policy','unsupported'],
    ['policy', 'import'], ['policy', 'upsert'], ['policy', 'remove'], ['hub', 'init'], ['hub', 'unregister'],
    ['hub', 'export-personal'], ['hub', 'unsubscribe']]) reject(args, /Usage:/);
  reject(['docs', 'matrix', 'not-a-mode'], /Unknown/);
  reject(['docs', 'read', '--topic', 'missing'], /not found/);
  reject(['optimize', 'invalid'], /Unknown optimize/);
  reject(['invalid'], /Unknown command/);
});

test('CLI round trips project and global authoring, lifecycle, optimization and previews', t => {
  const { run, reject } = sandbox(t);
  run(['adopt'], /dryRun/);
  run(['migrate'], /dryRun/);
  run(['bootstrap', '--dry-run'], /dryRun/);
  for (const scope of [[], ['--global']]) {
    run(['init', ...scope, '--harnesses', 'codex'], /"ok": true/);
    run(['upsert', 'feature', ...scope, '--mode', 'glob', '--path', 'src/**', '--harness', 'codex',
      '--body-stdin', '--locked=false', '--owner', 'team', '--priority', '4'], /"ok": true/, 'Feature guidance');
    run(['list', ...scope], /feature.md/);
    run(['read', 'feature', ...scope], /Feature guidance/);
    reject(['read', 'missing', ...scope], /not found|does not exist/i);
    run(['explain', ...scope, '--rule', 'feature'], /feature.md/);
    run(['simulate', ...scope, '--harness', 'codex', '--file', 'src/index.ts'], /path matches/);
    run(['audit', ...scope], /"errors": 0/);
    run(['check', ...scope], /"inSync": true/);
    run(['restore', ...scope], /backups/i);
    run(['config', 'migrate', ...scope], /"ok": true/);
    for(const input of ['{}','{"data":{"scope":"global"}}','{"data":{"scope":"unknown"}}','{','']){
      run(['absorb', ...scope, '--dry-run', '--from-event', '--file','AGENTS.md'], /"ok": true/, input);
    }
    run(['remove', 'feature', ...scope], /feature.md/);
  }
  run(['status'], /pluginVersion/);
  run(['dashboard', '--json', '--tab', 'rules'], /metrics/);
  for (const domain of ['rules', 'hubs', 'policies', 'storage']) run(['optimize', domain], /scorecard/);
  run(['optimize', 'apply', '--safe-only', '--dry-run'], /"dryRun": true/);
});

test('CLI local hub registration, storage, inheritance, subscription and retirement', t => {
  const { run, home, repo } = sandbox(t);
  const hub = join(home, 'shared');
  run(['init'], /"ok": true/);
  run(['hub', 'transports'], /github/);
  run(['hub', 'init', hub, '--name', 'shared', '--no-register'], /shared/);
  run(['hub', 'register', '--name', 'shared', '--hub-path', hub, '--set-default'], /shared/);
  run(['hub', 'list'], /shared/);
  run(['hub', 'store', 'feature', '--mode', 'always', '--body-stdin', '--hub', 'shared', '--owner', 'team', '--pack', 'base'],
    /feature.md/, 'Team guidance');
  assert.match(readFileSync(join(hub, 'rules/feature.md'), 'utf8'), /owner: team/);
  run(['hub', 'browse', '--hub', 'shared'], /feature.md/);
  run(['hub', 'read', 'feature', '--hub', 'shared'], /Team guidance/);
  run(['hub', 'search', 'feature', '--hub', 'shared'], /feature.md/);
  run(['hub', 'extend', '--hub', 'shared', '--required-packs', 'base'], /"ok": true/);
  run(['hub', 'subscribe', '--hub', 'shared', '--packs', 'base'], /feature.md/);
  run(['hub', 'reorder', 'shared'], /"ok": true/);
  run(['hub', 'check'], /"inSync": true/);
  run(['impact', '--hub', 'shared', '--rule', 'feature'], /feature.md/);
  assert.match(readFileSync(join(repo, 'AGENTS.md'), 'utf8'), /Team guidance/);
  run(['hub', 'unsubscribe', 'shared'], /"ok": true/);
  assert.doesNotMatch(readFileSync(join(repo, 'AGENTS.md'), 'utf8'), /Team guidance/);
  run(['hub', 'unregister', 'shared'], /"ok": true/);
});

test('CLI policy import, list and cleanup in a temporary workspace', t => {
  const { run, reject, repo } = sandbox(t);
  run(['init'], /"ok": true/);
  const policy = join(repo, 'example.json');
  writeFileSync(policy, JSON.stringify({ id: 'example', description: 'Fixture',
    rules: [{ kind: 'command', pattern: ['example', 'format'], decision: 'prompt', justification: 'Example' }] }));
  run(['policy', 'upsert', policy], /"ok": true/);
  run(['policy', 'list'], /example/);
  run(['policy', 'check', '--command', 'example format'], /prompt/);
  run(['policy', 'check', '--url', 'https:\/\/example.com'], /network/);
  const projected = join(repo, '.codex/rules/rulebook-example.rules');
  run(['policy', 'import', projected, '--id', 'copy'], /"ok": true/);
  const malformed=join(repo,'malformed.rules');
  writeFileSync(malformed, "prefix_rule(pattern=['changed'])\nnetwork_rule(host='unfinished'");
  reject(['policy','import',malformed,'--id','copy'],/expected comma/);
  assert.match(readFileSync(join(repo,'.rules/policies/copy.json'),'utf8'),/example/);
  run(['policy', 'remove', 'copy'], /"ok": true/);
  run(['policy', 'remove', 'example'], /"ok": true/);
  writeFileSync(policy, '');
  reject(['policy', 'import', policy], /No valid/);
});

test('CLI hub errors, personal export preview and local policy storage', t => {
  const { run, reject, home, repo } = sandbox(t);
  reject(['hub', 'invalid'], /Unknown hub subcommand/);
  for (const command of ['extend', 'browse', 'store', 'store-policy', 'push']) {
    reject(['hub', command, '--hub', 'absent'], /not registered|could not be resolved/);
  }
  run(['init', '--global'], /"ok": true/);
  run(['hub', 'export-personal', join(home, 'personal'), '--name', 'personal','--pack','mine', '--dry-run'], /"dryRun": true/);
  const hub = join(home, 'central');
  run(['hub', 'init', hub, '--name', 'central'], /"ok": true/);
  reject(['hub', 'push', '--hub', 'central', '--dry-run'], /no git remote/);
  const policy = join(repo, 'fixture.json');
  writeFileSync(policy, JSON.stringify({ id: 'example', description: 'Example',
    rules: [{ kind: 'command', pattern: ['fixture', 'format'], decision: 'prompt', justification: 'Fixture' }] }));
  run(['hub', 'store-policy', policy, '--hub', 'central', '--pack', 'base', '--dry-run'], /"dryRun": true/);
});

test('global policies, subscription controls and explicit optimization profiles',t=>{
  const {home,repo,run,reject}=sandbox(t);
  const team=join(home,'team');
  const parent=join(home,'parent');
  run(['init','--global','--no-codex-index'],/true/);
  run(['init','--repo',repo,'--no-codex-index'],/true/);
  run(['providers','--global'],/harness/i);
  run(['hub','init',team,'--no-git-init','--no-commit'],/team/);
  run(['hub','init',parent,'--no-git-init','--no-commit'],/parent/);
  for(const op of ['search','read'])reject(['hub',op,'--hub','team'],/Usage/);
  reject(['hub','reorder'],/Usage/);
  run(['hub','extend',team,'--parent','parent','--parent-path',parent,'--pack','base','--include','guide.md',
    '--exclude','ignore.md','--required-pack','base','--no-commit'],/"ok": true/);
  run(['hub','extend',team,'--remove','--parent','parent','--no-commit'],/"ok": true/);
  run(['hub','store','--hub','team','--name','guide','--mode','glob','--path','src/**','--harness','codex',
    '--priority','4','--locked','--body','Apply guidance','--pack','guide','--pack-extends','base','--no-commit'],/guide.md/);
  run(['hub','store','--hub','team','--from-repo-rule','core','--dry-run'],/dryRun/);
  run(['hub','subscribe','--global','--hub','team','--pack','guide','--position','0'],/"ok": true/);
  run(['hub','reorder','--order','team','--global'],/"ok": true/);
  run(['hub','sync','--global','--check'],/inSync/);
  run(['hub','unsubscribe','--global','--hub','team'],/"ok": true/);
  const file=join(home,'rules.json');
  writeFileSync(file,'{"id":"bad","rules":[false]}');
  reject(['policy','upsert','--file',file],/rule/i);
  writeFileSync(file,JSON.stringify({id:'fixture',scope:'project',env:{RULEBOOK_HOME:join(home,'other')},
    rules:[{kind:'command',pattern:['format'],decision:'prompt'}]}));
  run(['policy','upsert','--global','--file',file],/"sync":/);
  run(['policy','--global'],/fixture/);
  run(['policy','check','--global','--','format','a'],/prompt/);
  run(['hub','store-policy','--hub','team','--global','--from-policy','fixture','--locked','--pack-extends','base','--dry-run'],/fixture/);
  run(['hub','store-policy','--hub','team','--file',file,'--description','custom','--dry-run'],/custom/);
  const source=join(home,'copy.rules');
  writeFileSync(source,"prefix_rule(pattern=['format'], decision='allow')");
  run(['policy','import','--global','--file',source],/copy/);
  run(['policy','remove','--global','--id','copy'],/"sync":/);
  run(['policy','remove','--global','fixture','--no-sync'],/fixture/);
  run(['optimize','--staged','--json','--repo',repo],/shouldNudge/);
  run(['optimize','rule_storage','--scope','project','--keep-backups','2','--max-age-days','3','--apply','--dry-run'],/dryRun/);
  reject(['optimize','--global','--action','missing','--dry-run'],/unknownActionIds/);
  reject(['optimize','unknown','--apply'],/Unknown optimization domain/);
});

test('dashboard CLI serves a local snapshot and shuts down with and without supervision',{timeout:60000},async t=>{
  const {home,repo}=sandbox(t);
  for(const supervised of [false,true]){
    const child=spawn(process.execPath,[resolve('scripts/rulebook.mjs'),'dashboard','--no-open','--port','0',
      ...(supervised?[]:['--no-hot-reload'])],{cwd:repo,env:{HOME:home,PATH:process.env['PATH'],
        RULEBOOK_HOME:join(home,'config'),HARNESS_SPI_HOME:join(home,'spi'),NODE_V8_COVERAGE:process.env['NODE_V8_COVERAGE']}});
    const exited=new Promise<number|null>(resolve=>child.once('exit',resolve));
    try {
      const url=await new Promise<string>((resolve,reject)=>{
        let text='';
        const timer=setTimeout(()=>reject(new Error('No dashboard URL')),20000);
        child.on('error',reject);
        child.once('exit',()=>{clearTimeout(timer);reject(new Error('Dashboard stopped before serving'));});
        child.stdout.setEncoding('utf8').on('data',(chunk:string)=>{
          text+=chunk;
          const match=text.match(/http:\/\/127\.0\.0\.1:\d+/);
          if(match){clearTimeout(timer);resolve(match[0]);}
        });
      });
      const reply=await fetch(url+'/api/dashboard',{signal:AbortSignal.timeout(10000)});
      assert.equal(reply.status,200);
      assert.match(await reply.text(),/"workspaces"/);
    } finally {
      child.kill('SIGTERM');
      assert.equal(await exited,0);
    }
  }
});

test('CLI implicit selectors and global previews leave project state intact',t=>{
  const {repo,home,run,reject}=sandbox(t);
  run(['docs','search','codex'],/results/);
  reject(['policy','check'],/Usage/);
  run(['bootstrap','--global','--dry-run'],/dryRun/);
  run(['bootstrap','--repo',repo,'--dry-run'],/dryRun/);
  run(['adopt','--global'],/dryRun/);
  run(['init','--global','--harnesses','codex'],/"ok": true/);
  run(['init','--harnesses','codex'],/"ok": true/);
  run(['simulate','--harness','codex'],/codex/);
  run(['explain'],/core.md/);
  run(['absorb','--file','AGENTS.md'],/absorbedCount/);
  const policy=join(home,'demo.rules');
  writeFileSync(policy,"prefix_rule(pattern=['format'],decision='prompt')");
  run(['policy','import','--file',policy,'--global'],/"sync"/);
  const json=join(home,'demo.json');
  writeFileSync(json,JSON.stringify({id:'demo',rules:[{kind:'command',pattern:['verify'],decision:'prompt'}]}));
  run(['policy','upsert','--file',json,'--global'],/"sync"/);
  run(['policy','check','--global','verify'],/prompt/);
  run(['policy','remove','--id','demo','--global'],/"sync"/);
  run(['policy','import',policy,'--no-sync'],/"created"/);
  run(['policy','upsert',json,'--no-sync'],/"updated"/);
  run(['policy','remove','demo','--no-sync'],/"removed"/);
  run(['check'],/"inSync": true/);
});
