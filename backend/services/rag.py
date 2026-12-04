"""Live RAG demo proxy for the code-rag project.

The code-rag project ships its own FastAPI demo server (``coderag.main:app``)
on a separate port (:data:`config.CODE_RAG_PORT`). The portfolio frontend only
talks to this backend, so this service acts as a thin same-origin proxy: it
forwards a natural-language question to code-rag's ``/api/ask`` endpoint with
stdlib ``urllib`` and returns the grounded answer plus its source citations.

It asks code-rag to explain its ranking as well (``"explain": true``): how
every passage in the index scored, how much each word of the question weighs,
where those words occur in each cited passage, and where each quoted sentence
was read. A code-rag server that predates that feature ignores the flag, and
the answer is passed through without the ``relevance`` block, so the
frontend can tell the difference and show the plain answer.

No embeddings or LLM calls happen here: the real retrieval and synthesis run
inside the code-rag server, so the demo is backed by the project's actual code
rather than a copy. If the code-rag server is unreachable the function returns
a graceful error payload the frontend understands instead of raising, so the
site keeps working even when the demo server is down.
"""

from __future__ import annotations

import json
import logging
import math
import urllib.error
import urllib.request
from collections.abc import Callable
from typing import Any

from .. import config

logger = logging.getLogger("portfolio-backend.rag")

#: Default question used when the frontend does not supply one.
DEFAULT_QUESTION = "How does the retrieval index rank code chunks?"

#: Hard caps so a long answer or passage can't bloat the payload. A passage is
#: one function, class or module preamble of at most 220 lines.
_MAX_ANSWER_CHARS = 1400
_MAX_SOURCE_CHARS = 16000
_MAX_SOURCES = 4
#: Caps on the explained ranking (code-rag ranks at most 120 passages). A
#: question is at most 240 characters; even written as camelCase pairs of
#: two-letter words ("abCd efGh ...", three content terms per five
#: characters) it holds under 150 terms. A ranking with more terms than this,
#: or whose parts do not line up with its terms, is dropped whole rather than
#: cut, because a cut would leave scores whose parts no longer add up.
_MAX_TERMS = 160
_MAX_RANKING = 200
#: A mark is a word of two or more characters, and a character lies in at most
#: two marks (an identifier and one of its parts), so the capped text cannot
#: hold more marks than characters and no count of marks is ever cut short.
_MAX_MARKS = _MAX_SOURCE_CHARS
_MAX_QUOTES = 6


def _error(question: str, message: str) -> dict[str, Any]:
    return {
        "status": "ERROR",
        "error": message,
        "question": question,
        "answer": "",
        "sources": [],
        "model": "n/a",
        "latency_ms": 0,
    }


def ask(question: str = DEFAULT_QUESTION) -> dict[str, Any]:
    """Forward a question to the code-rag server and return its cited answer.

    Args:
        question: The natural-language question to pose to the codebase.
            Falls back to :data:`DEFAULT_QUESTION` if empty.

    Returns:
        A dict with ``answer``, ``sources`` (cited code chunks), ``model``,
        ``latency_ms`` and ``status``, plus ``relevance`` when the code-rag
        server explains its ranking (see :func:`_relevance`). On any failure
        (server down, timeout, malformed response) returns ``status="ERROR"``
        with a readable ``error`` and safe defaults so the frontend can
        degrade gracefully.
    """
    question = (question or DEFAULT_QUESTION).strip() or DEFAULT_QUESTION
    url = f"http://{config.CODE_RAG_HOST}:{config.CODE_RAG_PORT}/api/ask"
    payload = json.dumps({"question": question, "explain": True}).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=90) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        logger.warning("code-rag /api/ask failed: %s", exc)
        return _error(question, f"The CodeRAG server could not answer (HTTP {exc.code}).")
    except (urllib.error.URLError, TimeoutError, OSError, ValueError) as exc:
        logger.warning("code-rag /api/ask unavailable: %s", exc)
        return _error(question, "The CodeRAG server is unreachable.")
    if not isinstance(data, dict):
        return _error(question, "The CodeRAG server sent a malformed answer.")

    # Pass the line range and snippet through too: the frontend renders each
    # source as a ranked passage ("file:start–end symbol" + its code), which
    # is what makes a RAG answer look grounded rather than a file list.
    answer = (data.get("answer") or "").strip()
    if len(answer) > _MAX_ANSWER_CHARS:
        answer = answer[:_MAX_ANSWER_CHARS].rsplit(" ", 1)[0] + "…"
    relevance = _relevance(data.get("relevance"))
    # A mark names a word of the question by its place in the terms list, so
    # marks are kept only for words that list holds.
    n_terms = len(relevance["terms"]) if relevance else 0
    sources = [
        _source(s, n_terms)
        for s in (data.get("sources") or [])[:_MAX_SOURCES]
        if isinstance(s, dict)
    ]
    result: dict[str, Any] = {
        "status": "OK",
        "question": question,
        "answer": answer,
        "sources": sources,
        "model": data.get("model", "n/a"),
        "engine": data.get("engine", ""),
        "latency_ms": round(float(data.get("latency_ms", 0.0) or 0.0), 1),
        # Older code-rag servers predate the relevance floor; treat them as confident.
        "confident": bool(data.get("confident", True)),
        "best_score": round(float(data.get("best_score", 0.0) or 0.0), 4),
    }
    if relevance is not None:
        result["relevance"] = relevance
    return result


def _source(s: dict[str, Any], n_terms: int) -> dict[str, Any]:
    """One cited passage, capped, with its marks and quotes when explained.

    ``n_terms`` is the number of question words in the validated ranking; a
    mark that points at no such word is dropped.
    """
    raw = str(s.get("text", ""))
    text = raw[:_MAX_SOURCE_CHARS]
    source: dict[str, Any] = {
        "path": str(s.get("path", "")),
        "symbol": str(s.get("symbol", "")),
        "start_line": _int(s.get("start_line")),
        "end_line": _int(s.get("end_line")),
        "score": round(_float(s.get("score")), 4),
        "snippet": str(s.get("snippet", ""))[:200],
        # The full passage lets a citation expand into the code it quotes.
        "text": text,
    }
    if "marks" not in s and "quotes" not in s:
        return source
    units = _utf16_offsets(text)
    marks = []
    for mark in (s.get("marks") or [])[:_MAX_MARKS]:
        try:
            start, end, term = (int(v) for v in mark)
        except (TypeError, ValueError):
            continue
        if 0 <= start < end <= len(text) and 0 <= term < n_terms:
            marks.append([units(start), units(end), term])
    quotes = []
    for quote in (s.get("quotes") or [])[:_MAX_QUOTES]:
        if not isinstance(quote, dict):
            continue
        start, end = _int(quote.get("start")), _int(quote.get("end"))
        if 0 <= start < end <= len(text):
            sentence = str(quote.get("text", ""))[:400]
            quotes.append({"text": sentence, "start": units(start), "end": units(end)})
    source["marks"] = marks
    source["quotes"] = quotes
    return source


def _relevance(rel: Any) -> dict[str, Any] | None:
    """Validate code-rag's explained ranking, or None if it is absent or malformed.

    The result holds the relevance ``floor``, the ``index_size``, how many
    passages are ``matching`` (share a word with the question), the question's
    ``terms`` (``word``, ``passages`` containing it, ``weight`` in the score)
    and the ``ranking``: the best passages, best first, each with its location,
    ``score`` and the ``parts`` of that score per term.
    """
    if not isinstance(rel, dict):
        return None
    try:
        raw_terms = rel.get("terms", [])
        if len(raw_terms) > _MAX_TERMS:
            raise ValueError(f"{len(raw_terms)} terms")
        terms = [
            {
                "word": str(t["word"])[:60],
                "passages": max(0, int(t["passages"])),
                "weight": _score(t["weight"]),
            }
            for t in raw_terms
        ]
        ranking = [
            {
                "path": str(row["path"])[:300],
                "symbol": str(row["symbol"])[:200],
                "start_line": int(row["start_line"]),
                "end_line": int(row["end_line"]),
                "score": _score(row["score"]),
                "parts": [_score(p) for p in row["parts"]],
            }
            for row in rel.get("ranking", [])[:_MAX_RANKING]
        ]
        if any(len(row["parts"]) != len(terms) for row in ranking):
            raise ValueError("parts do not match terms")
        return {
            "floor": _score(rel["floor"]),
            "index_size": int(rel["index_size"]),
            "matching": int(rel["matching"]),
            "terms": terms,
            "ranking": ranking,
        }
    except (KeyError, TypeError, ValueError):
        logger.warning("code-rag sent a malformed relevance block; ignoring it")
        return None


def _score(value: Any) -> float:
    """A share of the question, from 0 to 1, rounded as code-rag rounds it."""
    number = float(value)
    if not math.isfinite(number) or not 0 <= number <= 1:
        raise ValueError(f"not a share: {value!r}")
    return round(number, 4)


def _utf16_offsets(text: str) -> Callable[[int], int]:
    """Map a code-point offset in ``text`` to the UTF-16 offset a browser uses.

    Python counts characters; JavaScript strings count UTF-16 code units, so a
    character outside the Basic Multilingual Plane (an emoji in a comment)
    would shift every mark after it by one.
    """
    if all(ord(c) <= 0xFFFF for c in text):
        return lambda offset: offset
    prefix = [0]
    for c in text:
        prefix.append(prefix[-1] + (2 if ord(c) > 0xFFFF else 1))
    return lambda offset: prefix[offset]


def _int(value: Any) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return 0


def _float(value: Any) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return 0.0
