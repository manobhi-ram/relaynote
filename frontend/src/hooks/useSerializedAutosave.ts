import { useCallback, useEffect, useRef, useState } from 'react'

export type AutosavePhase = 'idle' | 'pending' | 'saving' | 'saved' | 'error'

interface PendingValue<T> {
  revision: number
  value: T
}

export interface SerializedAutosave<T> {
  phase: AutosavePhase
  error: string | null
  schedule: (value: T) => void
  flush: () => Promise<void>
  retry: () => Promise<void>
  discard: () => void
}

export function useSerializedAutosave<T>(
  save: (value: T) => Promise<void>,
  delayMilliseconds = 450,
): SerializedAutosave<T> {
  const [phase, setPhase] = useState<AutosavePhase>('idle')
  const [error, setError] = useState<string | null>(null)
  const saveRef = useRef(save)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const revisionRef = useRef(0)
  const pendingRef = useRef<PendingValue<T> | null>(null)
  const queueRef = useRef<Promise<void>>(Promise.resolve())
  const flushPromiseRef = useRef<Promise<void> | null>(null)

  useEffect(() => {
    saveRef.current = save
  }, [save])

  const drain = useCallback(async () => {
    while (pendingRef.current) {
      if (timerRef.current) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
      const pending = pendingRef.current
      setPhase('saving')
      setError(null)
      const write = queueRef.current
        .catch(() => undefined)
        .then(() => saveRef.current(pending.value))
      queueRef.current = write

      try {
        await write
        if (pendingRef.current?.revision === pending.revision) {
          pendingRef.current = null
          setPhase('saved')
        } else {
          setPhase('pending')
        }
      } catch (caught) {
        if (
          pendingRef.current &&
          pendingRef.current.revision !== pending.revision
        ) {
          // The newer revision supersedes the failed write and may have reused
          // this drain when its timer fired. Persist it before returning.
          continue
        }
        if (pendingRef.current?.revision === pending.revision) {
          const message =
            caught instanceof Error
              ? caught.message
              : 'Could not save this note'
          setError(message)
          setPhase('error')
        }
        throw caught
      }
    }
  }, [])

  const flush = useCallback((): Promise<void> => {
    if (flushPromiseRef.current) return flushPromiseRef.current
    const flushing = drain().finally(() => {
      if (flushPromiseRef.current === flushing) flushPromiseRef.current = null
    })
    flushPromiseRef.current = flushing
    return flushing
  }, [drain])

  const schedule = useCallback(
    (value: T) => {
      revisionRef.current += 1
      pendingRef.current = { revision: revisionRef.current, value }
      setPhase('pending')
      setError(null)
      if (timerRef.current) clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => {
        void flush().catch(() => undefined)
      }, delayMilliseconds)
    },
    [delayMilliseconds, flush],
  )

  const discard = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    pendingRef.current = null
    revisionRef.current += 1
    setError(null)
    setPhase('idle')
  }, [])

  useEffect(() => {
    const flushWhenHidden = () => {
      if (document.visibilityState === 'hidden')
        void flush().catch(() => undefined)
    }
    document.addEventListener('visibilitychange', flushWhenHidden)
    return () => {
      document.removeEventListener('visibilitychange', flushWhenHidden)
      if (timerRef.current) clearTimeout(timerRef.current)
    }
  }, [flush])

  return { phase, error, schedule, flush, retry: flush, discard }
}
