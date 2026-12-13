import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

/** @param {string} dir @returns {string[]} */
function directories(dir) {
  try {
    return fs.readdirSync(dir,{withFileTypes:true})
      .filter(entry=>entry.isDirectory() && !entry.name.startsWith('.'))
      .map(entry=>path.join(dir,entry.name));
  } catch {
    return [];
  }
}

/** Only inspect GitHub/repo and GitHub/owner/repo in the default home.
 * @param {NodeJS.ProcessEnv} env @returns {string[]}
 */
export function homeWorkspaces(env){
  if(env['RULEBOOK_HOME']) return [];
  const home=env['HOME'] || env['USERPROFILE'] || os.homedir();
  const candidates=directories(path.resolve(home,'GitHub'));
  return candidates.flatMap(dir=>[dir,...directories(dir)])
    .filter(dir=>fs.existsSync(path.join(dir,'.rules','config.json')));
}
