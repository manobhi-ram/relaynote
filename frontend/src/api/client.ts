import type {
  AccessTokenResponse,
  ApiNote,
  BootstrapLimitDetail,
  BootstrapResponse,
  LoginCredentials,
  NoteChange,
  PullPage,
  PullQuery,
  PushOperationResult,
  PushRequest,
  PushResponse,
  RegisteredUser,
  RegistrationInput,
} from './contracts'
import {
  ApiError,
  ApiRequestAbortedError,
  ApiTimeoutError,
  ApiUnavailableError,
  BootstrapTooLargeError,
  InvalidApiResponseError,
  OperationIdReusedError,
  SessionInvalidError,
  SyncCursorExpiredError,
  SyncRecoveryRequiredError,
} from './errors'

export const SYNC_GENERATION_HEADER = 'X-RelayNote-Sync-Generation'

export function isSyncGeneration(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      value,
    )
  )
}

function syncHeaders(
  token: string,
  generation?: string,
): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    ...(generation && { [SYNC_GENERATION_HEADER]: generation }),
  }
}

type FetchImplementation = typeof fetch

export interface ApiClientOptions {
  baseUrl?: string
  fetchImplementation?: FetchImplementation
  onSessionInvalid?: () => void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isUuid(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      value,
    )
  )
}

function isDateTime(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    Number.isFinite(Date.parse(value))
  )
}

function hasExactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  const actual = Object.keys(value).sort()
  const expected = [...keys].sort()
  return (
    actual.length === expected.length &&
    actual.every((key, index) => key === expected[index])
  )
}

function isPositiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 1
}

function isSequence(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0
}

function parseChange(value: unknown): NoteChange {
  if (
    !isRecord(value) ||
    !isPositiveInteger(value.sequence) ||
    !isUuid(value.note_id) ||
    !isPositiveInteger(value.note_version) ||
    !isDateTime(value.changed_at) ||
    !['created', 'updated', 'deleted'].some(
      (type) => type === value.change_type,
    )
  )
    throw new InvalidApiResponseError()
  return {
    sequence: value.sequence,
    note_id: value.note_id,
    note_version: value.note_version,
    changed_at: value.changed_at,
    change_type: value.change_type as NoteChange['change_type'],
  }
}

function parsePullPage(body: unknown, query: PullQuery): PullPage {
  if (
    !isRecord(body) ||
    !Array.isArray(body.changes) ||
    body.changes.length > query.limit ||
    !isSequence(body.next_sequence) ||
    !isSequence(body.snapshot_sequence) ||
    typeof body.has_more !== 'boolean'
  )
    throw new InvalidApiResponseError()
  const changes = body.changes.map(parseChange)
  const next = query.after_sequence + changes.length
  const bound = body.snapshot_sequence
  if (
    (query.snapshot_sequence !== undefined &&
      query.snapshot_sequence !== bound) ||
    changes.some(
      (change, index) => change.sequence !== query.after_sequence + index + 1,
    ) ||
    body.next_sequence !== next ||
    next > bound ||
    (body.has_more
      ? changes.length !== query.limit || next >= bound
      : next !== bound)
  )
    throw new InvalidApiResponseError()
  return {
    changes,
    next_sequence: next,
    snapshot_sequence: bound,
    has_more: body.has_more,
  }
}

function parseRegisteredUser(value: unknown): RegisteredUser {
  if (
    !isRecord(value) ||
    !isUuid(value.id) ||
    typeof value.email !== 'string' ||
    value.email.length === 0 ||
    !isDateTime(value.created_at)
  ) {
    throw new InvalidApiResponseError()
  }
  return { id: value.id, email: value.email, created_at: value.created_at }
}

function parseAccessToken(value: unknown): AccessTokenResponse {
  if (
    !isRecord(value) ||
    typeof value.access_token !== 'string' ||
    value.access_token.length === 0 ||
    value.token_type !== 'bearer' ||
    !Number.isSafeInteger(value.expires_in) ||
    (value.expires_in as number) <= 0
  ) {
    throw new InvalidApiResponseError()
  }
  return {
    access_token: value.access_token,
    token_type: value.token_type,
    expires_in: value.expires_in as number,
  }
}

function parseNote(value: unknown): ApiNote {
  if (
    !isRecord(value) ||
    !isUuid(value.id) ||
    typeof value.title !== 'string' ||
    typeof value.content !== 'string' ||
    !Number.isSafeInteger(value.version) ||
    (value.version as number) < 1 ||
    !isDateTime(value.created_at) ||
    !isDateTime(value.updated_at)
  ) {
    throw new InvalidApiResponseError()
  }
  return {
    id: value.id,
    title: value.title,
    content: value.content,
    version: value.version as number,
    created_at: value.created_at,
    updated_at: value.updated_at,
  }
}

function parseBootstrap(value: unknown): BootstrapResponse {
  if (
    !isRecord(value) ||
    !isSyncGeneration(value.generation) ||
    !Number.isSafeInteger(value.snapshot_sequence) ||
    (value.snapshot_sequence as number) < 0 ||
    !Array.isArray(value.notes)
  ) {
    throw new InvalidApiResponseError()
  }
  const notes = value.notes.map(parseNote)
  if (new Set(notes.map((note) => note.id)).size !== notes.length) {
    throw new InvalidApiResponseError()
  }
  return {
    generation: value.generation,
    snapshot_sequence: value.snapshot_sequence as number,
    notes,
  }
}

function parseBootstrapLimit(value: unknown): BootstrapLimitDetail | null {
  if (!isRecord(value) || !isRecord(value.detail)) return null
  const detail = value.detail
  if (
    detail.code !== 'bootstrap_too_large' ||
    typeof detail.message !== 'string' ||
    !Number.isSafeInteger(detail.max_notes) ||
    (detail.max_notes as number) < 1 ||
    !Number.isSafeInteger(detail.max_bytes) ||
    (detail.max_bytes as number) < 1
  ) {
    return null
  }
  return {
    code: 'bootstrap_too_large',
    message: detail.message,
    max_notes: detail.max_notes as number,
    max_bytes: detail.max_bytes as number,
  }
}

function parsePushResult(value: unknown): PushOperationResult {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, [
      'operation_id',
      'outcome',
      'note_version',
      'sync_sequence',
      'replayed',
    ]) ||
    !isUuid(value.operation_id) ||
    typeof value.replayed !== 'boolean'
  ) {
    throw new InvalidApiResponseError()
  }

  const common = {
    operation_id: value.operation_id,
    replayed: value.replayed,
  }
  if (
    value.outcome === 'applied' &&
    isPositiveInteger(value.note_version) &&
    isPositiveInteger(value.sync_sequence)
  ) {
    return {
      ...common,
      outcome: 'applied',
      note_version: value.note_version,
      sync_sequence: value.sync_sequence,
    }
  }
  if (
    value.outcome === 'conflict' &&
    isPositiveInteger(value.note_version) &&
    value.sync_sequence === null
  ) {
    return {
      ...common,
      outcome: 'conflict',
      note_version: value.note_version,
      sync_sequence: null,
    }
  }
  if (
    value.outcome === 'not_found' &&
    value.note_version === null &&
    value.sync_sequence === null
  ) {
    return {
      ...common,
      outcome: 'not_found',
      note_version: null,
      sync_sequence: null,
    }
  }
  throw new InvalidApiResponseError()
}

function parsePushResponse(value: unknown, request: PushRequest): PushResponse {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ['results']) ||
    !Array.isArray(value.results)
  ) {
    throw new InvalidApiResponseError()
  }
  const results = value.results.map(parsePushResult)
  if (
    results.length !== request.operations.length ||
    results.some(
      (result, index) =>
        result.operation_id !== request.operations[index]?.operation_id,
    )
  ) {
    throw new InvalidApiResponseError()
  }
  return { results }
}

function parseOperationIdReused(value: unknown): string | null {
  if (!isRecord(value) || !isRecord(value.detail)) return null
  const detail = value.detail
  return detail.code === 'operation_id_reused' && isUuid(detail.operation_id)
    ? detail.operation_id
    : null
}

function safeErrorMessage(value: unknown, fallback: string): string {
  if (
    isRecord(value) &&
    typeof value.detail === 'string' &&
    value.detail.length > 0 &&
    value.detail.length <= 300
  ) {
    return value.detail
  }
  return fallback
}

function throwIfRequestAborted(signal?: AbortSignal | null): void {
  if (!signal?.aborted) return
  const reason: unknown = signal.reason
  if (
    (reason instanceof Error || reason instanceof DOMException) &&
    reason.name === 'TimeoutError'
  ) {
    throw new ApiTimeoutError()
  }
  throw new ApiRequestAbortedError()
}

async function responseJson(
  response: Response,
  signal?: AbortSignal,
): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    throwIfRequestAborted(signal)
    throw new InvalidApiResponseError()
  }
}

function defaultApiBaseUrl(): string {
  const configured: unknown = import.meta.env.VITE_API_BASE_URL
  return typeof configured === 'string' ? configured.trim() : ''
}

export class RelayNoteApiClient {
  private readonly baseUrl: string
  private readonly fetchImplementation: FetchImplementation
  private readonly onSessionInvalid?: () => void

  constructor(options: ApiClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? defaultApiBaseUrl()).replace(/\/$/, '')
    this.fetchImplementation =
      options.fetchImplementation ?? globalThis.fetch.bind(globalThis)
    this.onSessionInvalid = options.onSessionInvalid
  }

  private async fetch(path: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetchImplementation(`${this.baseUrl}${path}`, init)
    } catch (error) {
      if (init.signal?.aborted) {
        if (error instanceof Error && error.name === 'TimeoutError')
          throw new ApiTimeoutError()
        throwIfRequestAborted(init.signal)
      }
      throw new ApiUnavailableError()
    }
  }

  private async reject(
    response: Response,
    fallback: string,
    syncSignal?: AbortSignal | null,
  ): Promise<never> {
    if (response.status === 401 || response.status === 403) {
      // Controllers verify the captured session before invalidating it.
      if (syncSignal === undefined) this.onSessionInvalid?.()
      throw new SessionInvalidError(response.status)
    }
    let payload: unknown = null
    try {
      payload = await response.json()
    } catch {
      throwIfRequestAborted(syncSignal)
    }
    if (response.status === 409) {
      if (
        isRecord(payload) &&
        isRecord(payload.detail) &&
        payload.detail.code === 'sync_generation_mismatch'
      ) {
        if (!isSyncGeneration(payload.detail.generation))
          throw new InvalidApiResponseError()
        throw new SyncRecoveryRequiredError(payload.detail.generation)
      }
      const operationId = parseOperationIdReused(payload)
      if (operationId) throw new OperationIdReusedError(operationId)
    }
    if (
      response.status === 428 &&
      isRecord(payload) &&
      isRecord(payload.detail) &&
      payload.detail.code === 'sync_generation_required'
    )
      throw new SyncRecoveryRequiredError()
    throw new ApiError(
      syncSignal === undefined ? safeErrorMessage(payload, fallback) : fallback,
      {
        status: response.status,
      },
    )
  }

  async register(input: RegistrationInput): Promise<RegisteredUser> {
    const response = await this.fetch('/api/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: input.email, password: input.password }),
    })
    if (!response.ok) await this.reject(response, 'Registration failed.')
    return parseRegisteredUser(await responseJson(response))
  }

  async login(credentials: LoginCredentials): Promise<AccessTokenResponse> {
    const body = new URLSearchParams()
    body.set('username', credentials.email)
    body.set('password', credentials.password)
    const response = await this.fetch('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    })
    if (response.status === 401) {
      throw new ApiError('Incorrect email or password', { status: 401 })
    }
    if (!response.ok) await this.reject(response, 'Sign in failed.')
    return parseAccessToken(await responseJson(response))
  }

  async bootstrap(
    accessToken: string,
    signal?: AbortSignal,
  ): Promise<BootstrapResponse> {
    const response = await this.fetch('/api/v1/sync/bootstrap', {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}` },
      ...(signal && { signal }),
    })
    if (response.status === 413) {
      const detail = parseBootstrapLimit(await responseJson(response, signal))
      if (!detail) throw new InvalidApiResponseError()
      throw new BootstrapTooLargeError(detail.max_notes, detail.max_bytes)
    }
    if (!response.ok)
      await this.reject(response, 'Workspace initialization failed.', signal)
    return parseBootstrap(await responseJson(response, signal))
  }

  async pullChanges(
    token: string,
    query: PullQuery,
    signal?: AbortSignal,
    generation?: string,
  ): Promise<PullPage> {
    const params = new URLSearchParams({
      after_sequence: String(query.after_sequence),
      limit: String(query.limit),
    })
    if (query.snapshot_sequence !== undefined)
      params.set('snapshot_sequence', String(query.snapshot_sequence))
    const response = await this.fetch(
      `/api/v1/sync/changes?${params.toString()}`,
      {
        method: 'GET',
        headers: syncHeaders(token, generation),
        signal,
      },
    )
    if (response.status === 410) {
      const body = await responseJson(response, signal)
      if (
        !isRecord(body) ||
        !isRecord(body.detail) ||
        body.detail.code !== 'sync_cursor_expired' ||
        body.detail.bootstrap_required !== true ||
        body.detail.provided !== query.after_sequence ||
        !isSequence(body.detail.minimum_valid_cursor) ||
        body.detail.minimum_valid_cursor <= query.after_sequence
      )
        throw new InvalidApiResponseError()
      throw new SyncCursorExpiredError(body.detail.minimum_valid_cursor)
    }
    if (!response.ok)
      await this.reject(
        response,
        'Could not fetch remote changes.',
        signal ?? null,
      )
    return parsePullPage(await responseJson(response, signal), query)
  }

  async getNote(
    token: string,
    noteId: string,
    signal?: AbortSignal,
    generation?: string,
  ): Promise<ApiNote | null> {
    const response = await this.fetch(
      `/api/v1/notes/${encodeURIComponent(noteId)}`,
      {
        method: 'GET',
        headers: syncHeaders(token, generation),
        signal,
      },
    )
    if (response.status === 404) {
      const body = await responseJson(response, signal)
      // Match the authenticated notes route's absence contract.
      if (!isRecord(body) || body.detail !== 'Note not found')
        throw new InvalidApiResponseError()
      return null
    }
    if (!response.ok)
      await this.reject(
        response,
        'Could not fetch the current note.',
        signal ?? null,
      )
    const note = parseNote(await responseJson(response, signal))
    if (note.id !== noteId) throw new InvalidApiResponseError()
    return note
  }

  async push(
    accessToken: string,
    payload: PushRequest,
    options: { signal?: AbortSignal; generation?: string } = {},
  ): Promise<PushResponse> {
    const response = await this.fetch('/api/v1/sync/push', {
      method: 'POST',
      headers: {
        ...syncHeaders(accessToken, options.generation),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: options.signal,
    })
    if (!response.ok)
      await this.reject(
        response,
        'Synchronization push failed.',
        options.signal ?? null,
      )
    return parsePushResponse(
      await responseJson(response, options.signal),
      payload,
    )
  }

  async recoveryReceipts(
    token: string,
    generation: string,
    payload: PushRequest,
  ): Promise<PushOperationResult[]> {
    const response = await this.fetch('/api/v1/sync/recovery/receipts', {
      method: 'POST',
      headers: {
        ...syncHeaders(token, generation),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    })
    if (!response.ok)
      await this.reject(response, 'Could not verify recovery receipts.', null)
    const body: unknown = await responseJson(response)
    if (!isRecord(body) || !Array.isArray(body.receipts))
      throw new InvalidApiResponseError()
    const known = new Set(
      payload.operations.map((operation) => operation.operation_id),
    )
    return body.receipts.map((entry: unknown) => {
      const receipt = parsePushResult(entry)
      if (!receipt.replayed || !known.delete(receipt.operation_id))
        throw new InvalidApiResponseError()
      return receipt
    })
  }
}
