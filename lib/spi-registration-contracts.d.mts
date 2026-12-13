import type { Descriptor } from './spi-directory-contracts.mjs';

export type IsolationReason = 'isolated-home-resolving-to-global-spi-home' | 'isolated-rulebook-home-without-spi-home';
export type Isolation = {isolated:true; reason:IsolationReason} | {isolated:false; reason:null};
export interface RegisterOptions { enabled?: boolean; env?: NodeJS.ProcessEnv }
export interface SuppressionOptions { ttlMs?: number; env?: NodeJS.ProcessEnv }
export interface RegistrationSpec extends RegisterOptions {
  contract: string;
  contractVersion: string;
  id: string;
  name: string;
  priority?: number;
  stage?: string;
  features: string[];
  scriptRelPath: string[];
  timeoutMs?: number;
}
export interface ExecDelivery { command: string; args: string[]; timeoutMs: number }
export interface RegisteredDescriptor extends Descriptor {
  spiVersion: string;
  version: string;
  name: string;
  transport: 'exec';
  exec: ExecDelivery;
  health: {mode:'file-exists'; path:string};
  metadata: {registeredBy:string; registeredAt:string};
}
export interface Subscription {
  spiVersion: string;
  id: string;
  contract: string;
  enabled: boolean;
  description: string;
  events: string[];
  filter: {scopes:string[]; harnesses:string[]};
  delivery: ExecDelivery & {transport:'exec'};
  debounceMs: number;
  cooldownMs: number;
  registeredAt: string;
}
export interface EchoSuppression {
  spiVersion: string;
  contract: string;
  owner: string;
  createdAt: number;
  expiresAt: number;
  eventTypes: string[];
  subjects: string[];
}
export type Registration<T> = {ok:true; skipped:true; reason:IsolationReason} | ({ok:true; file:string} & T);
export type Registered = Registration<{descriptor:RegisteredDescriptor}>;
export type Subscribed = Registration<{subscription:Subscription}>;
