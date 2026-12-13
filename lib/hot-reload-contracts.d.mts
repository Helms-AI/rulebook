import type { ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';

export interface SyntaxResult { ok: boolean; error: string | null }
export interface BundleRevision {
  uiRevision: string;
  cssRevision: string;
  jsRevision: string;
  cssText: string;
}
export interface FileChange { relPath: string; absPath: string }
export interface WatchHandle { close(): void }
export type WorkerProcess = ChildProcessByStdio<Writable, Readable, null>;
export interface RpcFrame {
  id?: string | number;
  method?: string;
  params?: object;
  result?: unknown;
  error?: unknown;
}
export interface PendingCall {
  rawLine: string;
  parsed: RpcFrame;
  isLongPollWatch: boolean;
  muted: boolean;
}
export interface WatchOptions {
  pluginRoot?: string;
  debounceMs?: number;
  autoRebuildStudio?: boolean;
  onBackendReload?: ((info: FileChange) => void) | null;
  onUiBundleChange?: ((info: FileChange) => void) | null;
  onDiagnostic?: ((message: string) => void) | null;
  env?: NodeJS.ProcessEnv;
}
export interface McpOptions {
  entryScript?: string;
  pluginRoot?: string;
  debounceMs?: number;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}
export interface DashboardOptions {
  entryScript?: string;
  pluginRoot?: string;
  port?: number;
  openBrowser?: boolean;
  initialTab?: string;
  focusHub?: string | null;
  debounceMs?: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}
