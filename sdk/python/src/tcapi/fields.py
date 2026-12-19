"""The ``key=value`` fields of one response line, checked against the exact
key set the protocol documents for it. Mirrors ``Fields`` in
``sdk/rust/src/protocol.rs``.

Kept apart from :mod:`tcapi.protocol` so that the modules of the function
instances (:mod:`tcapi.instance`, :mod:`tcapi.bus`), which :mod:`tcapi.protocol`
imports for the push events, can use it without an import cycle.
"""

from __future__ import annotations

import math
import re
from decimal import Decimal

from .errors import InvalidArgumentError, ParseError

U8 = 0xFF
U16 = 0xFFFF
U32 = 0xFFFFFFFF
U64 = 0xFFFFFFFFFFFFFFFF

_DEC = re.compile(r"[0-9]+")
_HEX = re.compile(r"0[xX][0-9a-fA-F]+")
_HEX_BYTES = re.compile(r"(?:[0-9a-fA-F]{2})*")
_SIGNED = re.compile(r"[+-]?[0-9]+")
# A decimal with an optional fraction: no exponent, no `inf`, no `nan`.
_NUMBER = re.compile(r"[+-]?[0-9]+(\.[0-9]+)?")


def parse_number(text: str) -> int | None:
    """A number given as decimal or ``0x`` hex. Digits only: no sign, no
    whitespace, no empty digit string. ``None`` when malformed."""
    if _HEX.fullmatch(text):
        return int(text, 16)
    if _DEC.fullmatch(text):
        return int(text)
    return None


class Fields:
    """The ``key=value`` fields of one response: every key in ``keys`` must
    be present exactly once, the keys in ``optional`` may appear (at most
    once), and no other key may appear (order is free)."""

    def __init__(
        self,
        ctx: str,
        data: str,
        keys: tuple[str, ...],
        optional: tuple[str, ...] = (),
    ) -> None:
        self.ctx = ctx
        self.data = data
        self.pairs: dict[str, str] = {}
        for token in data.split():
            key, sep, value = token.partition("=")
            if not sep:
                raise self._error(f"token without '=' ({token})")
            if key not in keys and key not in optional:
                raise self._error(f"unexpected key {key}=")
            if key in self.pairs:
                raise self._error(f"duplicate key {key}=")
            self.pairs[key] = value
        for key in keys:
            if key not in self.pairs:
                raise self._error(f"missing {key}= field")

    def _error(self, msg: str) -> ParseError:
        return ParseError(f"{msg} in {self.ctx}: {self.data}")

    def invalid(self, key: str) -> ParseError:
        return ParseError(f"invalid {key}= value in {self.ctx}: {self.data}")

    def raw(self, key: str) -> str:
        return self.pairs[key]

    def opt(self, key: str) -> str | None:
        """The value of an optional key, ``None`` when it is absent."""
        return self.pairs.get(key)

    def dec(self, key: str, maximum: int = U64) -> int:
        """Plain decimal integer up to ``maximum`` (default: the u64 range)."""
        return self.dec_of(key, self.pairs[key], maximum)

    def dec_of(self, key: str, raw: str, maximum: int) -> int:
        """The plain decimal integer in ``raw``, read for ``key``."""
        if not _DEC.fullmatch(raw) or int(raw) > maximum:
            raise self.invalid(key)
        return int(raw)

    def signed(self, key: str, minimum: int, maximum: int) -> int:
        """Signed decimal integer (``-8``, ``+3``, ``5``) within the range."""
        raw = self.pairs[key]
        if not _SIGNED.fullmatch(raw) or not minimum <= int(raw) <= maximum:
            raise self.invalid(key)
        return int(raw)

    def number(self, key: str) -> float:
        """A decimal number with an optional fraction (``1500``, ``1500.0``,
        ``-38461.54``); no exponent, no ``inf``, no ``nan``."""
        return self.number_of(key, self.pairs[key])

    def number_of(self, key: str, raw: str) -> float:
        """The decimal number in ``raw``, read for ``key``."""
        if not _NUMBER.fullmatch(raw):
            raise self.invalid(key)
        return float(raw)

    def mask(self, key: str, maximum: int = U32) -> int:
        """Mask or bit value: ``0x`` hex (canonical) or decimal."""
        number = parse_number(self.pairs[key])
        if number is None or number > maximum:
            raise self.invalid(key)
        return number

    def flag(self, key: str) -> bool:
        """``0`` or ``1``."""
        value = self.pairs[key]
        if value == "0":
            return False
        if value == "1":
            return True
        raise self.invalid(key)

    def boolean(self, key: str) -> bool:
        """``true`` or ``false``."""
        value = self.pairs[key]
        if value == "true":
            return True
        if value == "false":
            return False
        raise self.invalid(key)

    def hex_bytes(self, key: str) -> bytes:
        """Hex digits, an even number of them (``data=aabbcc``), as bytes."""
        raw = self.pairs[key]
        if not _HEX_BYTES.fullmatch(raw):
            raise self.invalid(key)
        return bytes.fromhex(raw)


def require_count(header: str) -> int:
    """``count=N`` of the header of a counted response, which may carry other
    keys (``next=``, ``overflow=``). A header without it, or with a value that
    is not a number, is a parse error."""
    for part in header.split():
        if part.startswith("count="):
            value = part[len("count=") :]
            if not _DEC.fullmatch(value):
                raise ParseError(f"invalid count= value: {header}")
            return int(value)
    raise ParseError(f"missing count= field: {header}")


def decimal_text(what: str, value: float) -> str:
    """A decimal number for a command line, written out in plain digits:
    ``repr(float)`` can use an exponent (``1e-07``, ``1e+22``) the device's
    decimal parser does not read, and a whole number is written without a
    fraction (``50``, not ``50.0``)."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise InvalidArgumentError(f"{what} must be a number")
    if isinstance(value, float) and not math.isfinite(value):
        raise InvalidArgumentError(f"{what} must be a finite number")
    text = format(Decimal(repr(value)), "f")
    if "." in text:
        text = text.rstrip("0").rstrip(".")
    return "0" if text in ("", "-", "-0") else text


def check_uint(what: str, value: int, maximum: int) -> int:
    """An unsigned integer argument of a command line, up to ``maximum``."""
    if (
        isinstance(value, bool)
        or not isinstance(value, int)
        or not 0 <= value <= maximum
    ):
        raise InvalidArgumentError(
            f"{what} {value} is not an unsigned integer up to {maximum}"
        )
    return value
