class EmailAlreadyRegisteredError(Exception):
    pass


class NoteNotFoundError(Exception):
    pass


class NoteVersionConflictError(Exception):
    def __init__(self, current_version: int) -> None:
        super().__init__("note version does not match")
        self.current_version = current_version
