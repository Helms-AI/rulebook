import type {ResolvedRule} from './compiler-contracts.mjs';
import type {SpiResponse} from './spi-contracts.mjs';

export type Layer='project'|'global';
export type Scope=Layer|'merged';
export type Severity='error'|'warn'|'info';
export interface Summary {id:string;scope:Layer|'hub';title:string;severity:Severity;source:string|null;tags:string[]}
export interface Entry {rule:ResolvedRule;summary:Summary;layerScope:Layer}
export interface Selection {repoRoot:string|null;harness?:string|null;scope?:Scope;env?:NodeJS.ProcessEnv}
export interface Status {initialized:boolean;configPath:string|null;hubSource:string|null;inSync:boolean;ruleCount:number;updatedAt:string|null}
export interface Effective {scope:Scope;harness:string|null;rules:Summary[];renderedMarkdown:string|null;hash:string}
export interface Synced {synced:boolean;updatedFiles:string[];warnings:string[]}
export interface Subscribed {subscribed:true;source:string;addedRules:string[]}
export interface Explained {ruleId:string;found:boolean;source:string|null;precedence:string[];reason:string}
export interface ContextItem {id:'rulebook-effective-rules';priority:85;tokens:number;markdown:string}
export interface Collected {items:ContextItem[]}
export type Payload=Status|Effective|Synced|Subscribed|Explained|Collected;
export type Response=SpiResponse<Payload>;
export interface Inventory {
  entries:Entry[];
  global:import('./compiler-contracts.mjs').GlobalPlan|null;
  project:import('./compiler-contracts.mjs').Plan|null;
}
