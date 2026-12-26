export interface Storage {
  /** Opt into concurrent writes of independent media objects. */
  readonly parallelWrites?: true;
  begin?(asset: string): Promise<{
    store: Storage;
    commit(): Promise<void>;
    cleanup(): Promise<void>;
  }>;

  put(
    key: string,
    file: string,
    type: string,
    signal?: AbortSignal,
  ): Promise<void>;
}
