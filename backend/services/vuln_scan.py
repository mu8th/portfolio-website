"""Vulnerability-scanner demo, driven by the vulnerability-scanner engine.

The vulnerability-scanner project ships a stdlib-only engine (in
:data:`config.SCANNER_ENGINE`). This service loads it by path and uses it two
ways:

* :func:`scan_sample` scans a small, deliberately vulnerable shop app bundled
  under ``samples/scan_target``. Every planted flaw and every safe look-alike
  is labeled in ``expected.json``, so the demo reports measured precision and
  recall instead of an unexplained count. The response carries the app's files
  whole, so the page can show each verdict on the code it belongs to.
* :func:`scan_snippet` scans text a visitor pastes, with the same rules.

Both also carry a *trace*: for a line the engine flagged, the rule that fired
and the text it matched; for a line it left alone, whether a rule matched and
which suppression cleared it. The engine reports only what it flags, so the
trace is taken by running the engine's own compiled rules and suppression
helpers on the line (see :func:`_trace_line`). It is checked against the
engine's findings and dropped wherever the two disagree.

The engine is loaded lazily, so the portfolio backend starts even when the
scanner checkout is missing; the endpoints then return an error payload.
"""

from __future__ import annotations

import importlib.util
import json
import keyword
import logging
import re
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

from .. import config

logger = logging.getLogger("portfolio-backend")

SAMPLE_DIR = config.SAMPLES_DIR / "scan_target"

#: Files in the sample directory that describe the sample instead of belonging
#: to it. They are kept out of the scan, its findings and its timing.
SAMPLE_META: frozenset[str] = frozenset({"README.md", "expected.json"})

#: Display label per engine category.
LABELS: dict[str, str] = {
    "sqli": "SQL injection",
    "xss": "XSS",
    "secrets": "Hardcoded secret",
    "outdated_deps": "Outdated dependency",
}

#: File name the rules assume for each snippet language.
SNIPPET_FILES: dict[str, str] = {
    "python": "snippet.py",
    "javascript": "snippet.js",
    "config": "settings.env",
}

MAX_SNIPPET_BYTES = 20_000

#: How many times the graded scan times the engine's pass over the sample app.
#: The page loads every demo at once, and a single run shares the server with
#: those requests (it measured anywhere from 4.5 to 100 ms on one machine);
#: the fastest of a few runs is the engine's own speed. Findings come from
#: the first run (the rules are deterministic, so every run finds the same).
ENGINE_RUNS = 5

#: The engine's line rules by category, in the order it applies them. Values
#: are the names of the engine's compiled pattern lists.
_RULE_LISTS: dict[str, str] = {
    "sqli": "SQLI_PATTERNS",
    "xss": "XSS_PATTERNS",
    "secrets": "SECRETS_PATTERNS",
}

#: Short names for the engine's line rules, keyed by pattern source. The SQL
#: statement rule is recognized by identity instead (see :func:`_rule_name`).
#: A pattern missing here, from a newer engine, is shown by its source alone.
_RULE_NAMES: dict[str, str] = {
    r"'\s*OR\s+[0-9]+\s*=\s*[0-9]+": "OR 1=1 tautology inside a string",
    r"f['\"](?:SELECT|INSERT|UPDATE|DELETE|DROP)\b[^'\"]*\{":
        "f-string SQL with an interpolated value",
    r"<script[^>]*>": "script tag",
    r"eval\s*\(": "eval call",
    r"document\.write\s*\(": "document.write call",
    r"(?:inner|outer)HTML\s*=(?!=)": "innerHTML or outerHTML assignment",
    r"insertAdjacentHTML\s*\(": "insertAdjacentHTML call",
    r"onclick\s*=": "inline onclick handler",
    r"(?i)password\s*=(?!=)\s*[^\s]+": "password assignment",
    r"(?i)api[_-]?key\s*=(?!=)\s*[^\s]+": "API key assignment",
    r"ghp_[A-Za-z0-9]{36,}": "GitHub token",
    r"AKIA[0-9A-Z]{16}": "AWS access key ID",
}
_SQL_STATEMENT_NAME = "SQL statement on a line that builds a string"
_STRING_BUILDING_NAME = "string building"

#: Requirements files the engine checks for vulnerable pins (root level only).
_PIN_FILES: frozenset[str] = frozenset({"requirements.txt", "requirements-dev.txt"})

#: Characters ``str.splitlines`` breaks a line on that a textarea does not.
#: A pasted snippet is shown one row per ``\n``, so these are replaced with a
#: space (the rules treat both as whitespace) and the engine's line numbers
#: and columns then agree with the rows on screen.
_ROW_BREAKS = {ord(ch): " " for ch in "\x0b\x0c\x1c\x1d\x1e\x85\u2028\u2029"}

_engine: Any = None

#: The private copy of the sample app that the engine scans (see _scan_copy).
_copy: tempfile.TemporaryDirectory[str] | None = None
_copy_lock = threading.Lock()


def _get_engine() -> Any:
    """Import the vulnerability-scanner engine module by absolute path (cached)."""
    global _engine
    if _engine is None:
        spec = importlib.util.spec_from_file_location(
            "vuln_scanner_engine", str(config.SCANNER_ENGINE)
        )
        if spec is None or spec.loader is None:
            raise RuntimeError(f"Cannot load scanner engine from {config.SCANNER_ENGINE}")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        _engine = module
    return _engine


def _map_finding(finding: dict[str, Any], lines: list[str] | None = None) -> dict[str, Any]:
    """Convert one engine finding into the shape the demo uses."""
    location = str(finding.get("location", ""))
    file_part, _, line_part = location.rpartition(":")
    try:
        line_no = int(finding.get("line") or line_part)
    except ValueError:
        line_no = 0
    category = str(finding.get("category", ""))
    code = ""
    if lines is not None and 1 <= line_no <= len(lines):
        code = lines[line_no - 1]
    elif category == "outdated_deps":
        code = str(finding.get("description", ""))
    return {
        "file": file_part,
        "line": line_no,
        "column": finding.get("column"),
        "end_column": finding.get("end_column"),
        "category": category,
        "label": LABELS.get(category, category),
        "severity_score": float(finding.get("severity_score", 0.0)),
        "code": code.rstrip()[:200],
        "remediation": finding.get("remediation_suggestion") or "",
    }


# ── Trace: what the engine's rules saw on a line ──────────────────────────


def _rule_name(engine: Any, pattern: Any) -> str | None:
    """A short name for one of the engine's compiled patterns, if it has one."""
    if pattern is getattr(engine, "_SQL_STATEMENT", None):
        return _SQL_STATEMENT_NAME
    return _RULE_NAMES.get(pattern.pattern)


def _span(engine: Any, match: Any) -> dict[str, Any]:
    """The part of a line one pattern matched, in the engine's 1-based columns."""
    return {
        "column": match.start() + 1,
        "end_column": match.end() + 1,
        "text": match.group(0)[:160],
        "pattern": match.re.pattern,
        "rule": _rule_name(engine, match.re),
    }


def _sink_detail(engine: Any, line: str, match: Any) -> dict[str, Any] | None:
    """Which of the engine's safe HTML-sink cases cleared an XSS match.

    Called only after the engine's own ``_html_sink_is_safe`` has cleared the
    match. It follows that function's branches in the same order to name the
    one that applied, and returns None when none does (a newer engine with a
    case this does not know), so the page falls back to a general reason.
    """
    sink = match.group(0)
    if "HTML" not in sink:
        return {"kind": "static_handler"} if sink.startswith("onclick") else None
    rhs = line[match.end():].strip().rstrip(";").strip()
    if re.fullmatch(r"'[^']*'|\"[^\"]*\"", rhs):
        return {"kind": "empty_string" if len(rhs) == 2 else "fixed_string"}
    if rhs.startswith("`") and rhs.endswith("`") and len(rhs) >= 2:
        expressions = re.findall(r"\$\{([^}]*)\}", rhs)
        if not expressions:
            return {"kind": "static_template"}
        escapers: list[str] = []
        for expression in expressions:
            called = engine._ESCAPER.match(expression)
            if called is None:
                return None
            name = called.group(0).strip().rstrip("(").strip()
            if name not in escapers:
                escapers.append(name)
        return {"kind": "escaped_template", "count": len(expressions), "escapers": escapers}
    return None


def _placeholder_detail(engine: Any, matched: str, suffix: str) -> dict[str, Any] | None:
    """Which of the engine's placeholder cases cleared a secrets match.

    Called only after the engine's own ``_secret_value_is_placeholder`` has
    cleared the match; follows its branches in order and returns None when
    none applies, like :func:`_sink_detail`.
    """
    if "=" not in matched:
        return None
    raw = matched.split("=", 1)[1].strip()
    value = raw.strip("'\"")
    if not value:
        return {"kind": "empty"}
    if value.lower() in {"none", "null"}:
        return {"kind": "none", "value": value}
    reference = re.match(r"^(os\.|getenv|\$\{|\{|<|%)", value, re.IGNORECASE)
    if reference:
        return {"kind": "reference", "value": value, "prefix": reference.group(0)}
    if suffix in getattr(engine, "_CODE_EXTENSIONS", ()) and raw[:1] not in {"'", '"', "`"}:
        return {"kind": "variable", "value": value}
    return None


def _sql_halves(engine: Any, line: str) -> dict[str, Any]:
    """The two halves the engine's SQL statement rule needs on one line.

    The rule fires only where a SQL statement and string building share a
    line. For a planted injection the engine missed, this shows which half
    the line lacks.
    """
    statement = engine._SQL_STATEMENT.search(line)
    building = engine._DYNAMIC_SQL.search(line)
    return {
        "statement": _span(engine, statement) if statement else None,
        "building": (
            {**_span(engine, building), "rule": _STRING_BUILDING_NAME} if building else None
        ),
        "patterns": [engine._SQL_STATEMENT.pattern, engine._DYNAMIC_SQL.pattern],
    }


def _sql_sources(engine: Any, lines: list[str], line_no: int) -> list[dict[str, Any]]:
    """Where the halves of the SQL rule are, for a missed line that lacks them.

    The engine reads one line at a time, so SQL assembled in variables on
    other lines never shows it a statement next to string building. For each
    name used on the missed line, this finds the nearest line above it in the
    same file that assigns that name, and runs the engine's own statement and
    string-building patterns on it. It is a lookup to show the reader where
    the halves are, not part of the scan, and it never changes a verdict.

    Returns:
        One entry per assigned name whose line holds a half, in the order the
        names are used: the ``name``, its span on the missed line (``column``,
        ``end_column``), the ``line`` that assigns it, and the ``statement``
        and ``building`` spans on that line (either may be None).
    """
    text = lines[line_no - 1]
    sources: list[dict[str, Any]] = []
    seen: set[str] = set()
    for use in re.finditer(r"(?<![\w.])[A-Za-z_]\w*", text):
        name = use.group(0)
        if name in seen or keyword.iskeyword(name):
            continue
        seen.add(name)
        assigns = re.compile(rf"^\s*{re.escape(name)}\s*(?::[^=]*)?=(?!=)")
        number = next((n for n in range(line_no - 1, 0, -1) if assigns.match(lines[n - 1])), 0)
        if not number:
            continue
        halves = _sql_halves(engine, lines[number - 1])
        if halves["statement"] or halves["building"]:
            sources.append({
                "name": name, "column": use.start() + 1, "end_column": use.end() + 1,
                "line": number, "statement": halves["statement"], "building": halves["building"],
            })
    return sources


def _trace_category(engine: Any, line: str, category: str, suffix: str) -> dict[str, Any] | None:
    """One category's rules on one line.

    Returns a ``flagged`` step when the engine's own ``_match_line`` returns a
    match, a ``cleared`` step when a pattern of that category matched but a
    suppression discarded it, and None when no pattern matched at all. A
    cleared step names the suppression (``cleared_by``) and, where it can
    tell, the case of it that applied (``detail``).
    """
    fired = engine._match_line(line, category, suffix)
    if fired is not None:
        step = {"outcome": "flagged", "category": category, **_span(engine, fired)}
        if fired.re is engine._SQL_STATEMENT:
            # A statement counts only next to string building: show that too.
            builder = engine._DYNAMIC_SQL.search(line)
            if builder is not None:
                step["also"] = {**_span(engine, builder), "rule": _STRING_BUILDING_NAME}
        return step
    for pattern in getattr(engine, _RULE_LISTS[category]):
        match = pattern.search(line)
        if match is None:
            continue
        # _match_line returned None, so every pattern that matches was cleared.
        detail = None
        if category == "sqli":
            reason = "static_sql" if pattern is engine._SQL_STATEMENT else "suppressed"
        elif category == "xss":
            if engine._is_static_script_tag(line, match):
                reason = "static_markup"
            elif engine._html_sink_is_safe(line, match):
                reason = "safe_sink"
                detail = _sink_detail(engine, line, match)
            else:
                reason = "suppressed"
        elif engine._secret_value_is_placeholder(match.group(0), suffix):
            reason = "placeholder"
            detail = _placeholder_detail(engine, match.group(0), suffix)
        else:
            reason = "suppressed"
        step = {"outcome": "cleared", "category": category, "cleared_by": reason,
                **_span(engine, match)}
        if detail:
            step["detail"] = detail
        return step
    return None


def _trace_line(engine: Any, line: str, filename: str) -> dict[str, Any]:
    """Run the engine's line rules on one line and keep what it discards.

    Mirrors the engine's ``_scan_lines`` for a single line: the same
    categories in the same order, the comment skip for the SQL and XSS rules,
    and no code rules at all on documentation files.

    Returns:
        ``flagged`` (one step per category that fires), ``cleared`` (the first
        pattern that matched and was discarded, or None) and ``comment``.

    Raises:
        AttributeError: When this engine version does not expose its rules.
    """
    suffix = Path(filename).suffix.lower()
    if suffix in engine.DOC_EXTENSIONS:
        return {"flagged": [], "cleared": None, "comment": False}
    is_comment = line.lstrip().startswith(engine._COMMENT_PREFIXES)
    flagged: list[dict[str, Any]] = []
    cleared: dict[str, Any] | None = None
    for category in _RULE_LISTS:
        step = _trace_category(engine, line, category, suffix)
        if step is None:
            continue
        if is_comment and category in {"sqli", "xss"}:
            # The engine never tries these rules on a comment line.
            step = {key: value for key, value in step.items() if key not in {"also", "detail"}}
            step.update(outcome="cleared", cleared_by="comment")
        if step["outcome"] == "flagged":
            flagged.append(step)
        elif cleared is None:
            cleared = step
    return {"flagged": flagged, "cleared": cleared, "comment": is_comment}


def _trace_pin(engine: Any, line: str) -> dict[str, Any]:
    """One requirements line against the engine's advisory table."""
    text = line.strip()
    if not text or text.startswith("#") or "==" not in text:
        return {"outcome": "no_match"}
    name, _, version = text.partition("==")
    spec = engine.KNOWN_VULNERABLE_DEPS.get(name.strip().lower())
    if spec is None:
        return {"outcome": "no_match"}
    below = engine._version_tuple(version) < engine._version_tuple(spec[0])
    return {
        "outcome": "flagged" if below else "pin_ok",
        "category": "outdated_deps",
        "name": name.strip(),
        "pinned": version.strip(),
        "safe_version": spec[0],
        "advisory": spec[1],
    }


def _same_span(step: dict[str, Any], finding: dict[str, Any]) -> bool:
    return (step.get("category") == finding["category"]
            and step.get("column") == finding["column"]
            and step.get("end_column") == finding["end_column"])


def _row_trace(engine: Any, rel: str, line: str,
               found: dict[str, Any] | None) -> dict[str, Any] | None:
    """The trace for one line of the sample app, or None if it cannot be trusted.

    The verdict always comes from the engine's findings. The trace only adds
    detail, so when it disagrees with the finding (or this engine version
    hides its rules) the line is shown without one.
    """
    try:
        if rel in _PIN_FILES:
            step = _trace_pin(engine, line)
            pinned = bool(found and found["category"] == "outdated_deps")
            return step if (step["outcome"] == "flagged") == pinned else None
        steps = _trace_line(engine, line, rel)
    except AttributeError:
        return None
    if found:
        return next((s for s in steps["flagged"] if _same_span(s, found)), None)
    if steps["flagged"]:
        return None
    if steps["cleared"]:
        return steps["cleared"]
    return {"outcome": "comment" if steps["comment"] else "no_match"}


# ── The graded sample app ─────────────────────────────────────────────────


def _sample_files() -> dict[str, bytes]:
    """The sample app's files by relative path, label files left out."""
    files: dict[str, bytes] = {}
    for path in sorted(SAMPLE_DIR.rglob("*")):
        rel = path.relative_to(SAMPLE_DIR)
        if (path.is_file() and rel.as_posix() not in SAMPLE_META
                and not config.WALK_SKIP.intersection(rel.parts)):
            files[rel.as_posix()] = path.read_bytes()
    return files


def _split(raw: bytes) -> list[str]:
    """A file's lines, split the way the engine splits them."""
    return raw.decode("utf-8", errors="ignore").splitlines()


def _scan_copy(engine: Any, files: dict[str, bytes], runs: int = 1) -> dict[str, Any]:
    """Run the engine's directory scan over a private copy of the app's files.

    The sample directory also holds the labels. Scanning a copy of the app
    alone keeps them out of the engine's findings and out of its timing, so
    the reported scan time is for exactly the files shown. The copy is kept
    for the life of the process and rewritten only when the sample changes:
    files written just before a scan can be slower to open (a virus scanner
    inspects them first), which would charge the engine for the copying.

    With ``runs`` above one the scan is repeated on the same copy and the
    result of the first run is returned, with ``durations_ms`` added: the
    engine's own measurement of every run, in order.
    """
    global _copy
    with _copy_lock:
        if _copy is None or not Path(_copy.name).is_dir():
            _copy = tempfile.TemporaryDirectory(prefix="scan-target-")
        root = Path(_copy.name)
        present = {p.relative_to(root).as_posix() for p in root.rglob("*") if p.is_file()}
        for rel in present - files.keys():
            (root / rel).unlink()
        for rel, raw in files.items():
            dest = root / rel
            if rel not in present or dest.read_bytes() != raw:
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(raw)
        result = engine.scan_codebase(str(root))
        durations = [float(result.get("duration_ms", 0.0))]
        for _ in range(runs - 1):
            durations.append(float(engine.scan_codebase(str(root)).get("duration_ms", 0.0)))
        result["durations_ms"] = durations
        return result


def _expected(files: dict[str, list[str]]) -> list[dict[str, Any]]:
    """Load the labels and resolve each one to a (file, line) by its quoted text."""
    labels = json.loads((SAMPLE_DIR / "expected.json").read_text(encoding="utf-8"))["lines"]
    resolved: list[dict[str, Any]] = []
    for label in labels:
        lines = files.get(label["file"], [])
        line_no = next((i for i, text in enumerate(lines, 1) if label["text"] in text), 0)
        if not line_no:
            raise RuntimeError(f"expected.json label not found: {label['file']}: {label['text']}")
        resolved.append({**label, "line": line_no, "code": lines[line_no - 1].rstrip()})
    return resolved


def _grade(labels: list[dict[str, Any]],
           by_line: dict[tuple[str, int], list[dict[str, Any]]]) -> list[dict[str, Any]]:
    """One row per labeled line, plus one per unlabeled line the engine flagged.

    A planted flaw counts as caught only when a finding of its own category is
    on its line; a safe look-alike counts as a false alarm when any finding is.
    """
    rows: list[dict[str, Any]] = []
    for label in labels:
        found = by_line.get((label["file"], label["line"]), [])
        flaw = label.get("flaw")
        if flaw:
            hit = next((f for f in found if f["category"] == flaw), None)
            verdict = "true_positive" if hit else "missed"
            finding = hit or next(iter(found), None)
        else:
            verdict = "false_positive" if found else "correctly_ignored"
            finding = next(iter(found), None)
        rows.append({
            "file": label["file"], "line": label["line"], "code": label["code"],
            "expected": flaw, "why": label.get("why", ""), "finding": finding,
            "verdict": verdict, "labeled": True,
        })
    labeled = {(label["file"], label["line"]) for label in labels}
    for key, found in by_line.items():
        if key not in labeled:
            rows.append({
                "file": key[0], "line": key[1], "code": found[0]["code"],
                "expected": None, "why": "Not labeled as a flaw.", "finding": found[0],
                "verdict": "false_positive", "labeled": False,
            })
    return rows


def scan_sample() -> dict[str, Any]:
    """Scan the labeled sample app and grade the engine against the labels.

    Returns:
        ``lines`` (every labeled line plus any unlabeled finding, each with a
        ``verdict``: true_positive, missed, correctly_ignored or false_positive,
        and a ``trace``; a missed SQL injection's trace also has ``halves``,
        the two parts of the SQL rule its line has or lacks, with ``sources``:
        the lines above that assign the names it uses and hold a half, see
        :func:`_sql_sources`), a ``summary``
        with precision and recall, the raw ``findings``, and ``files``: each
        file of the app as a list of lines.
        Files are ordered by the engine's severity for the flaws planted in
        them, least severe first, and ``lines`` follows the same order.
        The engine's pass over the app's files is run ``ENGINE_RUNS`` times:
        ``engine_runs_ms`` holds the engine's own measurement of each run and
        ``engine_ms`` the fastest. ``scan_time_ms`` is the whole call,
        including loading, the repeated runs and grading.
    """
    started = time.perf_counter()
    engine = _get_engine()
    raw_files = _sample_files()
    files = {rel: _split(raw) for rel, raw in raw_files.items()}
    result = _scan_copy(engine, raw_files, ENGINE_RUNS)
    durations = result["durations_ms"]

    findings = []
    for raw in result.get("vulnerabilities", []):
        rel = str(raw.get("location", "")).rpartition(":")[0]
        findings.append(_map_finding(raw, files.get(rel, [])))
    by_line: dict[tuple[str, int], list[dict[str, Any]]] = {}
    for finding in findings:
        by_line.setdefault((finding["file"], finding["line"]), []).append(finding)
    rows = _grade(_expected(files), by_line)

    # Least severe file first, so a reader meets the dependency pin before the
    # SQL. Severity is the engine's own table, applied to the planted flaws.
    worst: dict[str, float] = dict.fromkeys(files, 0.0)
    for row in rows:
        if row["expected"] and row["file"] in worst:
            worst[row["file"]] = max(worst[row["file"]], engine.classify_severity(row["expected"]))
    order = {name: i for i, name in enumerate(sorted(files, key=lambda f: (worst[f], f)))}
    rows.sort(key=lambda r: (order.get(r["file"], len(order)), r["line"]))
    for row in rows:
        lines = files.get(row["file"], [])
        text = lines[row["line"] - 1] if 1 <= row["line"] <= len(lines) else row["code"]
        row["trace"] = _row_trace(engine, row["file"], text, row["finding"])
        if row["trace"] and row["verdict"] == "missed" and row["expected"] == "sqli":
            # Say which half of the SQL rule this line lacks, and where the
            # names it uses were given the halves.
            try:
                halves = _sql_halves(engine, text)
                if 1 <= row["line"] <= len(lines):
                    halves["sources"] = _sql_sources(engine, lines, row["line"])
                row["trace"]["halves"] = halves
            except AttributeError:
                pass

    counts = {v: sum(1 for r in rows if r["verdict"] == v) for v in
              ("true_positive", "missed", "correctly_ignored", "false_positive")}
    tp, fp, fn = counts["true_positive"], counts["false_positive"], counts["missed"]
    return {
        "target": "sample shop app",
        "files_scanned": len(files),
        "line_count": sum(len(lines) for lines in files.values()),
        "files": [{"path": name, "lines": files[name]} for name in order],
        "lines": rows,
        "summary": {
            **counts,
            "precision": round(tp / (tp + fp), 3) if tp + fp else 1.0,
            "recall": round(tp / (tp + fn), 3) if tp + fn else 1.0,
        },
        "labels": LABELS,
        "findings": findings,
        "engine_ms": min(durations),
        "engine_runs_ms": durations,
        "scan_time_ms": round((time.perf_counter() - started) * 1000, 2),
    }


# ── Pasted code ───────────────────────────────────────────────────────────


def _trace_snippet(engine: Any, lines: list[str], filename: str,
                   findings: list[dict[str, Any]]) -> list[dict[str, Any]] | None:
    """Add the fired rule to each finding and list the cleared look-alikes.

    Returns the lines where a pattern matched and a suppression cleared it, or
    None (leaving ``findings`` as the engine reported them) when the trace does
    not reproduce the engine's findings exactly.
    """
    by_line: dict[int, list[dict[str, Any]]] = {}
    for finding in findings:
        by_line.setdefault(finding["line"], []).append(finding)
    cleared: list[dict[str, Any]] = []
    details: list[tuple[dict[str, Any], dict[str, Any]]] = []
    try:
        for number, line in enumerate(lines, 1):
            steps = _trace_line(engine, line, filename)
            found = by_line.get(number, [])
            if len(steps["flagged"]) != len(found):
                return None
            for finding in found:
                step = next((s for s in steps["flagged"] if _same_span(s, finding)), None)
                if step is None:
                    return None
                details.append((finding, step))
            if not found and steps["cleared"]:
                step = steps["cleared"]
                cleared.append({
                    "line": number, "column": step["column"], "end_column": step["end_column"],
                    "category": step["category"],
                    "label": LABELS.get(step["category"], step["category"]),
                    "cleared_by": step["cleared_by"], "detail": step.get("detail"),
                    "text": step["text"], "pattern": step["pattern"], "rule": step["rule"],
                })
    except AttributeError:
        return None
    for finding, step in details:
        finding.update(text=step["text"], pattern=step["pattern"], rule=step["rule"])
        if "also" in step:
            finding["also"] = step["also"]
    return cleared


def scan_snippet(code: str, language: str = "python") -> dict[str, Any]:
    """Scan pasted code with the engine's rules.

    Uses the engine's in-memory ``scan_text`` when it has one; older engines
    only scan paths, so the snippet is written to a private temporary file.

    Returns:
        ``findings`` (ordered by line, each with the matched span and, when
        ``traced``, the rule that fired), ``cleared`` (lines where a pattern
        matched and a suppression discarded it), ``line_count``, ``engine_ms``
        (the engine's own measurement of the scan) and ``scan_time_ms`` (the
        whole call, trace included).

    Raises:
        ValueError: For an unknown language or a snippet over 20 KB.
    """
    if language not in SNIPPET_FILES:
        raise ValueError("Choose python, javascript or config.")
    if len(code.encode("utf-8")) > MAX_SNIPPET_BYTES:
        raise ValueError("Paste at most 20 KB of code.")
    started = time.perf_counter()
    engine = _get_engine()
    filename = SNIPPET_FILES[language]
    code = code.translate(_ROW_BREAKS)
    if hasattr(engine, "scan_text"):
        result = engine.scan_text(code, filename)
    else:  # pragma: no cover - engine versions before scan_text()
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / filename
            path.write_text(code, encoding="utf-8")
            result = engine.scan_codebase(str(path))
    lines = code.splitlines()
    findings = sorted((_map_finding(f, lines) for f in result["vulnerabilities"]),
                      key=lambda f: (f["line"], f["column"] or 0))
    cleared = _trace_snippet(engine, lines, filename, findings)
    if cleared is None:
        logger.warning("scanner trace disagrees with the engine; showing findings without it")
    return {
        "language": language,
        "line_count": len(lines),
        "findings": findings,
        "cleared": cleared or [],
        "traced": cleared is not None,
        "labels": LABELS,
        "engine_ms": float(result.get("duration_ms", 0.0)),
        "scan_time_ms": round((time.perf_counter() - started) * 1000, 2),
    }
