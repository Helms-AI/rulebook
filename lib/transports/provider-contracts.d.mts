export interface Environment {env?:NodeJS.ProcessEnv}
export interface TokenOptions extends Environment {input?:string;timeout?:number}
export interface HostOptions {host?:string}
export type DriveAuth = {kind:'bearer';token:string}|{kind:'apiKey';apiKey:string}|{kind:'anonymous'};
export interface ObjectCredentials {accessKeyId:string;secretAccessKey:string;sessionToken:string|null}
export type HeaderMap = Record<string,string>;
export type HeaderPair = [string,string];
export interface SigningInput extends Omit<ObjectCredentials,'sessionToken'> {
  method:string;
  url:string;
  headers?:HeaderMap;
  body?:Buffer|string;
  sessionToken?:string|null;
  region?:string;
  service?:string;
  now?:Date;
}
export interface ObjectRequest extends Environment {body?:Buffer<ArrayBuffer>;headers?:HeaderMap}
export interface ProcessOptions extends Environment {inputBuffer?:Buffer|null;timeoutMs?:number}
export interface ProcessResult {code:number;stdout:Buffer;stderr:string}
export interface DriveEntry {
  id:string;
  name:string;
  mimeType:string;
  md5Checksum?:string;
  modifiedTime?:string;
}
export interface DriveFile {
  id:string;
  relPath:string;
  md5Checksum:string|undefined;
  modifiedTime:string|undefined;
}
export interface DriveListing {files:DriveEntry[];nextPageToken?:string}
export interface GistFile {truncated?:boolean;raw_url?:string;content?:string}
export interface Gist {
  files:Record<string,GistFile>;
  history?:{version?:string}[];
  updated_at?:string;
  html_url?:string;
}
export interface RemoteMetadata {
  sha?:string;
  default_branch?:string;
  commit?:{sha?:string};
  tree?:{sha?:string};
  object?:{sha?:string};
  id?:string;
  name?:string;
  mimeType?:string;
  md5Checksum?:string;
  web_url?:string;
}
export interface PackIndex {
  packs?:string[];
  defaultPacks?:string[];
  requiredPacks?:string[];
  rules?:string[];
  policies?:string[];
  extends?:string[];
}

import type {MessagePort} from 'node:worker_threads';
import type {HubLocator,HubTransportId,HubWriteChangeSet,HubWriteResult,VirtualHubSnapshot} from './types.mjs';
import type {NotModified} from './snapshot-contracts.mjs';

export interface TransportDescriptor {
  id:HubTransportId;
  label:string;
  supportsRead:boolean;
  supportsWrite:boolean;
  schemes:string[];
  auth:string[];
}
export interface StreamOptions extends Environment {
  ref?:string|null;
  transportHint?:string|null;
  fetch?:boolean;
  hubNameOverride?:string|null;
  timeoutMs?:number;
}
export interface WriteOptions extends Omit<StreamOptions,'fetch'|'hubNameOverride'> {currentSnapshot?:VirtualHubSnapshot|null}
export interface SnapshotEntry {snapshot:VirtualHubSnapshot;locator:HubLocator}
export type FetchResult = VirtualHubSnapshot | NotModified<VirtualHubSnapshot>;
export type WorkerReply<T> = {ok:true;result:T}|{ok:false;error:string};
export type Work = {locator:HubLocator;env:NodeJS.ProcessEnv} & (
  {action:'fetch';previousSnapshot:VirtualHubSnapshot|null} |
  {action:'push';currentSnapshot:VirtualHubSnapshot|null;changeSet:HubWriteChangeSet}
);
export type Request = Work & {signalBuf:SharedArrayBuffer;replyPort:MessagePort};
export type Reply = WorkerReply<FetchResult | HubWriteResult>;
