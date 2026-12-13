export type Kind='switch'|'text'|'list';
export type Spec=Readonly<Record<string,Kind>>;
export type Flags<S extends Spec> = {
  readonly [K in keyof S]?: S[K] extends 'switch'?boolean:S[K] extends 'list'?string[]:string;
};
export interface Parsed<S extends Spec> {positionals:string[];flags:Flags<S>}
export type CommonFlags=Flags<typeof import('./cli-options.mjs').standard>;

export type Defined<T extends object>={
  [K in keyof T as undefined extends T[K]?never:K]:T[K]
} & {
  [K in keyof T as undefined extends T[K]?K:never]?:Exclude<T[K],undefined>
};
export interface ParsedValues {positionals:string[];flags:Record<string,string|boolean|string[]>}
