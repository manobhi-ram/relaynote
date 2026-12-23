"""Exercise a disposable gateway through a loopback-only raw TCP forwarder."""

import argparse
import json
import os
import re
import select
import socket
import socketserver
import subprocess
from errno import ENOTCONN
from functools import partial
from pathlib import Path
from tempfile import NamedTemporaryFile, TemporaryDirectory
from threading import Thread
from uuid import uuid4


class Forward(socketserver.BaseRequestHandler):
    def __init__(self, target_port, *args):
        self.target_port = target_port
        super().__init__(*args)

    def handle(self):
        downstream = self.request
        with socket.create_connection(("127.0.0.1", self.target_port), timeout=10) as upstream:
            downstream.settimeout(15)
            upstream.settimeout(15)
            peers = {downstream: upstream, upstream: downstream}
            while peers:
                readable, _, _ = select.select(list(peers), [], [], 15)
                if not readable:
                    break
                for stream in readable:
                    chunk = stream.recv(64 * 1024)
                    if chunk:
                        peers[stream].sendall(chunk)
                    else:
                        peer = peers.pop(stream)
                        try:
                            peer.shutdown(socket.SHUT_WR)
                        except OSError as error:
                            if error.errno != ENOTCONN:
                                raise


def publish(path: Path, content: bytes, mode: int) -> None:
    with NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        temporary = Path(stream.name)
        try:
            os.fchmod(stream.fileno(), mode)
            stream.write(content)
            stream.flush()
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)


def qualify(state: Path, port: int, hostname: str) -> None:
    scope = (state / "scope").read_text().strip()
    if not re.fullmatch(r"relaynote-exp-[a-f0-9]{12}", scope):
        raise ValueError("Expected a disposable experiment directory")
    ledger = state / "history/history.json"
    original = ledger.read_bytes()
    original_mode = ledger.stat().st_mode & 0o777
    active = json.loads(original)
    assert active["active"] is True

    with socketserver.ThreadingTCPServer(("127.0.0.1", 0), partial(Forward, port)) as server:
        forwarded_port = server.server_address[1]
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()

        def request(path, *, certificate=True, name=hostname, extra=(), identity=None):
            args = [
                "curl",
                "--silent",
                "--noproxy",
                "*",
                "--max-time",
                "20",
                "--cacert",
                str(state / "gateway/client-ca.crt"),
                "--resolve",
                f"{name}:{forwarded_port}:127.0.0.1",
                "--output",
                "/dev/null",
                "--write-out",
                "%{http_code}",
            ]
            if certificate:
                cert, key = identity or (state / "client/client.crt", state / "client/client.key")
                args += ["--cert", str(cert), "--key", str(key)]
            return subprocess.run(
                [*args, *extra, f"https://{name}:{forwarded_port}{path}"],
                capture_output=True,
                text=True,
                timeout=25,
            )

        def expect(path, code, **kwargs):
            result = request(path, **kwargs)
            assert (result.returncode, result.stdout) == (0, str(code)), path

        try:
            expect("/", 200)
            expect("/api/v1/sync/bootstrap", 401)
            expect("/", 400, certificate=False)
            expect(
                "/api/v1/sync/bootstrap",
                400,
                certificate=False,
                extra=(
                    "--header",
                    "Tailscale-User-Login: tester@example.com",
                    "--header",
                    "X-Forwarded-Client-Cert: claimed-identity",
                ),
            )
            with TemporaryDirectory(prefix="relaynote-untrusted-client-") as temporary:
                cert = Path(temporary) / "untrusted.crt"
                key = Path(temporary) / "untrusted.key"
                subprocess.run(
                    [
                        "openssl",
                        "req",
                        "-x509",
                        "-newkey",
                        "rsa:2048",
                        "-nodes",
                        "-days",
                        "1",
                        "-subj",
                        "/CN=Untrusted synthetic client",
                        "-keyout",
                        str(key),
                        "-out",
                        str(cert),
                    ],
                    check=True,
                    capture_output=True,
                    timeout=20,
                )
                rejected = request("/", identity=(cert, key))
                assert (rejected.returncode, rejected.stdout) == (0, "400") or (
                    rejected.returncode in {35, 56} and rejected.stdout == "000"
                ), "An untrusted client must receive a gateway rejection or TLS refusal"
            assert request("/", name="wrong-host.relaynote.invalid").returncode == 60
            print("Gateway refused an identity from an untrusted issuer.")
            print("Raw TCP preserved TLS hostname verification and client-certificate enforcement.")

            ledger.unlink()
            expect("/ready", 503)
            print("Readiness refused missing ledger.")
            cases = {
                "invalid": b"{ malformed",
                "sealed": json.dumps({**active, "active": False}).encode(),
                "witness mismatch": json.dumps(
                    {**active, "generations": [*active["generations"], str(uuid4())]}
                ).encode(),
            }
            for name, content in cases.items():
                publish(ledger, content, original_mode)
                expect("/ready", 503)
                print(f"Readiness refused {name} ledger.")
        finally:
            publish(ledger, original, original_mode)
            try:
                expect("/ready", 200)
            finally:
                server.shutdown()
                thread.join()
        print("Readiness recovered with the original authority.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("state", type=Path)
    parser.add_argument("port", type=int)
    parser.add_argument("hostname")
    arguments = parser.parse_args()
    qualify(arguments.state, arguments.port, arguments.hostname)
