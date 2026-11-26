import { useState } from 'react'

import { NoteIcon, PlusIcon, TrashIcon } from './icons'
import { StatusBadge, type SaveStatus } from './StatusBadge'

export interface EditableNote {
  id: string
  title: string
  content: string
  updatedAt: string
  serverVersion: number | null
  serverAbsent?: boolean
}

export interface NoteEditorProps {
  note: EditableNote | null
  saveStatus: SaveStatus
  error?: string | null
  disabled?: boolean
  onChange: (draft: { title: string; content: string }) => void
  onCreate: () => void
  onDelete: (noteId: string) => void
  onRetrySave?: () => void
  onResolveConflict?: () => void
}

export function NoteEditor({
  note,
  saveStatus,
  error = null,
  disabled = false,
  onChange,
  onCreate,
  onDelete,
  onRetrySave,
  onResolveConflict,
}: NoteEditorProps) {
  const [confirmDeleteFor, setConfirmDeleteFor] = useState<string | null>(null)

  if (!note) {
    return (
      <section className="editor-empty" aria-labelledby="empty-editor-heading">
        <span className="editor-empty__icon">
          <NoteIcon />
        </span>
        <p className="eyebrow">A quiet place for your ideas</p>
        <h2 id="empty-editor-heading">Select a note to begin</h2>
        <p>
          Choose one from the list, or make a new note that will stay available
          on this device.
        </p>
        <button
          className="primary-button"
          disabled={disabled}
          onClick={onCreate}
          type="button"
        >
          <PlusIcon />
          New note
        </button>
      </section>
    )
  }

  const changeTitle = (title: string) =>
    onChange({ title, content: note.content })
  const changeContent = (content: string) =>
    onChange({ title: note.title, content })

  return (
    <article className="note-editor">
      <header className="note-editor__toolbar">
        <div className="editor-status" aria-live="polite">
          <StatusBadge status={saveStatus} />
          {note.serverAbsent ? (
            <span className="version-label">Deleted on server</span>
          ) : (
            note.serverVersion !== null && (
              <span className="version-label">
                Server version {note.serverVersion}
              </span>
            )
          )}
        </div>
        {onResolveConflict ? (
          <button
            className="text-button"
            onClick={onResolveConflict}
            type="button"
          >
            Resolve conflict
          </button>
        ) : confirmDeleteFor === note.id ? (
          <div
            className="delete-confirm"
            role="group"
            aria-label="Confirm note deletion"
          >
            <span>Delete this note?</span>
            <button
              className="text-button"
              onClick={() => setConfirmDeleteFor(null)}
              type="button"
            >
              Keep
            </button>
            <button
              className="danger-button"
              disabled={disabled}
              onClick={() => onDelete(note.id)}
              type="button"
            >
              Delete
            </button>
          </div>
        ) : (
          <button
            aria-label="Delete note"
            className="icon-button icon-button--danger"
            disabled={disabled}
            onClick={() => setConfirmDeleteFor(note.id)}
            title="Delete note"
            type="button"
          >
            <TrashIcon />
          </button>
        )}
      </header>

      {error && (
        <div className="notice notice--error editor-notice" role="alert">
          {error}
          {onRetrySave && (
            <button className="text-button" onClick={onRetrySave} type="button">
              Retry local save
            </button>
          )}
        </div>
      )}

      <div className="note-editor__canvas">
        <label className="visually-hidden" htmlFor={`note-title-${note.id}`}>
          Note title
        </label>
        <input
          className="note-title-input"
          disabled={disabled}
          id={`note-title-${note.id}`}
          maxLength={200}
          onChange={(event) => changeTitle(event.target.value)}
          placeholder="Note title"
          value={note.title}
        />
        <div className="note-meta">
          <time dateTime={note.updatedAt}>
            Edited{' '}
            {new Intl.DateTimeFormat(undefined, {
              dateStyle: 'medium',
              timeStyle: 'short',
            }).format(new Date(note.updatedAt))}
          </time>
          <span>{note.content.length.toLocaleString()} characters</span>
        </div>
        <label className="visually-hidden" htmlFor={`note-content-${note.id}`}>
          Note content
        </label>
        <textarea
          className="note-content-input"
          disabled={disabled}
          id={`note-content-${note.id}`}
          maxLength={100_000}
          onChange={(event) => changeContent(event.target.value)}
          placeholder="Start writing…"
          spellCheck="true"
          value={note.content}
        />
      </div>
    </article>
  )
}
