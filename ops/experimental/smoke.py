"""Check the disposable HTTPS deployment using a provisioned synthetic account."""

import argparse
import json
import re
import ssl
import sys
from pathlib import Path
from typing import Optional
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import HTTPSHandler, ProxyHandler, Request, build_opener
from uuid import uuid4


def run(
    state: Path,
    port: int,
    email: str,
    password: str,
    other_account: Optional[tuple[str, str]] = None,
) -> None:
    tls = ssl.create_default_context(cafile=str(state / "gateway/client-ca.crt"))
    tls.load_cert_chain(state / "client/client.crt", state / "client/client.key")
    opener = build_opener(ProxyHandler({}), HTTPSHandler(context=tls))
    headers: dict[str, str] = {}

    def request(
        path: str,
        expected: int,
        payload: Optional[dict] = None,
        *,
        form: bool = False,
        method: Optional[str] = None,
    ):
        body = None
        supplied = headers.copy()
        if payload is not None:
            supplied["Content-Type"] = (
                "application/x-www-form-urlencoded" if form else "application/json"
            )
            body = (urlencode(payload) if form else json.dumps(payload)).encode()
        req = Request(f"https://127.0.0.1:{port}{path}", body, supplied, method=method)
        try:
            response = opener.open(req, timeout=15)
        except HTTPError as error:
            response = error
        with response:
            assert response.status == expected, f"{path.split('?')[0]} returned {response.status}"
            content = response.read()
            if "application/json" in response.headers.get("Content-Type", ""):
                return json.loads(content)
            return content

    index = request("/", 200)
    asset = re.search(rb'src="(/assets/[^"]+\.js)"', index)
    assert asset, "expected a built production JS asset"
    assert request(asset[1].decode(), 200)
    assert request("/ready", 200) == {"status": "ready"}
    assert request("/health", 200) == {"status": "ok"}
    request("/api/v1/sync/bootstrap", 401)
    assert (
        request(
            "/api/v1/auth/register",
            403,
            {"email": "public-signup-probe@example.com", "password": password},
        )["detail"]["code"]
        == "registration_disabled"
    )
    request(
        "/api/v1/auth/login", 401, {"username": email, "password": "synthetic-invalid"}, form=True
    )
    session = request(
        "/api/v1/auth/login", 200, {"username": email, "password": password}, form=True
    )
    headers["Authorization"] = "Bearer " + session["access_token"]
    bootstrap = request("/api/v1/sync/bootstrap", 200)
    generation = bootstrap["generation"]
    cursor = bootstrap["snapshot_sequence"]
    headers["X-RelayNote-Sync-Generation"] = generation
    note_id = str(uuid4())
    push = "/api/v1/sync/push"

    def operation(kind, **fields):
        return {
            "operations": [
                {"operation_id": str(uuid4()), "type": kind, "note_id": note_id, **fields}
            ]
        }

    create = operation("create", title="Experimental synthetic note", content="Synthetic body")
    applied = request(push, 200, create)["results"][0]
    assert applied["outcome"] == "applied" and applied["sync_sequence"] == cursor + 1
    replay = request(push, 200, create)["results"][0]
    assert replay == {**applied, "replayed": True}

    edit = operation("update", base_version=1, content="Another synthetic body")
    assert request(push, 200, edit)["results"][0]["outcome"] == "applied"
    assert request(push, 200, operation("delete", base_version=1))["results"][0]["outcome"] == (
        "conflict"
    )
    changes = request(f"/api/v1/sync/changes?after_sequence={cursor}&limit=1", 200)
    assert changes["next_sequence"] == cursor + 1
    assert changes["snapshot_sequence"] == cursor + 2 and changes["has_more"]
    assert (
        request(
            f"/api/v1/sync/changes?after_sequence={cursor + 1}&snapshot_sequence={cursor + 2}", 200
        )["next_sequence"]
        == cursor + 2
    )
    note = request(f"/api/v1/notes/{note_id}", 200)
    assert note["version"] == 2 and note["content"] == "Another synthetic body"

    if other_account:
        other_email, other_password = other_account
        assert other_email != email and other_email.endswith("@example.com")
        first_authorization = headers.pop("Authorization")
        other_session = request(
            "/api/v1/auth/login",
            200,
            {"username": other_email, "password": other_password},
            form=True,
        )
        headers["Authorization"] = "Bearer " + other_session["access_token"]
        assert request("/api/v1/sync/bootstrap", 200)["notes"] == []
        request(f"/api/v1/notes/{note_id}", 404)
        assert request("/api/v1/sync/changes?after_sequence=0", 200)["changes"] == []
        headers["Authorization"] = first_authorization
        print("Second synthetic account could not read the note or its change history.")

    headers["X-RelayNote-Sync-Generation"] = str(uuid4())
    stale = operation("delete", base_version=2)
    assert request(push, 409, stale)["detail"]["code"] == "sync_generation_mismatch"
    changes = "/api/v1/sync/changes?after_sequence=0"
    assert request(changes, 409)["detail"]["code"] == "sync_generation_mismatch"
    headers.pop("X-RelayNote-Sync-Generation")
    assert request(f"/api/v1/notes/{note_id}", 428, method="DELETE")["detail"]["code"] == (
        "sync_generation_required"
    )
    headers["X-RelayNote-Sync-Generation"] = generation
    assert request("/api/v1/sync/bootstrap", 200)["snapshot_sequence"] == cursor + 2
    assert request(push, 200, stale)["results"][0]["outcome"] == "applied"
    request(f"/api/v1/notes/{note_id}", 404)
    print(
        "HTTPS assets, gated authentication, registration denial, "
        "push, replay, pull, and sync fencing passed."
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("state", type=Path)
    parser.add_argument("port", type=int)
    parser.add_argument("email")
    parser.add_argument(
        "--other-email", help="Second synthetic account, with password on stdin line 2"
    )
    args = parser.parse_args()
    password = sys.stdin.readline().rstrip("\r\n")
    other = (args.other_email, sys.stdin.readline().rstrip("\r\n")) if args.other_email else None
    run(args.state, args.port, args.email, password, other)
