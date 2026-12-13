import type {Settings} from './config-contracts.mjs';

export type Decision = 'allow'|'deny'|'prompt';
export type FileDecision = Decision|'forbidden';
export type Command = string|string[];
export type Pattern = Command[];
interface Decidable {decision?:string; justification?:string}
export interface CommandRule extends Decidable {
  kind:'command';
  pattern:Pattern;
  match?:Command[];
  not_match?:Command[];
}
export interface NetworkRule extends Decidable {kind:'network'; host:string; protocol?:string}
export interface FileRule extends Decidable {kind:'file_write'; paths:string[]}
export interface ExecutableRule {kind:'host_executable'; name:string; paths:string[]}
export type Rule = CommandRule|NetworkRule|FileRule|ExecutableRule;
export interface Policy {
  version?:number;
  id:string;
  description?:string;
  locked?:boolean;
  harnesses?:string[];
  rules:Rule[];
  sourcePath?:string;
}
export interface LoadedPolicy extends Required<Policy> {
  absPath:string;
  fromHub:boolean;
  originHub:string|null;
}
export interface Validation {ok:boolean; errors:string[]; warnings:string[]}
export interface LoadResult extends Validation {policies:LoadedPolicy[]}
export interface Effective extends Omit<LoadResult,'ok'> {globalPolicies:LoadedPolicy[]; projectPolicies:LoadedPolicy[]}
export interface Location {repoRoot?:string|null; env?:NodeJS.ProcessEnv; scope?:'global'|'project'}
export interface Upsert extends Location {id:string; description?:string; locked?:boolean; harnesses?:string[]|null; rules?:Rule[]}
export type Saved = (Validation & {ok:false}) | {ok:true;action:'updated'|'created';id:string;file:string;policy:Policy;autoOptimized?:string[]};
export type Removed = {ok:true;id:string;removed:string}|{ok:false;error:string};
export interface Token {type:'punct'|'string'|'ident'|'invalid';value:string}
export type Literal = string|boolean|null|Literal[];
export interface Parsed {ok:boolean; rules:Rule[]; errors:string[]}
interface Match<D extends FileDecision> {policyId:string;sourcePath:string|null;decision:D;justification:string}
export interface FileMatch extends Match<FileDecision> {path:string}
export interface CommandMatch extends Match<Decision> {pattern:Pattern;subcommand:string}
export interface NetworkMatch extends Match<Decision> {host:string;protocol:string}
interface Evaluation<T extends Match<FileDecision>> {matched:boolean;decision:T['decision']|'default';matches:T[]}
export interface CommandResult extends Evaluation<CommandMatch> {subcommands:string[][]}
export interface NetworkResult extends Evaluation<NetworkMatch> {host:string;protocol:string}
export interface FileResult extends Evaluation<FileMatch> {matched:true;decision:FileDecision;path:string}
export type Permissions = Required<Settings>;
export type Managed = Record<string,Settings>;
export type MergeResult = {ok:false;error:string} | ({ok:true;managedEntries:Permissions}&(
  {skipWrite:true;content:string|null}|{skipWrite:false;content:string}
));
export interface PlanInput {
  scope?:'project'|'global';
  root?:string|null;
  harnessHomes?:{codex:string;claude:string}|null;
  enabled?:readonly string[];
  policies?:LoadedPolicy[];
  prevManagedSettings?:Managed;
}
export interface Projection {content:string;sourcePath:string;harness:'codex'|'claude';mode:'policy';isRootManaged:boolean}
export interface Plan {projections:Map<string,Projection>;nextManagedSettings:Managed;errors:string[]}
export interface ClaudeSettings {permissions?:Settings}
export type RawFields = Partial<Record<keyof Policy|'match'|'not_match'|'pattern'|'kind'|'host'|'protocol'|'decision'|'name'|'paths'|'justification',unknown>>;
