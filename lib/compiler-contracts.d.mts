import type {CanonicalRule, ProjectConfig,HubLock,RuleChange} from './config-contracts.mjs';
import type {CanonicalMetadata} from './frontmatter-contracts.mjs';
import type {Lifecycle} from './governance-contracts.mjs';
import type {Projection} from './adapter-contracts.mjs';
import type {LoadedPolicy,Managed,Projection as PolicyProjection} from './policy-contracts.mjs';

export interface Budget {
  origin:string;
  isHub:boolean;
  ruleCount:number;
  alwaysRuleCount:number;
  modularRuleCount:number;
  alwaysBytes:number;
  alwaysLines:number;
  alwaysEstimatedTokens:number;
  totalBytes:number;
  totalLines:number;
}
export type Budgets = Record<string,Budget>;
export interface ResolutionOptions {hubOrder?:readonly string[];lock?:HubLock|null;supported?:readonly string[]}
export interface ValidatedRule extends CanonicalRule {frontmatter:CanonicalRule['frontmatter'] & CanonicalMetadata}
export interface ResolvedRule extends ValidatedRule {
  layerRank:number;
  originHub:string|null;
  viaHubs:string[];
  overriddenRules:Override[];
}
export interface Override {
  overridden:string;
  overriddenRelPath:string;
  overriddenHub:string|null;
  by:string;
  byRelPath:string;
  byHub:string|null;
  reason:string;
}
export interface Violation {code:string;file:string;target:string;hub:string|null;message:string}
export interface Diagnostics {errors:string[];warnings:string[]}
export interface Resolution extends Diagnostics {
  validRules:ResolvedRule[];
  resolvedHubOrder:string[];
  overrides:Override[];
  lockedViolations:Violation[];
  budgetByOrigin:Budgets;
}
export type Output = Projection|PolicyProjection;
export interface Plan extends Resolution {
  configExists:boolean;
  needsMigration:boolean;
  config:ProjectConfig;
  lock:HubLock|null;
  rules:CanonicalRule[];
  policies:LoadedPolicy[];
  managedSettingsEntries:Managed;
  projections:Map<string,Output>;
  ruleProjections:Map<string,string[]>;
}
export interface SyncOptions {check?:boolean;force?:boolean;change?:(RuleChange & {before:string|null})|null}
export interface Sync extends Diagnostics {
  ok:boolean;
  inSync:boolean;
  check:boolean;
  overrides:Override[];
  created:string[];
  updated:string[];
  unchanged:string[];
  pruned:string[];
  conflicts:string[];
}
export interface IndexOptions {indexLocationLabel?:string}
export type IndexConfig = Pick<ProjectConfig,'codexIndex'|'harnesses'>;
export interface InitOptions extends Partial<Pick<ProjectConfig,'harnesses'|'agentsMdMode'|'claudeOnDemand'|'claudeManual'|'codexIndex'>> {
  dryRun?:boolean;
  embedSync?:boolean;
  libDir?:string|null;
  force?:boolean;
}
export type Init = {ok:boolean;scope:'project';repoRoot:string;config:ProjectConfig} & (
  {dryRun:true;wouldCreate:string[];existingRuleCount:number} |
  {dryRun:false;createdStarter:boolean;embeddedSync:boolean;sync:Sync}
);
export interface EditOptions {sync?:boolean;force?:boolean}
export interface Upsert extends EditOptions {
  name:string;
  mode:string;
  description?:string;
  paths?:string[];
  harnesses?:string[];
  priority?:number|null;
  id?:string;
  overrides?:string;
  locked?:boolean;
  lifecycle?:Lifecycle;
  body:string;
}
export type Saved = Diagnostics & {sourcePath:string} & (
  {ok:false;action?:never}|{ok:boolean;action:'created'|'updated';relPath:string;absPath:string;sync:Sync|null}
);
export type Removed = {ok:false;errors:string[]}|(Diagnostics & {ok:boolean;removed:string;sync:Sync|null});
export interface WritableFields {
  [key:string]:import('./frontmatter-contracts.mjs').Scalar|import('./frontmatter-contracts.mjs').Scalar[]|undefined;
  id?:string;
  description?:string;
  mode?:string;
  paths?:string[];
  harnesses?:string[];
  priority?:number;
  overrides?:string;
  locked?:boolean;
}
export type Draft = Diagnostics & ({ok:false}|{ok:true;content:string});
export interface Environment {env?:NodeJS.ProcessEnv}
export interface GlobalPlan extends Omit<Plan,'config'> {
  globalHome:string;
  rulesRoot:string;
  harnessHomes:import('./adapter-contracts.mjs').HarnessHomes;
  enabledHarnesses:readonly string[];
  installed:boolean;
  config:import('./config-contracts.mjs').GlobalConfig;
}
export interface GlobalSync extends Sync {scope:'global';globalHome?:string}
export interface GlobalInitOptions extends Environment {
  harnesses?:'auto'|string[];
  rootFileMode?:string;
  claudeOnDemand?:string;
  claudeManual?:string;
  codexIndex?:boolean;
  force?:boolean;
  dryRun?:boolean;
}
export type GlobalInit = {
  ok:boolean;scope:'global';config:GlobalPlan['config'];globalHome:string;rulesRoot:string;configPath:string;
} & ({dryRun:true;wouldCreate:string[]}|{dryRun:false;createdStarter:boolean;sync:GlobalSync});
export interface Finding {severity:'error'|'warning'|'info';code:string;provider:string;file:string;message:string;docUri:string}
export interface Summary {errors:number;warnings:number;info:number}
interface FileSize {path:string;bytes:number}
export interface GlobalAudit {
  ok:boolean;
  scope:'global';
  globalHome:string;
  initialized:boolean;
  ruleCount:number;
  inSync:boolean;
  summary:Summary;
  resolvedHubOrder:string[];
  budgetByOrigin:Budgets;
  budgets:{
    claudeGlobalMd:FileSize & {lines:number};
    codexGlobalMd:FileSize & {warningThresholdBytes:number};
    antigravityGlobalMd:FileSize & {estimatedTokens:number;capBytes:number;aggregateCapTokens:number};
  };
  findings:Finding[];
}
