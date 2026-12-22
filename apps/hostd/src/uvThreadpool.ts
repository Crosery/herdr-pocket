/**
 * Raises libuv's default 4-thread I/O pool before any `node:fs` / DNS / crypto work runs
 * so concurrent transcript reads and background scans never starve interactive `files.list` calls.
 */
export const DEFAULT_HOSTD_UV_THREADPOOL_SIZE = "16";

if (!process.env.UV_THREADPOOL_SIZE) {
  process.env.UV_THREADPOOL_SIZE = DEFAULT_HOSTD_UV_THREADPOOL_SIZE;
}
