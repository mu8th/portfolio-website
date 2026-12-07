"""Tests for the vulnerability-scanner demo's code view and rule trace.

The graded scan itself is covered in ``test_services.py``; these tests cover
what the page draws from it: the files shown whole, the trace that says which
rule fired or which suppression cleared a line, and the snippet marks.

Run from the ``portfolio-website`` directory:

    python -m pytest backend/tests -q
"""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Any

import pytest

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.services import vuln_scan  # noqa: E402

APP_FILES = ["requirements.txt", "shop/config.py", "static/app.js", "shop/db.py"]


@pytest.fixture(scope="module")
def sample() -> dict[str, Any]:
    return vuln_scan.scan_sample()


def _row(sample: dict[str, Any], file: str, text: str) -> dict[str, Any]:
    return next(r for r in sample["lines"] if r["file"] == file and text in r["code"])


# ── The sample app, shown whole ───────────────────────────────────────────


def test_files_are_the_app_whole_least_severe_first(sample: dict[str, Any]) -> None:
    assert [f["path"] for f in sample["files"]] == APP_FILES
    for shown in sample["files"]:
        on_disk = (vuln_scan.SAMPLE_DIR / shown["path"]).read_text(encoding="utf-8").splitlines()
        assert shown["lines"] == on_disk
    assert sample["files_scanned"] == len(APP_FILES)
    assert sample["line_count"] == sum(len(f["lines"]) for f in sample["files"])


def test_every_row_points_at_the_line_it_grades(sample: dict[str, Any]) -> None:
    lines = {f["path"]: f["lines"] for f in sample["files"]}
    order = [(APP_FILES.index(r["file"]), r["line"]) for r in sample["lines"]]
    assert order == sorted(order)
    for row in sample["lines"]:
        assert lines[row["file"]][row["line"] - 1].rstrip() == row["code"]


def test_label_files_are_kept_out_of_the_scan(monkeypatch: pytest.MonkeyPatch) -> None:
    engine = vuln_scan._get_engine()
    real = engine.scan_codebase
    scanned: list[str] = []

    def spy(target: str, *args: Any, **kwargs: Any) -> dict[str, Any]:
        root = Path(target)
        files = (p.relative_to(root).as_posix() for p in root.rglob("*") if p.is_file())
        scanned.extend(sorted(files))
        return real(target, *args, **kwargs)

    monkeypatch.setattr(engine, "scan_codebase", spy)
    result = vuln_scan.scan_sample()
    assert scanned == sorted(APP_FILES) * vuln_scan.ENGINE_RUNS
    assert {f["file"] for f in result["findings"]} <= set(APP_FILES)
    assert result["engine_ms"] > 0


def test_scan_time_is_the_fastest_of_the_engines_runs(monkeypatch: pytest.MonkeyPatch) -> None:
    engine = vuln_scan._get_engine()
    real = engine.scan_codebase
    reported = iter([9.0, 4.0, 30.0, 5.0, 6.0])

    def timed(target: str, *args: Any, **kwargs: Any) -> dict[str, Any]:
        return {**real(target, *args, **kwargs), "duration_ms": next(reported)}

    monkeypatch.setattr(vuln_scan, "ENGINE_RUNS", 5)
    monkeypatch.setattr(engine, "scan_codebase", timed)
    result = vuln_scan.scan_sample()
    assert result["engine_runs_ms"] == [9.0, 4.0, 30.0, 5.0, 6.0]
    assert result["engine_ms"] == 4.0
    # The findings are the first run's, and grading is unchanged by repeating.
    assert result["summary"]["true_positive"] == 9 and result["summary"]["missed"] == 1


def test_the_scanned_copy_follows_the_sample() -> None:
    engine = vuln_scan._get_engine()
    vuln_scan._scan_copy(engine, {"a.py": b"x = 1\n", "web/b.js": b"eval(x)\n"})
    result = vuln_scan._scan_copy(engine, {"a.py": b"eval(y)\n"})
    root = Path(vuln_scan._copy.name)
    on_disk = sorted(p.relative_to(root).as_posix() for p in root.rglob("*") if p.is_file())
    assert on_disk == ["a.py"]
    assert (root / "a.py").read_bytes() == b"eval(y)\n"
    assert [f["location"] for f in result["vulnerabilities"]] == ["a.py:1"]
    # The real sample is restored on the next graded scan.
    assert [f["path"] for f in vuln_scan.scan_sample()["files"]] == APP_FILES


# ── The trace: which rule fired, or why a line was left alone ─────────────


def test_trace_matches_every_finding(sample: dict[str, Any]) -> None:
    flagged = [r for r in sample["lines"] if r["finding"]]
    assert flagged
    for row in flagged:
        trace, finding = row["trace"], row["finding"]
        assert trace is not None and trace["outcome"] == "flagged"
        assert trace["category"] == finding["category"]
        if finding["category"] != "outdated_deps":
            assert trace["column"] == finding["column"]
            assert trace["end_column"] == finding["end_column"]
            start, end = trace["column"] - 1, trace["end_column"] - 1
            assert row["code"][start:end] == trace["text"]
            assert trace["rule"]


def test_caught_sql_shows_the_statement_and_the_string_building(sample: dict[str, Any]) -> None:
    trace = _row(sample, "shop/db.py", "WHERE name = '\" + name")["trace"]
    assert trace["text"] == "SELECT * FROM"
    assert trace["rule"] == "SQL statement on a line that builds a string"
    assert trace["also"]["text"] == '" +'
    assert trace["also"]["rule"] == "string building"


def test_safe_lookalikes_say_which_suppression_cleared_them(sample: dict[str, Any]) -> None:
    env = 'PASSWORD = os.environ["DB_PASSWORD"]'
    cases = [
        ("shop/db.py", "WHERE id = ?", "sqli", "static_sql", "SELECT * FROM"),
        ("shop/config.py", "os.environ", "secrets", "placeholder", env),
        ("shop/config.py", "SMTP_PASSWORD = None", "secrets", "placeholder", "PASSWORD = None"),
        ("static/app.js", "list.innerHTML = '';", "xss", "safe_sink", "innerHTML ="),
        ("static/app.js", "esc(item.name)", "xss", "safe_sink", "innerHTML ="),
    ]
    for file, text, category, reason, matched in cases:
        row = _row(sample, file, text)
        assert row["verdict"] == "correctly_ignored"
        trace = row["trace"]
        assert trace["outcome"] == "cleared"
        assert (trace["category"], trace["cleared_by"]) == (category, reason)
        assert trace["text"] == matched


def test_other_safe_lines_report_no_match_a_comment_or_a_safe_pin(sample: dict[str, Any]) -> None:
    comment = _row(sample, "shop/db.py", "# update the balance")
    assert comment["trace"] == {"outcome": "comment"}
    comparison = _row(sample, "shop/config.py", "if password == stored")
    assert comparison["trace"] == {"outcome": "no_match"}
    pin = _row(sample, "requirements.txt", "requests==")["trace"]
    assert pin["outcome"] == "pin_ok"
    assert (pin["name"], pin["pinned"], pin["safe_version"]) == ("requests", "2.31.0", "2.20.0")
    flask = _row(sample, "requirements.txt", "flask==")["trace"]
    assert flask["outcome"] == "flagged" and flask["safe_version"] == "2.0.1"


def test_the_deliberate_miss_matches_no_rule(sample: dict[str, Any]) -> None:
    missed = [r for r in sample["lines"] if r["verdict"] == "missed"]
    assert [r["code"].strip() for r in missed] == [
        "return cur.execute(BASE_QUERY + clause).fetchall()"]
    trace = missed[0]["trace"]
    assert trace["outcome"] == "no_match"
    assert missed[0]["finding"] is None
    # The SQL rule needs a statement and string building on one line; this
    # line has neither, and the patterns shown are the engine's own.
    engine = vuln_scan._get_engine()
    halves = {key: value for key, value in trace["halves"].items() if key != "sources"}
    assert halves == {
        "statement": None, "building": None,
        "patterns": [engine._SQL_STATEMENT.pattern, engine._DYNAMIC_SQL.pattern],
    }


def test_the_miss_shows_where_its_names_were_given_the_halves(sample: dict[str, Any]) -> None:
    missed = next(r for r in sample["lines"] if r["verdict"] == "missed")
    sources = missed["trace"]["halves"]["sources"]
    db = next(f["lines"] for f in sample["files"] if f["path"] == "shop/db.py")
    assert [(s["name"], s["line"]) for s in sources] == [("BASE_QUERY", 33), ("clause", 37)]
    base, clause = sources
    assert db[base["line"] - 1].startswith("BASE_QUERY = ")
    assert db[clause["line"] - 1].strip().startswith("clause = ")
    # The statement half is on one line, the string building on the other.
    assert base["statement"]["text"] == "SELECT * FROM" and base["building"] is None
    assert clause["statement"] is None and clause["building"]["rule"] == "string building"
    start, end = clause["building"]["column"] - 1, clause["building"]["end_column"] - 1
    assert db[clause["line"] - 1][start:end] == clause["building"]["text"]
    # Each name's span is where the missed line uses it.
    for source in sources:
        assert missed["code"][source["column"] - 1:source["end_column"] - 1] == source["name"]


def test_sql_sources_follow_each_name_to_its_nearest_assignment() -> None:
    engine = vuln_scan._get_engine()
    lines = [
        'query = "SELECT id FROM users"',      # shadowed by the later assignment
        'where = "WHERE a = " + a',
        'query = "DELETE FROM carts "',
        "limit: int = 10",                     # assigned, but holds no half
        "if where == other:",                  # a comparison, not an assignment
        "cur.execute(query + where, limit)",
    ]
    sources = vuln_scan._sql_sources(engine, lines, 6)
    assert [(s["name"], s["line"]) for s in sources] == [("query", 3), ("where", 2)]
    assert sources[0]["statement"]["text"] == "DELETE FROM"
    assert sources[0]["building"] is None
    assert sources[1]["statement"] is None
    assert sources[1]["building"]["text"] == '" +'
    # Attributes (".execute"), keywords and names never assigned are skipped.
    assert vuln_scan._sql_sources(engine, ["x = 1", "return obj.query(x)"], 2) == []


def test_sql_halves_find_the_half_a_line_has() -> None:
    engine = vuln_scan._get_engine()
    built = vuln_scan._sql_halves(engine, "    clause = \"WHERE status = '%s'\" % status")
    assert built["statement"] is None
    assert built["building"]["rule"] == "string building"
    static = vuln_scan._sql_halves(engine, 'BASE_QUERY = "SELECT * FROM users "')
    assert static["statement"]["text"] == "SELECT * FROM"
    assert static["building"] is None


def test_safe_lookalikes_name_the_case_that_cleared_them(sample: dict[str, Any]) -> None:
    cases = [
        ("shop/config.py", "os.environ",
         {"kind": "reference", "value": 'os.environ["DB_PASSWORD"]', "prefix": "os."}),
        ("shop/config.py", "SMTP_PASSWORD = None", {"kind": "none", "value": "None"}),
        ("static/app.js", "list.innerHTML = '';", {"kind": "empty_string"}),
        ("static/app.js", "esc(item.name)",
         {"kind": "escaped_template", "count": 2, "escapers": ["esc"]}),
        ("static/app.js", "No results", {"kind": "fixed_string"}),
    ]
    for file, text, detail in cases:
        assert _row(sample, file, text)["trace"]["detail"] == detail, text
    # Suppressions with a single case carry no detail.
    assert "detail" not in _row(sample, "shop/db.py", "WHERE id = ?")["trace"]


def test_cleared_cases_follow_the_engine_and_fall_back_when_unknown() -> None:
    engine = vuln_scan._get_engine()
    for line, detail in [
        ("el.innerHTML = `<b>${esc(a)}</b>${escapeHtml(b)}`;",
         {"kind": "escaped_template", "count": 2, "escapers": ["esc", "escapeHtml"]}),
        ("el.innerHTML = `<hr>`;", {"kind": "static_template"}),
        ("x.onclick = go;", {"kind": "static_handler"}),
    ]:
        step = vuln_scan._trace_line(engine, line, "a.js")["cleared"]
        assert step["cleared_by"] == "safe_sink" and step["detail"] == detail, line
    for line, detail in [
        ("password = ''", {"kind": "empty"}),
        ("API_KEY=${API_KEY}", {"kind": "reference", "value": "${API_KEY}", "prefix": "${"}),
    ]:
        step = vuln_scan._trace_line(engine, line, "settings.env")["cleared"]
        assert step["cleared_by"] == "placeholder" and step["detail"] == detail, line
    variable = vuln_scan._trace_line(engine, "login(password=form.password)", "a.py")["cleared"]
    assert variable["detail"] == {"kind": "variable", "value": "form.password)"}
    # A case the mirror does not know gives no detail rather than a wrong one.
    match = engine.XSS_PATTERNS[3].search("el.innerHTML = `${clean(a)}`")
    assert vuln_scan._sink_detail(engine, "el.innerHTML = `${clean(a)}`", match) is None
    assert vuln_scan._placeholder_detail(engine, 'password="hunter2"', ".env") is None
    # A comment keeps only the comment as its reason.
    comment = vuln_scan._trace_line(engine, "// el.innerHTML = '';", "a.js")["cleared"]
    assert comment["cleared_by"] == "comment" and "detail" not in comment


def test_every_engine_rule_has_a_name() -> None:
    engine = vuln_scan._get_engine()
    for list_name in vuln_scan._RULE_LISTS.values():
        for pattern in getattr(engine, list_name):
            assert vuln_scan._rule_name(engine, pattern), pattern.pattern


def test_trace_is_dropped_where_it_disagrees_with_the_finding() -> None:
    engine = vuln_scan._get_engine()
    line = "    query = \"SELECT * FROM users WHERE name = '\" + name + \"'\""
    finding = {"category": "sqli", "column": 1, "end_column": 3}
    assert vuln_scan._row_trace(engine, "shop/db.py", line, finding) is None
    # A line the engine left alone, yet a rule fires on it: not trusted either.
    assert vuln_scan._row_trace(engine, "shop/db.py", line, None) is None
    # An engine that hides its rules gives no trace instead of an error.
    assert vuln_scan._row_trace(object(), "shop/db.py", line, None) is None


def test_grading_uses_the_finding_of_the_planted_category() -> None:
    label = {"file": "a.py", "line": 3, "code": "x", "flaw": "sqli", "why": "planted"}
    xss = {"file": "a.py", "line": 3, "category": "xss", "code": "x"}
    sqli = {"file": "a.py", "line": 3, "category": "sqli", "code": "x"}
    stray = {"file": "a.py", "line": 9, "category": "secrets", "code": "y"}
    rows = vuln_scan._grade([label], {("a.py", 3): [xss, sqli], ("a.py", 9): [stray]})
    assert [(r["line"], r["verdict"], r["finding"]["category"]) for r in rows] == [
        (3, "true_positive", "sqli"),
        (9, "false_positive", "secrets"),
    ]


# ── Pasted code ───────────────────────────────────────────────────────────


def test_snippet_findings_carry_the_rule_and_cleared_lookalikes() -> None:
    code = (
        "def find_user(conn, name):\n"
        "    query = \"SELECT * FROM users WHERE name = '\" + name + \"'\"\n"
        "    return conn.execute(\"SELECT * FROM orders WHERE id = ?\", (name,))\n"
        "DB_PASSWORD = os.environ[\"DB_PASSWORD\"]\n"
        "API_KEY = \"live-key-1234567890\"\n"
    )
    out = vuln_scan.scan_snippet(code, "python")
    assert out["traced"] is True
    assert [(f["line"], f["category"]) for f in out["findings"]] == [(2, "sqli"), (5, "secrets")]
    sql = out["findings"][0]
    assert (sql["text"], sql["rule"], sql["also"]["text"]) == (
        "SELECT * FROM", "SQL statement on a line that builds a string", '" +')
    assert out["findings"][1]["rule"] == "API key assignment"
    cleared = [(c["line"], c["cleared_by"], c["detail"]) for c in out["cleared"]]
    env = {"kind": "reference", "value": 'os.environ["DB_PASSWORD"]', "prefix": "os."}
    assert cleared == [(3, "static_sql", None), (4, "placeholder", env)]
    assert out["engine_ms"] >= 0 and out["line_count"] == 5


def test_snippet_comment_lines_are_cleared_as_comments() -> None:
    out = vuln_scan.scan_snippet("// el.innerHTML = '<b>' + name;\n", "javascript")
    assert out["findings"] == []
    assert [(c["category"], c["cleared_by"]) for c in out["cleared"]] == [("xss", "comment")]


def test_snippet_lines_match_the_rows_of_a_textarea() -> None:
    # U+2028 ends a line for str.splitlines but not for a textarea.
    out = vuln_scan.scan_snippet("a = 1\u2028b = 2\neval(x)\n", "javascript")
    assert out["line_count"] == 2
    assert [(f["line"], f["column"]) for f in out["findings"]] == [(2, 1)]


def test_snippet_falls_back_to_plain_findings_when_the_trace_disagrees(
        monkeypatch: pytest.MonkeyPatch) -> None:
    def no_rules(engine: Any, line: str, filename: str) -> dict[str, Any]:
        return {"flagged": [], "cleared": None, "comment": False}

    monkeypatch.setattr(vuln_scan, "_trace_line", no_rules)
    out = vuln_scan.scan_snippet("eval(location.hash)\n", "javascript")
    assert out["traced"] is False
    assert out["cleared"] == []
    assert [f["category"] for f in out["findings"]] == ["xss"]
    assert "rule" not in out["findings"][0]
