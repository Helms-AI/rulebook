import type { SnapshotRule } from './transports/snapshot-contracts.mjs';
export type CanonicalRule = SnapshotRule;
export interface RuleChange { relPath:string; content:string|null }
export interface Budget {
  agentsMdMaxBytes:number;
  codexCombinedMaxBytes:number;
  claudeRecommendedLines:number;
  antigravityRuleMaxBytes:number;
  antigravityAlwaysMaxTokens:number;
}
export interface HubLocation {
  name?:string;
  remote?:string;
  path?:string;
  transport?:string;
  ref?:string;
}
export interface Subscription extends HubLocation {
  enabled:boolean;
  packs:string[];
  include:string[];
  exclude:string[];
}
export interface RegisteredHub extends HubLocation {
  defaultBranch?:string;
  registeredAt?:string;
}
export interface CommonOptions {
  claudeOnDemand:string;
  claudeManual:string;
  codexIndex:boolean;
  budgets:Budget;
  hubs:Subscription[];
}
export interface Versioned {
  version:number;
  initialized:boolean;
  initializedAt?:string;
  pluginVersion?:string;
}
export interface ProjectConfig extends Versioned, CommonOptions {
  scope:string;
  harnesses:string[];
  agentsMdMode:string;
  claudeShim:string;
}
export interface GlobalOptions extends CommonOptions {
  installed:boolean;
  initializedAt?:string;
  harnesses:'auto'|string[];
  rootFileMode:string;
}
export interface AutoInit {
  enabled:boolean;
  global:boolean;
  project:boolean;
  autoAbsorb:boolean;
  optimizeHints:boolean;
  excludePaths:string[];
  allowedOrgs:string[];
}
export interface GlobalConfig extends Versioned {
  defaultHarnesses:string[];
  autoInit:AutoInit;
  global:GlobalOptions;
  hubs:Record<string,RegisteredHub>;
  defaultHub:string|null;
}
export type ConfigInput<T extends CommonOptions> = Partial<Omit<T,'hubs'|'budgets'>> & {
  hub?:Partial<Subscription>;
  hubs?:Partial<Subscription>[];
  budgets?:Partial<Budget>;
  claudeShim?:string;
};
export type ProjectSource = ConfigInput<ProjectConfig>;
export type GlobalSource = Partial<Omit<GlobalConfig,'autoInit'|'global'>> & {
  claudeShim?:string;
  global?:ConfigInput<GlobalOptions>;
  autoInit?:Partial<AutoInit>;
};
export interface Loaded<T,S> {
  exists:boolean;
  config:T;
  raw:S|null;
  errors:string[];
  needsMigration:boolean;
}
export type LoadedProject = Loaded<ProjectConfig,ProjectSource>;
export type LoadedGlobal = Loaded<GlobalConfig,GlobalSource> & {path:string};
export interface LocalConfig { hubLocalPaths:Record<string,string>; hubLocalPath?:string }
export interface LoadedLocal { exists:boolean; data:LocalConfig }
export type Homes = Record<'claude'|'codex'|'antigravity'|'windsurf'|'cursor'|'copilot',string>;
export type Settings = Partial<Record<'allow'|'ask'|'deny',string[]>>;
export interface Manifest {
  version:number;
  files:string[];
  claudeShim?:'rules'|'root';
  managedSettingsEntries:Record<string,Settings>;
}
export interface LockedFile {
  source?:string;
  sha256?:string;
  locked?:boolean;
  hub?:string|null;
  viaHubs?:string[];
}
export interface LockedHub {
  direct:boolean;
  via:string[];
  parents:string[];
  remote?:string;
  ref?:string;
  commit:string|null;
  packs:string[];
  requiredPacks:string[];
  include:string[];
  exclude:string[];
}
export interface HubLock {
  version?:number;
  hub?:string;
  files?:Record<string,LockedFile>;
  hubs?:Record<string,Partial<LockedHub>>;
  pulledAt?:string;
  remote?:string;
  ref?:string;
  commit?:string|null;
  resolvedOrder?:string[];
}
export interface MigrationOptions {
  repoRoot?:string|null;
  scope?:'project'|'global';
  dryRun?:boolean;
  env?:NodeJS.ProcessEnv;
}
export type MigrationChange = {file:string} & (
  | {action:'migrate_config_v3';fromVersion:number;toVersion:number;migratedHubCount:number}
  | {action:'migrate_local_paths';hubName:string}
  | {action:'migrate_hub_lock_v2';fromVersion:number;toVersion:number}
);
export type Migration = {dryRun:boolean;repoRoot?:string} & (
  | {ok:false;scope:'global'|'project';error:string}
  | ({ok:true;alreadyCurrent:boolean;changes:MigrationChange[];warnings:string[]} & (
    | {scope:'project';config:ProjectConfig}
    | {scope:'global';config:GlobalConfig}
  ))
);
export type Decoder<T> = (value:unknown) => value is T;
export type FieldChecks<T> = { [K in keyof T]-?: Decoder<Exclude<T[K],undefined>> };
export type LocalSource = Partial<LocalConfig>;
export type ManifestSource = Partial<Manifest>;
