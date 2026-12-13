import fs from 'node:fs';
import path from 'node:path';
import {loadConfig,loadGlobalConfig,loadProjectLocalConfig,normalizeConfig,normalizeGlobalConfig,
  rulesDir,globalRulesDir,configPath,globalConfigPath,localConfigPath,rulesIgnoreContent,CONFIG_VERSION} from './config.mjs';
import {journalLocation,recoverFiles,commitDurably} from './journal.mjs';
/** @import {OpenStore,Operation,ChangeOptions} from './hub-subscription-contracts.mjs' */

/** @param {string} file @returns {string|null} */
function original(file) {
  return fs.existsSync(file) ? fs.readFileSync(file,'utf8') : null;
}

/** @param {Operation} operation @param {ChangeOptions} options @returns {OpenStore} */
export function openSubscriptionStore(operation,{repoRoot,scope,env=process.env,onWrite}){
  const global=scope==='global';
  const subscribe=operation==='subscribe';
  const reorder=operation==='reorder';
  if(!global && !repoRoot) return {ok:false,error:'repoRoot is required for project scope'};
  const project=repoRoot ?? process.cwd();
  const location=journalLocation(global ? globalRulesDir(env) : rulesDir(project),env);
  recoverFiles(location);
  const config=global ? globalConfigPath(env) : configPath(project);
  const before=original(config);
  const loaded=global ? loadGlobalConfig(env) : loadConfig(project);
  if(!global && !loaded.exists){
    const error=reorder ? 'Project is not initialized.' : 'Project is not initialized (.rules/config.json missing).';
    return {ok:false,error:subscribe ? error+' Run rulebook init first.' : error};
  }
  if(loaded.needsMigration){
    if(reorder) return {ok:false,error:'Config requires v3 migration first.'};
    const label=global ? 'Global' : 'Project';
    const fix=subscribe ? 'uses legacy v1/v2 format. Run "rulebook config migrate'+(global?' --global':'')+' --apply" first.'
      : 'requires v3 migration first.';
    return {ok:false,scope:global?'global':'project',error:label+' config '+fix};
  }
  const cfg=loaded.config;
  if('global' in cfg) {
    return {ok:true,current:cfg.global.hubs,save(hubs){
      const next=normalizeGlobalConfig({...cfg,version:CONFIG_VERSION,global:{...cfg.global,hubs}});
      commitDurably(location,new Map([[config,JSON.stringify(next,null,2)+'\n']]),new Map([[config,before]]),onWrite);
    }};
  }
  return {ok:true,current:cfg.hubs,save(hubs,edit){
    const originals=new Map([[config,before]]);
    const next=normalizeConfig({...cfg,hubs,version:CONFIG_VERSION});
    const desired=new Map([[config,JSON.stringify(next,null,2)+'\n']]);
    if(edit){
      const file=localConfigPath(project);
      originals.set(file,original(file));
      const {data}=loadProjectLocalConfig(project);
      if(edit.dir || Object.hasOwn(data.hubLocalPaths,edit.name)){
        const ignore=path.join(rulesDir(project),'.gitignore');
        const prior=original(ignore);
        originals.set(ignore,prior);
        desired.set(ignore,rulesIgnoreContent(prior));
        const paths={...data.hubLocalPaths,[edit.name]:edit.dir};
        if(edit.dir===null) delete paths[edit.name];
        delete data.hubLocalPath;
        desired.set(file,JSON.stringify({...data,hubLocalPaths:paths},null,2)+'\n');
      }
    }
    commitDurably(location,desired,originals,onWrite);
  }};
}
