"""Provide the two flock operations used for upstream's summary file on Windows."""

import msvcrt
from typing import TextIO

LOCK_EX = msvcrt.LK_LOCK
LOCK_UN = msvcrt.LK_UNLCK


def flock(file: TextIO, operation: int) -> None:
    """Lock the same byte for every writer, including on an empty lock file."""
    if operation not in (LOCK_EX, LOCK_UN):
        raise ValueError("Unknown locking operation")
    file.seek(0)
    msvcrt.locking(file.fileno(), operation, 1)
