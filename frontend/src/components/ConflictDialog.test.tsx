import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type {
  ConflictReview,
  ResolutionResult,
} from '../sync/ConflictResolutionController'
import { ConflictDialog } from './ConflictDialog'

const noteId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const timestamp = '2026-11-24T14:00:00Z'
const review: ConflictReview = {
  conflict: {
    conflictId: 'example-conflict',
    userId: 'owner',
    noteId,
    operationId: 'original-operation',
    kind: 'version_conflict',
    localTitle: 'Draft title',
    localContent: 'Earlier local text',
    baseVersion: 1,
    observedVersion: 2,
    createdAt: timestamp,
    resolvedAt: null,
  },
  local: {
    title: 'Draft title',
    content: 'Current local text',
    updatedAt: timestamp,
    deleted: false,
  },
  server: {
    id: noteId,
    title: 'Server title',
    content: 'Remote text',
    version: 2,
    created_at: timestamp,
    updated_at: timestamp,
  },
  hasSubmission: false,
}

beforeEach(() => {
  // jsdom models the open attribute. Chromium covers native focus and Escape.
  const prototype: Partial<HTMLDialogElement> = HTMLDialogElement.prototype
  if (!prototype.showModal) {
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
      value(this: HTMLDialogElement) {
        this.open = true
      },
    })
    Object.defineProperty(HTMLDialogElement.prototype, 'close', {
      value(this: HTMLDialogElement) {
        this.open = false
      },
    })
  }
})

describe('conflict comparison dialog', () => {
  it('shows the original evidence and requires confirmation before discarding edits', async () => {
    const user = userEvent.setup()
    const resolve = vi
      .fn<() => Promise<ResolutionResult>>()
      .mockResolvedValue({ state: 'completed' })
    const onClose = vi.fn()
    render(
      <ConflictDialog
        noteId={noteId}
        records={[review.conflict]}
        online
        review={() => Promise.resolve(review)}
        resolve={resolve}
        onClose={onClose}
        onSync={vi.fn()}
      />,
    )
    const local = await screen.findByRole('region', { name: 'Local version' })
    expect(within(local).getByText('Current local text')).toBeVisible()
    expect(
      screen.getByRole('region', { name: 'Server version' }),
    ).toHaveTextContent('Remote text')
    await user.click(screen.getByText('Original conflict evidence'))
    expect(within(local).getByText('Earlier local text')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Use server version' }))
    expect(screen.getByText(/discards the local edit/)).toBeVisible()
    expect(resolve).not.toHaveBeenCalled()
    await user.click(
      screen.getByRole('button', { name: 'Cancel confirmation' }),
    )
    expect(
      screen.queryByRole('button', { name: 'Confirm use server version' }),
    ).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Use server version' }))
    await user.click(
      screen.getByRole('button', { name: 'Confirm use server version' }),
    )
    expect(resolve).toHaveBeenCalledWith(review, 'use_server')
    await user.click(screen.getByRole('button', { name: 'Close comparison' }))
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('replaces a stale comparison and requires a new apply confirmation', async () => {
    const user = userEvent.setup()
    const remote = review.server!
    const resolve = vi.fn<() => Promise<ResolutionResult>>().mockResolvedValue({
      state: 'changed',
      review: {
        ...review,
        server: { ...remote, version: 3, content: 'Newer remote text' },
      },
    })
    render(
      <ConflictDialog
        noteId={noteId}
        records={[review.conflict]}
        online
        review={() => Promise.resolve(review)}
        resolve={resolve}
        onClose={vi.fn()}
        onSync={vi.fn()}
      />,
    )
    await user.click(
      await screen.findByRole('button', {
        name: 'Apply local version to server',
      }),
    )
    await user.click(
      screen.getByRole('button', { name: 'Confirm apply local version' }),
    )
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Review the new comparison and confirm again',
    )
    expect(
      screen.getByRole('region', { name: 'Server version' }),
    ).toHaveTextContent('Newer remote text')
    expect(
      screen.queryByRole('button', { name: 'Confirm apply local version' }),
    ).toBeNull()
    expect(resolve).toHaveBeenCalledOnce()
  })

  it('offers copy for a deleted original and uses sync retry while the copy is resolving', async () => {
    const user = userEvent.setup()
    const deleted = { ...review, server: null }
    const resolve = vi
      .fn<() => Promise<ResolutionResult>>()
      .mockResolvedValue({ state: 'queued' })
    const onSync = vi.fn()
    const props = {
      noteId,
      online: true,
      review: () => Promise.resolve(deleted),
      resolve,
      onClose: vi.fn(),
      onSync,
    }
    const { rerender } = render(
      <ConflictDialog {...props} records={[review.conflict]} />,
    )
    expect(await screen.findByText(/original note was deleted/)).toBeVisible()
    expect(
      screen.getByRole('button', { name: 'Apply local version to server' }),
    ).toBeDisabled()
    await user.click(
      screen.getByRole('button', { name: 'Save local version as a new note' }),
    )
    expect(resolve).toHaveBeenCalledWith(deleted, 'copy_local')
    const entry = {
      ...review.conflict,
      resolution: {
        action: 'copy_local' as const,
        state: 'resolving' as const,
        operationId: 'copy-operation',
        source: deleted.local,
        coveredConflictIds: [review.conflict.conflictId],
      },
    }
    rerender(<ConflictDialog {...props} records={[entry]} />)
    expect(
      screen.getByText(/Waiting for the server acknowledgment/),
    ).toBeVisible()
    expect(
      screen.getByRole('button', { name: 'Save local version as a new note' }),
    ).toBeDisabled()
    await user.click(
      screen.getByRole('button', { name: 'Retry synchronization' }),
    )
    expect(onSync).toHaveBeenCalledOnce()
    rerender(
      <ConflictDialog
        {...props}
        records={[
          {
            ...entry,
            resolvedAt: timestamp,
            resolution: { ...entry.resolution, state: 'completed' },
          },
        ]}
      />,
    )
    expect(
      screen.getByText('The new note is synchronized. Conflict resolved.'),
    ).toBeVisible()
  })
})
