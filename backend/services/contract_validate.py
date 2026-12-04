"""Validate a response body against a contract with the API Contract Tester engine.

The api-contract-tester project's enforcer (:data:`config.CONTRACT_ENGINE`)
extracts an operation's 200-response schema from an OpenAPI document, converts
it to JSON Schema and reports field-level violations, marking missing required
fields and type mismatches as breaking. This service loads that module by path,
the same way the scanner demo loads its engine, and runs only its validation
step on a body the visitor supplies. No live HTTP call is made.

So that the demo can mark each violation on the body itself, every violation
also says where it is: ``path`` (keys and indices from the root), ``rule`` (the
JSON Schema keyword that failed), ``message`` (the validator's own words) and
``at`` (its line, and character ranges counted the way JavaScript counts
them). These come from the same jsonschema errors the engine turns into
violations, recomputed in the engine's order.

One correction is made to what the engine reports: it names every missing
required property after the first one missing (``missing[0]``), so a body that
lacks three fields gets the same name three times. Each such violation's
``field_name`` and ``expected_type`` are taken from its own error instead.

:func:`contract_problem` says, before any body is sent, why an edited spec
cannot serve as the contract (no such operation, a type JSON Schema does not
have, a pattern that is not a regular expression), so the demo can explain it
instead of sending a check the server must refuse.
"""

from __future__ import annotations

import bisect
import importlib.util
import json
import re
import time
from collections.abc import Callable
from typing import Any

from .. import config
from . import contract_diff

#: Bound on a pasted response body.
MAX_BODY_BYTES = 20_000

#: Containers nested deeper than this are validated but not located.
_LOCATE_DEPTH = 64
#: Longest validator message passed on (they quote the offending value).
_MESSAGE_CHARS = 160

_WHITESPACE = re.compile(r"[ \t\n\r]*")

_engine: Any = None

#: A response a v1.2.0 server would send for GET /orders/{order_id}.
SAMPLE_BODY: dict[str, Any] = {
    "id": "3f2c9a1e-8b7d-4e2a-9c11-5d4e6f7a8b90",
    "email": "ada@example.com",
    "total": 19.99,
    "status": "paid",
    "currency": "USD",
}


def _get_engine() -> Any:
    """Import the api-contract-tester enforcer module by absolute path (cached)."""
    global _engine
    if _engine is None:
        spec = importlib.util.spec_from_file_location(
            "api_contract_enforcer", str(config.CONTRACT_ENGINE)
        )
        if spec is None or spec.loader is None:
            raise RuntimeError(f"Cannot load contract engine from {config.CONTRACT_ENGINE}")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        _engine = module
    return _engine


# ── Where things are in the body text ─────────────────────────────────────


def _index(text: str) -> dict[tuple[Any, ...], dict[str, Any]]:
    """Where every value of a JSON document sits in its text.

    Returns ``path -> {"key": (start, end) | None, "value": (start, end)}`` in
    character offsets; a key's range includes its quotes. A duplicate key
    resolves to the last one, as in :func:`json.loads`. ``text`` must already
    be known to be valid JSON.
    """
    decoder = json.JSONDecoder()
    spans: dict[tuple[Any, ...], dict[str, Any]] = {}

    def skip(i: int) -> int:
        return _WHITESPACE.match(text, i).end()

    def value(i: int, path: tuple[Any, ...], key: tuple[int, int] | None) -> int:
        start = skip(i)
        opener = text[start]
        if opener in "{[" and len(path) < _LOCATE_DEPTH:
            closer = "}" if opener == "{" else "]"
            i = skip(start + 1)
            index = 0
            while text[i] != closer:
                if opener == "{":
                    name, key_end = json.decoder.scanstring(text, i + 1)
                    colon = skip(key_end)
                    i = value(colon + 1, (*path, name), (i, key_end))
                else:
                    i = value(i, (*path, index), None)
                    index += 1
                i = skip(i)
                if text[i] == ",":
                    i = skip(i + 1)
            end = i + 1
        else:
            _parsed, end = decoder.raw_decode(text, start)
        spans[path] = {"key": key, "value": (start, end)}
        return end

    value(0, (), None)
    return spans


def _positions(text: str) -> tuple[Callable[[int], int], Callable[[int], int]]:
    """Converters from a character offset to (UTF-16 offset, 1-based line)."""
    astral = [i for i, ch in enumerate(text) if ord(ch) > 0xFFFF]
    newlines = [i for i, ch in enumerate(text) if ch == "\n"]

    def utf16(i: int) -> int:
        return i + bisect.bisect_left(astral, i)

    def line(i: int) -> int:
        return bisect.bisect_left(newlines, i) + 1

    return utf16, line


# ── Matching violations to their errors ───────────────────────────────────


def _dotted(parts: list[Any]) -> str:
    return ".".join(str(part) for part in parts)


def _annotate(
    engine: Any, schema: dict[str, Any], body: Any, text: str, violations: list[dict]
) -> None:
    """Add ``path``, ``rule``, ``message`` and ``at`` to each violation in place.

    The engine sorts jsonschema's errors by path and turns each into one
    violation; the same sort here pairs every violation with its error. If the
    pairing does not hold up (a different engine version), the violations are
    left exactly as the engine reported them.
    """
    if not violations:
        return
    validator = engine.jsonschema.validators.validator_for(schema)(schema)
    errors = sorted(validator.iter_errors(body), key=lambda e: [str(p) for p in e.path])
    if len(errors) != len(violations):
        return

    paired: list[tuple[dict, Any, list[Any], str | None]] = []
    turn: dict[tuple[str, ...], int] = {}
    for violation, error in zip(violations, errors, strict=True):
        parent = list(error.path)
        if error.validator == "required" and isinstance(error.instance, dict):
            listed = error.validator_value if isinstance(error.validator_value, list) else []
            missing = [name for name in listed if name not in error.instance]
            if not missing or violation["field_name"] != _dotted([*parent, missing[0]]):
                return
            # jsonschema reports one error per missing property, in listed order.
            where = (*map(str, parent), "|", *map(str, error.schema_path))
            k = turn.get(where, 0)
            turn[where] = k + 1
            paired.append((violation, error, parent, str(missing[min(k, len(missing) - 1)])))
        else:
            if violation["field_name"] != (_dotted(parent) or "(root)"):
                return
            paired.append((violation, error, parent, None))

    spans = _index(text)
    utf16, line = _positions(text)
    node_at = getattr(engine, "_schema_node_at", None)
    type_of = getattr(engine, "_type_name_of_node", None)
    for violation, error, parent, missing in paired:
        message = str(error.message)
        if len(message) > _MESSAGE_CHARS:
            message = message[: _MESSAGE_CHARS - 1] + "…"
        violation["rule"] = error.validator if isinstance(error.validator, str) else ""
        violation["message"] = message
        if missing is not None:
            violation["path"] = [*parent, missing]
            name = _dotted([*parent, missing])
            if violation["field_name"] != name:
                violation["field_name"] = name
                if node_at and type_of:
                    holder = node_at(schema, parent)
                    props = holder.get("properties") if isinstance(holder, dict) else None
                    node = props.get(missing) if isinstance(props, dict) else None
                    violation["expected_type"] = type_of(node)
            span = spans.get(tuple(parent))
            if span:  # the object it is missing from: mark where it would close
                close = span["value"][1] - 1
                violation["at"] = {"line": line(close), "missing": True,
                                   "close": utf16(close), "key": None, "value": None}
            continue
        violation["path"] = parent
        span = spans.get(tuple(parent))
        if span:
            key, (start, end) = span["key"], span["value"]
            violation["at"] = {
                "line": line(key[0] if key else start),
                "missing": False,
                "key": [utf16(key[0]), utf16(key[1])] if key else None,
                "value": [utf16(start), utf16(end)],
            }


# ── Validation ────────────────────────────────────────────────────────────


def _response_schema(engine: Any, spec: dict[str, Any], path: str, method: str) -> dict[str, Any]:
    """The operation's 200 JSON response schema, converted by the engine.

    Raises:
        ValueError: When the operation has none, or its schema refers to itself.
    """
    operation = f"{method.upper()} {path}"
    try:
        # get_response_schema already returns JSON Schema; converting it again
        # would drop the anyOf that ``nullable`` becomes.
        schema = engine.get_response_schema(spec, path, method)
    except RecursionError as exc:
        raise ValueError(f"The {operation} response schema refers to itself.") from exc
    except (AttributeError, TypeError) as exc:  # a paths/responses entry of the wrong shape
        raise ValueError(f"{operation} has no 200 JSON response schema in this spec.") from exc
    if schema is None:
        raise ValueError(f"{operation} has no 200 JSON response schema in this spec.")
    return schema


def _schema_fault(operation: str, error: Any) -> str:
    """A plain account of a ``SchemaError`` in an operation's response schema."""
    parts = list(error.path)  # where in the schema, e.g. ["properties", "id", "type"]
    names: list[str] = []
    for i, part in enumerate(parts[:-1]):
        if part == "properties" and (i == 0 or parts[i - 1] != "properties"):
            names.append(str(parts[i + 1]))
    keyword = str(parts[-1]) if parts else ""
    where = f"the field {'.'.join(names)}" if names else "the body"
    if keyword == "type":
        return (f"The {operation} response schema gives {where} the type {error.instance!r}, "
                "which JSON Schema does not have.")
    if keyword == "pattern":
        return (f"The {operation} response schema gives {where} a pattern that is not a "
                f"regular expression: {error.instance!r}.")
    message = str(error.message)
    if len(message) > _MESSAGE_CHARS:
        message = message[: _MESSAGE_CHARS - 1] + "…"
    rule = f"{keyword} rule" if keyword else "rule"
    return (f"The {operation} response schema has a {rule} on {where} that the validator "
            f"cannot apply ({message}).")


def contract_problem(
    spec_text: str, path: str = "/orders/{order_id}", method: str = "get"
) -> str | None:
    """Why a spec cannot be the contract a body is validated against, or None.

    The demo asks this whenever it compares an edited spec, so that choosing the
    edit as the contract can say at once what is wrong with it instead of
    sending a check the server must refuse. The steps are those of
    :func:`validate` up to the validation itself; then the response schema is
    checked against JSON Schema's own rules, which an unknown type, a pattern
    that is not a regular expression or a malformed constraint fail whatever
    the body is.

    Raises:
        ValueError: When the spec cannot be read at all (see
            :func:`contract_diff.parse_spec`).
    """
    spec = contract_diff.parse_spec(spec_text)
    engine = _get_engine()
    try:
        schema = _response_schema(engine, spec, path, method)
    except ValueError as exc:
        return str(exc)
    jsonschema = engine.jsonschema
    try:
        jsonschema.validators.validator_for(schema).check_schema(schema)
    except jsonschema.exceptions.SchemaError as exc:
        return _schema_fault(f"{method.upper()} {path}", exc)
    return None


def as_contract(spec_text: str) -> dict[str, Any]:
    """Whether an edited spec can be the contract for the demo's validation.

    ``{"method", "path", "problem"}``: ``problem`` is :func:`contract_problem`'s
    answer, or None when it could not be worked out (the check itself will then
    say what is wrong). Never raises.
    """
    try:
        problem = contract_problem(spec_text)
    except Exception:  # an unreadable spec, or the engine missing: let the check decide
        problem = None
    return {"method": "GET", "path": "/orders/{order_id}", "problem": problem}


def validate(
    body_text: str,
    path: str = "/orders/{order_id}",
    method: str = "get",
    spec_text: str | None = None,
) -> dict[str, Any]:
    """Validate a JSON response body against an operation's 200-response schema.

    Args:
        body_text: The response body as JSON text.
        path: Operation path as written in the spec.
        method: HTTP method of the operation.
        spec_text: Contract to validate against; defaults to the bundled v1.3.0.

    Returns:
        ``{"violations": [...], "breaking": n, "path", "method", "version",
        "status", "elapsed_ms"}``; each violation is located, see above.

    Raises:
        ValueError: For an oversized or non-JSON body, an unparseable spec, an
            operation with no 200 JSON response schema, or a contract the
            engine cannot apply (an unknown type, a broken pattern, a $ref
            that loops), each with a message that says which.
    """
    if len(body_text.encode("utf-8")) > MAX_BODY_BYTES:
        raise ValueError("Response body is larger than the 20 KB demo limit.")
    try:
        body = json.loads(body_text)
    except json.JSONDecodeError as exc:
        where = f"line {exc.lineno}, column {exc.colno}"
        raise ValueError(f"Body is not valid JSON ({where}): {exc.msg}.") from exc
    except RecursionError as exc:
        raise ValueError("Body nests too deeply to read.") from exc
    text = spec_text if spec_text is not None else contract_diff.fixture_texts()["new"]
    spec = contract_diff.parse_spec(text)
    engine = _get_engine()
    started = time.perf_counter()
    schema = _response_schema(engine, spec, path, method)
    exceptions = engine.jsonschema.exceptions
    try:
        found = engine.validate_response(schema, body)
    except exceptions.UnknownType as exc:
        problem = f"The contract uses a type JSON Schema does not have: {exc.type!r}."
        raise ValueError(problem) from exc
    except re.error as exc:
        problem = f"The contract has a pattern that is not a valid regular expression ({exc})."
        raise ValueError(problem) from exc
    except (exceptions.SchemaError, TypeError) as exc:
        raise ValueError("The contract has a constraint the validator cannot apply.") from exc
    elapsed_ms = (time.perf_counter() - started) * 1000
    violations = [v.model_dump() for v in found]
    try:
        _annotate(engine, schema, body, body_text, violations)
    except (RecursionError, IndexError, ValueError):  # locating is a nicety; never fail on it
        pass
    info = spec.get("info")
    version = info.get("version", "") if isinstance(info, dict) else ""
    return {
        "path": path,
        "method": method.upper(),
        "version": "" if version is None else str(version),
        "violations": violations,
        "breaking": sum(1 for v in violations if v["breaking_change"]),
        "status": "FAIL" if violations else "PASS",
        "elapsed_ms": round(elapsed_ms, 3),
    }
