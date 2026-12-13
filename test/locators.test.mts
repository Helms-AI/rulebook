import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHubLocator, isStreamableRemote, sanitizeTransportHubName } from '../lib/transports/types.mjs';

test('normalize provider shorthand and preserve revisions and nested hub roots',()=>{
  const cases = [
    ['gh:org/project.git@main#team','github:org/project#team','main','team'],
    ['github:org/project/nested#team','github:org/project#nested/team',null,'nested/team'],
    ['github:org/project','github:org/project',null,''],
    ['gist:user/123456789@revision','gist:123456789','revision',''],
    ['gl:org/team/repo.git@release#docs','gitlab:org/team/repo#docs','release','docs'],
    ['gitlab:org/team','gitlab:org/team',null,''],
    ['gdrive://folders/example','gdrive:folder/example',null,''],
    ['gdrive:folder/foo','gdrive:folder/foo',null,''],
    ['gdrive:file/id','gdrive:file/id',null,''],
    ['gdrive:example','gdrive:example',null,''],
    ['ssh://user@example.org:2222/a.git@dev#src','ssh://user@example.org:2222/a.git','dev','src'],
    ['ssh://example.org/a?ref=tag','ssh://example.org/a','tag',''],
    ['ssh://example.org:service/b','ssh://example.org:service/b',null,''],
    ['git@github.com:org/repo.git#src','github:org/repo#src',null,'src'],
    ['git@github.com:org/repo.git','github:org/repo',null,''],
    ['git@example.org:path@v2','ssh://git@example.org/path','v2',''],
    ['ssh:example.org:/path','ssh://example.org/path',null,''],
    ['example.org:path.git','ssh://example.org/path.git',null,''],
    ['https://gist.github.com/owner/example.git#nested','gist:example',null,'nested'],
    ['https://github.com/org/repo/tree/main/path#dir','github:org/repo#path/dir','main','path/dir'],
    ['https://www.github.com/org/repo.git','github:org/repo',null,''],
    ['https://gitlab.com/org/project/-/tree/release/part#sub','gitlab:org/project#part/sub','release','part/sub'],
    ['https://www.gitlab.com/org/project.git','gitlab:org/project',null,''],
    ['https://drive.google.com/drive/folders/example','gdrive:folder/example',null,''],
    ['https://drive.google.com/file/d/example/view','gdrive:file/example',null,''],
    ['https://docs.google.com/open?id=example','gdrive:example',null,''],
    ['https://example.org/team/rulebook-hub.json#sub','https://example.org/team/rulebook-hub.json',null,'sub'],
    ['s3://bucket/folder/hub.zip?versionId=v2#team','s3://bucket/folder/hub.zip#team','v2','team'],
    ['r2://bucket','r2://bucket/',null,''],
  ] as const;
  for(const [raw,canonical,ref,subpath] of cases){
    const parsed=parseHubLocator(raw,{env:{}});
    assert.ok(parsed,raw);
    assert.deepEqual([parsed.canonical,parsed.ref,parsed.subpath],[canonical,ref,subpath],raw);
    assert.ok(isStreamableRemote(raw,{env:{}}),raw);
  }
});

test('local and incomplete locators, explicit ref precedence, and provider overrides',()=>{
  for(const raw of [null,42,'','  ','./local','C:\\folder','https://','gh:single','gl:single','gist:/','gdrive:file/','gdrive:folder/','gdrive:file//x','gdrive:folder//x']){
    assert.equal(parseHubLocator(raw,{env:{}}),null,String(raw));
  }
  for(const raw of [undefined,null,'','file:///tmp/project','./local']) assert.equal(isStreamableRemote(raw,{env:{}}),false);
  for(const transportHint of ['git','local']) assert.equal(isStreamableRemote('gh:org/project',{transportHint}),false);
  assert.equal(parseHubLocator('gh:org/project',{transportHint:'git'})?.transport,'git');
  assert.equal(parseHubLocator('git@github.com:org/repo.git',{transportHint:'ssh'})?.transport,'ssh');
  assert.equal(parseHubLocator('https://github.com/a/b',{env:{RULEBOOK_HUB_TRANSPORT:'https'}})?.transport,'https');
  assert.equal(parseHubLocator('https://gitlab.com/a/b',{transportHint:'https'})?.transport,'https');
  assert.equal(parseHubLocator('gl:org/repo',{env:{RULEBOOK_GITLAB_HOST:'example.org'}})?.host,'example.org');
  for(const raw of ['gh:a/b@main','https://github.com/a/b/tree/main','https://gitlab.com/a/b/-/tree/main','s3://bucket/key','gdrive:example','https://example.org/','https://gist.github.com/test','https://drive.google.com/open?id=foo','ssh://example.org/path']){
    assert.equal(parseHubLocator(raw,{ref:'explicit',env:{}})?.ref,'explicit',raw);
  }
  assert.equal(parseHubLocator('https://example.org/rulebook-hub.json')?.hubNameHint,'example.org');
  assert.equal(parseHubLocator('https://drive.google.com/')?.transport,'https');
  assert.equal(parseHubLocator('gh:a/b@')?.ref,null);
  assert.equal(parseHubLocator('s3://bucket/key?region=west')?.region,'west');
  assert.equal(parseHubLocator('r2://bucket/key?endpoint=https%3A%2F%2Fexample.org')?.endpoint,'https://example.org');
  assert.match(parseHubLocator('r2://bucket/',{env:{R2_ACCOUNT_ID:'example'}})?.endpoint ?? '', /cloudflarestorage/);
  assert.equal(sanitizeTransportHubName(' Example Hub.tar.gz '),'example-hub');
  assert.equal(sanitizeTransportHubName(undefined,'fallback'),'fallback');
});
