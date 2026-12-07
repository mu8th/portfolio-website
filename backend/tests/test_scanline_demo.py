"""The ScanLine routes: the page's calls reach ScanLine's own API in a worker process.

These run the real compiler, so they need the ScanLine checkout next to this
one (``PORTFOLIO_SERVER_DIR``), like the other engine-backed tests. They do not
run the WebAssembly it produces: that happens in the visitor's browser, and
ScanLine's own test suite holds every build to its reference interpreter.
"""

from __future__ import annotations

import base64

import pytest
from fastapi.testclient import TestClient

from backend import main, ratelimit
from backend.services import scanline

pytestmark = pytest.mark.skipif(not scanline.available(), reason="ScanLine checkout not found")

RINGS = """
param speed: f32 = 1.0 in 0.0..4.0;

fn pixel(p: vec2) -> vec3 {
    let v = 0.5 + 0.5 * sin(10.0 * length(p) - time * speed);
    vec3(v, v * v, sqrt(v))
}
"""


@pytest.fixture(scope="module")
def client():
    with TestClient(main.app) as c:
        yield c
    scanline.shutdown()


@pytest.fixture(autouse=True)
def _fresh_limits():
    ratelimit.reset()


def test_gallery_lists_the_programs_and_the_compiler_switches(client):
    data = client.get("/api/scanline/gallery").json()
    ids = [program["id"] for program in data["programs"]]
    assert ids[0] == "blackhole" and len(ids) >= 4
    for program in data["programs"]:
        assert program["title"] and program["about"] and "fn pixel" in program["source"]
    keys = {note["key"] for note in data["options"]}
    assert {"inline", "simplify", "licm", "simd"} <= keys
    assert set(data["defaults"]) == keys


def test_the_hero_program_arrives_compiled_and_cacheable(client):
    response = client.get("/api/scanline/built/blackhole")
    assert response.status_code == 200
    assert "max-age" in response.headers["cache-control"]
    data = response.json()
    assert data["ok"] and data["simd"]
    module = base64.b64decode(data["wasm"])
    assert module[:8] == b"\x00asm\x01\x00\x00\x00" and len(module) == data["bytes"]
    assert {u["name"] for u in data["uniforms"]} >= {"distance", "sky", "center_x"}
    # A browser without SIMD asks for the scalar build of the same program.
    scalar = client.get("/api/scanline/built/blackhole", params={"simd": "false"}).json()
    assert scalar["ok"] and not scalar["simd"] and scalar["source"] == data["source"]


def test_compile_returns_a_module_and_what_each_pass_did(client):
    data = client.post("/api/scanline/compile", json={"source": RINGS, "explain": True}).json()
    assert data["ok"]
    assert base64.b64decode(data["wasm"])[:4] == b"\x00asm"
    assert [u["name"] for u in data["uniforms"]] == ["speed"]
    assert data["uniforms"][0]["min"] == 0.0 and data["uniforms"][0]["max"] == 4.0
    assert {p["name"] for p in data["passes"]} >= {"inline", "simplify"}
    assert "(func $render" in data["wat"] and "fn render" in data["ir"]
    stages = data["stages"]
    assert stages["tokens"] > 20 and stages["wasm_bytes"] == data["bytes"]


def test_each_switch_changes_the_build_not_the_answer_shape(client):
    plain = client.post("/api/scanline/compile", json={
        "source": RINGS,
        "options": {"inline": False, "simplify": False, "if_convert": False, "unroll": False,
                    "licm": False, "dce": False, "trees": False, "simd": False},
    }).json()
    fast = client.post("/api/scanline/compile", json={"source": RINGS,
                                                      "options": {"simd": True}}).json()
    assert plain["ok"] and fast["ok"]
    assert not plain["simd"] and fast["simd"]
    assert plain["wasm"] != fast["wasm"]
    assert plain["passes"] == []


def test_a_program_that_does_not_compile_is_an_answer_with_a_place(client):
    broken = RINGS.replace("length(p)", "lenght(p)")
    response = client.post("/api/scanline/compile", json={"source": broken})
    assert response.status_code == 200  # an ordinary state while someone types
    error = response.json()
    assert error["ok"] is False
    assert error["error"]["line"] == 5
    assert "lenght" in error["error"]["message"] and "length" in error["error"]["hint"]


def test_check_gives_the_reference_interpreters_bytes(client):
    body = {"source": RINGS, "width": 64, "height": 36, "time": 0.5,
            "params": {"speed": 2.0}, "pixels": [[0, 0], [31, 17], [63, 35]]}
    data = client.post("/api/scanline/check", json=body).json()
    assert data["ok"] and data["complete"]
    assert len(data["pixels"]) == 3
    for pixel in data["pixels"]:
        assert len(pixel) == 4 and pixel[3] == 255 and all(0 <= c <= 255 for c in pixel)
    # The same request is the same answer: the interpreter has no hidden state.
    assert client.post("/api/scanline/check", json=body).json()["pixels"] == data["pixels"]


def test_bad_input_is_a_422_with_a_reason(client):
    response = client.post("/api/scanline/compile", json={"source": RINGS,
                                                          "options": {"fast_math": True}})
    assert response.status_code == 422
    assert "fast_math" in response.json()["detail"]
    response = client.get("/api/scanline/built/no-such-program")
    assert response.status_code == 422
    assert "no-such-program" in response.json()["detail"]
    response = client.post("/api/scanline/check", json={
        "source": RINGS, "width": 8, "height": 8, "pixels": [[9, 9]]})
    assert response.status_code == 422
