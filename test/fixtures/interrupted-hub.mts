import {join} from 'node:path';
import {commitHubChanges,planHubChanges} from '../../lib/hub-materialization.mjs';
import {journalLocation} from '../../lib/journal.mjs';
import type {MaterializedFile} from '../../lib/hub-materialization-contracts.mjs';
const [root,lockFile,killAfter]=process.argv.slice(2);
if(!root || !lockFile || !killAfter) throw new Error('missing fixture arguments');
const desired:MaterializedFile={originHub:'team',hubRel:'one.md',kind:'rule',content:'new',sha:'different',viaHubs:new Set(),locked:false};
const diff=planHubChanges({targetRulesRoot:root,force:false,prevFilesMap:{'old.md':{}},
  desiredFiles:new Map([['one.md',desired],[join('policies','new.json'),{...desired,kind:'policy',content:'{}'}]])});
let count=0;
commitHubChanges({location:journalLocation(root),diff,lockFile,before:'original',after:'next',onWrite(){
  if(++count===Number(killAfter)) process.kill(process.pid,'SIGKILL');
}});
