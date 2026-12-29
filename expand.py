"""Expansion of `__path/name__` references inside chosen entries.

See DESIGN.md section 6.1. `__scene/people__` means the file
`scene/people.txt` under the wildcard root, and is replaced in place by one
seeded-random entry from it, itself expanded in turn.
"""

from __future__ import annotations

import re
from collections.abc import Callable

# The name may not start/end with whitespace or contain "__", so a stray
# "__" elsewhere on the line can't pair up with a real reference.
_REFERENCE = re.compile(r"__(?!\s)((?:(?!__).)+)(?<!\s)__")

# Stands in for a reference that couldn't be resolved until the whole line
# is expanded and the punctuation around the gap can be tidied.
_GAP = "\0"

# Backstops for mutually-referencing files that multiply without ever
# forming a strict loop. Far above anything a real prompt needs.
MAX_DEPTH = 50
MAX_REFERENCES = 1000


def has_references(entries: list[str]) -> bool:
    """Whether any entry contains a `__path/name__` reference."""
    # The substring test keeps this cheap for large files without any.
    return any("__" in entry and _REFERENCE.search(entry) for entry in entries)


def expand_references(
    text: str,
    source: str,
    pick: Callable[[str, str], str | None],
    warn: Callable[[str], None],
) -> str:
    """Expand every reference in `text`, an entry chosen from file `source`.

    `pick(relpath, key)` returns one entry of the referenced file, or None if
    it is missing, empty or unreadable. `key` is unique to each occurrence, so
    referencing one file twice gives two independent picks. Unresolvable
    references are removed and reported through `warn`.
    """
    remaining = MAX_REFERENCES

    def expand(value: str, chain: tuple[str, ...], key: str) -> str:
        occurrence = 0

        def replace(match: re.Match) -> str:
            nonlocal occurrence, remaining
            occurrence += 1
            token = match.group(0)
            relpath = f"{match.group(1)}.txt"

            if relpath in chain:
                warn(f"{chain[-1]}: {token} refers back to itself, removed")
                return _GAP
            if remaining <= 0 or len(chain) > MAX_DEPTH:
                warn(f"{source}: too many nested references, some removed")
                return _GAP
            remaining -= 1

            child_key = f"{key}>{occurrence}:{relpath}"
            entry = pick(relpath, child_key)
            if entry is None:
                warn(f"{chain[-1]}: {token} is missing, empty or unreadable, removed")
                return _GAP
            return expand(entry, (*chain, relpath), child_key)

        return _REFERENCE.sub(replace, value)

    return _close_gaps(expand(text, (source,), source))


def _close_gaps(text: str) -> str:
    if _GAP not in text:
        return text
    text = re.sub(r"\0(?:\s*\0)+", _GAP, text)
    text = re.sub(r"^\s*\0\s*,\s*", "", text)  # "<gap>, b" -> "b"
    text = re.sub(r",\s*\0\s*(?=,|$)", "", text)  # "a, <gap>, b" -> "a, b"
    text = re.sub(r"\s*\0", "", text)  # "a <gap> b" -> "a b"
    return text.strip()
