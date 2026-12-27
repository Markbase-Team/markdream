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

/**
 * Saves one file that several lanes change. Two writes at once can land in
 * either order, and the older one would then undo the newer. So one goes at a
 * time, and whoever asks meanwhile shares the next, which has what all of them
 * changed: `write` must read what it saves when it is called.
 */
export class Saver {
  private last: Promise<void> = Promise.resolve();
  private next: Promise<void> | null = null;

  save(write: () => Promise<void>): Promise<void> {
    if (!this.next) {
      this.next = this.last.then(() => {
        this.next = null;
        return write();
      });
      // Its callers hear of a failure. The write after it is still made.
      this.last = this.next.catch(() => {});
    }
    return this.next;
  }
}
