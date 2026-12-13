import type {HubManifest,HubPack,SnapshotPolicy,SnapshotRule} from './transports/snapshot-contracts.mjs';
import type {HubLocator,HubTransportId,VirtualHubSnapshot} from './transports/types.mjs';
import type {LocalManifest} from './hub-manifest-contracts.mjs';

export type CommitResult =
  | {committed:false; reason:string}
  | {committed:false; warning:string}
  | {committed:true; commit:string|null; message:string};
export interface SnapshotSource<TLocator,TSnapshot> {
  lookup(uri:string):{locator:TLocator; snapshot:TSnapshot}|null;
  read(locator:TLocator,options:{fetch:boolean;env:NodeJS.ProcessEnv;hubNameOverride?:string|null}):TSnapshot;
}
export interface OpenOptions {
  source?:SnapshotSource<HubLocator,VirtualHubSnapshot>;
  env?:NodeJS.ProcessEnv;
  fetch?:boolean;
}
interface Target<TManifest extends HubManifest> {
  ok:true;
  hubDir:string;
  commit:string|null;
  manifest:TManifest;
  rules:SnapshotRule[];
  policies:SnapshotPolicy[];
  packsMap:Map<string,HubPack>;
}
export interface StreamTarget extends Target<HubManifest> {
  kind:'stream';
  transport:HubTransportId;
  remote:string;
  snapshot:VirtualHubSnapshot;
  locator:HubLocator;
}
export interface LocalTarget extends Target<LocalManifest> {
  kind:'local';
  transport:'local';
  remote:string|null;
  snapshot:null;
  locator:null;
}
export interface Failure {ok:false;error:string}
export type OpenResult=LocalTarget|StreamTarget|Failure;

import type {RegisteredHub} from './config-contracts.mjs';
import type {listSupportedTransports} from './transports/index.mjs';
export interface RegistrationOptions {
  name?:string|null;
  hubPath?:string|null;
  remote?:string|null;
  transport?:string|null;
  defaultBranch?:string|null;
  setDefault?:boolean;
  env?:NodeJS.ProcessEnv;
}
export interface Registration {
  ok:true;
  name:string;
  entry:RegisteredHub;
  defaultHub:string;
  configPath:string;
}
export type Unregistration = Failure | {ok:true;removed:string;defaultHub:string|null};
interface HubSummary {
  name:string;
  isDefault:boolean;
  path:string|null;
  remote:string|null;
  transport:string;
  streamable:boolean;
  defaultBranch:string;
  existsLocally:boolean;
  initialized:boolean;
  extends:string[];
  requiredPacks:readonly string[];
  commit:string|null;
}
export interface HubList {
  ok:true;
  configPath:string;
  defaultHub:string|null;
  hubs:HubSummary[];
  supportedTransports:ReturnType<typeof listSupportedTransports>;
}
