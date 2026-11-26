import hashlib
import random
import threading
from typing import Any, Dict, List, Optional
from uuid import UUID


class DeterministicData:
    def __init__(self, seed: int) -> None:
        self.seed = seed
        self._random = random.Random(seed)
        self._lock = threading.Lock()
        self._content_index = 0

    def uuid(self) -> UUID:
        with self._lock:
            return UUID(int=self._random.getrandbits(128), version=4)

    def content(self, size: int) -> str:
        if size <= 0:
            return ""
        with self._lock:
            content_index = self._content_index
            self._content_index += 1
        blocks = []
        block_index = 0
        total_length = 0
        while total_length < size:
            material = f"{self.seed}:{content_index}:{block_index}".encode("ascii")
            block = hashlib.sha256(material).hexdigest()
            blocks.append(block)
            total_length += len(block)
            block_index += 1
        return "".join(blocks)[:size]

    def create_operation(
        self,
        *,
        title: str,
        content: str,
        note_id: Optional[UUID] = None,
        operation_id: Optional[UUID] = None,
    ) -> Dict[str, Any]:
        return {
            "operation_id": str(operation_id or self.uuid()),
            "type": "create",
            "note_id": str(note_id or self.uuid()),
            "title": title,
            "content": content,
        }

    def create_operations(
        self,
        count: int,
        *,
        title_prefix: str,
        content_size: int,
    ) -> List[Dict[str, Any]]:
        return [
            self.create_operation(
                title=f"{title_prefix} {index}",
                content=self.content(content_size),
            )
            for index in range(count)
        ]
