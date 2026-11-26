import { LogoutIcon, PlusIcon, SearchIcon } from './icons'
import { StatusBadge, type NoteDisplayStatus } from './StatusBadge'

export interface NoteListItem {
  id: string
  title: string
  content: string
  updatedAt: string
  status: NoteDisplayStatus
}

export interface NotesSidebarProps {
  accountEmail: string
  notes: NoteListItem[]
  selectedNoteId: string | null
  searchQuery: string
  disabled?: boolean
  onCreate: () => void
  onLogout: () => void
  onSearchChange: (query: string) => void
  onSelect: (noteId: string) => void
}

function preview(content: string): string {
  const oneLine = content.replace(/\s+/g, ' ').trim()
  return oneLine || 'No additional text'
}

function displayDate(value: string): string {
  const timestamp = Date.parse(value)
  if (Number.isNaN(timestamp)) return 'Recently edited'
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
  }).format(timestamp)
}

export function NotesSidebar({
  accountEmail,
  notes,
  selectedNoteId,
  searchQuery,
  disabled = false,
  onCreate,
  onLogout,
  onSearchChange,
  onSelect,
}: NotesSidebarProps) {
  return (
    <aside className="notes-sidebar" aria-label="Notes navigation">
      <div className="notes-sidebar__top">
        <div>
          <p className="eyebrow">Workspace</p>
          <h1>Your notes</h1>
        </div>
        <button
          aria-label="Create a note"
          className="icon-button icon-button--accent"
          disabled={disabled}
          onClick={onCreate}
          title="New note (Ctrl or Command + N)"
          type="button"
        >
          <PlusIcon />
        </button>
      </div>

      <label className="search-field">
        <span className="visually-hidden">Search notes</span>
        <SearchIcon />
        <input
          disabled={disabled}
          onChange={(event) => onSearchChange(event.target.value)}
          placeholder="Search notes"
          type="search"
          value={searchQuery}
        />
      </label>

      <div className="notes-sidebar__summary" aria-live="polite">
        {notes.length} {notes.length === 1 ? 'note' : 'notes'}
      </div>

      <nav className="notes-list" aria-label="Notes">
        {notes.length === 0 ? (
          <div className="sidebar-empty">
            <p>
              {searchQuery
                ? 'No notes match your search.'
                : 'No notes here yet.'}
            </p>
            {!searchQuery && (
              <button
                className="text-button"
                disabled={disabled}
                onClick={onCreate}
                type="button"
              >
                Create your first note
              </button>
            )}
          </div>
        ) : (
          <ul>
            {notes.map((note) => (
              <li key={note.id}>
                <button
                  aria-current={selectedNoteId === note.id ? 'page' : undefined}
                  className={
                    selectedNoteId === note.id
                      ? 'note-row note-row--selected'
                      : 'note-row'
                  }
                  disabled={disabled}
                  onClick={() => onSelect(note.id)}
                  type="button"
                >
                  <span className="note-row__heading">
                    <strong>{note.title || 'Untitled note'}</strong>
                    <time dateTime={note.updatedAt}>
                      {displayDate(note.updatedAt)}
                    </time>
                  </span>
                  <span className="note-row__preview">
                    {preview(note.content)}
                  </span>
                  <StatusBadge compact status={note.status} />
                </button>
              </li>
            ))}
          </ul>
        )}
      </nav>

      <div className="account-card">
        <span className="account-card__avatar" aria-hidden="true">
          {accountEmail.slice(0, 1).toUpperCase()}
        </span>
        <span className="account-card__identity">
          <small>Signed in as</small>
          <strong title={accountEmail}>{accountEmail}</strong>
        </span>
        <button
          aria-label="Sign out"
          className="icon-button"
          onClick={onLogout}
          title="Sign out"
          type="button"
        >
          <LogoutIcon />
        </button>
      </div>
    </aside>
  )
}
