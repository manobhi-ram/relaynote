import re
import threading
import time
from dataclasses import dataclass
from typing import Any, Dict, Optional, Tuple
from urllib.parse import urlsplit

import httpx

NOTE_PATH = re.compile(r"^/api/v1/notes/[0-9a-fA-F-]{36}$")


class BenchmarkError(RuntimeError):
    pass


class BenchmarkCorrectnessError(BenchmarkError):
    pass


@dataclass(frozen=True)
class RecorderSnapshot:
    requests: int
    response_bytes: int
    statuses: Dict[str, int]
    paths: Dict[str, int]

    def difference(self, earlier: "RecorderSnapshot") -> "RecorderSnapshot":
        statuses = {
            key: value - earlier.statuses.get(key, 0)
            for key, value in self.statuses.items()
            if value - earlier.statuses.get(key, 0)
        }
        paths = {
            key: value - earlier.paths.get(key, 0)
            for key, value in self.paths.items()
            if value - earlier.paths.get(key, 0)
        }
        return RecorderSnapshot(
            requests=self.requests - earlier.requests,
            response_bytes=self.response_bytes - earlier.response_bytes,
            statuses=statuses,
            paths=paths,
        )


class RequestRecorder:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._requests = 0
        self._response_bytes = 0
        self._statuses: Dict[str, int] = {}
        self._paths: Dict[str, int] = {}

    @staticmethod
    def _normalized_path(url: httpx.URL) -> str:
        path = url.path
        if NOTE_PATH.match(path):
            return "/api/v1/notes/{note_id}"
        return path

    def record(self, method: str, response: httpx.Response) -> None:
        status = str(response.status_code)
        path = f"{method.upper()} {self._normalized_path(response.request.url)}"
        with self._lock:
            self._requests += 1
            self._response_bytes += len(response.content)
            self._statuses[status] = self._statuses.get(status, 0) + 1
            self._paths[path] = self._paths.get(path, 0) + 1

    def snapshot(self) -> RecorderSnapshot:
        with self._lock:
            return RecorderSnapshot(
                requests=self._requests,
                response_bytes=self._response_bytes,
                statuses=dict(self._statuses),
                paths=dict(self._paths),
            )


@dataclass(frozen=True)
class TimedResponse:
    response: httpx.Response
    request_ms: float
    end_to_end_ms: float

    def json(self) -> Tuple[Any, float]:
        started = time.perf_counter()
        payload = self.response.json()
        elapsed_ms = (time.perf_counter() - started) * 1000
        return payload, elapsed_ms


@dataclass(frozen=True)
class AuthenticatedUser:
    user_id: str
    email: str
    headers: Dict[str, str]


class ApiClient:
    def __init__(
        self,
        base_url: str,
        *,
        timeout_seconds: float,
        recorder: Optional[RequestRecorder] = None,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.timeout_seconds = timeout_seconds
        self.recorder = recorder or RequestRecorder()
        self._client = httpx.Client(
            base_url=self.base_url,
            timeout=httpx.Timeout(timeout_seconds),
        )

    def fork(self) -> "ApiClient":
        return ApiClient(
            self.base_url,
            timeout_seconds=self.timeout_seconds,
            recorder=self.recorder,
        )

    def close(self) -> None:
        self._client.close()

    def __enter__(self) -> "ApiClient":
        return self

    def __exit__(self, exc_type: Any, exc: Any, traceback: Any) -> None:
        del exc_type, exc, traceback
        self.close()

    def request(
        self,
        method: str,
        path: str,
        *,
        artificial_delay_ms: float = 0.0,
        **kwargs: Any,
    ) -> TimedResponse:
        total_started = time.perf_counter()
        if artificial_delay_ms:
            time.sleep(artificial_delay_ms / 1000)
        request_started = time.perf_counter()
        response = self._client.request(method, path, **kwargs)
        request_ms = (time.perf_counter() - request_started) * 1000
        end_to_end_ms = (time.perf_counter() - total_started) * 1000
        self.recorder.record(method, response)
        return TimedResponse(
            response=response,
            request_ms=request_ms,
            end_to_end_ms=end_to_end_ms,
        )

    def create_user(self, email: str, password: str) -> AuthenticatedUser:
        registration = self.request(
            "POST",
            "/api/v1/auth/register",
            json={"email": email, "password": password},
        )
        if registration.response.status_code != 201:
            raise BenchmarkCorrectnessError(
                f"registration failed with HTTP {registration.response.status_code}"
            )
        registered, _ = registration.json()
        login = self.request(
            "POST",
            "/api/v1/auth/login",
            data={"username": email, "password": password},
        )
        if login.response.status_code != 200:
            raise BenchmarkCorrectnessError(f"login failed with HTTP {login.response.status_code}")
        token, _ = login.json()
        headers = {"Authorization": f"Bearer {token['access_token']}"}
        snapshot = self.request("GET", "/api/v1/sync/bootstrap", headers=headers)
        if snapshot.response.status_code != 200:
            raise BenchmarkCorrectnessError(
                f"generation discovery failed with HTTP {snapshot.response.status_code}"
            )
        snapshot_body, _ = snapshot.json()
        headers["X-RelayNote-Sync-Generation"] = snapshot_body["generation"]
        return AuthenticatedUser(
            user_id=registered["id"],
            email=email,
            headers=headers,
        )

    @staticmethod
    def safe_endpoint(base_url: str) -> str:
        parsed = urlsplit(base_url)
        return f"{parsed.scheme}://{parsed.hostname}:{parsed.port or 80}"
