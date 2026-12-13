import type {DashboardSnapshot,DashboardTabId} from './dashboard-views.mjs';
import type {WatchRoots,WatchReply} from './watch-contracts.mjs';
import type {Applied} from './optimizers/contracts.mjs';

export interface SnapshotOptions extends WatchRoots {
  initialTab?:DashboardTabId;
  focusHub?:string|null;
  initialSearch?:string;
}
export interface WatchOptions extends WatchRoots {
  sinceRevision?:string|null;
  sinceUiRevision?:string|null;
  sinceCssRevision?:string|null;
  sinceJsRevision?:string|null;
  timeoutMs?:number;
  debounceMs?:number;
}
export interface ServerOptions extends SnapshotOptions {
  port?:number;
  host?:string;
  openBrowser?:boolean;
  launchBrowser?:(url:string)=>void;
  debounceMs?:number;
}
export interface Server {ok:true;url:string;port:number;close():Promise<void>}
interface Revisions {uiRevision:string;cssRevision:string;jsRevision:string}
export type Snapshot=DashboardSnapshot & Revisions & {revision:string};
export type Reply=Revisions & {uiChanged:boolean;cssChanged:boolean;jsChanged:boolean;uiCss?:string} & (
  WatchReply<Snapshot> |
  {ok:true;changed:true;revision:string;changedFile:string;changedScope:'studio';snapshot:Snapshot|null}
);
export interface ActionResult {ok:boolean;message:string;result?:Applied}
