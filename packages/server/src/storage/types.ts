export interface Storage {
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
