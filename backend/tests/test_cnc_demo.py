"""What the 3D CNC demos read from the API: heights, lengths, times and checks."""

import asyncio
import io
import math

import ezdxf
import httpx
import pytest

from backend.main import app
from backend.services import cnc

PLATE = "\n".join([
    "G21 G90 G17", "G0 Z5", "G0 X10 Y10", "G1 Z-1 F600", "G1 X100 Y10", "G1 X100 Y65",
    "G1 X10 Y65", "G1 X10 Y10", "G0 Z5", "M30",
])


def drawing(contours: list[list[tuple[float, float]]]) -> str:
    document = ezdxf.new("R2000")
    document.units = 4
    for contour in contours:
        document.modelspace().add_lwpolyline(contour)
    stream = io.StringIO()
    document.write(stream)
    return stream.getvalue()


def test_every_move_carries_its_heights_and_length() -> None:
    segments = cnc.visualize(PLATE, export=False)["segments"]
    rise, travel, plunge, side = segments[0], segments[1], segments[2], segments[3]
    assert rise["z"] == [0, 5] and rise["mm"] == 5
    assert travel["z"] == [5, 5] and travel["mm"] == pytest.approx(math.hypot(10, 10), abs=1e-4)
    assert plunge["kind"] == "cut" and plunge["z"] == [5, -1] and plunge["mm"] == 6
    assert side["z"] == [-1, -1] and side["mm"] == 90
    assert segments[-1]["kind"] == "rapid" and segments[-1]["z"] == [-1, 5]


def test_bounds_cover_the_start_the_safe_height_and_the_depth() -> None:
    bounds = cnc.visualize(PLATE, export=False)["bounds"]
    assert bounds == {"x": [0, 100], "y": [0, 65], "z": [-1, 5]}


def test_inch_heights_are_reported_without_binary_noise() -> None:
    result = cnc.visualize("G20 G90\nG0 Z0.1\nG1 X1 Z-0.3 F10", export=False)
    assert result["segments"][0]["z"] == [0, 2.54]
    assert result["segments"][1]["z"] == [2.54, -7.62]


def test_drilling_cycles_report_r_plane_depth_and_return_height() -> None:
    code = "G0 Z5\nG0 X10 Y10\nG99 G81 X10 Y10 Z-6 R1 F150\nX50\nG98 X90\nG80"
    result = cnc.visualize(code, export=False)
    holes = [s for s in result["segments"] if s["kind"] == "drill"]
    # G99 returns to the R plane, so the second hole starts there; G98 goes
    # back to the height the cycle started from.
    assert [h["z"] for h in holes] == [[5, 1], [1, 1], [1, 5]]
    assert all(h["r"] == 1 and h["bottom"] == -6 for h in holes)
    assert [h["mm"] for h in holes] == [4 + 7 + 7, 7 + 7, 7 + 11]
    travel = [s for s in result["segments"] if s["kind"] == "rapid" and s["line"] == 4]
    assert travel[0]["z"] == [1, 1]  # between holes at the R plane
    assert result["cut_mm"] == 21
    assert result["bounds"]["z"] == [-6, 5]


def test_incremental_drilling_measures_r_from_the_start_and_depth_from_r() -> None:
    result = cnc.visualize("G0 Z10\nG91 G81 X10 Y0 R-8 Z-5 F100\nX10\nG80 G90", export=False)
    holes = [s for s in result["segments"] if s["kind"] == "drill"]
    assert [h["points"][0] for h in holes] == [[10, 0], [20, 0]]
    assert all(h["r"] == 2 and h["bottom"] == -3 for h in holes)


def test_a_drilling_cycle_without_depth_is_a_warning() -> None:
    result = cnc.visualize("G0 Z5\nG81 X10 Y10 R1 F100\nG80", export=False)
    note = {n["code"]: n for n in result["warnings"]}["depth"]
    assert note["level"] == "warning" and note["lines"] == [2]
    hole = [s for s in result["segments"] if s["kind"] == "drill"][0]
    assert hole["bottom"] == hole["r"] == 1


def test_helical_arcs_climb_and_count_their_climb_in_the_length() -> None:
    result = cnc.visualize("G0 X10\nG3 X10 Z5 I-10 F600", export=False)
    helix = result["segments"][-1]
    assert helix["z"] == [0, 5]
    assert helix["mm"] == pytest.approx(math.hypot(math.tau * 10, 5), abs=1e-3)
    assert {n["code"]: n["level"] for n in result["warnings"]}["helix"] == "info"


def test_times_accumulate_at_the_programmed_feed_and_the_rapid_rate() -> None:
    result = cnc.visualize(PLATE, export=False)
    times = [s["t"] for s in result["segments"]]
    assert times == sorted(times) and times[0] > 0
    assert result["cycle_seconds"] == times[-1]
    expected = (result["cut_mm"] / 600 + result["rapid_mm"] / cnc.RAPID_MM_PER_MIN) * 60
    assert result["cycle_seconds"] == pytest.approx(expected, abs=0.01)
    assert result["rapid_mm_per_min"] == cnc.RAPID_MM_PER_MIN
    # A drilling cycle: rapids in and out at the rapid rate, the feed at F.
    drill = cnc.visualize("G0 Z5\nG81 X0 Y0 Z-6 R1 F150\nG80", export=False)
    rapids, feed = 5 + 4 + 11, 7  # up to Z5, down to R1, out from Z-6; R1 to Z-6
    assert drill["cycle_seconds"] == pytest.approx(rapids / 5000 * 60 + feed / 150 * 60, abs=1e-3)


@pytest.mark.parametrize("code", ["G0 X10\nG1 X20", "G93 G1 X10 F2", "G95 G1 X10 F0.1"])
def test_no_time_is_reported_when_the_feed_model_does_not_apply(code: str) -> None:
    result = cnc.visualize(code, export=False)
    assert result["cycle_seconds"] is None
    assert all(s["t"] is None for s in result["segments"])


def test_conversion_is_checked_against_the_drawing_vertex_by_vertex() -> None:
    result = cnc.convert(cnc.sample("mounting-plate"), feed=600, depth=2.5, safe_z=8)
    check = result["round_trip"]
    assert check["matched"] == check["contours"] == len(result["contours"]) == 5
    assert 0 <= check["max_error_mm"] <= check["tolerance_mm"] == cnc.ROUND_TRIP_TOLERANCE_MM
    assert [c["kind"] for c in result["contour_info"]] == ["LWPOLYLINE"] + ["CIRCLE"] * 4
    assert all(c["matches"] for c in result["contour_info"])
    assert result["contour_info"][0]["moves"] == 4
    assert result["contour_info"][0]["cut_mm"] == pytest.approx(320, abs=1e-3)
    sideways = [s for s in result["segments"]
                if s["kind"] == "cut" and s["points"][0] != s["points"][-1]]
    assert {tuple(s["z"]) for s in sideways} == {(-2.5, -2.5)}
    assert result["cycle_seconds"] == result["segments"][-1]["t"]
    assert result["cycle_seconds"] == pytest.approx(result["cycle_minutes"] * 60, abs=0.6)


def test_the_round_trip_check_notices_a_vertex_that_did_not_come_back() -> None:
    contours = [[(0.0, 0.0), (10.0, 0.0), (10.0, 10.0)], [(20.0, 0.0), (30.0, 0.0)]]
    code, spans = cnc._program(contours, 600, 1.0, 5.0)
    segments = cnc.visualize(code, export=False)["segments"]
    moved = [contours[0], [(20.0, 0.0), (30.0, 0.01)]]
    info, check = cnc._round_trip(moved, spans, ["LWPOLYLINE", "LINE"], segments, 1.0)
    assert check["matched"] == 1 and [c["matches"] for c in info] == [True, False]
    _, deeper = cnc._round_trip(contours, spans, ["LWPOLYLINE", "LINE"], segments, 2.0)
    assert deeper["matched"] == 0  # cut at the wrong depth


def test_optimized_routes_are_parsed_back_and_their_cuts_compared() -> None:
    result = cnc.optimize(cnc.sample("scattered"), "all")
    assert result["cuts_unchanged"] is True
    assert result["feed_moves"] == 9 * 5  # a plunge and four sides per square
    assert result["after_seconds"] < result["before_seconds"]
    assert result["feed"] == cnc.ROUTE_FEED and result["rapid_mm_per_min"] == cnc.RAPID_MM_PER_MIN
    for route in result["routes"].values():
        assert route["cuts_unchanged"] is True
        assert route["saved_mm"] == pytest.approx(result["before_mm"] - route["rapid_mm"], abs=1e-3)
        assert route["cycle_seconds"] == route["segments"][-1]["t"]
    assert result["saved_mm"] == result["routes"][result["algorithm"]]["saved_mm"]


def test_a_kept_original_reports_what_the_heuristic_would_have_travelled() -> None:
    text = drawing([[(10, 0), (1, 0)], [(1, 0), (100, 0)]])
    result = cnc.optimize(text, "all")
    sort = result["routes"]["x-sort"]
    assert sort["kept_original"] is True
    assert sort["tried_mm"] > result["before_mm"] == sort["rapid_mm"]


def test_the_cut_comparison_notices_a_changed_cut() -> None:
    square = [(0.0, 0.0), (10.0, 0.0), (10.0, 10.0), (0.0, 0.0)]
    original = cnc.visualize(cnc.generate_gcode([square]), export=False)["segments"]
    reversed_ = cnc.visualize(cnc.generate_gcode([square[::-1]]), export=False)["segments"]
    assert cnc._cut_geometry(original) == cnc._cut_geometry(original)
    assert cnc._cut_geometry(original) != cnc._cut_geometry(reversed_)


def test_an_unsupported_drawing_says_which_entities_to_use() -> None:
    document = ezdxf.new("R2000")
    document.units = 4
    document.modelspace().add_text("unsupported")
    stream = io.StringIO()
    document.write(stream)
    with pytest.raises(ValueError, match="TEXT. Use LINE, LWPOLYLINE, ARC and CIRCLE only."):
        cnc.convert(stream.getvalue())


def test_api_returns_heights_times_and_checks() -> None:
    async def check() -> None:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            vis = (await client.post("/api/cnc/visualize", json={"code": PLATE})).json()
            assert vis["segments"][2]["z"] == [5, -1] and vis["cycle_seconds"] > 0
            assert vis["bounds"]["z"] == [-1, 5]
            conv = (await client.post("/api/cnc/convert", json={"sample": "bracket"})).json()
            assert conv["round_trip"]["matched"] == conv["round_trip"]["contours"]
            assert len(conv["contour_info"]) == len(conv["contours"])
            opt = (await client.post("/api/cnc/optimize", json={
                "layout": "random", "seed": 3, "count": 8, "algorithm": "all"})).json()
            assert opt["cuts_unchanged"] is True and opt["feed_moves"] > 0
            assert {"saved_mm", "cycle_seconds", "cuts_unchanged"} <= set(opt["routes"]["two-opt"])
    asyncio.run(check())
