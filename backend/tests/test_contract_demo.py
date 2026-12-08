"""Tests for the API Contract Tester demo.

What the page draws (both versions, every change tied to the rows it
connects), that any valid YAML a visitor types gets an answer quickly, that
type changes follow what each side accepts, and that validation violations are
named correctly and located in the body text.
"""

from __future__ import annotations

import asyncio
import json
import time

import httpx
import pytest

from backend import ratelimit
from backend.main import app
from backend.services import contract_diff, contract_validate

needs_engine = pytest.mark.skipif(
    not contract_validate.config.CONTRACT_ENGINE.exists(),
    reason="api-contract-tester checkout not present",
)


def _texts() -> dict[str, str]:
    return contract_diff.fixture_texts()


# ── The data behind the wiring ────────────────────────────────────────────


def test_sides_describe_both_versions() -> None:
    result = contract_diff.diff_specs().to_dict()
    old, new = result["sides"]["old"], result["sides"]["new"]
    assert (old["version"], new["version"]) == ("1.2.0", "1.3.0")
    assert not old["truncated"] and not new["truncated"]
    assert [f"{e['method']} {e['path']}" for e in old["endpoints"]] == [
        "GET /orders", "POST /orders", "GET /orders/{order_id}", "DELETE /orders/{order_id}",
    ]
    post = new["endpoints"][1]
    assert (post["request"], post["response"]) == (["OrderCreate"], ["Order"])

    order = {s["name"]: s for s in old["schemas"]}["Order"]
    assert (order["direction"], order["used_in"]) == ("response", ["response"])
    fields = {f["name"]: f for f in order["fields"]}
    assert list(fields) == ["id", "email", "total", "status", "currency", "coupon_code"]
    assert fields["total"] == {"name": "total", "type": "number", "required": True, "line": 60}
    assert fields["currency"]["required"] is False
    for side, text in (("old", _texts()["old"]), ("new", _texts()["new"])):
        lines = text.splitlines()
        for schema in result["sides"][side]["schemas"]:
            assert lines[schema["line"] - 1].strip() == schema["name"] + ":"
            for prop in schema["fields"]:
                assert lines[prop["line"] - 1].strip() == prop["name"] + ":"
        for endpoint in result["sides"][side]["endpoints"]:
            assert lines[endpoint["line"] - 1].strip() == endpoint["method"].lower() + ":"
    create = {s["name"]: s for s in new["schemas"]}["OrderCreate"]
    assert create["direction"] == "request"
    assert {f["name"]: f["type"] for f in create["fields"]}["total"] == "integer"
    assert result["elapsed_ms"] > 0


def test_sides_give_the_version_each_document_declares() -> None:
    bare = contract_diff.diff_specs("paths: {}\n").to_dict()
    assert bare["new_version"] == "new"  # the result keeps its fallback word
    assert bare["sides"]["new"]["version"] is None  # the side says there is none
    assert bare["sides"]["old"]["version"] == "1.2.0"
    numbered = contract_diff.diff_specs("info: {version: 2}\n").to_dict()
    assert numbered["sides"]["new"]["version"] == numbered["new_version"] == "2"


def test_every_change_names_the_rows_it_connects() -> None:
    result = contract_diff.diff_specs().to_dict()

    def endpoint_in(side: str, change: dict) -> bool:
        return any((e["method"], e["path"]) == (change["method"], change["path"])
                   for e in result["sides"][side]["endpoints"])

    def field_in(side: str, change: dict) -> bool:
        return any(s["name"] == change["schema"] and change["field"] in
                   [f["name"] for f in s["fields"]] for s in result["sides"][side]["schemas"])

    for change in result["changes"]:
        if change["kind"].endswith("_endpoint"):
            assert change["target"] == f"{change['method']} {change['path']}"
            assert change["schema"] is None and change["field"] is None
            where = (endpoint_in("old", change), endpoint_in("new", change))
            assert where == ((True, False) if change["kind"] == "removed_endpoint"
                             else (False, True))
        else:
            assert change["target"] == f"{change['schema']}.{change['field']}"
            assert change["method"] is None and change["path"] is None
            where = (field_in("old", change), field_in("new", change))
            expected = {"removed_field": (True, False), "added_field": (False, True),
                        "added_required_field": (False, True)}.get(change["kind"], (True, True))
            assert where == expected, change["target"]


# ── Any valid YAML gets an answer ─────────────────────────────────────────

VALID_BUT_ODD = {
    "paths is a number": "openapi: 3.0.3\npaths: 5\n",
    "paths is a list": "paths: [a, b]\n",
    "info is a number": "info: 5\npaths: {}\n",
    "components is a list": "components: [1]\n",
    "schemas is a list": "components:\n  schemas: [1]\n",
    "properties is a list": "components:\n  schemas:\n    Order:\n      properties: [a]\n",
    "required is a string": (
        "components:\n  schemas:\n    Order:\n      required: id\n"
        "      properties:\n        id: {type: string}\n"
    ),
    "numeric and upper-case keys": (
        "paths:\n  5:\n    get: {}\n  /orders:\n    5: {}\n    GET: {}\n"
    ),
    "numeric schema and field names": (
        "components:\n  schemas:\n    1: {}\n    2: {}\n    Order:\n      properties:\n"
        "        1: {type: string}\n        id: {type: string}\n"
    ),
    "an alias inside its own anchor": (
        "x-loop: &loop\n  again: *loop\npaths:\n  /orders:\n    get:\n      responses: *loop\n"
    ),
    "type lists, nulls and mappings": (
        "components:\n  schemas:\n    Order:\n      properties:\n"
        "        id: {type: [string, null]}\n        total: {type: {a: 1}}\n"
    ),
    "dates and booleans as keys": "2001-01-01: x\nyes: no\n",
}


@pytest.mark.parametrize("text", VALID_BUT_ODD.values(), ids=list(VALID_BUT_ODD))
def test_any_valid_yaml_gets_a_diff(text: str) -> None:
    result = contract_diff.diff_specs(text).to_dict()
    json.dumps(result)  # the API can serialize it
    assert result["status"] in {"PASS", "FAIL"}
    assert {"old", "new"} <= result["sides"].keys()
    assert all(c["impact"] for c in result["changes"])


INVALID = {
    "a stray colon": ("openapi: 3.0.3\ninfo:\n  title: a: b\n", "on line 3"),
    "an impossible date": (
        "info:\n  released: 2001-13-45\n", r"on line 2: cannot read .*2001-13-45"
    ),
    "two documents": ("a: 1\n---\nb: 2\n", "on line 2: expected a single document"),
    "an unclosed mapping": ("paths: {a: 1\n", "on line"),
    "nothing": ("# only a comment\n", "is empty"),
    "a list": ("- a\n- b\n", "not a list"),
    "a single word": ("hello\n", "not a string"),
    "deep nesting": ("[" * 3000 + "]" * 3000, "nests too deeply"),
}


@pytest.mark.parametrize(("text", "message"), INVALID.values(), ids=list(INVALID))
def test_invalid_specs_say_what_is_wrong(text: str, message: str) -> None:
    with pytest.raises(ValueError, match=message):
        contract_diff.diff_specs(text)


def test_yaml_errors_carry_their_line() -> None:
    with pytest.raises(contract_diff.SpecError) as caught:
        contract_diff.diff_specs("openapi: 3.0.3\ninfo:\n  title: a: b\n")
    assert caught.value.line == 3
    with pytest.raises(contract_diff.SpecError) as caught:
        contract_diff.diff_specs("- a\n")
    assert caught.value.line is None


@pytest.mark.parametrize(("broken", "fixed", "line"), [
    # PyYAML gives up on the line after these; the mistake is where they begin.
    ("        note\n", "        note:\n", 84),  # a key without its colon
    ("required: [email, total, currency, payment_method\n",
     "required: [email, total, currency, payment_method]\n", 70),  # a [ never closed
    # Here the line PyYAML gives up on is the one at fault.
    ("       currency:\n          type: string\n        coupon_code",
     "        currency:\n          type: string\n        coupon_code", 77),  # indented wrongly
    ("\tnote:\n", "        note:\n", 84),  # a tab
])
def test_yaml_errors_name_the_line_with_the_mistake(broken: str, fixed: str, line: int) -> None:
    text = _texts()["new"]
    assert fixed in text
    with pytest.raises(contract_diff.SpecError) as caught:
        contract_diff.diff_specs(text.replace(fixed, broken, 1))
    assert caught.value.line == line, caught.value
    assert f"on line {line}:" in str(caught.value)


def test_anchor_bombs_stay_cheap() -> None:
    """Aliases let 30 KB describe a billion references and 12,000 properties."""
    lines = ["openapi: 3.0.3", "info: {title: bomb, version: '9'}",
             "x0: &x0 {$ref: '#/components/schemas/Order'}"]
    lines += [f"x{i}: &x{i} [" + ", ".join([f"*x{i - 1}"] * 10) + "]" for i in range(1, 10)]
    lines.append("x-big: &big {" + ", ".join(f"f{i}: {{type: string}}" for i in range(400)) + "}")
    lines += ["paths:", "  /orders:", "    get:", "      responses:",
              "        '200': {description: ok, content: {application/json: {schema: "
              "{items: *x9}}}}", "components:", "  schemas:", "    Order: {properties: *big}"]
    lines += [f"    S{i}: {{properties: *big}}" for i in range(30)]
    text = "\n".join(lines) + "\n"
    assert len(text.encode()) < contract_diff.MAX_SPEC_BYTES

    started = time.perf_counter()
    result = contract_diff.diff_specs(text).to_dict()
    assert time.perf_counter() - started < 5
    new = result["sides"]["new"]
    assert new["truncated"]
    assert sum(len(s["fields"]) for s in new["schemas"]) + len(new["endpoints"]) <= 2000
    assert new["endpoints"][0]["response"] == ["Order"]
    assert {s["name"]: s["direction"] for s in new["schemas"]}["Order"] == "response"


def test_sides_say_truncated_only_when_something_is_left_out(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(contract_diff, "_SIDE_LIMIT", 3)
    spec = ("paths:\n  /a:\n    get: {}\ncomponents:\n  schemas:\n    S:\n      properties:\n"
            "        x: {type: string}\n        y: {type: string}\n")
    exact = contract_diff.diff_specs(spec).to_dict()["sides"]["new"]
    assert not exact["truncated"]  # one endpoint and two fields: exactly the limit
    assert (len(exact["endpoints"]), len(exact["schemas"][0]["fields"])) == (1, 2)
    over = contract_diff.diff_specs(spec + "        z: {type: string}\n").to_dict()["sides"]["new"]
    assert over["truncated"]
    assert [f["name"] for f in over["schemas"][0]["fields"]] == ["x", "y"]


# ── Type changes follow what each side accepts ────────────────────────────

_HEAD = """\
openapi: 3.0.3
info:
  title: types
  version: "1"
paths:
  /orders:
    get:
      responses:
        "200":
          description: ok
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/Order"
    post:
      requestBody:
        content:
          application/json:
            schema:
              $ref: "#/components/schemas/OrderCreate"
      responses:
        "204":
          description: done
components:
  schemas:
"""


def _spec(prop: str) -> str:
    """Order (read by clients) and OrderCreate (sent by clients), each with field x."""
    return (_HEAD + "    Order:\n      properties:\n        x: " + prop
            + "\n    OrderCreate:\n      properties:\n        x: " + prop + "\n")


@pytest.mark.parametrize(("before", "after", "for_readers", "for_senders"), [
    ("{type: number}", "{type: integer}", "non-breaking", "breaking"),
    ("{type: integer}", "{type: number}", "breaking", "non-breaking"),
    ("{type: string}", "{type: string, nullable: true}", "breaking", "non-breaking"),
    ("{type: [string, 'null']}", "{type: string}", "non-breaking", "breaking"),
    ("{type: string}", "{}", "breaking", "non-breaking"),
    ("{}", "{type: string}", "non-breaking", "breaking"),
    ("{type: string}", "{type: integer}", "breaking", "breaking"),
    ("{$ref: '#/components/schemas/A'}", "{$ref: '#/components/schemas/B'}",
     "breaking", "breaking"),
])
def test_type_changes_follow_what_each_side_accepts(
    before: str, after: str, for_readers: str, for_senders: str
) -> None:
    result = contract_diff.diff_texts(_spec(before), _spec(after)).to_dict()
    changes = {c["target"]: c for c in result["changes"]}
    assert set(changes) == {"Order.x", "OrderCreate.x"}
    assert changes["Order.x"]["kind"] == "type_change"
    assert changes["Order.x"]["severity"] == for_readers
    assert changes["OrderCreate.x"]["severity"] == for_senders
    assert all(c["impact"] and c["detail"].startswith("type ") for c in changes.values())


def test_equivalent_types_are_not_changes() -> None:
    for before, after in [
        ("{type: [string, 'null']}", "{type: ['null', string]}"),
        ("{type: string, nullable: true}", "{type: [string, 'null']}"),
        ("{type: [integer, number]}", "{type: number}"),
    ]:
        assert contract_diff.diff_texts(_spec(before), _spec(after)).changes == []
    labels = contract_diff.diff_texts(_spec("{type: string}"), _spec("{}")).to_dict()
    assert labels["changes"][0]["detail"] == "type string -> any type"


# ── Validation: named and located ─────────────────────────────────────────


@needs_engine
def test_each_missing_field_is_named_and_located() -> None:
    pytest.importorskip("jsonschema")
    body = '{\n  "id": "a"\n}'
    missing = [v for v in contract_validate.validate(body)["violations"]
               if v["actual_type"] == "missing"]
    # The engine itself would name all four "total".
    assert [v["field_name"] for v in missing] == ["total", "status", "currency", "payment_method"]
    assert [v["expected_type"] for v in missing] == ["integer", "string", "string", "string"]
    assert all(v["rule"] == "required" and v["at"]["missing"] for v in missing)
    assert {v["at"]["line"] for v in missing} == {3}  # the brace that closes the object
    assert body[missing[0]["at"]["close"]] == "}"


@needs_engine
def test_violations_point_at_their_keys_in_the_body() -> None:
    pytest.importorskip("jsonschema")
    body = json.dumps({"note": "\U0001f680 first", **contract_validate.SAMPLE_BODY}, indent=2,
                      ensure_ascii=False)
    result = contract_validate.validate(body)
    units = body.encode("utf-16-le")  # offsets count UTF-16 units, as JavaScript does

    def text(span: list[int]) -> str:
        return units[2 * span[0]:2 * span[1]].decode("utf-16-le")

    total = next(v for v in result["violations"] if v["field_name"] == "total")
    assert (total["rule"], total["path"]) == ("type", ["total"])
    assert text(total["at"]["key"]) == '"total"' and text(total["at"]["value"]) == "19.99"
    assert body.splitlines()[total["at"]["line"] - 1].strip().startswith('"total"')
    assert "19.99" in total["message"]
    assert result["elapsed_ms"] >= 0

    nested = contract_validate.validate(json.dumps([{"id": 7}]), path="/orders")
    first = next(v for v in nested["violations"] if v["path"] == [0, "id"])
    assert first["field_name"] == "0.id" and first["actual_type"] == "integer"


@needs_engine
def test_nullable_fields_accept_null() -> None:
    """Converting the schema twice used to drop nullable, so anything passed."""
    pytest.importorskip("jsonschema")
    plain = "        currency:\n          type: string\n"
    nullable = plain + "          nullable: true\n"
    spec = _texts()["new"].replace(plain + "        payment_method",
                                   nullable + "        payment_method", 1)
    assert "nullable" in spec
    body = {**contract_validate.SAMPLE_BODY, "total": 1999, "payment_method": "card"}
    for currency, status in ((None, "PASS"), ("USD", "PASS"), (5, "FAIL")):
        result = contract_validate.validate(json.dumps({**body, "currency": currency}),
                                            spec_text=spec)
        assert result["status"] == status, currency


def _replace_id(prop: str) -> str:
    return _texts()["new"].replace("        id:\n          type: string", "        id:\n" + prop, 1)


@needs_engine
@pytest.mark.parametrize(("spec", "message"), [
    (_replace_id("          type: strin"), "type JSON Schema does not have: 'strin'"),
    (_replace_id("          type: string\n          pattern: '('"), "not a valid regular"),
    (_replace_id("          $ref: '#/components/schemas/Order'"), "refers to itself"),
    (_replace_id("          type: string\n          enum: 5"), "cannot apply"),
    ("paths: [a]\n", "has no 200 JSON response schema"),
])
def test_contracts_the_engine_cannot_apply_get_a_message(spec: str, message: str) -> None:
    pytest.importorskip("jsonschema")
    with pytest.raises(ValueError, match=message):
        contract_validate.validate('{"id": "x"}', spec_text=spec)


@needs_engine
@pytest.mark.parametrize(("spec", "message"), [
    (_replace_id("          type: strin"),
     "gives the field id the type 'strin', which JSON Schema does not have"),
    (_replace_id("          type: string\n          pattern: '('"),
     "gives the field id a pattern that is not a regular expression: '('"),
    (_replace_id("          type: string\n          enum: 5"), "enum rule on the field id"),
    (_replace_id("          $ref: '#/components/schemas/Order'"), "refers to itself"),
    ("paths: {}\n", "GET /orders/{order_id} has no 200 JSON response schema"),
])
def test_an_edit_that_cannot_be_the_contract_says_why_before_any_check(
    spec: str, message: str
) -> None:
    pytest.importorskip("jsonschema")
    problem = contract_validate.contract_problem(spec)
    assert message in problem
    assert contract_validate.as_contract(spec)["problem"] == problem


@needs_engine
def test_usable_contracts_have_no_problem() -> None:
    pytest.importorskip("jsonschema")
    for text in _texts().values():
        assert contract_validate.contract_problem(text) is None
    nullable = _texts()["new"].replace(
        "        currency:\n          type: string\n",
        "        currency:\n          type: string\n          nullable: true\n", 1)
    assert contract_validate.contract_problem(nullable) is None
    # A spec that cannot be read is the diff's to report; this never raises.
    assert contract_validate.as_contract("a: [")["problem"] is None


def test_bodies_that_cannot_be_read_say_why() -> None:
    # The reason is the json module's own. Python 3.13 reworded it and now
    # points at the stray comma itself instead of the brace after it.
    with pytest.raises(ValueError, match=r"Body is not valid JSON \(line 1, column [89]\): "
                                         r"(Expecting property name|Illegal trailing comma)"):
        contract_validate.validate('{"a": 1,}')
    # Thousands of levels of nesting. Python 3.12 gives up on such a body, and
    # the answer says so. Python 3.14, which the server runs, reads it like any
    # other, and then it is simply not the object the contract asks for.
    try:
        result = contract_validate.validate("[" * 5000 + "]" * 5000)
    except ValueError as exc:
        assert "nests too deeply" in str(exc)
    else:
        assert result["status"] == "FAIL" and result["breaking"] == 1


# ── Through the API ───────────────────────────────────────────────────────


def test_api_answers_odd_yaml_and_names_the_line_of_bad_yaml() -> None:
    ratelimit.reset()

    async def check() -> None:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            data = (await client.get("/api/contract")).json()
            assert data["sides"]["new"]["version"] == "1.3.0"
            assert data["old_spec"] and data["new_spec"] and data["sample_response"]
            odd = await client.post("/api/contract", json={"spec": "paths: [a, b]\n"})
            assert odd.status_code == 200
            assert odd.json()["breaking_count"] == 6  # 4 endpoints and 2 schemas gone
            bad = await client.post("/api/contract",
                                    json={"spec": "info:\n  version: 2001-13-45\n"})
            assert bad.status_code == 422 and "on line 2" in bad.json()["detail"]
            # The live editor's route answers the same text without a failed request.
            live = await client.post("/api/contract/edit",
                                     json={"spec": "info:\n  version: 2001-13-45\n"})
            assert live.status_code == 200
            assert live.json()["status"] == "INVALID" and live.json()["line"] == 2
            assert "on line 2" in live.json()["error"]
            edited = await client.post("/api/contract/edit", json={"spec": "paths: {}\n"})
            assert edited.status_code == 200 and edited.json()["status"] == "FAIL"
            assert edited.json()["sides"]["old"]["version"] == "1.2.0"
            if contract_validate.config.CONTRACT_ENGINE.exists():
                checked = await client.post("/api/contract/validate", json={"body": "{}"})
                names = [v["field_name"] for v in checked.json()["violations"]]
                assert names == ["id", "total", "status", "currency", "payment_method"]
                # An edit says whether it can be the contract for that check.
                validation = edited.json()["validation"]
                assert (validation["method"], validation["path"]) == ("GET", "/orders/{order_id}")
                assert "has no 200 JSON response schema" in validation["problem"]
                usable = await client.post("/api/contract/edit",
                                           json={"spec": _texts()["new"] + "\n"})
                assert usable.json()["validation"]["problem"] is None
                assert usable.json()["breaking_count"] == 6

    try:
        asyncio.run(check())
    finally:
        ratelimit.reset()
