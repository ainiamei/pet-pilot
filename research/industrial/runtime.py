"""Bounded, resumable local inference without proxies, redirects or API credentials."""

import hashlib
import http.client
import json
import os
import socket
import subprocess
import time
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

from pydantic import Field

from .contracts import Strict


class Endpoint(Strict):
    """A trusted vLLM or llama-server already bound to local loopback."""

    port: int = Field(ge=1, le=65535)
    model: str = Field(min_length=1, max_length=128)


class Settings(Strict):
    """Trusted server operator settings, never supplied by the desktop client."""

    dataset: str
    teacher: Endpoint
    reviewer: Endpoint
    max_tokens: int = Field(gt=0)
    seconds: int = Field(ge=1)
    reply_limit: int = Field(default=1024, ge=128, le=8192)
    min_examples: int = Field(default=32, ge=1)
    min_holdout: int = Field(default=20, ge=1)
    min_accuracy: float = Field(default=0.9, gt=0, le=1)
    train: bool = False
    base_hf: str = ""
    base_gguf: str = ""
    converter: str = ""
    server: str = ""
    steps: int = Field(default=80, ge=1, le=10000)
    version: str = Field(pattern=r"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$")


def save(path: Path, data: object) -> None:
    """Atomically replace one record under the private run directory."""
    tmp = path.with_suffix(".partial")
    with tmp.open("w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, allow_nan=False)
        f.flush()
        os.fsync(f.fileno())
    tmp.replace(path)


class Meter:
    """Persist a conservative reservation before each request, including retries."""

    def __init__(self, root: Path, settings: Settings):
        self.root = root
        self.settings = settings
        self.path = root / "budget.json"
        self.state = (
            json.loads(self.path.read_text())
            if self.path.exists()
            else {
                "spent": 0,
                "reserved": 0,
                "deadline": time.time() + settings.seconds,
            }
        )

    def remaining(self) -> float:
        """Wall clock includes downtime and time spent training."""
        left = self.state["deadline"] - time.time()
        if left <= 0:
            raise TimeoutError("Experiment time limit reached")
        return left

    def charge(self, n: int, reserve: int = 0) -> None:
        """Count observed tokens and retain uncertain spends after interruption."""
        if (
            reserve > 0
            and self.state["spent"] + self.state["reserved"] + reserve
            > self.settings.max_tokens
        ):
            raise ValueError("Experiment token limit reached")
        self.state["spent"] += n
        self.state["reserved"] += reserve
        save(self.path, self.state)
        if self.state["spent"] + self.state["reserved"] > self.settings.max_tokens:
            raise ValueError("Experiment token limit reached")

    def ask(self, role: str, endpoint: Endpoint, system: str, user: str) -> str:
        """Cache only visible content. Do not retain model reasoning or headers."""
        self.remaining()
        if self.state["spent"] + self.state["reserved"] > self.settings.max_tokens:
            raise ValueError("Experiment token limit reached")
        key = hashlib.sha256(
            json.dumps([role, endpoint.model, system, user]).encode()
        ).hexdigest()
        cached = self.root / (key + ".json")
        if cached.is_file():
            return json.loads(cached.read_text(encoding="utf-8"))
        messages = [{"role": "user", "content": user}]
        if system:
            messages.insert(0, {"role": "system", "content": system})
        limit = self.settings.reply_limit
        allowance = len((system + user).encode()) + 512 + limit
        body = json.dumps(
            {
                "model": endpoint.model,
                "messages": messages,
                "temperature": 0,
                "max_tokens": limit,
                "stream": False,
                "chat_template_kwargs": {"enable_thinking": False},
            }
        )
        conn = http.client.HTTPConnection(
            "127.0.0.1", endpoint.port, timeout=min(180, self.remaining())
        )
        self.charge(0, allowance)
        try:
            conn.request(
                "POST",
                "/v1/chat/completions",
                body,
                {"Content-Type": "application/json"},
            )
            response = conn.getresponse()
            if response.status != 200:
                raise RuntimeError(f"Local model returned HTTP {response.status}")
            data = json.loads(response.read(2**20))
        finally:
            conn.close()
        used = data["usage"]["total_tokens"]
        if type(used) is not int or used < 1:
            raise ValueError("Local backend must return token usage")
        self.charge(used, -allowance)
        choice = data["choices"][0]
        content = choice["message"]["content"]
        if choice.get("finish_reason") != "stop" or not isinstance(content, str):
            content = ""
        save(cached, content)
        return content


@contextmanager
def student(meter: Meter, adapter: Path | None) -> Iterator[Endpoint]:
    """Run the same GGUF base twice, switching only the adapter."""
    opts = meter.settings
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    args = [
        opts.server,
        "-m",
        opts.base_gguf,
        "--host",
        "127.0.0.1",
        "--port",
        str(port),
        "--alias",
        "student",
        "-c",
        "8192",
        "-np",
        "1",
        "--no-webui",
    ]
    if adapter:
        args.extend(["--lora", str(adapter)])
    env = {k: v for k, v in os.environ.items() if not k.startswith("LLAMA_")}
    proc = subprocess.Popen(
        args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env
    )
    try:
        deadline = time.monotonic() + min(180, meter.remaining())
        while proc.poll() is None and time.monotonic() < deadline:
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=1)
            try:
                conn.request("GET", "/health")
                if conn.getresponse().status == 200 and proc.poll() is None:
                    break
            except OSError:
                pass
            finally:
                conn.close()
            time.sleep(0.2)
        else:
            raise RuntimeError("Student failed to load")
        yield Endpoint(port=port, model="student")
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
