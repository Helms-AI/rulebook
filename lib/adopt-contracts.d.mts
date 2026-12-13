import type {Rule} from './policy-contracts.mjs';
import type {Mode} from './simulation.mts';
import type {SerializedFields} from './frontmatter-contracts.mjs';
import type {ParsedFields} from './frontmatter-contracts.mjs';
import type {Sync,GlobalSync} from './compiler-contracts.mjs';

export type Scope='project'|'global';
export interface Options {scope?:Scope;repoRoot?:string|null;env?:NodeJS.ProcessEnv}
export interface BackupOptions extends Options {reason?:string;files?:readonly string[]}
export interface BackupEntry {originalPath:string;storedRel:string;sha256:string;bytes:number}
export interface Backup {
  version:1;
  backupId:string;
  scope:Scope;
  repoRoot:string|null;
  reason:string;
  createdAt:string;
  files:BackupEntry[];
}
export interface Summary {backupId:string;createdAt:string;reason:string;fileCount:number}
export type Restored = {ok:false;error:string}|{ok:true;backupId:string;scope:Scope;restored:string[]};
export interface Refusal {code:string;file:string;message:string}
export interface Absorbed {action:string;source:string;targetRel?:string;policyId?:string}
export interface Notice {
  timestamp:string;
  action:'adopt'|'absorb';
  scope:Scope;
  backupId:string|null;
  message:string;
  absorbed?:Absorbed[];
  lockedRefusals?:Refusal[];
}
export interface NoticeInput {scope:Scope;repoRoot:string|null;env:NodeJS.ProcessEnv;notice:Notice}
export interface Native {
  managed:false;
  empty:false;
  absPath:string;
  relDisplay:string;
  harness:string;
  kind:string;
  mode:Mode;
  paths:readonly string[];
  description:string;
  body:string;
  bodyHash:string;
}
export type Parsed = {managed:true}|{managed?:false;empty:true}|Native;
export interface Discovered extends Native {superseded:boolean}
export interface PolicySource {absPath:string;relDisplay:string;id:string;rules:Rule[];errors:string[]}
export interface Skip {path:string;reason:string}
export interface Discovery {
  instructions:Discovered[];
  rules:Discovered[];
  policies:PolicySource[];
  skipped:Skip[];
  preserved:Skip[];
}
export interface AdoptOptions extends Options {harnesses?:string[]|'auto'|null;embedSync?:boolean;dryRun?:boolean}
export interface Group {item:Discovered;harnesses:Set<string>;sources:string[]}
export interface RuleFields extends SerializedFields {description:string;priority?:number;mode:Mode;paths?:readonly string[];harnesses?:string[]}
export interface RuleTarget {sources:string[];targetRel:string}
export interface RuleDraft extends RuleTarget {frontmatter:RuleFields;body:string}
export interface Preview extends RuleTarget {mode:Mode;harnesses:string[]|'all'}
export interface PolicyTarget {source:string;id:string;ruleCount:number}
export interface AdoptedPolicy extends PolicyTarget {file:string}
interface Result {ok:boolean;scope:Scope;repoRoot:string|null}
export type Adoption = Result & Pick<Discovery,'preserved'|'skipped'> & {alreadyAdopted:boolean} & (
  {dryRun:true;plannedRules:Preview[];plannedPolicies:PolicyTarget[];wouldBackupFiles:string[]} |
  {dryRun:false;backupId:string|null;adoptedRules:RuleTarget[];adoptedPolicies:AdoptedPolicy[];
   removedSuperseded:string[];notification:string|null;sync:Sync|GlobalSync}
);
export interface FileEvent {subject?:string;data?:{scope?:Scope;workspace?:string;file?:string}}
export interface AbsorbOptions extends Options {
  targetFiles?:string[]|null;fromEvent?:boolean;spiEvent?:FileEvent|null;dryRun?:boolean;
}
export interface Write {destAbs:string;targetRel:string;sourceFile:string;action:string;frontmatter:ParsedFields;body:string}
export interface PolicyWrite {id:string;sourceFile:string;rules:Rule[];removeUnmanaged:boolean}
export interface AbsorbReport extends Result {
  dryRun:boolean;
  absorbedCount:number;
  absorbed:Absorbed[];
  lockedRefusals:Refusal[];
  backupId:string|null;
  conflicts?:string[];
  notification:string|null;
  sync?:Sync|GlobalSync;
}
export type Absorption = {ok:false;error:string}|AbsorbReport;
export interface Stripped {frontmatter:ParsedFields;body:string}
