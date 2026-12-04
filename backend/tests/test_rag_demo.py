"""Tests for the CodeRAG demo proxy: the explained ranking and its fallbacks.

The proxy asks code-rag to explain how it ranked the codebase and passes that
through for the relevance view; these tests pin the request it sends, the
validation of what comes back, and the degraded paths (an older code-rag
without the feature, a malformed block, a server that is down or failing).
"""

from __future__ import annotations

import io
import json
import sys
import urllib.error
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.services import rag  # noqa: E402

QUESTION = "How does retrieval rank passages?"
TEXT = (
    "class LexicalIndex:\n"
    '    """BM25 index that ranks passages.\n\n'
    '    Scores are normalized to the share of the question matched."""\n'
)
QUOTE = "BM25 index that ranks passages."


def _span(word: str) -> list[int]:
    start = TEXT.index(word)
    return [start, start + len(word)]


def _explained(**overrides) -> dict:
    """A code-rag answer to QUESTION with ``"explain": true`` honoured."""
    payload = {
        "question": QUESTION,
        "answer": "The closest match is `LexicalIndex` in coderag/services/simulate.py "
        "(lines 198-335) [1]. BM25 index that ranks passages. [1]",
        "model": "simulated",
        "engine": "local-rag",
        "latency_ms": 0.84,
        "confident": True,
        "best_score": 0.6113,
        "sources": [
            {
                "path": "coderag/services/simulate.py",
                "symbol": "LexicalIndex",
                "start_line": 198,
                "end_line": 335,
                "score": 0.6113,
                "snippet": "class LexicalIndex:",
                "text": TEXT,
                "marks": [[*_span("ranks"), 1], [*_span("passages"), 2]],
                "quotes": [{"text": QUOTE, "start": _span(QUOTE)[0], "end": _span(QUOTE)[1]}],
            }
        ],
        "relevance": {
            "floor": 0.2,
            "index_size": 3,
            "matching": 2,
            "terms": [
                {"word": "retrieval", "stem": "retrieval", "passages": 1, "weight": 0.324},
                {"word": "rank", "stem": "rank", "passages": 1, "weight": 0.4057},
                {"word": "passages", "stem": "passag", "passages": 2, "weight": 0.2703},
            ],
            "ranking": [
                {"path": "coderag/services/simulate.py", "symbol": "LexicalIndex",
                 "start_line": 198, "end_line": 335, "score": 0.6113,
                 "parts": [0.0, 0.39, 0.2213]},
                {"path": "coderag/services/retrieval.py", "symbol": "<module>",
                 "start_line": 1, "end_line": 13, "score": 0.2832,
                 "parts": [0.2832, 0.0, 0.0]},
                {"path": "coderag/config.py", "symbol": "Settings",
                 "start_line": 20, "end_line": 61, "score": 0.0,
                 "parts": [0.0, 0.0, 0.0]},
            ],
        },
    }
    payload.update(overrides)
    return payload


def _serve(payload: dict):
    """Patch urlopen to answer with ``payload``; the mock records the request."""
    resp = mock.MagicMock()
    resp.read.return_value = json.dumps(payload).encode("utf-8")
    resp.__enter__.return_value = resp
    return mock.patch.object(rag.urllib.request, "urlopen", return_value=resp)


def test_asks_code_rag_to_explain_its_ranking() -> None:
    with _serve(_explained()) as urlopen:
        rag.ask(QUESTION)
    sent = urlopen.call_args.args[0]
    assert json.loads(sent.data) == {"question": QUESTION, "explain": True}
    assert sent.full_url.endswith("/api/ask")


def test_passes_the_ranking_and_the_evidence_through() -> None:
    with _serve(_explained()):
        out = rag.ask(QUESTION)
    assert out["status"] == "OK" and out["latency_ms"] == 0.8
    rel = out["relevance"]
    assert (rel["floor"], rel["index_size"], rel["matching"]) == (0.2, 3, 2)
    assert [t["word"] for t in rel["terms"]] == ["retrieval", "rank", "passages"]
    assert [t["passages"] for t in rel["terms"]] == [1, 1, 2]
    assert [row["score"] for row in rel["ranking"]] == [0.6113, 0.2832, 0.0]
    assert rel["ranking"][0]["parts"] == [0.0, 0.39, 0.2213]
    assert "stem" not in rel["terms"][0]  # only what the page shows
    source = out["sources"][0]
    assert [source["text"][a:b] for a, b, _ in source["marks"]] == ["ranks", "passages"]
    quote = source["quotes"][0]
    assert source["text"][quote["start"] : quote["end"]] == quote["text"]


def test_an_older_code_rag_without_the_feature_still_answers() -> None:
    old = _explained()
    del old["relevance"]
    for source in old["sources"]:
        del source["marks"], source["quotes"]
    with _serve(old):
        out = rag.ask(QUESTION)
    assert out["status"] == "OK" and "relevance" not in out
    assert "marks" not in out["sources"][0] and "quotes" not in out["sources"][0]
    assert out["sources"][0]["text"] == TEXT


def test_a_malformed_relevance_block_is_dropped_not_trusted() -> None:
    for bad in (
        {"floor": 0.2},  # missing fields
        {**_explained()["relevance"], "ranking": [{"score": "high"}]},
        {**_explained()["relevance"], "floor": float("nan")},
        {**_explained()["relevance"], "terms": [{"word": "x", "passages": 1, "weight": 7}]},
        "not a dict",
    ):
        with _serve(_explained(relevance=bad)):
            out = rag.ask(QUESTION)
        assert out["status"] == "OK" and "relevance" not in out, bad


def test_marks_and_quotes_outside_the_text_are_discarded() -> None:
    source = _explained()["sources"][0]
    source["marks"] = [[0, 5, 0], [40, 9999, 1], [9, 3, 0], ["a", 1, 0], [0, 5, 99]]
    source["quotes"] = [{"text": "gone", "start": 10, "end": 99999}, "junk"]
    with _serve(_explained(sources=[source])):
        out = rag.ask(QUESTION)
    assert out["sources"][0]["marks"] == [[0, 5, 0]]
    assert out["sources"][0]["quotes"] == []


def test_marks_need_a_ranking_to_name_their_words() -> None:
    # A mark points at a word by its place in relevance["terms"]; with the
    # ranking dropped as malformed there is no such list, so no marks either.
    with _serve(_explained(relevance={"floor": 0.2})):
        out = rag.ask(QUESTION)
    assert "relevance" not in out and out["sources"][0]["marks"] == []
    assert out["sources"][0]["quotes"]  # quotes stand on their own


def test_a_source_that_is_not_an_object_is_skipped() -> None:
    good = _explained()["sources"][0]
    with _serve(_explained(sources=["junk", good])):
        out = rag.ask(QUESTION)
    assert out["status"] == "OK" and [s["symbol"] for s in out["sources"]] == ["LexicalIndex"]


def test_offsets_are_converted_for_javascript_strings() -> None:
    # One emoji before the mark: two UTF-16 units in the browser, one in Python.
    text = "# 🔎 search\ndef rank(passages): ..."
    source = {**_explained()["sources"][0], "text": text,
              "marks": [[text.index("rank"), text.index("rank") + 4, 1]], "quotes": []}
    with _serve(_explained(sources=[source])):
        out = rag.ask(QUESTION)
    start, end, _ = out["sources"][0]["marks"][0]
    utf16 = text.encode("utf-16-le")
    assert utf16[start * 2 : end * 2].decode("utf-16-le") == "rank"


def test_a_whole_class_passage_is_not_cut_short() -> None:
    long_text = "\n".join(f"    line_{n} = {n}  # padding the class body" for n in range(220))
    source = {**_explained()["sources"][0], "text": long_text, "marks": [], "quotes": []}
    with _serve(_explained(sources=[source])):
        out = rag.ask(QUESTION)
    assert out["sources"][0]["text"] == long_text  # about 9,800 characters


def test_every_word_of_a_long_question_keeps_its_part_of_the_score() -> None:
    # The longest question the site sends (240 characters) has at most a few
    # dozen content words; none may be cut, or the parts would not add up.
    words = [f"w{n:02d}" for n in range(25)]
    terms = [{"word": w, "stem": w, "passages": 1, "weight": 0.04} for w in words]
    row = {**_explained()["relevance"]["ranking"][0], "score": 0.5, "parts": [0.02] * 25}
    rel = {**_explained()["relevance"], "terms": terms, "ranking": [row]}
    with _serve(_explained(relevance=rel)):
        out = rag.ask(" ".join(words))
    kept = out["relevance"]
    assert [t["word"] for t in kept["terms"]] == words
    assert len(kept["ranking"][0]["parts"]) == 25
    assert abs(sum(kept["ranking"][0]["parts"]) - kept["ranking"][0]["score"]) < 1e-9


def test_the_most_terms_a_question_can_hold_all_pass_through() -> None:
    # 240 characters of camelCase pairs ("abCd efGh ...") give code-rag 144
    # distinct terms, the most a site question can produce.
    n = 144
    terms = [{"word": f"t{i}", "stem": f"t{i}", "passages": 1, "weight": 1 / n} for i in range(n)]
    row = {**_explained()["relevance"]["ranking"][0], "score": 0.5, "parts": [0.5 / n] * n}
    rel = {**_explained()["relevance"], "terms": terms, "ranking": [row]}
    with _serve(_explained(relevance=rel)):
        out = rag.ask(QUESTION)
    assert len(out["relevance"]["terms"]) == n
    assert len(out["relevance"]["ranking"][0]["parts"]) == n


def test_a_ranking_that_would_have_to_be_cut_is_dropped_whole() -> None:
    # Cutting terms or parts would leave scores whose parts no longer add up,
    # so the page gets no ranking rather than a wrong one.
    n = rag._MAX_TERMS + 1
    terms = [{"word": f"t{i}", "stem": f"t{i}", "passages": 1, "weight": 1 / n} for i in range(n)]
    row = {**_explained()["relevance"]["ranking"][0], "score": 0.5, "parts": [0.5 / n] * n}
    too_many = {**_explained()["relevance"], "terms": terms, "ranking": [row]}
    short_row = {**_explained()["relevance"]["ranking"][0], "parts": [0.39, 0.2213]}
    misaligned = {**_explained()["relevance"], "ranking": [short_row]}
    for bad in (too_many, misaligned):
        with _serve(_explained(relevance=bad)):
            out = rag.ask(QUESTION)
        assert out["status"] == "OK" and "relevance" not in out


def test_a_refusal_keeps_its_ranking() -> None:
    refused = _explained(
        answer="No confident match in this codebase: the closest passage scored 0.16, "
        "below the 0.20 relevance floor.",
        confident=False,
        best_score=0.1596,
        sources=[],
    )
    with _serve(refused):
        out = rag.ask("What is the best pizza recipe?")
    assert out["confident"] is False and out["sources"] == []
    assert out["relevance"]["ranking"][0]["score"] == 0.6113


def test_server_down_and_server_failing_read_differently() -> None:
    with mock.patch.object(rag.urllib.request, "urlopen",
                           side_effect=urllib.error.URLError("connection refused")):
        down = rag.ask(QUESTION)
    assert down["status"] == "ERROR" and down["error"] == "The CodeRAG server is unreachable."
    assert down["answer"] == "" and down["sources"] == [] and "relevance" not in down

    failing = urllib.error.HTTPError("http://x/api/ask", 502, "Bad Gateway", {}, io.BytesIO())
    with mock.patch.object(rag.urllib.request, "urlopen", side_effect=failing):
        out = rag.ask(QUESTION)
    assert out["status"] == "ERROR" and "HTTP 502" in out["error"]
    assert "WinError" not in out["error"] and "refused" not in down["error"]
