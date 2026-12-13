import type {HubManifest} from './transports/snapshot-contracts.mjs';
import type {HubTransportId,VirtualHubSnapshot} from './transports/types.mjs';
import type {Failure} from './hub-target-contracts.mjs';
import type {LocalManifest} from './hub-manifest-contracts.mjs';

import type {OpenOptions} from './hub-target-contracts.mjs';

export interface ResolveContext extends OpenOptions {
  repoRoot?:string|null;
}
export interface HubRequest {
  relativeBaseDir?:string|null;
  hubName?:string|null;
  hubPath?:string|null;
  hubRemote?:string|null;
  transport?:string|null;
  preferStream?:boolean;
  ref?:string|null;
}
export type ResolveOptions = ResolveContext & HubRequest;
interface Identity {
  ok:true;
  name:string;
  dir:string;
  commit:string|null;
}
export interface StreamResolution extends Identity {
  sourceType:'stream';
  transport:HubTransportId;
  virtualUri:string;
  snapshot:VirtualHubSnapshot;
  manifest:HubManifest;
  remote:string;
}
export interface LocalResolution extends Identity {
  sourceType:'local'|'cache';
  transport:'local'|'git';
  manifest:LocalManifest|null;
  remote:string|null;
  snapshot:null;
}
export type Resolution = LocalResolution|StreamResolution|Failure;
export type Resolver<TRequest,TResult> = (request:TRequest)=>TResult;
