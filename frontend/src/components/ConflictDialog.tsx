import { useEffect, useId, useRef, useState } from 'react'

import type { ConflictRecord, ResolutionAction } from '../domain'
import type {
  ConflictReview,
  ResolutionResult,
} from '../sync/ConflictResolutionController'

interface ConflictDialogProps {
  noteId: string
  records: ConflictRecord[]
  online: boolean
  review: (noteId: string) => Promise<ConflictReview>
  resolve: (
    reviewed: ConflictReview,
    action: ResolutionAction,
  ) => Promise<ResolutionResult>
  onClose: () => void
  onSync: () => void
}

const reasons: Record<ConflictRecord['kind'], string> = {
  version_conflict:
    'Another device changed this note before your edit was accepted.',
  not_found:
    'The server could not find the original note when this edit was submitted.',
  remote_change: 'A change arrived while this note still had local edits.',
  operation_id_reused:
    'The server rejected an operation ID previously used for a different edit.',
  validation_error: 'The server rejected the submitted edit.',
}

export function ConflictDialog({
  noteId,
  records,
  online,
  review,
  resolve,
  onClose,
  onSync,
}: ConflictDialogProps) {
  const dialog = useRef<HTMLDialogElement>(null)
  const closeButton = useRef<HTMLButtonElement>(null)
  const cancelButton = useRef<HTMLButtonElement>(null)
  const confirmationTrigger = useRef<HTMLButtonElement>(null)
  const titleId = useId()
  const [comparison, setComparison] = useState<ConflictReview | null>(null)
  const [confirmation, setConfirmation] = useState<ResolutionAction | null>(
    null,
  )
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const record =
    records.find(
      (entry) => entry.conflictId === comparison?.conflict.conflictId,
    ) ?? comparison?.conflict
  const resolution = record?.resolution
  const changedAttempt =
    resolution?.state === 'failed' || resolution?.newerLocalEdits
      ? resolution.operationId
      : null
  const waiting = resolution?.state === 'resolving'
  const resolved = record !== undefined && record.resolvedAt !== null

  useEffect(() => {
    const element = dialog.current
    element?.showModal()
    closeButton.current?.focus()
    return () => {
      element?.close()
    }
  }, [])

  useEffect(() => {
    if (confirmation) cancelButton.current?.focus()
  }, [confirmation])

  useEffect(() => {
    let current = true
    void review(noteId).then(
      (data) => {
        if (current) setComparison(data)
      },
      (failure: unknown) => {
        if (current)
          setError(
            failure instanceof Error
              ? failure.message
              : 'Could not load the comparison.',
          )
      },
    )
    return () => {
      current = false
    }
  }, [noteId, review, refresh, changedAttempt])

  const submit = async (action: ResolutionAction) => {
    if (!comparison || busy || waiting || resolved) return
    setBusy(true)
    setError(null)
    try {
      const result = await resolve(comparison, action)
      setConfirmation(null)
      if (result.state === 'changed') {
        setComparison(result.review)
        setError(
          'The server version changed. Review the new comparison and confirm again.',
        )
      }
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : 'Could not complete the resolution.',
      )
    } finally {
      setBusy(false)
    }
  }

  const actionsDisabled =
    busy ||
    !online ||
    resolved ||
    waiting ||
    comparison?.refreshFailed ||
    comparison?.hasSubmission

  return (
    <dialog
      ref={dialog}
      className="conflict-dialog"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
    >
      <header className="conflict-heading">
        <h2 id={titleId}>Resolve conflict</h2>
        <button
          className="text-button"
          onClick={onClose}
          ref={closeButton}
          type="button"
        >
          Close comparison
        </button>
      </header>
      <p className="conflict-identity">
        Original note <code>{noteId}</code>
      </p>
      {error && <p role="alert">{error}</p>}
      {!comparison && !error && <p role="status">Loading comparison…</p>}
      {comparison && record && (
        <>
          <p>{reasons[record.kind]}</p>
          <div className="conflict-comparison">
            <section aria-label="Local version">
              <h3>Local version</h3>
              <p className="version-label">
                {record.baseVersion === null
                  ? 'Local change'
                  : `Originally based on version ${record.baseVersion}`}
                {comparison.local.deleted && ' · Local deletion request'}
              </p>
              {record.observedVersion !== null && (
                <p className="version-label">
                  Conflict reported at version {record.observedVersion}
                </p>
              )}
              <h4>{comparison.local.title}</h4>
              <p className="conflict-body" tabIndex={0}>
                {comparison.local.content || 'No note text.'}
              </p>
              {(record.localTitle !== undefined ||
                record.localContent !== undefined) &&
                (record.localTitle !== comparison.local.title ||
                  record.localContent !== comparison.local.content) && (
                  <details>
                    <summary>Original conflict evidence</summary>
                    <h4>{record.localTitle}</h4>
                    <p className="conflict-body" tabIndex={0}>
                      {record.localContent || 'No note text.'}
                    </p>
                  </details>
                )}
            </section>
            <section aria-label="Server version">
              <h3>Server version</h3>
              {comparison.server ? (
                <>
                  <p className="version-label">
                    Version {comparison.server.version}
                    {comparison.refreshFailed && ' · Last available'}
                  </p>
                  <h4>{comparison.server.title}</h4>
                  <p className="conflict-body" tabIndex={0}>
                    {comparison.server.content || 'No note text.'}
                  </p>
                </>
              ) : (
                <p>
                  {comparison.server === null
                    ? 'The original note was deleted or is no longer available on the server.'
                    : 'Server version unavailable. Refresh the comparison when online.'}
                </p>
              )}
            </section>
          </div>
          {resolution?.state === 'failed' && (
            <p role="alert">
              {resolution.failure === 'conflict'
                ? 'The server changed before your resolution could be applied. Your local text is still available.'
                : resolution.failure === 'not_found'
                  ? 'The original is no longer available. You can save the local version as a new note.'
                  : 'The server rejected the resolution. Your local text is still available.'}
            </p>
          )}
          {resolved && (
            <p role="status">
              {resolution?.action === 'copy_local'
                ? 'The new note is synchronized. Conflict resolved.'
                : resolution?.action === 'use_server'
                  ? 'Used the server version. Conflict resolved.'
                  : 'The local version is synchronized. Conflict resolved.'}
            </p>
          )}
          {resolution?.newerLocalEdits && !resolved && (
            <p role="status">
              The copy is synchronized. Newer local edits still need a decision.
            </p>
          )}
          {waiting && (
            <p role="status">
              Waiting for the server acknowledgment. Your local text is still
              available.
            </p>
          )}
          {!waiting && !resolved && comparison.hasSubmission && (
            <p role="status">
              Sync the earlier submission before resolving this conflict.
            </p>
          )}
          {!resolved && comparison.refreshFailed && (
            <p role="status">
              Could not refresh the server version. Reconnect or refresh to
              continue.
            </p>
          )}
          {!resolved && (
            <>
              {confirmation && (
                <section
                  className="conflict-confirmation"
                  aria-label="Confirm resolution"
                >
                  <p>
                    {confirmation === 'use_server'
                      ? 'Using the server version discards the local edit from the workspace. If the original was deleted, the note will be removed from your active notes.'
                      : 'Apply this local title and text to the server version shown above. A newer server edit will require another decision.'}
                  </p>
                  <button
                    className={
                      confirmation === 'use_server'
                        ? 'danger-button'
                        : 'primary-button'
                    }
                    disabled={
                      actionsDisabled ||
                      (confirmation === 'apply_local' && !comparison.server)
                    }
                    onClick={() => void submit(confirmation)}
                    type="button"
                  >
                    {confirmation === 'use_server'
                      ? 'Confirm use server version'
                      : 'Confirm apply local version'}
                  </button>
                  <button
                    className="text-button"
                    onClick={() => {
                      setConfirmation(null)
                      confirmationTrigger.current?.focus()
                    }}
                    ref={cancelButton}
                    type="button"
                  >
                    Cancel confirmation
                  </button>
                </section>
              )}
              <div className="conflict-actions">
                <button
                  className="text-button"
                  type="button"
                  disabled={actionsDisabled}
                  onClick={(event) => {
                    confirmationTrigger.current = event.currentTarget
                    setConfirmation('use_server')
                  }}
                >
                  Use server version
                </button>
                <button
                  className="primary-button"
                  type="button"
                  disabled={actionsDisabled}
                  onClick={() => void submit('copy_local')}
                >
                  Save local version as a new note
                </button>
                <button
                  className="text-button"
                  type="button"
                  disabled={actionsDisabled || !comparison.server}
                  onClick={(event) => {
                    confirmationTrigger.current = event.currentTarget
                    setConfirmation('apply_local')
                  }}
                >
                  Apply local version to server
                </button>
              </div>
            </>
          )}
        </>
      )}
      <footer className="conflict-actions">
        {!resolved && (
          <button
            className="text-button"
            disabled={busy}
            type="button"
            onClick={() => {
              setError(null)
              setConfirmation(null)
              setRefresh(refresh + 1)
            }}
          >
            Refresh comparison
          </button>
        )}
        {online && (waiting || comparison?.hasSubmission) && (
          <button className="text-button" type="button" onClick={onSync}>
            Retry synchronization
          </button>
        )}
        {busy && <span role="status">Checking the latest version…</span>}
      </footer>
    </dialog>
  )
}
