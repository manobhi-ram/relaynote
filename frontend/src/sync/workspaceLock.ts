const localLocks = new Map<string, Promise<unknown>>()

/** Serialize push and pull for one database and owner. Cursor checks protect
 * against concurrent commits in browsers without cross-tab Web Locks. */
export async function withWorkspaceLock<T>(
  key: string,
  signal: AbortSignal,
  run: () => Promise<T>,
): Promise<T> {
  const name = `relaynote:sync:${key}`
  if (typeof navigator !== 'undefined' && navigator.locks) {
    return navigator.locks.request(name, { signal }, run)
  }
  const previous = localLocks.get(name) ?? Promise.resolve()
  const pending = previous
    .catch(() => undefined)
    .then(() => {
      signal.throwIfAborted()
      return run()
    })
  localLocks.set(name, pending)
  try {
    return await pending
  } finally {
    if (localLocks.get(name) === pending) localLocks.delete(name)
  }
}
