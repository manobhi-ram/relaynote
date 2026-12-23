import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ConflictHistoryEntry } from '../domain/conflictHistory'
import { ConflictHistory } from './ConflictHistory'

const time = '2026-11-21T15:00:00Z'
const resolved: ConflictHistoryEntry = {
  removalBlocked: false,
  record: {
    userId: 'example-owner',
    conflictId: 'archived-conflict',
    noteId: 'original-note',
    operationId: 'original-operation',
    kind: 'not_found',
    localTitle: 'Archived text',
    localContent: 'Saved on this browser',
    baseVersion: 1,
    observedVersion: null,
    createdAt: time,
    resolvedAt: time,
    resolution: {
      action: 'use_server',
      state: 'completed',
      coveredConflictIds: ['archived-conflict'],
      source: {
        title: 'Reviewed title',
        content: 'Later reviewed text',
        updatedAt: time,
        deleted: false,
      },
      remote: { state: 'absent' },
    },
  },
}
const open: ConflictHistoryEntry = {
  removalBlocked: true,
  record: {
    ...resolved.record,
    conflictId: 'open-conflict',
    localTitle: 'Unresolved text',
    resolution: undefined,
    resolvedAt: null,
  },
}

function callbacks() {
  return {
    load: vi.fn().mockResolvedValue([open, resolved]),
    revision: 0,
    onClose: vi.fn(),
    onRestore: vi.fn().mockResolvedValue(undefined),
    onCopy: vi.fn().mockResolvedValue(undefined),
    onExport: vi.fn().mockResolvedValue(new Blob(['{}'])),
    onRemove: vi.fn().mockResolvedValue(undefined),
  }
}

describe('conflict history view', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('filters records, exports the explicit selection and recovers the reviewed text', async () => {
    const actions = callbacks()
    const user = userEvent.setup({ delay: null })
    const createObjectURL = vi.fn().mockReturnValue('blob:conflict-export')
    const revokeObjectURL = vi.fn()
    vi.stubGlobal(
      'URL',
      Object.assign(class extends URL {}, {
        createObjectURL,
        revokeObjectURL,
      }),
    )
    const view = render(<ConflictHistory {...actions} />)
    await user.click(
      await screen.findByRole('checkbox', { name: /Select Archived text/ }),
    )
    await user.selectOptions(
      screen.getByRole('combobox', { name: 'Status' }),
      'open',
    )
    expect(screen.queryByRole('button', { name: /Archived text/ })).toBeNull()
    await user.click(
      screen.getByRole('button', { name: 'Export selected (1)' }),
    )
    expect(actions.onExport).toHaveBeenCalledWith(['archived-conflict'])
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Conflict export prepared.',
    )
    const link = screen.getByRole('link', { name: 'Download conflict JSON' })
    expect(link).toHaveAttribute('href', 'blob:conflict-export')
    expect(link).toHaveAttribute('download', 'relaynote-conflict-history.json')
    expect(createObjectURL).toHaveBeenCalledWith(expect.any(Blob))
    expect(revokeObjectURL).not.toHaveBeenCalled()
    view.rerender(<ConflictHistory {...actions} revision={1} />)
    expect(link).not.toBeInTheDocument()
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:conflict-export')
    await user.selectOptions(
      screen.getByRole('combobox', { name: 'Status' }),
      'resolved',
    )
    fireEvent.change(
      screen.getByRole('searchbox', { name: 'Search conflicts' }),
      {
        target: { value: 'saved on this browser' },
      },
    )
    await user.click(screen.getByRole('button', { name: /Archived text/ }))
    const details = screen.getByRole('region', { name: 'Conflict details' })
    expect(details).toHaveFocus()
    expect(within(details).getByText('original-note')).toBeInTheDocument()
    expect(within(details).getByText('Used server version')).toBeInTheDocument()
    expect(within(details).getByText('Saved on this browser')).toBeVisible()
    await user.selectOptions(
      within(details).getByRole('combobox', { name: 'Text source' }),
      'reviewed',
    )
    await user.click(within(details).getByRole('button', { name: 'Copy text' }))
    expect(actions.onCopy).toHaveBeenCalledWith('Later reviewed text')
    await user.click(
      within(details).getByRole('button', { name: 'Restore as new note' }),
    )
    expect(actions.onRestore).toHaveBeenCalledWith(
      'archived-conflict',
      'reviewed',
    )
    await user.click(screen.getByRole('button', { name: 'Back to notes' }))
    expect(actions.onClose).toHaveBeenCalledOnce()
  })

  it('protects open evidence and removes an archive only after explicit confirmation', async () => {
    const actions = callbacks()
    const user = userEvent.setup({ delay: null })
    render(<ConflictHistory {...actions} />)
    await user.click(
      await screen.findByRole('button', { name: /Unresolved text/ }),
    )
    expect(
      screen.getByRole('button', { name: 'Permanently remove evidence' }),
    ).toBeDisabled()
    expect(
      screen.getByRole('button', { name: 'Restore as new note' }),
    ).toBeDisabled()
    await user.click(screen.getByRole('button', { name: /Archived text/ }))
    await user.click(
      screen.getByRole('button', { name: 'Permanently remove evidence' }),
    )
    const confirm = screen.getByRole('region', {
      name: 'Confirm permanent removal',
    })
    expect(confirm).toHaveTextContent('lose the ability to recover')
    expect(actions.onRemove).not.toHaveBeenCalled()
    await user.click(
      within(confirm).getByRole('button', { name: 'Cancel removal' }),
    )
    expect(confirm).not.toBeInTheDocument()
    await user.click(
      screen.getByRole('button', { name: 'Permanently remove evidence' }),
    )
    await user.click(
      screen.getByRole('button', { name: 'Confirm permanent removal' }),
    )
    expect(actions.onRemove).toHaveBeenCalledWith('archived-conflict')
    expect(screen.queryByRole('button', { name: /Archived text/ })).toBeNull()
    expect(
      screen.getByRole('button', { name: /Unresolved text/ }),
    ).toBeInTheDocument()
  })
})
