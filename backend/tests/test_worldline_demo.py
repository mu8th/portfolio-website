"""The WorldLine routes: the page's calls reach WorldLine's own API in a worker process.

These run the real simulator, so they need the WorldLine checkout next to this
one (``PORTFOLIO_SERVER_DIR``), like the other engine-backed tests.
"""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from backend import main, ratelimit
from backend.services import worldline

pytestmark = pytest.mark.skipif(not worldline.available(), reason="WorldLine checkout not found")


@pytest.fixture(scope="module")
def client():
    with TestClient(main.app) as c:
        yield c
    worldline.shutdown()


@pytest.fixture(autouse=True)
def _fresh_limits():
    ratelimit.reset()


def test_scenarios_lists_the_planted_bugs(client):
    data = client.get("/api/worldline/scenarios").json()
    names = [s["name"] for s in data["scenarios"]]
    assert "raft-live" in names and "raft" in names
    bugs = [s for s in data["scenarios"] if s["bug"]]
    assert len(bugs) == 6
    for s in bugs:
        assert set(s["bug"]) >= {"id", "title", "rule", "story", "fix"}


def test_live_window_has_the_encoded_run_and_a_verdict(client):
    body = {"seed": 7, "faults": [[1_500_000, "crash", "leader", 400_000]],
            "from_us": 0, "until_us": 3_000_000}
    data = client.post("/api/worldline/live", json=body).json()
    assert data["end_us"] == 3_000_000
    assert len(data["fingerprint"]) == 64
    assert any(row[2] == 0 for row in data["lifecycle"])  # the crash happened
    assert data["live"]["linearizable"] is True
    # The same request gives the same run: it is a pure function of its inputs.
    again = client.post("/api/worldline/live", json=body).json()
    assert again["fingerprint"] == data["fingerprint"]


def test_hunt_shrink_and_replay_a_planted_bug(client):
    found = client.post("/api/worldline/explore", json={
        "scenario": "raft-vote-without-log-check", "seed_start": 0, "count": 200, "stop_after": 1,
    }).json()
    seed = found["first_failure"]
    assert seed is not None
    shrunk = client.post("/api/worldline/shrink", json={
        "scenario": "raft-vote-without-log-check", "seed": seed, "max_runs": 300,
    }).json()
    assert shrunk["run"]["violation"] is not None
    assert len(shrunk["minimal"]["faults"]) <= len(shrunk["original"]["faults"])
    assert len(shrunk["fault_text"]) == len(shrunk["original"]["faults"])


def test_bad_input_is_a_422_with_a_reason(client):
    body = {"scenario": "no-such", "seed_start": 0, "count": 5}
    response = client.post("/api/worldline/explore", json=body)
    assert response.status_code == 422
    assert "no-such" in response.json()["detail"]
