import type {HubManifest,SnapshotPolicy,SnapshotRule} from './transports/snapshot-contracts.mjs';
import type {HubTransportId} from './transports/types.mjs';
import type {YamlValue,ParsedFields} from './frontmatter-contracts.mjs';
import type {SavedParent} from './hub-manifest-contracts.mjs';
import type {OpenOptions,Failure} from './hub-target-contracts.mjs';

export interface CatalogOptions extends OpenOptions {
  includeInherited?:boolean;
  repoRoot?:string|null;
}
interface CatalogPack {
  name:string;
  description:string;
  required:boolean;
  extends:readonly string[];
  directRules:readonly string[];
  resolvedRules:string[];
  directPolicies:readonly string[];
  resolvedPolicies:string[];
}
type PolicyRow = Pick<SnapshotPolicy,'relPath'|'sourcePath'|'id'|'description'|'locked'|'bytes'|'valid'> & {ruleCount:number};
type Summary = Pick<SnapshotRule,'relPath'|'sourcePath'|'locked'> & {
  mode:YamlValue;
  overrides:YamlValue;
  description:YamlValue;
  paths:YamlValue;
};
type RuleRow = Summary & Pick<SnapshotRule,'slug'|'explicitId'|'bytes'|'lines'> & {priority:YamlValue};
export interface Catalog {
  hubDir:string;
  transport:HubTransportId;
  sourceType:'local'|'stream';
  manifest:HubManifest;
  commit:string|null;
  extends:SavedParent[];
  requiredPacks:readonly string[];
  resolvedOrder:string[];
  inheritanceErrors:string[];
  packs:CatalogPack[];
  packErrors:string[];
  policies:PolicyRow[];
  rules:RuleRow[];
}
export type CatalogResult = Failure | (Catalog & {ok:boolean});
export type HubSearch = Failure | (Catalog & {ok:false}) | {
  ok:true;hubDir:string;query:string|null|undefined;results:(Summary & {score:number})[];
};
export type RuleResult = Failure | {
  ok:true;relPath:string;sourcePath:string;transport:HubTransportId;
  frontmatter:ParsedFields;locked:boolean;body:string;sha256:string;bytes:number;
};
