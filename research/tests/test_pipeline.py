"""Offline integration with the real three packages and a deterministic loopback fixture."""

import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import ClassVar

from industrial.contracts import Case, datasets, verdict
from industrial.pipeline import export_config, qualification
from industrial.runtime import Meter, Settings


class LocalChat(BaseHTTPRequestHandler):
    """Emulate two local model roles, deliberately failing one teacher rollout."""

    counts: ClassVar[dict[str, int]] = {}
    interrupt = False

    def log_message(self, *args):
        """Do not log test requests."""

    def do_POST(self):
        """Complete only when the correct component is present."""
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        messages = body["messages"]
        user = messages[-1]["content"]
        system = messages[0]["content"] if len(messages) > 1 else ""
        if body["model"] == "reviewer":
            ident = json.loads(user)["candidate_id"]
            answer = json.dumps(
                {"candidate_id": ident, "decision": "PASS", "reason": "Checked source"}
            )
        else:
            code = user.partition("物料")[2].partition("。")[0]
            self.counts[code] = self.counts.get(code, 0) + 1
            if code == "T2" and self.interrupt:
                self.send_error(503)
                return
            answer = "准备物料" + code + "。步骤先清洁。检查表面。"
            if (
                ("逐字" not in system and code == "A")
                or ("待确认" not in system and code == "B")
                or code == "T3"
            ):
                answer = "未核对"
        result = json.dumps(
            {
                "choices": [{"message": {"content": answer}, "finish_reason": "stop"}],
                "usage": {"total_tokens": 65},
            }
        ).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(result)))
        self.end_headers()
        self.wfile.write(result)


def row(key: str) -> dict:
    """Make one approved synthetic task."""
    return {
        "id": key,
        "family": "SOP",
        "prompt": f"清洁物料{key}。检查表面。",
        "facts": [key],
        "redacted": True,
        "approved": True,
        "failure": True,
    }


class Integration(unittest.TestCase):
    """Exercise durable host, real Propose-Probe-Compose, review and SFT export."""

    def setUp(self):
        """Isolate test data, artifacts and HTTP calls."""
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        for k, ids in {
            "dev": ["A", "B"],
            "train": ["T1", "T2", "T3"],
            "sealed": ["H1", "H2"],
        }.items():
            (self.root / (k + ".jsonl")).write_text(
                "".join(json.dumps(row(i)) + "\n" for i in ids)
            )
        LocalChat.counts = {}
        LocalChat.interrupt = False
        server = HTTPServer(("127.0.0.1", 0), LocalChat)
        self.addCleanup(server.server_close)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        port = server.server_port
        self.opts = Settings(
            dataset=str(self.root),
            teacher={"port": port, "model": "teacher"},
            reviewer={"port": port, "model": "reviewer"},
            seconds=180,
            max_tokens=100000,
            version="test",
            min_examples=2,
            min_holdout=2,
        )
        self.run_dir = self.root / "version-test"

    def launch(self, *args, fail=False):
        """Invoke the same launcher used by R&D."""
        config = self.root / "config.json"
        config.write_text(self.opts.model_dump_json())
        proc = subprocess.run(
            [
                sys.executable,
                str(Path(__file__).parents[1] / "run.py"),
                str(config),
                "--runs",
                str(self.root),
                *args,
            ],
            check=False,
            capture_output=True,
            text=True,
            timeout=170,
        )
        self.assertEqual(proc.returncode == 0, not fail, proc.stdout + proc.stderr)
        return proc.stdout

    def test_resume(self):
        """Simulate outage and prove previous successful calls are not repeated."""
        self.assertIn("Insufficient", self.launch("--trigger", "failures"))
        LocalChat.interrupt = True
        self.launch(fail=True)
        self.assertEqual(LocalChat.counts.get("T1"), 1)
        LocalChat.interrupt = False
        self.launch("--resume")
        self.assertIn("Already", self.launch())
        self.assertEqual(LocalChat.counts["T1"], 1)
        self.assertNotIn("H1", LocalChat.counts)
        report = json.loads((self.run_dir / "result.json").read_text())[
            "controller_report"
        ]
        self.assertTrue(report["completed"])
        self.assertEqual(report["receipts"][4]["mask"], 3)
        folder = self.run_dir / "industrial"
        rows = (folder / "sessions.jsonl").read_text().splitlines()
        self.assertEqual(len(rows), 2)
        self.assertEqual(
            [m["role"] for m in json.loads(rows[0])["messages"]], ["user", "assistant"]
        )
        self.assertNotIn("逐字", "".join(rows))
        self.assertFalse((folder / "release").exists())

    def test_pipeline(self):
        """Process a full supervised cohort, optionally including real local training."""
        if os.environ.get("INTOVO_TEST_HF"):
            self.opts.train = True
            self.opts.steps = 2
            for name, env in [
                ("base_hf", "HF"),
                ("base_gguf", "GGUF"),
                ("server", "SERVER"),
                ("converter", "CONVERTER"),
            ]:
                setattr(self.opts, name, os.environ["INTOVO_TEST_" + env])
        self.launch()
        folder = self.run_dir / "industrial"
        self.assertEqual((folder / "adapter.gguf").exists(), self.opts.train)
        if self.opts.train:
            self.assertNotIn(
                self.opts.base_hf.encode(), (folder / "adapter.gguf").read_bytes()
            )
        monitor = json.loads((self.run_dir / "monitor.json").read_text())
        self.assertTrue(
            {"accuracy", "tokens_used", "seconds"}
            <= {row["metric"] for row in monitor["metric_points"]}
        )
        self.assertFalse((folder / "release").exists())

    def test_text_export(self):
        """Export only the text attention layers and leave the source intact."""
        base = self.root / "base"
        base.mkdir()
        config = base / "config.json"
        original = {"model_type": "qwen3_5", "text_config": {"num_hidden_layers": 4}}
        config.write_text(json.dumps(original))
        target = export_config(base, self.root)
        text = json.loads((target / "config.json").read_text())["text_config"]
        self.assertEqual(text["architectures"], ["Qwen3_5TextModel"])
        self.assertEqual(text["num_hidden_layers"], 4)
        self.assertEqual(json.loads(config.read_text()), original)

    def test_gates(self):
        """Reject leaks, false approvals, budget overruns and per-case regression."""
        for change in [
            {"redacted": False},
            {"approved": False},
            {"prompt": "A test@example.com"},
        ]:
            with self.assertRaises(ValueError):
                Case.model_validate({**row("A"), **change})
        example = Case.model_validate(row("A"))
        for answer in [
            "准备 A 专用工具，步骤，检查",
            "准备A步骤已验收检查",
            "准备步骤检查",
            "准备A步骤检查99件",
            "准备A步骤检查<think>",
        ]:
            self.assertFalse(example.accepts(answer))
        for check in ["{}", '{"decision":"PASS","candidate_id":"x","reason":"ok"}']:
            self.assertEqual(
                verdict(example, "准备A步骤检查", lambda *_, decision=check: decision),
                "2",
            )
        (self.root / "sealed.jsonl").write_text(json.dumps({**row("A"), "id": "new"}))
        with self.assertRaises(ValueError):
            datasets(self.root)
        self.opts.min_accuracy = 0.5
        self.assertFalse(
            qualification([True, False, False], [False, True, True], self.opts)[
                "promoted"
            ]
        )
        self.assertFalse(
            qualification([True, False], [True, True], self.opts)["promoted"]
        )
        self.assertTrue(
            qualification([True, False] * 10, [True, True] * 10, self.opts)["promoted"]
        )
        self.opts.max_tokens = 5
        with self.assertRaises(ValueError):
            Meter(self.root, self.opts).ask("teacher", self.opts.teacher, "", "test")
        self.assertEqual(LocalChat.counts, {})
