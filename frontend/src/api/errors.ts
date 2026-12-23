export class ApiError extends Error {
  readonly status: number | null
  readonly code: string

  constructor(
    message: string,
    options: { status?: number | null; code?: string } = {},
  ) {
    super(message)
    this.name = 'ApiError'
    this.status = options.status ?? null
    this.code = options.code ?? 'api_error'
  }
}

export class ApiUnavailableError extends ApiError {
  constructor() {
    super('RelayNote is unavailable. Check your connection and try again.', {
      code: 'api_unavailable',
    })
    this.name = 'ApiUnavailableError'
  }
}

export class ApiRequestAbortedError extends ApiError {
  constructor() {
    super('The request was cancelled.', { code: 'request_aborted' })
    this.name = 'ApiRequestAbortedError'
  }
}

export class ApiTimeoutError extends ApiError {
  constructor() {
    super('RelayNote did not respond before the request timed out.', {
      code: 'request_timeout',
    })
    this.name = 'ApiTimeoutError'
  }
}

export class InvalidApiResponseError extends ApiError {
  constructor() {
    super('RelayNote returned an invalid response.', {
      code: 'invalid_api_response',
    })
    this.name = 'InvalidApiResponseError'
  }
}

export class SessionInvalidError extends ApiError {
  constructor(status: 401 | 403) {
    super('Your session has expired. Sign in again.', {
      status,
      code: 'session_invalid',
    })
    this.name = 'SessionInvalidError'
  }
}

export class BootstrapTooLargeError extends ApiError {
  readonly maxNotes: number
  readonly maxBytes: number

  constructor(maxNotes: number, maxBytes: number) {
    super(
      'This workspace is too large for the current one-snapshot bootstrap. Your existing local data was not changed.',
      { status: 413, code: 'bootstrap_too_large' },
    )
    this.name = 'BootstrapTooLargeError'
    this.maxNotes = maxNotes
    this.maxBytes = maxBytes
  }
}

export class OperationIdReusedError extends ApiError {
  readonly operationId: string

  constructor(operationId: string) {
    super('An operation ID was previously used with a different payload.', {
      status: 409,
      code: 'operation_id_reused',
    })
    this.name = 'OperationIdReusedError'
    this.operationId = operationId
  }
}

export class SyncCursorExpiredError extends ApiError {
  constructor(readonly minimumValidCursor: number) {
    super('Synchronization history expired. A new snapshot is required.', {
      status: 410,
      code: 'sync_cursor_expired',
    })
    this.name = 'SyncCursorExpiredError'
  }
}

export class SyncRecoveryRequiredError extends ApiError {
  constructor(readonly serverGeneration?: string) {
    super(
      'Synchronization needs recovery. Your local notes and operations are preserved.',
      {
        status: serverGeneration ? 409 : null,
        code: 'sync_recovery_required',
      },
    )
    this.name = 'SyncRecoveryRequiredError'
  }
}

export function isTransientApiError(error: unknown): boolean {
  if (
    error instanceof ApiUnavailableError ||
    error instanceof ApiTimeoutError
  ) {
    return true
  }
  return (
    error instanceof ApiError &&
    (error.status === 408 ||
      error.status === 429 ||
      (error.status !== null && error.status >= 500))
  )
}
