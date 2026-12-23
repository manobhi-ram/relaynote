import { TEST_SYNC_GENERATION } from '../test/syncGeneration'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { RelayNoteApiClient } from './client'
import type { PushRequest } from './contracts'
import {
  ApiError,
  ApiRequestAbortedError,
  ApiTimeoutError,
  BootstrapTooLargeError,
  InvalidApiResponseError,
  OperationIdReusedError,
  SessionInvalidError,
  isTransientApiError,
} from './errors'

const USER_ID = '11111111-1111-4111-8111-111111111111'
const NOTE_ID = '22222222-2222-4222-8222-222222222222'
const OPERATION_ID = '33333333-3333-4333-8333-333333333333'

const pushRequest: PushRequest = {
  operations: [
    {
      operation_id: OPERATION_ID,
      type: 'create',
      note_id: NOTE_ID,
      title: 'Offline note',
      content: 'Durable body',
    },
  ],
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

describe('RelayNoteApiClient', () => {
  let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>

  beforeEach(() => {
    fetchMock = vi.fn<typeof fetch>()
  })

  afterEach(() => vi.unstubAllGlobals())

  it('binds the browser fetch implementation to the global object', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        access_token: 'header.payload.signature',
        token_type: 'bearer',
        expires_in: 1800,
      }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const client = new RelayNoteApiClient()

    await client.login({
      email: 'person@example.com',
      password: 'long password',
    })

    expect(fetchMock.mock.instances[0]).toBe(globalThis)
  })

  it('uses the implemented JSON registration contract', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(
        {
          id: USER_ID,
          email: 'person@example.com',
          created_at: '2026-11-22T12:00:00Z',
        },
        201,
      ),
    )
    const client = new RelayNoteApiClient({
      baseUrl: 'https://relaynote.test/',
      fetchImplementation: fetchMock,
    })

    await expect(
      client.register({
        email: 'person@example.com',
        password: 'correct horse battery',
      }),
    ).resolves.toMatchObject({ id: USER_ID, email: 'person@example.com' })

    expect(fetchMock).toHaveBeenCalledOnce()
    const [url, options] = fetchMock.mock.calls[0]!
    expect(url).toBe('https://relaynote.test/api/v1/auth/register')
    expect(options).toMatchObject({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    })
    expect(JSON.parse(options?.body as string)).toEqual({
      email: 'person@example.com',
      password: 'correct horse battery',
    })
  })

  it('encodes login using OAuth form fields rather than JSON', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        access_token: 'header.payload.signature',
        token_type: 'bearer',
        expires_in: 1800,
      }),
    )
    const client = new RelayNoteApiClient({ fetchImplementation: fetchMock })

    await client.login({
      email: 'person+notes@example.com',
      password: 'with spaces & symbols',
    })

    const [url, options] = fetchMock.mock.calls[0]!
    expect(url).toBe('/api/v1/auth/login')
    expect(options?.headers).toEqual({
      'Content-Type': 'application/x-www-form-urlencoded',
    })
    const body = options?.body as URLSearchParams
    expect(body.get('username')).toBe('person+notes@example.com')
    expect(body.get('password')).toBe('with spaces & symbols')
  })

  it('reports a rejected login without treating it as an expired bearer session', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ detail: 'Incorrect email or password' }, 401),
    )
    const onSessionInvalid = vi.fn()
    const client = new RelayNoteApiClient({
      fetchImplementation: fetchMock,
      onSessionInvalid,
    })
    await expect(
      client.login({
        email: 'person@example.com',
        password: 'incorrect test password',
      }),
    ).rejects.toMatchObject({
      status: 401,
      message: 'Incorrect email or password',
    })
    expect(onSessionInvalid).not.toHaveBeenCalled()
  })

  it('validates and returns the exact bootstrap snapshot', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        generation: TEST_SYNC_GENERATION,
        snapshot_sequence: 17,
        notes: [
          {
            id: NOTE_ID,
            title: 'A note',
            content: 'Private body',
            version: 3,
            created_at: '2026-11-21T12:00:00Z',
            updated_at: '2026-11-22T12:00:00Z',
          },
        ],
      }),
    )
    const client = new RelayNoteApiClient({ fetchImplementation: fetchMock })

    await expect(client.bootstrap('secret-token')).resolves.toMatchObject({
      generation: TEST_SYNC_GENERATION,
      snapshot_sequence: 17,
      notes: [{ id: NOTE_ID, version: 3 }],
    })
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/sync/bootstrap', {
      method: 'GET',
      headers: { Authorization: 'Bearer secret-token' },
    })
  })

  it('reports the bootstrap size contract without attempting pagination', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(
        {
          detail: {
            code: 'bootstrap_too_large',
            message: 'The account is too large for one bootstrap response',
            max_notes: 500,
            max_bytes: 5_242_880,
          },
        },
        413,
      ),
    )
    const client = new RelayNoteApiClient({ fetchImplementation: fetchMock })

    const error = await client
      .bootstrap('secret-token')
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(BootstrapTooLargeError)
    expect(error).toMatchObject({ maxNotes: 500, maxBytes: 5_242_880 })
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it.each([401, 403] as const)(
    'invalidates the local session on HTTP %s',
    async (status) => {
      fetchMock.mockResolvedValue(jsonResponse({ detail: 'ignored' }, status))
      const onSessionInvalid = vi.fn()
      const client = new RelayNoteApiClient({
        fetchImplementation: fetchMock,
        onSessionInvalid,
      })

      await expect(client.bootstrap('expired-token')).rejects.toBeInstanceOf(
        SessionInvalidError,
      )
      expect(onSessionInvalid).toHaveBeenCalledOnce()
    },
  )

  it('rejects malformed or duplicate bootstrap data before persistence sees it', async () => {
    const malformed = {
      generation: TEST_SYNC_GENERATION,
      snapshot_sequence: 2,
      notes: [
        {
          id: NOTE_ID,
          title: 'first',
          content: '',
          version: 1,
          created_at: '2026-11-22T12:00:00Z',
          updated_at: '2026-11-22T12:00:00Z',
        },
        {
          id: NOTE_ID,
          title: 'duplicate',
          content: '',
          version: 1,
          created_at: '2026-11-22T12:00:00Z',
          updated_at: '2026-11-22T12:00:00Z',
        },
      ],
    }
    fetchMock.mockResolvedValue(jsonResponse(malformed))
    const client = new RelayNoteApiClient({ fetchImplementation: fetchMock })

    await expect(client.bootstrap('token')).rejects.toBeInstanceOf(
      InvalidApiResponseError,
    )
  })

  it('posts the exact push contract and validates outcome semantics', async () => {
    const abortController = new AbortController()
    fetchMock.mockResolvedValue(
      jsonResponse({
        results: [
          {
            operation_id: OPERATION_ID,
            outcome: 'applied',
            note_version: 1,
            sync_sequence: 9,
            replayed: false,
          },
        ],
      }),
    )
    const client = new RelayNoteApiClient({ fetchImplementation: fetchMock })

    await expect(
      client.push('access-token', pushRequest, {
        signal: abortController.signal,
      }),
    ).resolves.toEqual({
      results: [
        {
          operation_id: OPERATION_ID,
          outcome: 'applied',
          note_version: 1,
          sync_sequence: 9,
          replayed: false,
        },
      ],
    })
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/sync/push', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer access-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(pushRequest),
      signal: abortController.signal,
    })
  })

  it.each([
    {
      results: [
        {
          operation_id: OPERATION_ID,
          outcome: 'applied',
          note_version: 1,
          sync_sequence: null,
          replayed: false,
        },
      ],
    },
    {
      results: [
        {
          operation_id: OPERATION_ID,
          outcome: 'not_found',
          note_version: 1,
          sync_sequence: null,
          replayed: false,
        },
      ],
    },
    {
      results: [
        {
          operation_id: '44444444-4444-4444-8444-444444444444',
          outcome: 'conflict',
          note_version: 2,
          sync_sequence: null,
          replayed: false,
        },
      ],
    },
    {
      results: [
        {
          operation_id: OPERATION_ID,
          outcome: 'applied',
          note_version: 1,
          sync_sequence: 1,
          replayed: false,
          unexpected: true,
        },
      ],
    },
  ])('rejects malformed or mismatched push results', async (body) => {
    fetchMock.mockResolvedValue(jsonResponse(body))
    const client = new RelayNoteApiClient({ fetchImplementation: fetchMock })

    await expect(client.push('token', pushRequest)).rejects.toBeInstanceOf(
      InvalidApiResponseError,
    )
  })

  it('returns a typed permanent error for operation ID reuse', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(
        {
          detail: {
            code: 'operation_id_reused',
            message:
              'operation_id was previously used with a different request',
            operation_id: OPERATION_ID,
          },
        },
        409,
      ),
    )
    const client = new RelayNoteApiClient({ fetchImplementation: fetchMock })

    const error = await client
      .push('token', pushRequest)
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(OperationIdReusedError)
    expect(error).toMatchObject({
      code: 'operation_id_reused',
      operationId: OPERATION_ID,
    })
  })

  it.each([
    ['TimeoutError', ApiTimeoutError],
    ['AbortError', ApiRequestAbortedError],
  ] as const)(
    'distinguishes %s from network unavailability',
    async (name, expected) => {
      const abortController = new AbortController()
      abortController.abort(new DOMException('stopped', name))
      fetchMock.mockRejectedValue(new DOMException('stopped', name))
      const client = new RelayNoteApiClient({ fetchImplementation: fetchMock })

      await expect(
        client.push('token', pushRequest, { signal: abortController.signal }),
      ).rejects.toBeInstanceOf(expected)
    },
  )

  it('classifies timeout, network, rate-limit, and server failures as transient', async () => {
    for (const status of [408, 429, 503]) {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ detail: 'temporary' }, status),
      )
      const client = new RelayNoteApiClient({ fetchImplementation: fetchMock })
      const error = await client
        .push('token', pushRequest)
        .catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(ApiError)
      expect(isTransientApiError(error)).toBe(true)
    }
    expect(isTransientApiError(new OperationIdReusedError(OPERATION_ID))).toBe(
      false,
    )
  })

  it('reports a timeout while reading the response body as a transient failure', async () => {
    const abortController = new AbortController()
    const response = jsonResponse({})
    vi.spyOn(response, 'json').mockImplementation(() => {
      const reason = new DOMException('Deadline reached', 'TimeoutError')
      abortController.abort(reason)
      return Promise.reject(reason)
    })
    fetchMock.mockResolvedValue(response)
    const client = new RelayNoteApiClient({ fetchImplementation: fetchMock })

    await expect(
      client.push('token', pushRequest, { signal: abortController.signal }),
    ).rejects.toBeInstanceOf(ApiTimeoutError)
  })

  it('leaves push authentication invalidation to the owner-aware controller', async () => {
    const onSessionInvalid = vi.fn()
    fetchMock.mockResolvedValue(jsonResponse({ detail: 'Unauthorized' }, 401))
    const client = new RelayNoteApiClient({
      fetchImplementation: fetchMock,
      onSessionInvalid,
    })

    await expect(client.push('old-token', pushRequest)).rejects.toBeInstanceOf(
      SessionInvalidError,
    )
    expect(onSessionInvalid).not.toHaveBeenCalled()
  })
})
