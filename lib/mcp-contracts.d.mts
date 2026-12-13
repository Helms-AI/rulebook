import type {Rule} from './policy-contracts.mjs';
import type {AnalysisOptions} from './optimizers/contracts.mjs';
import type {Snapshot} from './dashboard-contracts.mjs';
export interface Options {defaultCwd?:string;env?:NodeJS.ProcessEnv}
export interface Hints extends Pick<AnalysisOptions,'scope'|'domains'|'env'> {
  repoRoot?:string|null;
  includeQuestions?:boolean;
}
export interface Target {repo_path?:string}
export interface Field {
  type:'string'|'integer'|'boolean'|'array';
  enum?:readonly string[];
  description?:string;
  items?:Field;
}
export interface Schema {
  type:'object';
  additionalProperties:false;
  properties:Readonly<Record<string,Field>>;
  required?:readonly string[];
}
type Value<F> =
  F extends {type:'integer'}?number:
  F extends {type:'boolean'}?boolean:
  F extends {type:'array';items:infer I}?Value<I>[]:
  F extends {type:'array'}?Rule[]:
  F extends {enum:readonly (infer E)[]}?E:string;
type RequiredNames<S> = S extends {required:readonly (infer K)[]}?K:never;
export type Args<S extends Schema> = {
  -readonly [K in keyof S['properties'] as K extends RequiredNames<S>?K:never]: Value<S['properties'][K]>
} & {
  -readonly [K in keyof S['properties'] as K extends RequiredNames<S>?never:K]?: Value<S['properties'][K]>
};
export interface Structured {__mcpStructured:true;text:string;structuredContent:Snapshot}
export interface ToolInfo<S extends Schema=Schema> {
  name:string;title?:string;description:string;inputSchema:S;_meta?:object;
}
export interface Definition<S extends Schema,R extends object> extends ToolInfo<S> {
  handler:(args:Args<S>)=>R;
}
export interface Command extends ToolInfo {
  invoke:(input:unknown)=>object;
}
export type Id=string|number|null;
export interface Params {protocolVersion?:string;uri?:string;name?:string;arguments?:unknown}
export interface Request {jsonrpc?:string;method?:string;id?:Id;params?:Params}
export interface ResourceMeta {ui:{prefersBorder:boolean;csp:{resourceDomains:string[]}}}
export interface Content {type:'text';text:string}
export interface Result {
  protocolVersion?:string;
  capabilities?:{tools:{listChanged:boolean};resources:{listChanged:boolean}};
  serverInfo?:{name:string;version:string};
  tools?:ToolInfo[];
  resources?:{uri:string;name:string;description:string;mimeType:string;_meta?:ResourceMeta}[];
  resourceTemplates?:never[];
  contents?:{uri:string;mimeType:string;text:string;_meta?:ResourceMeta}[];
  content?:Content[];
  structuredContent?:object;
  isError?:boolean;
}
export type Response={jsonrpc:'2.0';id:Id} & ({result:Result}|{error:{code:number;message:string}});
