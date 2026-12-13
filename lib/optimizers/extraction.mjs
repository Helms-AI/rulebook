import fs from 'node:fs';
import path from 'node:path';
import {prepareRuleDraft} from '../compiler.mjs';
import {normalizeRuleRelPath,resolveInside} from '../config.mjs';
import {parseFrontmatter} from '../frontmatter.mjs';
import {journalLocation,recoverFiles,commitDurably} from '../journal.mjs';
import {extractMarkdownSections} from './types.mjs';
/** @import {SharedSection,ExtractionOptions,Extraction,SourceUpdate} from './contracts.mjs' */

// Only an exact source block may be removed. Analysis also matches normalized content.
/** @param {SharedSection} section @param {ExtractionOptions} options @returns {Extraction} */
export function extractSharedSection(section,{root,env,onWrite}){
  const location=journalLocation(root,env);
  recoverFiles(location);
  const name=normalizeRuleRelPath(section.sharedRuleName);
  const target=resolveInside(root,name);
  if(fs.existsSync(target)) throw new Error('Shared rule already exists: '+name);
  const draft=prepareRuleDraft({
    name,mode:section.mode,description:section.heading,priority:section.priority,
    harnesses:section.harnesses ?? [],body:section.sharedBlock,
  },null,target);
  if(!draft.ok) throw new Error(draft.errors.join('; '));

  /** @type {Map<string,string|null>} */
  const desired=new Map([[target,draft.content]]);
  /** @type {Map<string,string|null>} */
  const originals=new Map([[target,null]]);
  /** @type {SourceUpdate[]} */
  const updatedSources=[];
  for(const {relPath,absPath} of section.sourceFiles){
    const file=resolveInside(root,normalizeRuleRelPath(relPath));
    if(file!==path.resolve(absPath) || originals.has(file)) throw new Error('Unexpected extraction source: '+relPath);
    const raw=fs.readFileSync(file,'utf8');
    const parsed=parseFrontmatter(raw);
    const match=extractMarkdownSections(parsed.body).find(part=>part.bodyHash===section.sectionBodyHash);
    if(parsed.errors.length || !match) throw new Error('Shared section changed in '+relPath);
    const block=match.rawBlock;
    const compact=block.replace('\n\n','\n');
    const padded='\n'+parsed.body+'\n';
    const exact=[block,compact].find(text=>padded.includes('\n'+text+'\n'));
    if(!exact){
      throw new Error('Shared section changed in '+relPath);
    }
    const body=padded.replace('\n'+exact+'\n','\n').trim();
    const metadata=parsed.hasFrontmatter?'---\n'+parsed.rawFrontmatter+'\n---\n\n':'';
    const content=(parsed.hadBom?'\uFEFF':'')+metadata+body+'\n';
    originals.set(file,raw);
    desired.set(file,body ? (raw.includes('\r\n')?content.replaceAll('\n','\r\n'):content) : null);
    updatedSources.push({relPath,action:body?'stripped_section':'removed_empty'});
  }
  commitDurably(location,desired,originals,onWrite);
  return {createdSharedRule:name,updatedSources};
}
