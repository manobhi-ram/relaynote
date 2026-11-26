import type { DBSchema } from 'idb'

import type {
  ConflictRecord,
  LocalNoteRecord,
  PendingOperationRecord,
  PendingOperationStatus,
  SyncStateRecord,
  WorkspaceRecord,
} from '../domain/models'

export const RELAYNOTE_DB_VERSION = 2
export const DEFAULT_RELAYNOTE_DB_NAME = 'relaynote'

export interface RelayNoteDatabase extends DBSchema {
  workspaces: {
    key: string
    value: WorkspaceRecord
  }
  notes: {
    key: [string, string]
    value: LocalNoteRecord
    indexes: {
      'by-user': string
      'by-user-updated': [string, string]
    }
  }
  operations: {
    key: [string, string]
    value: PendingOperationRecord
    indexes: {
      'by-user': string
      'by-user-note': [string, string]
      'by-user-status': [string, PendingOperationStatus]
    }
  }
  syncStates: {
    key: string
    value: SyncStateRecord
  }
  conflicts: {
    key: [string, string]
    value: ConflictRecord
    indexes: {
      'by-user': string
      'by-user-note': [string, string]
    }
  }
}
