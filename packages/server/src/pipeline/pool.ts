export async function runPool<T>(
  items: readonly T[],
  concurrency: number,
  task: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (!items.length) return;
  let next = 0,
    hasError = false,
    failed: unknown;
  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      while (!hasError) {
        const i = next++;
        if (i >= items.length) return;
        try {
          await task(items[i], i);
        } catch (e) {
          if (!hasError) {
            hasError = true;
            failed = e;
          }
          return;
        }
      }
    },
  );
  await Promise.all(workers);
  if (hasError) throw failed;
}
