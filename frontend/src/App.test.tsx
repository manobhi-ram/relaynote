import { TEST_SYNC_GENERATION } from './test/syncGeneration'
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { App } from './App'
import { RelayNoteApiClient } from './api'
import type { AccessTokenResponse, PushRequest } from './api/contracts'
import { AuthSessionManager } from './auth'
import { RelayNoteRepository } from './storage'

const USER_A = '11111111-1111-4111-8111-111111111111'
const USER_B = '22222222-2222-4222-8222-222222222222'
const NOTE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const NOTE_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const NOW = 1_800_000_000_000

let databaseCounter = 0
const repositories: RelayNoteRepository[] = []

function encode(value: unknown): string {
  return btoa(JSON.stringify(value))
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
}

function token(userId: string): AccessTokenResponse {
  return {
    access_token: `${encode({ alg: 'HS256' })}.${encode({ sub: userId, exp: NOW / 1000 + 1800 })}.signature`,
    token_type: 'bearer',
    expires_in: 1800,
  }
}

function repository(): RelayNoteRepository {
  const created = new RelayNoteRepository({
    dbName: `relaynote-app-${databaseCounter++}`,
  })
  repositories.push(created)
  return created
}

function manager(): AuthSessionManager {
  return new AuthSessionManager({ storage: sessionStorage, now: () => NOW })
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function flushHiddenEditor() {
  const visibility = vi
    .spyOn(document, 'visibilityState', 'get')
    .mockReturnValue('hidden')
  try {
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
  } finally {
    visibility.mockRestore()
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((complete) => {
    resolve = complete
  })
  return { promise, resolve }
}

function apiWith(
  handler: (path: string, init?: RequestInit) => Response | Promise<Response>,
): RelayNoteApiClient {
  const fetchImplementation: typeof fetch = (input, init) => {
    const path =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url
    return Promise.resolve(handler(path, init))
  }
  return new RelayNoteApiClient({
    fetchImplementation: vi.fn(fetchImplementation),
  })
}

async function seedWorkspace(
  localRepository: RelayNoteRepository,
  userId: string,
  email: string,
  noteId: string,
  title: string,
): Promise<void> {
  await localRepository.initializeWorkspace(userId, email)
  await localRepository.applyBootstrap(userId, {
    generation: TEST_SYNC_GENERATION,
    snapshot_sequence: 4,
    notes: [
      {
        id: noteId,
        title,
        content: `${title} content`,
        version: 2,
        created_at: '2026-11-20T10:00:00.000Z',
        updated_at: '2026-11-21T10:00:00.000Z',
      },
    ],
  })
}

beforeEach(() => {
  sessionStorage.clear()
  Object.defineProperty(navigator, 'onLine', {
    configurable: true,
    value: true,
  })
})

afterEach(async () => {
  await Promise.all(
    repositories.splice(0).map((entry) => entry.deleteDatabase()),
  )
})

describe('RelayNote application', () => {
  it('keeps a newer editor value visible when a preceding push is acknowledged', async () => {
    const local = repository()
    await seedWorkspace(local, USER_A, 'a@example.com', NOTE_A, 'Server title')
    await local.updateNote(USER_A, NOTE_A, {
      title: 'First edit',
      content: 'First payload',
    })
    const auth = manager()
    auth.establish(token(USER_A), 'a@example.com')
    const firstResponse = deferred<Response>()
    const nextLocalSave = deferred<void>()
    const nextAcknowledgment = deferred<void>()
    const applyPushResults = local.applyPushResults.bind(local)
    vi.spyOn(local, 'applyPushResults').mockImplementation(async (...args) => {
      const summary = await applyPushResults(...args)
      if (args[2].some((result) => result.noteVersion === 4))
        nextAcknowledgment.resolve()
      return summary
    })
    const update = local.updateNote.bind(local)
    vi.spyOn(local, 'updateNote').mockImplementation(async (...args) => {
      await nextLocalSave.promise
      return update(...args)
    })
    const sent: PushRequest['operations'] = []
    const api = apiWith((path, init) => {
      if (path.includes('/api/v1/sync/changes?'))
        return jsonResponse({
          changes: [],
          snapshot_sequence: 4,
          next_sequence: 4,
          has_more: false,
        })
      if (typeof init?.body !== 'string')
        throw new Error('Expected push payload')
      const request = JSON.parse(init.body) as PushRequest
      const operation = request.operations[0]!
      sent.push(operation)
      return sent.length === 1
        ? firstResponse.promise
        : jsonResponse({
            results: [
              {
                operation_id: operation.operation_id,
                outcome: 'applied',
                note_version: 4,
                sync_sequence: 6,
                replayed: false,
              },
            ],
          })
    })
    render(<App apiClient={api} repository={local} sessionManager={auth} />)
    const content = await screen.findByLabelText('Note content')
    await waitFor(() => expect(sent).toHaveLength(1))
    fireEvent.change(content, { target: { value: 'Newer unsaved text' } })
    try {
      await act(async () => {
        firstResponse.resolve(
          jsonResponse({
            results: [
              {
                operation_id: sent[0]!.operation_id,
                outcome: 'applied',
                note_version: 3,
                sync_sequence: 5,
                replayed: false,
              },
            ],
          }),
        )
        await firstResponse.promise
      })
      expect(await screen.findByText('Server version 3')).toBeInTheDocument()
      expect(content).toHaveValue('Newer unsaved text')
      expect(sent).toHaveLength(1)
    } finally {
      nextLocalSave.resolve()
    }
    // Flush the newer edit through the visibility lifecycle without waiting for
    // the autosave timer to compete with asynchronous IndexedDB acknowledgments.
    flushHiddenEditor()
    await act(() => nextAcknowledgment.promise)
    expect(await screen.findByText('Server version 4')).toBeInTheDocument()
    expect(sent[1]).toMatchObject({
      base_version: 3,
      content: 'Newer unsaved text',
    })
    expect(sent[1]?.operation_id).not.toBe(sent[0]?.operation_id)
    expect((await local.getNote(USER_A, NOTE_A))?.localState.content).toBe(
      'Newer unsaved text',
    )
  })

  it('retains unsaved input on a local write failure and can save it offline', async () => {
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      value: false,
    })
    const local = repository()
    await seedWorkspace(local, USER_A, 'a@example.com', NOTE_A, 'Server title')
    const auth = manager()
    auth.establish(token(USER_A), 'a@example.com')
    const failingWrite = vi
      .spyOn(local, 'updateNote')
      .mockRejectedValue(new Error('Local write failed'))
    const request = vi.fn(() => jsonResponse({}, 500))
    const user = userEvent.setup()
    render(
      <App
        apiClient={apiWith(request)}
        repository={local}
        sessionManager={auth}
      />,
    )
    const content = await screen.findByLabelText('Note content')
    fireEvent.change(content, { target: { value: 'Keep this unsaved text' } })
    flushHiddenEditor()

    const retry = await screen.findByRole(
      'button',
      { name: 'Retry local save' },
      { timeout: 4_000 },
    )
    expect(content).toHaveValue('Keep this unsaved text')
    expect(screen.getByText('Not saved')).toBeInTheDocument()
    expect(await local.listOperations(USER_A)).toEqual([])
    expect(request).not.toHaveBeenCalled()

    failingWrite.mockRestore()
    await user.click(retry)
    expect(await screen.findByText('Saved on this device')).toBeInTheDocument()
    expect(await local.listOperations(USER_A)).toEqual([
      expect.objectContaining({
        status: 'draft',
        content: 'Keep this unsaved text',
      }),
    ])
  })

  it('logs in, atomically bootstraps the workspace, and logs out', async () => {
    const localRepository = repository()
    const sessionManager = manager()
    const api = apiWith((path, init) => {
      if (path.endsWith('/api/v1/auth/login')) {
        expect(init?.body).toBeInstanceOf(URLSearchParams)
        return jsonResponse(token(USER_A))
      }
      if (path.endsWith('/api/v1/sync/bootstrap')) {
        expect(new Headers(init?.headers).get('Authorization')).toContain(
          'Bearer ',
        )
        return jsonResponse({
          generation: TEST_SYNC_GENERATION,
          snapshot_sequence: 17,
          notes: [
            {
              id: NOTE_A,
              title: 'Bootstrapped note',
              content: 'One consistent server snapshot',
              version: 3,
              created_at: '2026-11-20T10:00:00.000Z',
              updated_at: '2026-11-21T10:00:00.000Z',
            },
          ],
        })
      }
      throw new Error(`Unexpected request: ${path}`)
    })
    const user = userEvent.setup()
    render(
      <App
        apiClient={api}
        repository={localRepository}
        sessionManager={sessionManager}
      />,
    )

    await user.type(screen.getByLabelText('Email'), 'person@example.com')
    await user.type(
      screen.getByLabelText('Password'),
      'correct horse battery staple',
    )
    await user.click(screen.getByRole('button', { name: 'Sign in' }))

    expect(
      await screen.findByDisplayValue('Bootstrapped note'),
    ).toBeInTheDocument()
    expect(await localRepository.getSyncState(USER_A)).toMatchObject({
      cursor: 17,
      bootstrapComplete: true,
    })

    await user.click(screen.getByRole('button', { name: 'Sign out' }))
    expect(
      await screen.findByRole('heading', { name: 'Welcome back' }),
    ).toBeInTheDocument()
    expect(sessionStorage.length).toBe(0)
  })

  it('keeps account partitions hidden while switching users', async () => {
    const localRepository = repository()
    await seedWorkspace(
      localRepository,
      USER_A,
      'a@example.com',
      NOTE_A,
      'Only for A',
    )
    await seedWorkspace(
      localRepository,
      USER_B,
      'b@example.com',
      NOTE_B,
      'Only for B',
    )
    const sessionManager = manager()
    sessionManager.establish(token(USER_A), 'a@example.com')
    const api = apiWith((path) => {
      if (path.endsWith('/api/v1/auth/login'))
        return jsonResponse(token(USER_B))
      throw new Error(`Unexpected request: ${path}`)
    })
    const user = userEvent.setup()
    render(
      <App
        apiClient={api}
        repository={localRepository}
        sessionManager={sessionManager}
      />,
    )

    expect(await screen.findByDisplayValue('Only for A')).toBeInTheDocument()
    expect(screen.queryByText('Only for B')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Sign out' }))
    expect(screen.queryByText('Only for A')).not.toBeInTheDocument()

    await user.type(screen.getByLabelText('Email'), 'b@example.com')
    await user.type(
      screen.getByLabelText('Password'),
      'correct horse battery staple',
    )
    await user.click(screen.getByRole('button', { name: 'Sign in' }))
    expect(await screen.findByDisplayValue('Only for B')).toBeInTheDocument()
    expect(screen.queryByText('Only for A')).not.toBeInTheDocument()
  })

  it('persists offline creation and autosaved edits across a same-tab reload', async () => {
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      value: false,
    })
    const localRepository = repository()
    await localRepository.initializeWorkspace(USER_A, 'a@example.com')
    await localRepository.applyBootstrap(USER_A, {
      generation: TEST_SYNC_GENERATION,
      snapshot_sequence: 0,
      notes: [],
    })
    const sessionManager = manager()
    sessionManager.establish(token(USER_A), 'a@example.com')
    const api = apiWith((path) => {
      throw new Error(`Unexpected request while offline: ${path}`)
    })
    const user = userEvent.setup()
    const view = render(
      <App
        apiClient={api}
        repository={localRepository}
        sessionManager={sessionManager}
      />,
    )

    expect(await screen.findByText('Offline')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Create a note' }))
    const title = await screen.findByLabelText('Note title')
    await user.clear(title)
    await user.type(title, 'Offline field notes')
    await user.type(
      screen.getByLabelText('Note content'),
      'Retained without a network.',
    )

    await waitFor(
      async () => {
        const [saved] = await localRepository.listNotes(USER_A)
        expect(saved?.localState).toMatchObject({
          title: 'Offline field notes',
          content: 'Retained without a network.',
        })
      },
      { timeout: 2_000 },
    )
    const [operation] = await localRepository.listOperations(USER_A)
    expect(operation).toMatchObject({ type: 'create', status: 'draft' })

    view.unmount()
    render(
      <App
        apiClient={api}
        repository={localRepository}
        sessionManager={sessionManager}
      />,
    )
    expect(
      await screen.findByDisplayValue('Offline field notes'),
    ).toBeInTheDocument()
    expect(screen.getAllByText('Local only')).toHaveLength(2)
  })

  it('deletes an offline local-only note without creating a server deletion', async () => {
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      value: false,
    })
    const localRepository = repository()
    await localRepository.initializeWorkspace(USER_A, 'a@example.com')
    await localRepository.applyBootstrap(USER_A, {
      generation: TEST_SYNC_GENERATION,
      snapshot_sequence: 0,
      notes: [],
    })
    const sessionManager = manager()
    sessionManager.establish(token(USER_A), 'a@example.com')
    const user = userEvent.setup()
    render(
      <App
        apiClient={apiWith(() => jsonResponse({}, 500))}
        repository={localRepository}
        sessionManager={sessionManager}
      />,
    )

    await screen.findByText('Offline')
    await user.click(screen.getByRole('button', { name: 'Create a note' }))
    await screen.findByLabelText('Note title')
    await user.click(screen.getByRole('button', { name: 'Delete note' }))
    const confirmation = screen.getByRole('group', {
      name: 'Confirm note deletion',
    })
    await user.click(
      within(confirmation).getByRole('button', { name: 'Delete' }),
    )

    expect(await screen.findByText('No notes here yet.')).toBeInTheDocument()
    expect(await localRepository.listNotes(USER_A)).toEqual([])
    expect(await localRepository.listOperations(USER_A, true)).toEqual([])
  })

  it('clears an invalid session and never commits an unauthorized bootstrap', async () => {
    const localRepository = repository()
    const sessionManager = manager()
    const api = apiWith((path) => {
      if (path.endsWith('/api/v1/auth/login'))
        return jsonResponse(token(USER_A))
      if (path.endsWith('/api/v1/sync/bootstrap')) {
        return jsonResponse({ detail: 'Could not validate credentials' }, 401)
      }
      throw new Error(`Unexpected request: ${path}`)
    })
    const user = userEvent.setup()
    render(
      <App
        apiClient={api}
        repository={localRepository}
        sessionManager={sessionManager}
      />,
    )

    await user.type(screen.getByLabelText('Email'), 'person@example.com')
    await user.type(
      screen.getByLabelText('Password'),
      'correct horse battery staple',
    )
    await user.click(screen.getByRole('button', { name: 'Sign in' }))

    expect(
      await screen.findByRole('heading', { name: 'Welcome back' }),
    ).toBeInTheDocument()
    expect(sessionManager.get()).toBeNull()
    expect(await localRepository.listNotes(USER_A)).toEqual([])
    expect(
      (await localRepository.getSyncState(USER_A))?.bootstrapComplete,
    ).toBe(false)
  })

  it('pushes a durable local update and renders the acknowledged server version without moving the pull cursor', async () => {
    const localRepository = repository()
    await seedWorkspace(
      localRepository,
      USER_A,
      'a@example.com',
      NOTE_A,
      'Server title',
    )
    const queued = await localRepository.updateNote(USER_A, NOTE_A, {
      title: 'Durable local title',
      content: 'Ready for push',
    })
    const sessionManager = manager()
    sessionManager.establish(token(USER_A), 'a@example.com')
    const api = apiWith((path, init) => {
      if (!path.endsWith('/api/v1/sync/push')) {
        throw new Error(`Unexpected request: ${path}`)
      }
      if (typeof init?.body !== 'string')
        throw new Error('Expected a JSON request')
      const body = JSON.parse(init.body) as {
        operations: Array<Record<string, unknown>>
      }
      expect(body.operations).toEqual([
        {
          operation_id: queued.operation.operationId,
          type: 'update',
          note_id: NOTE_A,
          base_version: 2,
          title: 'Durable local title',
          content: 'Ready for push',
        },
      ])
      return jsonResponse({
        results: [
          {
            operation_id: queued.operation.operationId,
            outcome: 'applied',
            note_version: 3,
            sync_sequence: 5,
            replayed: false,
          },
        ],
      })
    })

    render(
      <App
        apiClient={api}
        repository={localRepository}
        sessionManager={sessionManager}
      />,
    )

    await waitFor(async () => {
      expect(
        (await localRepository.listOperations(USER_A, true))[0],
      ).toMatchObject({ status: 'applied' })
    })
    expect(await screen.findByText('Server version 3')).toBeInTheDocument()
    expect(screen.getAllByText('Synchronized').length).toBeGreaterThan(0)
    expect(await localRepository.getSyncState(USER_A)).toMatchObject({
      cursor: 4,
    })
  })

  it('reports the bootstrap size boundary without unsafe pagination or local mutation', async () => {
    const localRepository = repository()
    const sessionManager = manager()
    const requests: string[] = []
    const api = apiWith((path) => {
      requests.push(path)
      if (path.endsWith('/api/v1/auth/login'))
        return jsonResponse(token(USER_A))
      if (path.endsWith('/api/v1/sync/bootstrap')) {
        return jsonResponse(
          {
            detail: {
              code: 'bootstrap_too_large',
              message: 'The account is too large for one bootstrap response',
              max_notes: 500,
              max_bytes: 5_242_880,
            },
          },
          413,
        )
      }
      throw new Error(`Unexpected request: ${path}`)
    })
    const user = userEvent.setup()
    render(
      <App
        apiClient={api}
        repository={localRepository}
        sessionManager={sessionManager}
      />,
    )

    await user.type(screen.getByLabelText('Email'), 'person@example.com')
    await user.type(
      screen.getByLabelText('Password'),
      'correct horse battery staple',
    )
    await user.click(screen.getByRole('button', { name: 'Sign in' }))

    expect(
      await screen.findByRole('heading', { name: 'Workspace unavailable' }),
    ).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent(
      'larger than the safe bootstrap limit',
    )
    expect(
      requests.filter((path) => path.includes('/sync/bootstrap')),
    ).toHaveLength(1)
    expect(
      (await localRepository.getSyncState(USER_A))?.bootstrapComplete,
    ).toBe(false)
  })
})
