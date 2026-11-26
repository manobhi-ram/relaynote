import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { AuthScreen } from '../AuthScreen'
import { AppShell } from '../AppShell'
import { NoteEditor } from '../NoteEditor'
import { NotesSidebar } from '../NotesSidebar'

describe('AppShell', () => {
  it('announces synchronization state and exposes an explicit retry action', async () => {
    const user = userEvent.setup()
    const onRetrySync = vi.fn()
    render(
      <AppShell
        online
        onRetrySync={onRetrySync}
        sidebar={<span>Sidebar</span>}
        syncLabel="Sync failed"
        syncPhase="error"
      >
        <span>Editor</span>
      </AppShell>,
    )

    expect(
      screen.getByRole('status', { name: 'Synchronization: Sync failed' }),
    ).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Retry sync' }))
    expect(onRetrySync).toHaveBeenCalledOnce()
  })
})

describe('AuthScreen', () => {
  it('submits trimmed login credentials and exposes offline state', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn()
    const { rerender } = render(<AuthScreen onSubmit={onSubmit} />)

    await user.type(screen.getByLabelText('Email'), '  person@example.com ')
    await user.type(screen.getByLabelText('Password'), 'correct horse battery')
    await user.click(screen.getByRole('button', { name: 'Sign in' }))

    expect(onSubmit).toHaveBeenCalledWith('login', {
      email: 'person@example.com',
      password: 'correct horse battery',
    })

    rerender(<AuthScreen online={false} onSubmit={onSubmit} />)
    expect(
      screen.getByText(/online connection is required/i),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeDisabled()
  })

  it('switches to registration and explains the password constraint', async () => {
    const user = userEvent.setup()
    render(<AuthScreen onSubmit={vi.fn()} />)

    await user.click(screen.getByRole('tab', { name: 'Register' }))

    expect(
      screen.getByRole('heading', { name: 'Create your workspace' }),
    ).toBeInTheDocument()
    expect(screen.getByText('Use at least 12 characters.')).toBeInTheDocument()
    expect(screen.getByLabelText('Password')).toHaveAttribute('minlength', '12')
  })
})

describe('NotesSidebar', () => {
  it('supports search, selection, creation, and account actions', async () => {
    const user = userEvent.setup()
    const onSearchChange = vi.fn()
    const onSelect = vi.fn()
    const onCreate = vi.fn()
    const onLogout = vi.fn()
    render(
      <NotesSidebar
        accountEmail="person@example.com"
        notes={[
          {
            id: 'note-1',
            title: 'Planning',
            content: 'A durable local draft',
            updatedAt: '2026-11-22T12:00:00.000Z',
            status: 'pending',
          },
        ]}
        onCreate={onCreate}
        onLogout={onLogout}
        onSearchChange={onSearchChange}
        onSelect={onSelect}
        searchQuery=""
        selectedNoteId={null}
      />,
    )

    await user.type(
      screen.getByRole('searchbox', { name: 'Search notes' }),
      'plan',
    )
    await user.click(screen.getByRole('button', { name: /Planning/ }))
    await user.click(screen.getByRole('button', { name: 'Create a note' }))
    await user.click(screen.getByRole('button', { name: 'Sign out' }))

    expect(onSearchChange).toHaveBeenCalled()
    expect(onSelect).toHaveBeenCalledWith('note-1')
    expect(onCreate).toHaveBeenCalledOnce()
    expect(onLogout).toHaveBeenCalledOnce()
    expect(screen.getByText('Pending sync')).toBeInTheDocument()
  })
})

describe('NoteEditor', () => {
  it('emits controlled draft updates and confirms deletion', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    const onDelete = vi.fn()
    render(
      <NoteEditor
        note={{
          id: 'note-1',
          title: 'Title',
          content: 'Body',
          serverVersion: 3,
          updatedAt: '2026-11-22T12:00:00.000Z',
        }}
        onChange={onChange}
        onCreate={vi.fn()}
        onDelete={onDelete}
        saveStatus="pending"
      />,
    )

    await user.type(screen.getByLabelText('Note title'), '!')
    expect(onChange).toHaveBeenCalledWith({ title: 'Title!', content: 'Body' })

    await user.click(screen.getByRole('button', { name: 'Delete note' }))
    expect(screen.getByText('Delete this note?')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /^Delete$/ }))
    expect(onDelete).toHaveBeenCalledWith('note-1')
  })

  it('renders a keyboard-accessible empty-state action', async () => {
    const user = userEvent.setup()
    const onCreate = vi.fn()
    render(
      <NoteEditor
        note={null}
        onChange={vi.fn()}
        onCreate={onCreate}
        onDelete={vi.fn()}
        saveStatus="saved"
      />,
    )

    await user.click(screen.getByRole('button', { name: 'New note' }))
    expect(onCreate).toHaveBeenCalledOnce()
  })
})
