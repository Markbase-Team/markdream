/** Work was asked to stop, and what is left is for whoever goes on with it. */
export class StoppedError extends Error {}

/** Run `work` over `items`, at most `concurrency` at a time. Once `stopping` says so no more are begun, and it answers false when some were not. */
export async function inPool<T>(items: readonly T[], concurrency: number, work: (item: T) => Promise<void>, stopping: () => boolean = () => false): Promise<boolean> {
  let next = 0;
  const lane = async () => {
    while (next < items.length && !stopping()) await work(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, lane));
  return next >= items.length;
}
