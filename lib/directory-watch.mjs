import fs from 'node:fs';
import path from 'node:path';

/** @typedef {(relative:string)=>boolean} PathFilter */
/** @typedef {(relative:string)=>void} PathListener */
/** @typedef {()=>void} CloseWatcher */

/**
 * Both reload and dashboard watchers use the same native subscription and bounded
 * fallback. The caller owns file selection and the policy for pruning directories.
 * @param {string} root
 * @param {boolean} recursive
 * @param {PathFilter} ignored
 * @param {PathListener} notify
 * @param {PathFilter|null} [filter]
 * @returns {CloseWatcher}
 */
export function watchDirectory(root,recursive,ignored,notify,filter=null){
  /** @type {fs.FSWatcher[]} */
  const handles=[];
  /** @param {string} directory @param {boolean} recurse @param {string} prefix @returns {boolean} */
  function bind(directory,recurse,prefix){
    try {
      const handle=fs.watch(directory,{recursive:recurse,persistent:false},(_event,name)=>{
        const file=String(name??'');
        const relative=prefix && file ? prefix+'/'+file : prefix || file;
        if(ignored(relative) || (relative && filter && !filter(relative))) return;
        notify(relative || path.basename(directory));
      });
      handle.on('error',()=>{});
      handle.unref();
      handles.push(handle);
      return true;
    } catch(error){
      // Only lack of platform support warrants a second attempt.
      return !(recurse && error instanceof Error && 'code' in error &&
        error.code==='ERR_FEATURE_UNAVAILABLE_ON_PLATFORM');
    }
  }

  /** @param {string} dir @param {string} prefix @param {number} depth @returns {void} */
  function walk(dir,prefix,depth){
    bind(dir,false,prefix);
    if(depth===4) return;
    let entries;
    try {entries=fs.readdirSync(dir,{withFileTypes:true});}
    catch {return;}
    for(const entry of entries){
      if(!entry.isDirectory() || ignored(entry.name)) continue;
      walk(path.join(dir,entry.name),prefix?prefix+'/'+entry.name:entry.name,depth+1);
    }
  }
  if(!bind(root,recursive,'')) walk(root,'',0);
  return ()=>{
    for(const handle of handles){
      try {handle.close();}
      catch { /* Continue closing the remaining subscriptions. */ }
    }
    handles.length=0;
  };
}
