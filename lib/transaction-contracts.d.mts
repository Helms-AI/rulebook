export interface Replacement<TKey, TValue> {
  readonly key: TKey;
  readonly before: TValue;
  readonly after: TValue;
}
export interface StoragePort<TKey, TValue> {
  read(key: TKey): TValue;
  replace(key: TKey, value: TValue): void;
  equal(left: TValue, right: TValue): boolean;
}
export type FileBody = string | null;
export type FileChange = Replacement<string, FileBody>;
export type FileStorage = StoragePort<string, FileBody>;

export interface FileBatch {
  readonly changes: readonly FileChange[];
  readonly modes: ReadonlyMap<string, number>;
  readonly fileStorage: FileStorage;
}
