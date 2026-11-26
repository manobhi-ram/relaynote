# Conflict history and recovery

Open **Conflict History** from the workspace header. Filter by open or resolved status, or search
the title, ID, preserved text, or reason. Open a record to inspect the original note ID, the
versions and timestamps that were recorded, and the resolution choice when available. An open
record can be inspected, copied, or exported. Resolve it from the note editor before restoring or
permanently removing it from history.

## Recovering a note

Use **Copy text** to copy the selected source to the device clipboard. If the browser denies
clipboard access, select the text and use the browser’s copy command. The original conflict text
and the local text reviewed during resolution may differ. Choose the source you want to recover.

**Restore as new note** creates a separate note and create operation with fresh UUIDs. The note
appears immediately in the local workspace, including when offline or when the original note
was deleted. The normal push queue sends the new note on reconnect. Restoration preserves the
archive, leaves the original note untouched, and creates a new note history with its own versions
and timestamps.

Each record and text source remembers the restored note. Reopening it or retrying after a reload
selects that note while it remains available. After the earlier copy is removed and its pending
operations settle, another explicit restore can create a fresh copy. A title missing from an
archive is displayed as unavailable. A restored note gets the title “Recovered note” in that case.

## JSON export

Select one or more records with the export checkboxes and choose **Export selected**. Activate
**Download conflict JSON** when the file is ready. Selection persists when you change filters.
RelayNote builds the JSON locally, downloads it as
`relaynote-conflict-history.json`, and sends no export data to a server. A file can contain
private plaintext note bodies. Store or share it with care.

Version 1 uses the following fields.

| Field                                                                               | Contents                                                                                          |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `format`, `schema_version`, `exported_at`                                           | `relaynote-conflict-history`, version `1`, and the actual file generation time                    |
| `conflicts[]`                                                                       | Exactly the selected records for the active account                                               |
| `conflict_id`, `original_note_id`, `original_operation_id`                          | Stored identifiers for the event and original intent                                              |
| `reason`, `status`, `base_version`, `observed_version`, `created_at`, `resolved_at` | Stored conflict and lifecycle metadata. A null resolution time means the record is open           |
| `local`                                                                             | Preserved original title and content when recorded                                                |
| `resolution`                                                                        | Recorded choice, state, failure, operation and target IDs when known, and the reviewed local text |
| `remote`                                                                            | Optional `archived_at_conflict`, `reviewed_at_resolution`, and `latest_cached` comparisons        |

Each remote comparison has `state: "present"` and a note with its stored body, version, and
timestamps, or `state: "absent"` when the original was unavailable. Missing evidence is omitted.
The latest cached state can differ from either archived comparison. Exports use a validated
field allowlist that excludes session, account credentials, and authentication data. The file is
for inspection or an independent backup. RelayNote has no history import workflow.

## Permanent removal

Open the record and choose **Permanently remove evidence**, then confirm. Removal applies to the
selected resolved record in this browser. Its history entry will no longer support recovery.
Open conflicts, active resolution references, and ambiguous submitted operations protect the
evidence they still need. The repository checks those links again in the deletion transaction.

Removal leaves existing notes, independently restored copies, active operations, and downloaded
files alone. An exclusively linked rejected or cancelled operation can have its unused payload
cleared in the same transaction. Its terminal receipt remains to preserve queue bookkeeping.
Removal is a browser storage operation, with no secure-erasure guarantee for device backups or
other independent copies of the text.

## Browser storage

History stays in the originating browser profile and is partitioned by authenticated account.
Signing out hides the workspace, and returning to the same account can reopen its history.
A restored note can sync to another device, while the history record stays local. Clearing site
data, browser eviction, profile loss, or private browsing cleanup can remove local history.
Export important evidence before relying on it for recovery.
