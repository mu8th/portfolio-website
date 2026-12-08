"""The page and its files, as this backend serves them."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from backend import main


@pytest.fixture(scope="module")
def client():
    with TestClient(main.app) as c:
        yield c


def test_the_page_is_revalidated_before_every_reuse(client) -> None:
    for path in ("/", "/index.html"):
        page = client.get(path)
        assert page.status_code == 200 and "text/html" in page.headers["content-type"]
        assert page.headers["cache-control"] == "no-cache"
    # A browser that asks whether its copy is still good gets the short answer,
    # with the same instruction for next time.
    again = client.get("/", headers={"If-None-Match": page.headers["etag"]})
    assert again.status_code == 304 and again.content == b""
    assert again.headers["cache-control"] == "no-cache"


def test_versioned_files_leave_their_caching_to_the_proxy(client) -> None:
    for path in ("/script.js", "/styles.css", "/assets/hero.js"):
        answer = client.get(path)
        assert answer.status_code == 200 and "cache-control" not in answer.headers


def test_the_icon_is_also_served_from_the_root(client) -> None:
    icon = client.get("/favicon.ico")
    assert icon.status_code == 200
    assert icon.content == client.get("/assets/favicon.ico").content != b""


@pytest.mark.parametrize("path", [
    "/backend/main.py", "/requirements.txt", "/deploy/oracle/setup.sh",
    "/.github/workflows/deploy.yml", "/.git/config", "/README.md", "/tools/og.html",
])
def test_nothing_but_the_site_is_public(client, path: str) -> None:
    assert client.get(path).status_code == 404
