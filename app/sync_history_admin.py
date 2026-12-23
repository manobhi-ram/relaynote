"""Seal, bind and activate a sync history from a trusted maintenance host."""

import argparse
import fcntl
import json
import os
from dataclasses import replace
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Optional
from uuid import uuid4

from sqlalchemy import create_engine
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.core.sync_history import (
    MAX_LEDGER_BYTES,
    HistoryLedger,
    HistoryUnavailable,
    lock_history,
    read_ledger,
)
from app.models.sync_generation import SyncGeneration


def publish(path: Path, ledger: HistoryLedger) -> None:
    with NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        temporary = Path(stream.name)
        try:
            os.fchmod(stream.fileno(), 0o644)
            payload = {
                "active": ledger.active,
                "generations": [str(generation) for generation in ledger.generations],
            }
            content = json.dumps(payload).encode() + b"\n"
            if len(content) > MAX_LEDGER_BYTES:
                raise HistoryUnavailable("External sync ledger exceeds its supported size")
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
            os.replace(temporary, path)
            directory_fd = os.open(path.parent, os.O_DIRECTORY)
            try:
                os.fsync(directory_fd)
            finally:
                os.close(directory_fd)
        finally:
            temporary.unlink(missing_ok=True)


def perform(path: Path, command: str, previous: Optional[str]) -> None:
    with path.with_name(path.name + ".lock").open("a") as guard:
        fcntl.flock(guard, fcntl.LOCK_EX)
        if command == "initialize":
            if path.exists():
                raise HistoryUnavailable("External ledger already exists")
            publish(path, HistoryLedger(False, (uuid4(),)))
            return
        ledger = read_ledger(path)
        if command == "rotate":
            if not ledger.active:
                raise HistoryUnavailable("Finish or investigate the existing sealed generation")
            generation = uuid4()
            if generation in ledger.generations:
                raise HistoryUnavailable("Generated a UUID already present in the ledger")
            publish(path, HistoryLedger(False, (*ledger.generations, generation)))
            return
        if ledger.active:
            raise HistoryUnavailable("Seal synchronization history before binding or activation")
        engine = create_engine(get_settings().database_url, hide_parameters=True)
        try:
            with Session(engine) as db, db.begin():
                lock_history(db, exclusive=True)
                witness = db.get(SyncGeneration, 1)
                if command == "bind":
                    known_previous = {str(value) for value in ledger.generations[:-1]}
                    if previous not in known_previous | {"unbound"}:
                        raise HistoryUnavailable("Expected prior marker is not in this ledger")
                    if witness is None:
                        if previous != "unbound":
                            raise HistoryUnavailable("Unexpected unbound database")
                        db.add(SyncGeneration(id=1, generation=ledger.latest))
                    elif witness.generation != ledger.latest:
                        if str(witness.generation) != previous:
                            raise HistoryUnavailable("Unexpected prior database marker")
                        witness.generation = ledger.latest
                elif witness is None or witness.generation != ledger.latest:
                    raise HistoryUnavailable("Cannot activate an unbound generation")
                else:
                    publish(path, replace(ledger, active=True))
        finally:
            engine.dispose()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--file", type=Path, default=os.getenv("SYNC_HISTORY_FILE"))
    parser.add_argument("command", choices=("initialize", "rotate", "bind", "activate"))
    parser.add_argument("--previous", help="Expected database marker, or 'unbound'")
    args = parser.parse_args()
    if args.file is None or (args.command == "bind") != bool(args.previous):
        parser.error("provide --file (or SYNC_HISTORY_FILE) and --previous for bind only")
    try:
        perform(args.file, args.command, args.previous)
    except (OSError, HistoryUnavailable, SQLAlchemyError) as exc:
        if isinstance(exc, HistoryUnavailable):
            parser.exit(1, f"{exc}\n")
        parser.exit(1, "Unable to update synchronization history\n")
    print(f"Synchronization history {args.command} completed.")


if __name__ == "__main__":
    main()
