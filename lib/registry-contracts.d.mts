export interface WorkspaceOptions { env?:NodeJS.ProcessEnv }
export interface LoadOptions { pruneMissing?:boolean }
export interface ScanOptions extends WorkspaceOptions { maxDepth?:number }
export interface ScanResult { projects:string[]; hubs:string[] }
export interface HubSummary {
  name:string;
  defaultBranch:string;
  extends:string[];
  requiredPacks:string[];
}
export interface HubTargetInput {
  dir?:string|null;
  remote?:string|null;
  source?:string;
  subscribers?:string[];
}
export interface HubRecordOptions extends WorkspaceOptions {
  name?:string;
  hubDir?:string|null;
  remote?:string|null;
  subscriber?:string|null;
}
export interface TargetOptions extends ScanOptions {
  cwd?:string;
  scope?:'project'|'global'|'both'|'auto';
  repoPath?:string|null;
  repos?:string[];
  directories?:string[];
  hubNames?:string[];
}
