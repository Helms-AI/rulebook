import type {LockedFile} from './config-contracts.mjs';
import type {FileBody} from './transaction-contracts.mjs';
import type {JournalLocation,WriteObserver} from './journal-contracts.mjs';

export interface MaterializedFile {
  kind:'rule'|'policy';
  originHub:string;
  hubRel:string;
  content:string;
  sha:string;
  locked:boolean;
  viaHubs:Set<string>;
}
export interface DiffInput {
  targetRulesRoot:string;
  desiredFiles:ReadonlyMap<string,MaterializedFile>;
  prevFilesMap:Readonly<Record<string,LockedFile>>;
  force:boolean;
}
export interface HubDiff {
  added:string[];
  updated:string[];
  unchanged:string[];
  pruned:string[];
  conflicts:string[];
  lockedTampered:string[];
  originals:Map<string,FileBody>;
  changes:Map<string,FileBody>;
}
export interface Batch {
  location:JournalLocation;
  diff:HubDiff;
  lockFile:string;
  before:FileBody;
  after:FileBody;
  onWrite?:WriteObserver;
}
