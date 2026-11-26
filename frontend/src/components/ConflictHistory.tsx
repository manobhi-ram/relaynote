import { useCallback, useEffect, useId, useRef, useState } from 'react'

import {
  CONFLICT_REASONS,
  conflictStatus,
  conflictText,
  filterConflictHistory,
  RESOLUTION_LABELS,
  type ConflictHistoryEntry,
} from '../domain/conflictHistory'
import type {
  ConflictRemoteEvidence,
  ConflictTextSource,
} from '../domain/models'

interface ConflictHistoryProps {
  load: () => Promise<ConflictHistoryEntry[]>
  revision: unknown
  onClose: () => void
  onRestore: (id: string, source: ConflictTextSource) => Promise<void>
  onCopy: (body: string) => Promise<void>
  onExport: (ids: string[]) => Promise<Blob>
  onRemove: (id: string) => Promise<void>
}

function Timestamp({ value }: { value?: string | null }) {
  if (!value || !Number.isFinite(Date.parse(value)))
    return <span>Unavailable</span>
  return <time dateTime={value}>{new Date(value).toLocaleString()}</time>
}

function RemoteEvidence({
  label,
  evidence,
}: {
  label: string
  evidence?: ConflictRemoteEvidence
}) {
  if (!evidence) return null
  return (
    <details className="history-evidence">
      <summary>{label}</summary>
      {evidence.state === 'absent' ? (
        <p>The original was unavailable when observed.</p>
      ) : (
        <>
          <p className="history-meta">Version {evidence.note.version}</p>
          <h4>{evidence.note.title}</h4>
          <p className="history-body" tabIndex={0}>
            {evidence.note.content || 'Empty text'}
          </p>
          <p className="history-meta">
            Server updated <Timestamp value={evidence.note.updated_at} />
          </p>
        </>
      )}
    </details>
  )
}

export function ConflictHistory({
  load,
  revision,
  onClose,
  onRestore,
  onCopy,
  onExport,
  onRemove,
}: ConflictHistoryProps) {
  const [entries, setEntries] = useState<ConflictHistoryEntry[]>([])
  const [loaded, setLoaded] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [filter, setFilter] = useState<'all' | 'open' | 'resolved'>('all')
  const [search, setSearch] = useState('')
  const [activeId, setActiveId] = useState<string | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [preparedExport, setPreparedExport] = useState<{
    file: Blob
    revision: unknown
  } | null>(null)
  const [source, setSource] = useState<ConflictTextSource>('original')
  const [confirmId, setConfirmId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [copyFallback, setCopyFallback] = useState<string | null>(null)
  const [reload, setReload] = useState(0)
  const headingId = useId()
  const detailId = useId()
  const heading = useRef<HTMLHeadingElement>(null)
  const detail = useRef<HTMLElement>(null)
  const manualCopy = useRef<HTMLTextAreaElement>(null)
  const exportFile =
    preparedExport?.revision === revision ? preparedExport?.file : undefined
  const attachExport = useCallback(
    (link: HTMLAnchorElement | null) => {
      if (!link || !exportFile) return
      const url = URL.createObjectURL(exportFile)
      link.href = url
      return () => URL.revokeObjectURL(url)
    },
    [exportFile],
  )

  useEffect(() => {
    heading.current?.focus()
  }, [])
  useEffect(() => {
    if (activeId) detail.current?.focus()
  }, [activeId])
  useEffect(() => {
    let current = true
    void load().then(
      (records) => {
        if (current) {
          setEntries(records)
          setLoaded(true)
        }
      },
      () => {
        if (current) {
          setFailure('Could not read conflict history. Refresh to retry.')
          setLoaded(true)
        }
      },
    )
    return () => {
      current = false
    }
  }, [load, revision, reload])

  const shown = filterConflictHistory(entries, filter, search)
  const exportIds = entries
    .filter(({ record }) => selected.has(record.conflictId))
    .map(({ record }) => record.conflictId)
  const active = entries.find(({ record }) => record.conflictId === activeId)
  const record = active?.record
  const text = record && conflictText(record, source)
  const copySource = record ? `${record.conflictId}:${source}` : null
  const showManualCopy = copySource !== null && copyFallback === copySource

  useEffect(() => {
    if (showManualCopy) {
      manualCopy.current?.focus()
      manualCopy.current?.select()
    }
  }, [showManualCopy])

  async function perform(action: () => Promise<void>, success: string | null) {
    if (busy) return
    setBusy(true)
    setMessage(null)
    setFailure(null)
    try {
      await action()
      setMessage(success)
    } catch (error) {
      setFailure(
        error instanceof Error
          ? error.message
          : 'The history action could not finish.',
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="history-view" aria-labelledby={headingId}>
      <header className="history-header">
        <h2 id={headingId} ref={heading} tabIndex={-1}>
          Conflict History
        </h2>
        <button className="text-button" onClick={onClose} type="button">
          Back to notes
        </button>
      </header>
      <p className="history-meta">
        These records are stored in this browser for your account.
      </p>
      <div className="history-controls">
        <label>
          Search conflicts{' '}
          <input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
        <label>
          Status
          <select
            value={filter}
            onChange={(event) => setFilter(event.target.value as typeof filter)}
          >
            <option value="all">All statuses</option>
            <option value="open">Open conflicts</option>
            <option value="resolved">Resolved conflicts</option>
          </select>
        </label>
        <button
          className="text-button"
          type="button"
          onClick={() => {
            setFailure(null)
            setPreparedExport(null)
            setReload((count) => count + 1)
          }}
        >
          Refresh history
        </button>
      </div>
      <div className="history-export">
        <button
          className="text-button"
          type="button"
          disabled={busy || exportIds.length === 0}
          onClick={() => {
            setPreparedExport(null)
            void perform(async () => {
              const file = await onExport(exportIds)
              setPreparedExport({ file, revision })
            }, null)
          }}
        >
          Export selected ({exportIds.length})
        </button>
        {exportFile && (
          <>
            <a
              className="text-button"
              ref={attachExport}
              download="relaynote-conflict-history.json"
            >
              Download conflict JSON
            </a>
            <p role="status">Conflict export prepared.</p>
          </>
        )}
        <p className="history-meta">
          Downloads can contain sensitive note text. Store or share them
          carefully.
        </p>
      </div>
      {message && <p role="status">{message}</p>}
      {failure && <p role="alert">{failure}</p>}
      {!loaded && <p role="status">Loading conflict history…</p>}
      {loaded && shown.length === 0 && (
        <p>
          {entries.length
            ? 'No conflicts match these filters.'
            : 'No conflict history saved in this browser yet.'}
        </p>
      )}
      <div className="history-layout">
        {shown.length > 0 && (
          <ul className="history-records" aria-label="Conflict records">
            {shown.map(({ record: row }) => (
              <li key={row.conflictId}>
                <input
                  type="checkbox"
                  aria-label={`Select ${row.localTitle ?? 'untitled record'} (${row.conflictId}) for export`}
                  checked={selected.has(row.conflictId)}
                  disabled={busy}
                  onChange={(event) => {
                    const checked = event.target.checked
                    setPreparedExport(null)
                    setSelected((old) => {
                      const next = new Set(old)
                      if (checked) next.add(row.conflictId)
                      else next.delete(row.conflictId)
                      return next
                    })
                  }}
                />
                <button
                  className="history-record"
                  type="button"
                  aria-expanded={activeId === row.conflictId}
                  aria-controls={
                    activeId === row.conflictId ? detailId : undefined
                  }
                  onClick={() => {
                    setActiveId(row.conflictId)
                    setConfirmId(null)
                    setSource(
                      row.localContent === undefined && row.resolution
                        ? 'reviewed'
                        : 'original',
                    )
                  }}
                >
                  <strong>
                    {row.localTitle ?? 'Original title unavailable'}
                  </strong>
                  <span>
                    {conflictStatus(row)} · {CONFLICT_REASONS[row.kind]}
                  </span>
                  <span>
                    <Timestamp value={row.createdAt} />
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
        {active && record && (
          <section
            id={detailId}
            ref={detail}
            tabIndex={-1}
            aria-label="Conflict details"
            className="history-details"
          >
            <h3>{record.localTitle ?? 'Original title unavailable'}</h3>
            <dl className="history-facts">
              <dt>Original note ID</dt>
              <dd>
                <code>{record.noteId}</code>
              </dd>
              <dt>Status</dt>
              <dd>{conflictStatus(record)}</dd>
              <dt>Reason</dt>
              <dd>{CONFLICT_REASONS[record.kind]}</dd>
              <dt>Local base version</dt>
              <dd>{record.baseVersion ?? 'Unavailable'}</dd>
              <dt>Observed server version</dt>
              <dd>{record.observedVersion ?? 'Unavailable'}</dd>
              <dt>Recorded</dt>
              <dd>
                <Timestamp value={record.createdAt} />
              </dd>
              {record.resolvedAt && (
                <>
                  <dt>Resolved</dt>
                  <dd>
                    <Timestamp value={record.resolvedAt} />
                  </dd>
                </>
              )}
              {record.resolution && (
                <>
                  <dt>Resolution choice</dt>
                  <dd>{RESOLUTION_LABELS[record.resolution.action]}</dd>
                </>
              )}
            </dl>
            <h4>Preserved local text</h4>
            {record.resolution && (
              <label>
                Text source
                <select
                  value={source}
                  onChange={(event) =>
                    setSource(event.target.value as ConflictTextSource)
                  }
                >
                  <option value="original">Original conflict text</option>
                  <option value="reviewed">Text reviewed at resolution</option>
                </select>
              </label>
            )}
            {text?.title !== undefined && (
              <p>
                <strong>{text.title}</strong>
              </p>
            )}
            <p className="history-body" tabIndex={0}>
              {text?.content === undefined
                ? 'No text was saved for this source.'
                : text.content || 'Empty text'}
            </p>
            {source === 'reviewed' && record.resolution && (
              <p className="history-meta">
                Local edit time{' '}
                <Timestamp value={record.resolution.source.updatedAt} />
              </p>
            )}
            <div className="history-actions">
              <button
                className="text-button"
                disabled={busy || text?.content === undefined}
                type="button"
                onClick={() => {
                  if (text?.content !== undefined)
                    void perform(async () => {
                      try {
                        await onCopy(text.content!)
                        setCopyFallback(null)
                      } catch (error) {
                        setCopyFallback(copySource)
                        manualCopy.current?.focus()
                        manualCopy.current?.select()
                        throw error
                      }
                    }, 'Copied local text to the clipboard.')
                }}
              >
                Copy text
              </button>
              <button
                className="primary-button"
                type="button"
                disabled={
                  busy ||
                  record.resolvedAt === null ||
                  text?.content === undefined
                }
                onClick={() =>
                  void perform(
                    () => onRestore(record.conflictId, source),
                    'Restored note opened.',
                  )
                }
              >
                {record.recovery?.[source]
                  ? 'Open or restore note'
                  : 'Restore as new note'}
              </button>
            </div>
            {showManualCopy && text?.content !== undefined && (
              <label className="history-manual-copy">
                Preserved text for manual copy
                <textarea
                  readOnly
                  ref={manualCopy}
                  rows={4}
                  value={text.content}
                />
              </label>
            )}
            {record.resolvedAt === null && (
              <p className="history-meta">
                Resolve the open conflict before restoring from history.
              </p>
            )}
            <RemoteEvidence
              label="Server evidence at conflict"
              evidence={record.remoteEvidence}
            />
            <RemoteEvidence
              label="Server state reviewed at resolution"
              evidence={record.resolution?.remote}
            />
            <RemoteEvidence
              label="Latest cached server state"
              evidence={active.latestCached}
            />
            {!record.remoteEvidence &&
              !record.resolution?.remote &&
              !active.latestCached && (
                <p className="history-meta">
                  No server comparison is available.
                </p>
              )}
            <div className="history-actions">
              <button
                className="text-button"
                type="button"
                disabled={busy || active.removalBlocked}
                onClick={() => setConfirmId(record.conflictId)}
              >
                Permanently remove evidence
              </button>
            </div>
            {active.removalBlocked && (
              <p className="history-meta">
                This evidence is still needed by an open conflict or pending
                operation.
              </p>
            )}
            {confirmId === record.conflictId && (
              <section
                aria-label="Confirm permanent removal"
                className="conflict-confirmation"
              >
                <p>
                  This permanently removes the selected record from this
                  browser. You will lose the ability to recover its text from
                  history. Existing notes and downloaded files remain.
                </p>
                <button
                  className="danger-button"
                  disabled={busy || active.removalBlocked}
                  type="button"
                  onClick={() =>
                    void perform(async () => {
                      await onRemove(record.conflictId)
                      setPreparedExport(null)
                      setActiveId(null)
                      setConfirmId(null)
                      setEntries((old) =>
                        old.filter(
                          ({ record: row }) =>
                            row.conflictId !== record.conflictId,
                        ),
                      )
                    }, 'Conflict evidence permanently removed.')
                  }
                >
                  Confirm permanent removal
                </button>
                <button
                  className="text-button"
                  type="button"
                  onClick={() => setConfirmId(null)}
                >
                  Cancel removal
                </button>
              </section>
            )}
          </section>
        )}
      </div>
    </section>
  )
}
