export interface RegisteredUser {
  id: string
  email: string
  created_at: string
}

export interface AccessTokenResponse {
  access_token: string
  token_type: 'bearer'
  expires_in: number
}

export interface ApiNote {
  id: string
  title: string
  content: string
  version: number
  created_at: string
  updated_at: string
}

export interface BootstrapResponse {
  generation: string
  snapshot_sequence: number
  notes: ApiNote[]
}

export interface NoteChange {
  sequence: number
  note_id: string
  note_version: number
  change_type: 'created' | 'updated' | 'deleted'
  changed_at: string
}

export interface PullQuery {
  after_sequence: number
  limit: number
  snapshot_sequence?: number
}

export interface PullPage {
  changes: NoteChange[]
  next_sequence: number
  snapshot_sequence: number
  has_more: boolean
}

export interface BootstrapLimitDetail {
  code: 'bootstrap_too_large'
  message: string
  max_notes: number
  max_bytes: number
}

export interface LoginCredentials {
  email: string
  password: string
}

export type RegistrationInput = LoginCredentials

export interface PushCreateOperation {
  operation_id: string
  type: 'create'
  note_id: string
  title: string
  content?: string
}

export interface PushUpdateOperation {
  operation_id: string
  type: 'update'
  note_id: string
  base_version: number
  title?: string
  content?: string
}

export interface PushDeleteOperation {
  operation_id: string
  type: 'delete'
  note_id: string
  base_version: number
}

export type PushOperation =
  PushCreateOperation | PushUpdateOperation | PushDeleteOperation

export interface PushRequest {
  operations: PushOperation[]
}

interface PushOperationResultBase {
  operation_id: string
  replayed: boolean
}

export interface PushAppliedResult extends PushOperationResultBase {
  outcome: 'applied'
  note_version: number
  sync_sequence: number
}

export interface PushConflictResult extends PushOperationResultBase {
  outcome: 'conflict'
  note_version: number
  sync_sequence: null
}

export interface PushNotFoundResult extends PushOperationResultBase {
  outcome: 'not_found'
  note_version: null
  sync_sequence: null
}

export type PushOperationResult =
  PushAppliedResult | PushConflictResult | PushNotFoundResult

export interface PushResponse {
  results: PushOperationResult[]
}
