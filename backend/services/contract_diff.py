"""Direction-aware OpenAPI compatibility diff for the portfolio demo.

Compares two versions of an OpenAPI document and classifies every change as
breaking or non-breaking for *existing clients*. The same edit can go either
way depending on where a schema is used:

* In a **request** body, clients are the writers. A new required field, an
  optional field becoming required, or a narrower type (number -> integer)
  breaks clients that send what used to be valid.
* In a **response** body, clients are the readers. Removing a field or widening
  a type breaks them; a new field, a field becoming always-present, or a
  narrower type (an integer still parses as a number) does not.

Schemas referenced from both directions get the stricter verdict, and schemas
referenced from neither are treated as both, so an unknown is never reported
as safe. Every change carries the line it sits on in each document and a
plain-English ``impact`` so the demo can show what a client would experience.

Besides the changes, the result describes both documents the way the demo
draws them (``sides``): each version's endpoints, and its schemas with every
top-level property's type, required-ness and line. Changes name the endpoint
(``method``, ``path``) or schema property (``schema``, ``field``) they belong
to, so each one can be tied to the rows it connects.

The bundled "Orders API" fixtures (v1.2.0 -> v1.3.0) live in
:data:`config.SAMPLES_DIR`; :func:`diff_texts` diffs any edited version
against them. The edited version comes from a public text box, so any valid
YAML must produce an answer rather than an error, and none may be slow:
anchors and aliases can make a small document describe a very large tree, so
walks of the parsed document are bounded or remembered.

This is a focused compatibility checker, not a complete OpenAPI diff: it covers
endpoints, component schemas and their top-level properties.
"""

from __future__ import annotations

import time
from dataclasses import dataclass, field
from typing import Any

import yaml

from .. import config

#: Bound on an edited spec submitted from the demo.
MAX_SPEC_BYTES = 50_000

OLD_FILE = "orders_v1.2.0.yaml"
NEW_FILE = "orders_v1.3.0.yaml"

_METHODS = {"get", "put", "post", "delete", "patch", "head", "options", "trace"}

_SCHEMA_REF = "#/components/schemas/"

#: How deep the line map descends: ``paths/{path}/{method}`` and
#: ``components/schemas/{name}/properties/{field}`` are the deepest keys needed.
_LINE_DEPTH = 5
#: Bound on the YAML nodes the line map visits.
_MAX_NODES = 50_000
#: Bound on the endpoints plus properties described per side. Aliases can
#: repeat one large ``properties`` mapping under many schemas; past this the
#: side is marked ``truncated`` (the changes are still all computed).
_SIDE_LIMIT = 2_000


@dataclass
class Change:
    """A single classified spec change."""

    kind: str  # removed_endpoint | added_endpoint | removed_field | added_field | ...
    severity: str  # breaking | non-breaking
    target: str  # endpoint or fully-qualified field
    detail: str  # what changed, in plain words
    impact: str = ""  # what an existing client experiences
    direction: str = ""  # request | response | both | "" for endpoints
    old_line: int | None = None
    new_line: int | None = None
    schema: str | None = None  # component schema, for schema and property changes
    prop: str | None = None  # property name, for property changes
    method: str | None = None  # upper-case HTTP method, for endpoint changes
    path: str | None = None  # path template, for endpoint changes

    def to_dict(self) -> dict[str, Any]:
        return {
            "kind": self.kind,
            "severity": self.severity,
            "target": self.target,
            "detail": self.detail,
            "impact": self.impact,
            "direction": self.direction,
            "old_line": self.old_line,
            "new_line": self.new_line,
            "schema": self.schema,
            "field": self.prop,
            "method": self.method,
            "path": self.path,
        }


@dataclass
class DiffResult:
    """Aggregated result of diffing two OpenAPI specs."""

    old_version: str
    new_version: str
    changes: list[Change] = field(default_factory=list)
    #: ``{"old": side, "new": side}``; see :func:`_side`.
    sides: dict[str, Any] = field(default_factory=dict)
    #: Wall time of parsing and diffing both documents, in milliseconds.
    elapsed_ms: float = 0.0

    @property
    def breaking_count(self) -> int:
        return sum(1 for c in self.changes if c.severity == "breaking")

    @property
    def non_breaking_count(self) -> int:
        return sum(1 for c in self.changes if c.severity == "non-breaking")

    def to_dict(self) -> dict[str, Any]:
        return {
            "old_version": self.old_version,
            "new_version": self.new_version,
            "changes": [c.to_dict() for c in self.changes],
            "breaking_count": self.breaking_count,
            "non_breaking_count": self.non_breaking_count,
            "status": "FAIL" if self.breaking_count else "PASS",
            "sides": self.sides,
            "elapsed_ms": round(self.elapsed_ms, 2),
        }


# ── Parsing and line locations ────────────────────────────────────────────


class _SpecLoader(yaml.SafeLoader):
    """A SafeLoader that says where a value it cannot build sits.

    PyYAML raises a bare ``ValueError`` for a scalar that looks like a date but
    is not one (``2001-13-45``). Here it becomes a YAML error that carries the
    scalar's line, like every other parse error.

    The pure-Python loader is used on purpose: libyaml's composer recurses in
    C, so a deeply nested document could exhaust the thread's stack, while this
    one stops with a ``RecursionError`` that is reported as a message.
    """

    def construct_object(self, node: yaml.Node, deep: bool = False) -> Any:
        try:
            return super().construct_object(node, deep=deep)
        except yaml.YAMLError:
            raise
        except (ValueError, TypeError, OverflowError) as exc:
            shown = f" {node.value!r}" if isinstance(node, yaml.ScalarNode) else ""
            raise yaml.constructor.ConstructorError(
                None, None, f"cannot read the value{shown} ({exc})", node.start_mark
            ) from exc


_KIND_NAMES = {list: "a list", str: "a string", int: "a number", float: "a number",
               bool: "true or false"}


class SpecError(ValueError):
    """A spec that cannot be read, with the 1-based line at fault when there is one."""

    def __init__(self, message: str, line: int | None = None) -> None:
        super().__init__(message)
        self.line = line


def _fault_mark(exc: yaml.YAMLError) -> Any:
    """Where the mistake behind a YAML error is, as a PyYAML mark (or None).

    PyYAML marks where it gave up (``problem_mark``) and, for some errors, where
    the construct it was reading began (``context_mark``). For a key without its
    colon, a quote never closed or a ``[``/``{`` never closed, it gives up on a
    later line, so the beginning is where the mistake is. For everything else
    (a line indented wrongly, a stray colon) the problem mark is, and the
    context mark is only the enclosing block, which may be far above.
    """
    context = getattr(exc, "context", None) or ""
    begins = context.startswith(("while scanning", "while parsing a flow"))
    problem_mark = getattr(exc, "problem_mark", None)
    context_mark = getattr(exc, "context_mark", None)
    if begins and context_mark is not None:
        return context_mark
    return problem_mark or context_mark


def _load(text: str) -> tuple[dict[str, Any], Any]:
    """Parse YAML (or JSON) text once; return the mapping and its node tree.

    Raises:
        SpecError: See :func:`parse_spec`.
    """
    if len(text.encode("utf-8")) > MAX_SPEC_BYTES:
        raise SpecError("Spec is larger than the 50 KB demo limit.")
    loader = _SpecLoader(text)
    try:
        root = loader.get_single_node()
        doc = None if root is None else loader.construct_document(root)
    except yaml.YAMLError as exc:
        mark = _fault_mark(exc)
        line = mark.line + 1 if mark is not None else None
        where = f" on line {line}" if line is not None else ""
        problem = getattr(exc, "problem", None) or "invalid YAML"
        context = getattr(exc, "context", None)
        if context and problem.startswith("but "):  # "expected X, but found Y"
            problem = f"{context}, {problem}"
        raise SpecError(f"YAML error{where}: {problem}.", line) from exc
    except RecursionError as exc:
        raise SpecError("The spec nests too deeply to read.") from exc
    finally:
        loader.dispose()
    if doc is None:
        raise SpecError("The spec is empty.")
    if not isinstance(doc, dict):
        kind = _KIND_NAMES.get(type(doc), "a single value")
        raise SpecError(f"The spec must be a YAML mapping (an OpenAPI document), not {kind}.")
    return doc, root


def parse_spec(text: str) -> dict[str, Any]:
    """Parse OpenAPI YAML (or JSON) text into a mapping.

    Any valid YAML gets an answer: a mapping, or one of the messages below.

    Raises:
        SpecError: (a ``ValueError``) With a line-specific message, and the line
            in ``line``, when the text is not valid YAML; a plain-English one
            when it is valid YAML but not a mapping; a size message when it
            exceeds :data:`MAX_SPEC_BYTES`.
    """
    return _load(text)[0]


def _line_map(root: Any) -> dict[tuple[str, ...], int]:
    """Map mapping-key paths in a YAML node tree to their 1-based lines.

    Only the first :data:`_LINE_DEPTH` levels are walked, and at most
    :data:`_MAX_NODES` nodes, so aliases cannot make this slow.
    """
    lines: dict[tuple[str, ...], int] = {}
    stack: list[tuple[Any, tuple[str, ...]]] = [(root, ())]
    visited = 0
    while stack and visited < _MAX_NODES:
        node, path = stack.pop()
        visited += 1
        if not isinstance(node, yaml.MappingNode) or len(path) >= _LINE_DEPTH:
            continue
        for key, value in node.value:
            if isinstance(key, yaml.ScalarNode):
                child = (*path, str(key.value))
                lines[child] = key.start_mark.line + 1
                stack.append((value, child))
    return lines


def _load_fixture(name: str) -> str:
    return (config.SAMPLES_DIR / name).read_text(encoding="utf-8")


def fixture_texts() -> dict[str, str]:
    """Return the bundled old and new spec texts."""
    return {"old": _load_fixture(OLD_FILE), "new": _load_fixture(NEW_FILE)}


# ── Reading the document defensively ──────────────────────────────────────


def _mapping(value: Any) -> dict[str, Any]:
    """``value`` with string keys if it is a mapping, else an empty mapping."""
    if not isinstance(value, dict):
        return {}
    return {str(key): item for key, item in value.items()}


def _operations(spec: dict[str, Any]) -> list[tuple[str, str, str, dict[str, Any]]]:
    """Every operation as ``(path, method, key as written, operation)``.

    In document order; when a method is written twice in different case, the
    first one counts.
    """
    out: list[tuple[str, str, str, dict[str, Any]]] = []
    seen: set[tuple[str, str]] = set()
    for path, item in _mapping(spec.get("paths")).items():
        if not isinstance(item, dict):
            continue
        for key, op in item.items():
            if not isinstance(key, str) or key.lower() not in _METHODS:
                continue
            method = key.lower()
            if (path, method) in seen:
                continue
            seen.add((path, method))
            out.append((path, method, key, op if isinstance(op, dict) else {}))
    return out


def _schemas(spec: dict[str, Any]) -> dict[str, Any]:
    return _mapping(_mapping(spec.get("components")).get("schemas"))


def _declared_version(spec: dict[str, Any]) -> str | None:
    """``info.version`` as written, or None when the document does not give one."""
    value = _mapping(spec.get("info")).get("version")
    return None if value is None or value == "" else str(value)


def _version(spec: dict[str, Any], fallback: str) -> str:
    declared = _declared_version(spec)
    return fallback if declared is None else declared


class _Refs:
    """Component schemas referenced anywhere under a node.

    Results are remembered per node, so a subtree that YAML anchors share
    between many operations or schemas is walked once, and a cycle (an alias
    inside its own anchor) ends the walk instead of recursing forever.
    """

    def __init__(self) -> None:
        self._memo: dict[int, frozenset[str]] = {}

    def __call__(self, root: Any) -> frozenset[str]:
        if not isinstance(root, dict | list):
            return frozenset()
        memo = self._memo
        if id(root) in memo:
            return memo[id(root)]
        active: set[int] = set()
        stack: list[tuple[Any, bool]] = [(root, False)]
        while stack:
            node, finished = stack.pop()
            key = id(node)
            children = list(node.values()) if isinstance(node, dict) else node
            if finished:
                found: set[str] = set()
                if isinstance(node, dict):
                    ref = node.get("$ref")
                    if isinstance(ref, str) and ref.startswith(_SCHEMA_REF):
                        found.add(ref.rsplit("/", 1)[-1])
                for child in children:
                    if isinstance(child, dict | list):
                        found |= memo.get(id(child), frozenset())
                memo[key] = frozenset(found)
                active.discard(key)
                continue
            if key in memo or key in active:
                continue
            active.add(key)
            stack.append((node, True))
            for child in children:
                if isinstance(child, dict | list) and id(child) not in memo:
                    stack.append((child, False))
        return memo[id(root)]


# ── Schema usage (request vs response) ────────────────────────────────────


def _usage(spec: dict[str, Any], refs: _Refs) -> dict[str, set[str]]:
    """Map schema name -> {"request", "response"} directions it is used in.

    References are followed through nested schemas, so a schema embedded in a
    response schema is a response schema too.
    """
    schemas = _schemas(spec)
    usage: dict[str, set[str]] = {}
    for _path, _method, _key, op in _operations(spec):
        for name in refs(op.get("requestBody")) | refs(op.get("parameters")):
            usage.setdefault(name, set()).add("request")
        for name in refs(op.get("responses")):
            usage.setdefault(name, set()).add("response")

    children = {name: refs(schema) for name, schema in schemas.items()}
    changed = True
    while changed:
        changed = False
        for name, dirs in list(usage.items()):
            for child in children.get(name, ()):
                before = len(usage.setdefault(child, set()))
                usage[child] |= dirs
                changed |= len(usage[child]) != before
    return usage


def _direction(name: str, old_usage: dict, new_usage: dict) -> str:
    dirs = old_usage.get(name, set()) | new_usage.get(name, set())
    if dirs == {"request"}:
        return "request"
    if dirs == {"response"}:
        return "response"
    return "both"  # used both ways, or unreferenced: assume the stricter case


# ── Property types ────────────────────────────────────────────────────────


def _type_of(prop: dict[str, Any]) -> frozenset[str]:
    """The JSON types a property declares; empty when it accepts any type.

    ``type`` may be one name or (OpenAPI 3.1) a list of names, and
    ``nullable: true`` (3.0) adds null. A property that only references another
    schema has that schema's name, marked ``$ref:``, as its type.
    """
    raw = prop.get("type")
    names: set[str] = set()
    if isinstance(raw, list):
        names = {"null" if item is None else str(item) for item in raw}
    elif raw is not None:
        names = {str(raw)}
    elif isinstance(prop.get("$ref"), str):
        names = {"$ref:" + prop["$ref"].rsplit("/", 1)[-1]}
    if names and prop.get("nullable") is True:
        names.add("null")
    return frozenset(names)


def _accepts(types: frozenset[str]) -> frozenset[str] | None:
    """The kinds of JSON value a type admits (number covers integers); None for any."""
    if not types:
        return None
    kinds: set[str] = set()
    for name in types:
        kinds |= {"integer", "decimal"} if name == "number" else {name}
    return frozenset(kinds)


def type_label(types: frozenset[str]) -> str:
    """Readable name of a declared type: ``string``, ``string or null``, ``any type``."""
    if not types:
        return "any type"
    names = sorted(types, key=lambda name: (name == "null", name))
    return " or ".join(name.removeprefix("$ref:") for name in names)


def _fields(schema: Any) -> dict[str, dict[str, Any]]:
    """Top-level properties of a schema, in document order: name -> type, required."""
    if not isinstance(schema, dict):
        return {}
    listed = schema.get("required")
    required = {str(name) for name in listed} if isinstance(listed, list) else set()
    out: dict[str, dict[str, Any]] = {}
    for name, prop in _mapping(schema.get("properties")).items():
        if isinstance(prop, dict):
            out[name] = {"type": _type_of(prop), "required": name in required}
    return out


def _type_verdict(old: frozenset[str], new: frozenset[str], direction: str) -> tuple[str, str]:
    """Classify a property type change; returns (severity, impact).

    A narrower type (every new value was valid before) breaks writers only; a
    wider one breaks readers only; anything else breaks both.
    """
    a, b = type_label(old), type_label(new)
    before, after = _accepts(old), _accepts(new)
    narrowing = before is None or (after is not None and after < before)
    widening = after is None or (before is not None and after > before)
    numeric = (a, b) in {("number", "integer"), ("integer", "number")}
    if narrowing:
        if direction == "response":
            if numeric:
                return "non-breaking", "Integers still parse as numbers, so readers are unaffected."
            return "non-breaking", f"Readers built for {a} already accept every {b} value."
        if numeric:
            return "breaking", (
                "A client sending a decimal such as 19.99 is rejected (integer expected)."
            )
        return "breaking", f"Requests that send anything but {b} are rejected; {a} was accepted."
    if widening:
        if direction == "request":
            if numeric:
                return "non-breaking", "Every integer clients already send is still a valid number."
            return "non-breaking", f"Everything clients already send as {a} is still accepted."
        if numeric:
            return "breaking", "Readers that expect whole numbers can now receive decimals."
        return "breaking", f"Readers built for {a} can now receive {b}."
    return "breaking", f"Clients built for {a} values get {b} values instead."


# ── Diff ──────────────────────────────────────────────────────────────────


def _side(
    spec: dict[str, Any],
    lines: dict[tuple[str, ...], int],
    usage: dict[str, set[str]],
    directions: dict[str, str],
    refs: _Refs,
) -> dict[str, Any]:
    """One version as the demo draws it: endpoints, then schemas and properties.

    ``version`` is the document's own ``info.version``, or None when it gives
    none (the result's ``old_version`` and ``new_version`` fall back to the
    words "old" and "new" instead).
    """
    version = _declared_version(spec)
    budget = _SIDE_LIMIT
    truncated = False
    endpoints: list[dict[str, Any]] = []
    for path, method, key, op in _operations(spec):
        if budget <= 0:
            truncated = True
            break
        budget -= 1
        endpoints.append({
            "method": method.upper(),
            "path": path,
            "line": lines.get(("paths", path, key)),
            "request": sorted(refs(op.get("requestBody")) | refs(op.get("parameters"))),
            "response": sorted(refs(op.get("responses"))),
        })
    schemas: list[dict[str, Any]] = []
    for name, schema in _schemas(spec).items():
        fields = []
        for fname, prop in _fields(schema).items():
            if budget <= 0:
                truncated = True
                break
            budget -= 1
            fields.append({
                "name": fname,
                "type": type_label(prop["type"]),
                "required": prop["required"],
                "line": lines.get(("components", "schemas", name, "properties", fname)),
            })
        schemas.append({
            "name": name,
            "line": lines.get(("components", "schemas", name)),
            "direction": directions.get(name, "both"),
            "used_in": sorted(usage.get(name, set())),
            "fields": fields,
        })
    return {"version": version, "endpoints": endpoints, "schemas": schemas,
            "truncated": truncated}


def _diff(
    old: dict[str, Any],
    new: dict[str, Any],
    old_lines: dict[tuple[str, ...], int],
    new_lines: dict[tuple[str, ...], int],
) -> DiffResult:
    result = DiffResult(old_version=_version(old, "old"), new_version=_version(new, "new"))

    old_keys = {(p, m): k for p, m, k, _op in _operations(old)}
    new_keys = {(p, m): k for p, m, k, _op in _operations(new)}
    for path, method in sorted(old_keys.keys() - new_keys.keys()):
        verb = method.upper()
        result.changes.append(Change(
            "removed_endpoint", "breaking", f"{verb} {path}",
            "endpoint removed",
            f"Clients calling {verb} {path} now get 404 or 405.",
            old_line=old_lines.get(("paths", path, old_keys[(path, method)])),
            new_line=new_lines.get(("paths", path)),
            method=verb, path=path,
        ))
    for path, method in sorted(new_keys.keys() - old_keys.keys()):
        verb = method.upper()
        result.changes.append(Change(
            "added_endpoint", "non-breaking", f"{verb} {path}",
            "new endpoint",
            "Existing clients never call it, so nothing changes for them.",
            new_line=new_lines.get(("paths", path, new_keys[(path, method)])),
            method=verb, path=path,
        ))

    refs = _Refs()
    old_usage, new_usage = _usage(old, refs), _usage(new, refs)
    old_schemas, new_schemas = _schemas(old), _schemas(new)
    directions = {name: _direction(name, old_usage, new_usage)
                  for name in old_schemas.keys() | new_schemas.keys()}
    for name in sorted(old_schemas):
        base = ("components", "schemas", name)
        if name not in new_schemas:
            result.changes.append(Change(
                "removed_schema", "breaking", f"schemas.{name}", f"schema {name} removed",
                f"Every operation that used {name} changes shape.",
                old_line=old_lines.get(base), schema=name,
            ))
            continue
        direction = directions[name]
        before, after = _fields(old_schemas[name]), _fields(new_schemas[name])
        for fname in sorted(before.keys() | after.keys()):
            prop = (*base, "properties", fname)
            target = f"{name}.{fname}"
            o, n = before.get(fname), after.get(fname)
            where = {"old_line": old_lines.get(prop), "new_line": new_lines.get(prop),
                     "schema": name, "prop": fname}
            if o and not n:
                if direction == "request":
                    severity = "non-breaking"
                    impact = f"Clients that still send {fname} have it ignored."
                else:
                    severity = "breaking"
                    impact = f"Clients reading {name}.{fname} get nothing back."
                req = "required" if o["required"] else "optional"
                result.changes.append(Change(
                    "removed_field", severity, target, f"{req} field {fname} removed",
                    impact, direction, **where,
                ))
            elif n and not o:
                if n["required"] and direction != "response":
                    result.changes.append(Change(
                        "added_required_field", "breaking", target,
                        f"new required field {fname}",
                        f"Requests from existing clients omit {fname} and are rejected with 422.",
                        direction, **where,
                    ))
                else:
                    req = "required" if n["required"] else "optional"
                    impact = (
                        "Existing clients ignore a field they do not know about."
                        if direction == "response"
                        else f"Existing clients do not send {fname}; it is optional, so "
                        "their requests still validate."
                    )
                    result.changes.append(Change(
                        "added_field", "non-breaking", target, f"new {req} field {fname}",
                        impact, direction, **where,
                    ))
            elif o and n:
                if _accepts(o["type"]) != _accepts(n["type"]):
                    severity, impact = _type_verdict(o["type"], n["type"], direction)
                    result.changes.append(Change(
                        "type_change", severity, target,
                        f"type {type_label(o['type'])} -> {type_label(n['type'])}",
                        impact, direction, **where,
                    ))
                if not o["required"] and n["required"]:
                    if direction == "response":
                        severity = "non-breaking"
                        impact = f"Responses now always include {fname}; readers lose nothing."
                    else:
                        severity = "breaking"
                        impact = f"Requests that omit {fname} are now rejected with 422."
                    result.changes.append(Change(
                        "now_required", severity, target, f"{fname} is now required",
                        impact, direction, **where,
                    ))
                elif o["required"] and not n["required"]:
                    if direction == "request":
                        severity = "non-breaking"
                        impact = f"Clients may keep sending {fname}; it is simply optional now."
                    else:
                        severity = "breaking"
                        impact = f"Readers that assume {fname} is always present can fail."
                    result.changes.append(Change(
                        "now_optional", severity, target, f"{fname} is now optional",
                        impact, direction, **where,
                    ))
    for name in sorted(new_schemas.keys() - old_schemas.keys()):
        result.changes.append(Change(
            "added_schema", "non-breaking", f"schemas.{name}", f"schema {name} added",
            "A new schema changes nothing for existing clients.",
            new_line=new_lines.get(("components", "schemas", name)), schema=name,
        ))

    result.sides = {
        "old": _side(old, old_lines, old_usage, directions, refs),
        "new": _side(new, new_lines, new_usage, directions, refs),
    }
    return result


def diff_texts(old_text: str, new_text: str) -> DiffResult:
    """Diff two OpenAPI documents given as YAML/JSON text.

    Raises:
        ValueError: If either document cannot be parsed (message names the line).
    """
    started = time.perf_counter()
    (old, old_root), (new, new_root) = _load(old_text), _load(new_text)
    result = _diff(old, new, _line_map(old_root), _line_map(new_root))
    result.elapsed_ms = (time.perf_counter() - started) * 1000
    return result


def diff_specs(new_text: str | None = None) -> DiffResult:
    """Diff the bundled v1.2.0 fixture against v1.3.0, or against ``new_text``."""
    texts = fixture_texts()
    return diff_texts(texts["old"], texts["new"] if new_text is None else new_text)
