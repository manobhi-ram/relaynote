import { act, renderHook, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { useSerializedAutosave } from './useSerializedAutosave'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: Deferred<T>['resolve']
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

describe('useSerializedAutosave', () => {
  it('drains an edit scheduled while an earlier durable write is in flight', async () => {
    const firstWrite = deferred<void>()
    const save = vi
      .fn<(value: string) => Promise<void>>()
      .mockImplementationOnce(() => firstWrite.promise)
      .mockResolvedValueOnce(undefined)
    const { result } = renderHook(() => useSerializedAutosave(save, 60_000))

    act(() => result.current.schedule('first durable revision'))
    let flush!: Promise<void>
    act(() => {
      flush = result.current.flush()
    })
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))

    act(() => result.current.schedule('newest durable revision'))
    expect(result.current.phase).toBe('pending')
    await act(async () => {
      firstWrite.resolve(undefined)
      await flush
    })

    expect(save).toHaveBeenNthCalledWith(1, 'first durable revision')
    expect(save).toHaveBeenNthCalledWith(2, 'newest durable revision')
    expect(result.current.phase).toBe('saved')
    expect(result.current.error).toBeNull()
  })

  it('shares one drain promise across concurrent flush barriers', async () => {
    const write = deferred<void>()
    const save = vi.fn(() => write.promise)
    const { result } = renderHook(() => useSerializedAutosave(save, 60_000))
    act(() => result.current.schedule('only revision'))

    let first!: Promise<void>
    let second!: Promise<void>
    act(() => {
      first = result.current.flush()
      second = result.current.flush()
    })
    expect(second).toBe(first)
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))

    await act(async () => {
      write.resolve(undefined)
      await Promise.all([first, second])
    })
    expect(save).toHaveBeenCalledTimes(1)
    expect(result.current.phase).toBe('saved')
  })
})
