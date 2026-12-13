import type {PullResult,Scope} from './hub-pull-contracts.mjs';
import type {Subscription} from './config-contracts.mjs';
import type {WriteObserver} from './journal-contracts.mjs';

export interface OrderOptions {
  replace?:boolean;
  before?:string|null;
  after?:string|null;
  position?:number|null;
}
export interface ChangeOptions {
  repoRoot?:string|null;
  scope?:Scope;
  pull?:boolean;
  force?:boolean;
  env?:NodeJS.ProcessEnv;
  onWrite?:WriteObserver;
}
export interface RemoveOptions extends ChangeOptions {hubName?:string|null}
export interface SubscribeOptions extends OrderOptions,RemoveOptions {
  hubPath?:string|null;
  hubRemote?:string|null;
  transport?:string|null;
  ref?:string|null;
  packs?:readonly string[];
  include?:readonly string[];
  exclude?:readonly string[];
  fetch?:boolean;
}
export interface ReorderOptions extends ChangeOptions {order?:readonly string[]}
interface ErrorResult {ok:false;scope?:Scope;error:string}
interface Applied {
  ok:boolean;
  scope:Scope;
  hubs:Subscription[];
  pull:PullResult|null;
}
export type SubscriptionResult=ErrorResult|(Applied & {
  subscription:Subscription;hubDir:string;autoOptimized?:string[];
});
export type RemovalResult=ErrorResult|(Applied & {removed:string});
export type ReorderResult=ErrorResult|Applied;
export type LocalEdit={name:string;dir:string|null};
export interface SubscriptionStore<T> {
  ok:true;
  current:T[];
  save(hubs:T[],edit?:LocalEdit):void;
}
export type OpenStore=ErrorResult|SubscriptionStore<Subscription>;
export type Operation='subscribe'|'unsubscribe'|'reorder';
