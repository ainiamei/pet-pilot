"""RSIComposer lab. No raw task, completion or judge message enters a receipt."""

import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path
from tempfile import TemporaryDirectory

from harness_zero.sft import build_sft_file
from optimizer import Trials, optimize, score
from rsicomposer.api import (
    DEV,
    TRAIN_UNLABELED,
    DatasetBinding,
    ExecutionStatus,
    MetricSpec,
    OperationResult,
    OperationSpec,
)

from .contracts import COMPONENTS, SPLITS, Case, datasets, digest, verdict
from .runtime import Meter, Settings, save, student

STAGES = ("probe", "compose", "screen", "fit", "qualify")


def export_config(base: Path, root: Path) -> Path:
    """Select llama.cpp's text-only converter for Qwen3.5 attention LoRAs."""
    config = json.loads((base / "config.json").read_text(encoding="utf-8"))
    text = config.get("text_config")
    if config.get("model_type") != "qwen3_5" or not isinstance(text, dict):
        return base
    # These adapters never target the optional prediction head or visual tower.
    # The full multimodal exporter otherwise expects MTP layer metadata even
    # for checkpoints trained without an MTP head. Keep the base immutable.
    text["architectures"] = ["Qwen3_5TextModel"]
    output = root / "text-config"
    output.mkdir(exist_ok=True)
    save(output / "config.json", config)
    return output


def plan(count: int, train: bool) -> list[tuple[str, int]]:
    """Only declared edits may be combined. No generated script can run."""
    return (
        [("probe", i) for i in range(1 << len(COMPONENTS))]
        + [("compose", 0)]
        + [("screen", i) for i in range(count)]
        + ([("fit", 0), ("qualify", 0)] if train else [])
    )


def instruction(mask: int) -> str:
    """Render a teacher from audited components, not from customer input."""
    return "\n".join(c for i, c in enumerate(COMPONENTS) if mask & (1 << i))


class IndustrialLab:
    """Own private data, a fixed evaluation plan and the training artifacts."""

    def __init__(self, context, config: dict):
        self.opts = Settings.model_validate(config)
        folder = Path(self.opts.dataset)
        self.rows = datasets(folder)
        self.files = {key: folder / f"{key}.jsonl" for key in SPLITS}
        if self.opts.train:
            base = Path(self.opts.base_hf)
            for key, file in {
                "base": Path(self.opts.base_gguf),
                "converter": Path(self.opts.converter),
                "server": Path(self.opts.server),
                "config": base / "config.json",
                "tokenizer": base / "tokenizer.json",
            }.items():
                self.files[key] = file
            weights = sorted(base.glob("*.safetensors"))
            if not weights:
                raise ValueError("Local safetensors required")
            self.files.update({p.name: p for p in weights})
        self.hashes = {k: digest(p) for k, p in self.files.items()}
        self.root = Path(context.data_dir) / "industrial"
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.meter = Meter(self.root, self.opts)
        self.schedule = plan(len(self.rows["train"]), self.opts.train)
        self.columns = []
        self.accepted = []
        self.mask = 0
        self.session_hash = ""
        self.position = 0
        self.trained = ""

    def split_roles(self):
        """The final qualification set is private and unavailable to the controller."""
        return {"dev": DEV, "train": TRAIN_UNLABELED}

    def data_bindings(self):
        """Declare input identity to RSIComposer for resume validation."""
        return tuple(
            DatasetBinding(
                name="industrial/" + k,
                split=k,
                role="train_unlabeled" if k == "train" else "dev",
                source=str(self.files[k]),
                schema_version="intovo/v1",
                content_digest=self.hashes[k],
                row_ids=tuple(row.id for row in self.rows[k]),
            )
            for k in ("dev", "train")
        )

    def primary_metric(self):
        """Report acceptance after both independent checks."""
        return MetricSpec("accuracy", "maximize", "industrial-verified/v1")

    def describe(self):
        """Describe bounded calls. The lab also checks their exact sequence."""
        return tuple(
            OperationSpec(
                stage,
                "Industrial " + stage,
                {
                    "type": "object",
                    "properties": {"index": {"type": "integer"}},
                    "required": ["index"],
                    "additionalProperties": False,
                },
                idempotent=True,
            )
            for stage in STAGES
        )

    def state(self):
        """Small checkpoint with no task content."""
        return {
            "files": self.hashes,
            "position": self.position,
            "columns": self.columns.copy(),
            "mask": self.mask,
            "accepted": self.accepted.copy(),
            "trained": self.trained,
            "session_hash": self.session_hash,
        }

    def restore(self, state):
        """Forbid resuming a trial against substituted data or models."""
        if self.hashes != state["files"]:
            raise ValueError("Experiment inputs changed")
        self.position = state["position"]
        self.columns = list(state["columns"])
        self.mask = state["mask"]
        self.accepted = list(state["accepted"])
        self.trained = state["trained"]
        self.session_hash = state["session_hash"]

    def judge(self, case: Case, answer: str) -> str:
        """Review without revealing model or treatment."""
        return verdict(
            case, answer, lambda s, u: self.meter.ask("judge", self.opts.reviewer, s, u)
        )

    def teach(self, case: Case, mask: int) -> str:
        """Call only the configured local teacher."""
        return self.meter.ask(
            "teacher", self.opts.teacher, instruction(mask), case.request
        )

    def probe(self, index: int) -> dict:
        """Collect measured rollout outcomes on development tasks only."""
        column = "".join(self.judge(c, self.teach(c, index)) for c in self.rows["dev"])
        self.columns.append(column)
        return {"mask": index, "accuracy": column.count("3") / len(column)}

    def compose(self, index: int) -> dict:
        """Google Harness² sees only outcomes. Never trade away an existing pass."""
        with TemporaryDirectory(dir=self.root) as tmp:
            choices = optimize(Path(tmp), Trials(tuple(self.columns), ()))
        baseline = self.columns[0]
        eligible = [
            (m, self.columns[m])
            for m in {0, *choices.values()}
            if all(
                a != "3" or b == "3"
                for a, b in zip(baseline, self.columns[m], strict=True)
            )
        ]
        self.mask, result = max(sorted(eligible), key=score)
        save(
            self.root / "teacher.json",
            {"mask": self.mask, "instruction": instruction(self.mask)},
        )
        return {
            "mask": self.mask,
            "choices": choices,
            "accuracy": result.count("3") / len(result),
        }

    def screen(self, index: int) -> dict:
        """Write a positive-only Harness-Zero trajectory with student context."""
        case = self.rows["train"][index]
        answer = self.teach(case, self.mask)
        if self.judge(case, answer) == "3":
            folder = self.root / str(index) / "trial"
            folder.mkdir(parents=True, exist_ok=True)
            save(
                folder / "trajectory.jsonl",
                {
                    "task_id": case.id,
                    "trial": index,
                    "candidate_id": case.id,
                    "context": [{"role": "user", "content": case.request}],
                    "accepted": {"content": answer},
                    "review": {"decision": "PASS"},
                },
            )
            save(folder / "result.json", {"reward": 1})
            self.accepted.append(index)
        if index + 1 == len(self.rows["train"]):
            stats = build_sft_file(
                [self.root / str(n) for n in self.accepted],
                self.root / "sessions.jsonl",
            )
            if stats["examples"] != len(self.accepted) or stats["leaked_trials"]:
                raise ValueError("Training trace audit failed")
            self.session_hash = digest(self.root / "sessions.jsonl")
        return {
            "examples": len(self.accepted),
            "accuracy": len(self.accepted) / (index + 1),
        }

    def fit(self, index: int) -> dict:
        """Run bounded local SFT and export one adapter without downloading a model."""
        if (
            len(self.accepted) < self.opts.min_examples
            or len(self.rows["sealed"]) < self.opts.min_holdout
        ):
            raise ValueError("Insufficient reviewed cases or independent holdout")
        if self.session_hash != digest(self.root / "sessions.jsonl"):
            raise ValueError("Screened examples changed")
        state = self.meter.state
        model = self.root / "adapter.gguf"
        receipt = self.root / "trained.json"
        if receipt.exists():
            record = json.loads(receipt.read_text())
            if digest(model) != record["adapter"]:
                raise ValueError("Adapter changed")
            self.trained = record["adapter"]
            return record
        # Never silently repeat a partially executed training job.
        if (self.root / "train-reservation").exists():
            raise RuntimeError(
                "Interrupted training needs inspection. Start a new budgeted run."
            )
        remaining = self.opts.max_tokens - state["spent"] - state["reserved"]
        env = dict(
            os.environ,
            HF_HUB_OFFLINE="1",
            HF_DATASETS_OFFLINE="1",
            HF_HUB_DISABLE_TELEMETRY="1",
        )
        for args in (
            [
                Path(__file__).with_name("train.py"),
                self.opts.base_hf,
                self.root,
                str(self.opts.steps),
                str(remaining),
            ],
            [
                self.opts.converter,
                "--base",
                export_config(Path(self.opts.base_hf), self.root),
                "--outtype",
                "f16",
                "--outfile",
                model,
                self.root / "peft",
            ],
        ):
            subprocess.run(
                [sys.executable, *args],
                check=True,
                env=env,
                timeout=self.meter.remaining(),
            )
        metrics = json.loads((self.root / "fit.json").read_text())
        if metrics["tokens"] <= 0:
            raise ValueError("Missing SFT token usage")
        self.meter.charge(metrics["tokens"])
        self.trained = digest(model)
        record = {"adapter": self.trained, **metrics}
        save(receipt, record)
        return record

    def qualify(self, index: int) -> dict:
        """Compare the frozen student pair, then stage only qualified artifacts."""
        model = self.root / "adapter.gguf"
        if (
            digest(model) != self.trained
            or digest(self.files["base"]) != self.hashes["base"]
        ):
            raise ValueError("Frozen model identity changed")
        holdout = self.rows["sealed"]
        results = []
        for role, adapter in (("baseline", None), ("adapted", model)):
            with student(self.meter, adapter) as local:
                results.append(
                    [
                        self.judge(c, self.meter.ask(role, local, "", c.request)) == "3"
                        for c in holdout
                    ]
                )
        baseline, candidate = results
        report = qualification(baseline, candidate, self.opts)
        self.meter.remaining()
        if report["promoted"]:
            if self.hashes["sealed"] != digest(self.files["sealed"]):
                raise ValueError("Qualification data changed")
            if self.trained != digest(model):
                raise ValueError("Adapter changed during evaluation")
            target = self.root / "release"
            target.mkdir(exist_ok=True)
            shutil.copyfile(model, target / "adapter.gguf")
            save(
                target / "manifest.json",
                {
                    "schema": 1,
                    "version": self.opts.version,
                    "baseSha256": self.hashes["base"],
                    "adapterSha256": self.trained,
                    "metrics": report,
                },
            )
        return report

    def execute(self, call):
        """Issue redacted, costed receipts for RSIMonitor."""
        name, index = self.schedule[self.position]
        if (
            call.name != name
            or call.arguments != {"index": index}
            or type(call.arguments["index"]) is not int
        ):
            raise ValueError("Unexpected experiment operation")
        self.meter.remaining()
        start = time.monotonic()
        old = self.meter.state["spent"]
        try:
            data = getattr(self, name)(index)
        except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as exc:
            return OperationResult(
                "Stopped at " + name,
                (),
                False,
                status=ExecutionStatus.FAILED,
                error=type(exc).__name__,
                data={"stage": name, "total_tokens": self.meter.state["spent"]},
            )
        self.position += 1
        costs = {
            "tokens_used": self.meter.state["spent"] - old,
            "total_tokens": self.meter.state["spent"],
            "seconds": time.monotonic() - start,
            "reserved": self.meter.state["reserved"],
        }
        return OperationResult(
            name,
            (),
            False,
            data={
                **data,
                **costs,
                "execution_metrics": costs,
                "quality_metrics": {
                    "accuracy": data.get(
                        "accuracy", len(self.accepted) / len(self.rows["train"])
                    )
                },
            },
        )


def qualification(before: list[bool], after: list[bool], opts: Settings) -> dict:
    """A single lost task blocks promotion even if aggregate accuracy rises."""
    regressions = sum(a and not b for a, b in zip(before, after, strict=True))
    count = len(before)
    accuracy = sum(after) / count if count else 0
    return {
        "cases": count,
        "baseline": sum(before),
        "candidate": sum(after),
        "regressions": regressions,
        "accuracy": accuracy,
        "promoted": count >= max(20, opts.min_holdout)
        and not regressions
        and sum(after) > sum(before)
        and accuracy >= max(0.9, opts.min_accuracy),
    }
