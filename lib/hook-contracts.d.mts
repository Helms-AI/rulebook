import type {OptimizationAction} from './optimizers/types.mjs';
import type {DirtyRuleSurfaces} from './nudges.mjs';
export interface Arguments {event:string;harness:string}
export interface Input {
  command?:string;CommandLine?:string;url?:string;Url?:string;method?:string;
  file_path?:string;Path?:string;path?:string;TargetFile?:string;
}
export interface Event {cwd?:string;tool_name?:string;tool?:string;tool_input?:Input;input?:Input}
export interface ParseOptions {strict?:boolean}
export interface StateEntry {fingerprint:string;emittedAtMs:number;emittedAt:string}
export interface State {entries:Record<string,StateEntry>}
export interface Location {repoRoot?:string|null;env?:NodeJS.ProcessEnv}
export interface Surface {
  kind:'canonical-project'|'canonical-global'|'native-projection'|'hub-asset';
  scope:'project'|'global'|'hub';absPath:string;rel:string;
  hubRoot?:string;repoRoot?:string|null;harness?:string;
}
export interface Emission {env?:NodeJS.ProcessEnv;forceEmit?:boolean}
export interface Trigger extends Location,Emission {
  point:'session-start'|'post-edit'|'post-git-command'|'mcp-tool'|'pre-commit-staged';
  editedFile?:string|null;
  command?:string|null;
}
export interface Nudge {
  shouldNudge:boolean;
  text:string|null;
  hints:string[];
  dirty:DirtyRuleSurfaces;
  topActions:OptimizationAction[];
}
