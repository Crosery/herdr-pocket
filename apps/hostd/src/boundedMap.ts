/** Preserve order while bounding outstanding syscalls instead of flooding the FS thread pool. */
export async function boundedMap<T, U>(values: readonly T[], limit: number, fn: (v: T) => Promise<U>): Promise<U[]> {
  const out = new Array<U>(values.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, values.length) }, async () => {
      while (next < values.length) {
        const index = next++;
        out[index] = await fn(values[index]!);
      }
    }),
  );
  return out;
}
export const FS_READ_WIDTH = 4; // default libuv worker pool size
