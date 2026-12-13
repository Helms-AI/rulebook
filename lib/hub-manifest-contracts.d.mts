import type {HubManifest, HubParent} from './transports/snapshot-contracts.mjs';
export interface LocalManifest extends HubManifest {
  initializedAt:string;
}
export interface SavedParent {
  name:string;
  transport?:string;
  remote?:string;
  ref?:string;
  path?:string;
  packs?:readonly string[];
  include?:readonly string[];
  exclude?:readonly string[];
}
export type ManifestDraft = Partial<LocalManifest> & {name:string};
export interface SavedManifest extends Omit<LocalManifest,'extends'> {
  pluginVersion:string;
  extends:SavedParent[];
}
