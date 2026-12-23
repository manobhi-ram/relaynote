import type {
  BootstrapResponse,
  PushOperationResult,
  RelayNoteApiClient,
} from '../api'
import type { AuthSession } from '../auth'
import type { PendingOperationRecord } from '../domain'
import type { SyncRecoveryEvidence } from '../storage'
import { freezeOperation } from './PushSyncController'

function submissionEvidence(operation: PendingOperationRecord) {
  return (
    operation.submittedAt !== undefined ||
    operation.status === 'submitted' ||
    operation.result !== undefined
  )
}

export async function recoveryExport(
  evidence: SyncRecoveryEvidence,
  session: AuthSession,
  isCurrent: () => boolean,
  api?: RelayNoteApiClient,
) {
  if (evidence.state.userId !== session.userId || !isCurrent())
    throw new Error('The active account changed.')
  const receipts = new Map<string, PushOperationResult>()
  let checkedGeneration: string | null = null
  let restoredSnapshot: BootstrapResponse | null = null
  if (api) {
    restoredSnapshot = await api.bootstrap(session.accessToken)
    checkedGeneration = restoredSnapshot.generation
    const submitted = evidence.operations.filter(
      (operation) =>
        submissionEvidence(operation) && !operation.conflictEvidenceRemoved,
    )
    for (let start = 0; start < submitted.length; start += 50) {
      if (!isCurrent()) throw new Error('The active account changed.')
      const operations = submitted.slice(start, start + 50).map(freezeOperation)
      for (const receipt of await api.recoveryReceipts(
        session.accessToken,
        checkedGeneration,
        { operations },
      )) {
        receipts.set(receipt.operation_id, receipt)
      }
    }
  }
  if (!isCurrent()) throw new Error('The active account changed.')
  return {
    format: 'relaynote-sync-recovery',
    version: 1,
    checkedGeneration,
    restoredSnapshot,
    state: evidence.state,
    notes: evidence.notes,
    conflicts: evidence.conflicts,
    operations: evidence.operations.map((operation) => {
      const receipt = receipts.get(operation.operationId)
      const disposition =
        receipt?.outcome === 'applied'
          ? 'confirmed_applied_in_restored_history'
          : receipt
            ? 'confirmed_terminal_result_in_restored_history'
            : operation.result?.outcome === 'applied'
              ? 'acknowledged_survival_uncertain'
              : operation.result
                ? 'local_terminal_result'
                : submissionEvidence(operation)
                  ? 'submitted_outcome_unknown'
                  : 'never_submitted'
      return { operation, disposition, ...(receipt && { receipt }) }
    }),
  }
}
