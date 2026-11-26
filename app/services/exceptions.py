class EmailAlreadyRegisteredError(Exception):
    pass


class NoteNotFoundError(Exception):
    pass


class NoteVersionConflictError(Exception):
    def __init__(self, current_version: int) -> None:
        super().__init__("note version does not match")
        self.current_version = current_version


class BootstrapTooLargeError(Exception):
    def __init__(self, max_notes: int, max_bytes: int) -> None:
        super().__init__("bootstrap snapshot exceeds the response limit")
        self.max_notes = max_notes
        self.max_bytes = max_bytes


class FutureSyncCursorError(Exception):
    def __init__(self, field: str, provided: int, current_sequence: int) -> None:
        super().__init__("sync cursor is ahead of the server")
        self.field = field
        self.provided = provided
        self.current_sequence = current_sequence


class InvalidSyncWindowError(Exception):
    def __init__(self, after_sequence: int, snapshot_sequence: int) -> None:
        super().__init__("snapshot sequence is behind the exclusive cursor")
        self.after_sequence = after_sequence
        self.snapshot_sequence = snapshot_sequence


class ExpiredSyncCursorError(Exception):
    def __init__(self, provided: int, minimum_valid_cursor: int) -> None:
        super().__init__("sync cursor is older than retained history")
        self.provided = provided
        self.minimum_valid_cursor = minimum_valid_cursor


class OperationIdReusedError(Exception):
    def __init__(self, operation_id: object) -> None:
        super().__init__("operation ID was reused with a different payload")
        self.operation_id = operation_id
