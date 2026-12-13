export interface SnapshotContent {
  revision?: string;
  metrics?: object;
  optimization?: object;
  hubs?: object;
  rules?: object;
  policies?: object;
  workspaces?: object;
  graph?: object;
}
export interface WatchRoots {
  defaultCwd?: string;
  scanDirs?: string[];
  env?: NodeJS.ProcessEnv;
}
export interface WatchOptions<T extends SnapshotContent> extends WatchRoots {
  buildSnapshot: () => T;
  debounceMs?: number;
}
export interface Change<T extends SnapshotContent> {
  revision: string;
  changedFile: string;
  changedScope: string;
  snapshot: T & {revision:string};
}
export type Listener<T extends SnapshotContent> = (payload:Change<T>) => void;
export interface WaitOptions {
  sinceRevision?: string|null;
  timeoutMs?: number;
}
export type WatchReply<T extends SnapshotContent> =
  | ({ok:true; changed:true} & Change<T>)
  | {ok:true; changed:false; revision:string; changedFile:null; changedScope:null; snapshot:null};
export interface WatchBus<T extends SnapshotContent> {
  subscribe(listener:Listener<T>): () => void;
  waitForChange(options?:WaitOptions): Promise<WatchReply<T>>;
  notifyManualMutation(label?:string): void;
  getWatchedDirCount(): number;
  close(): void;
}
