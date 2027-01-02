"""Launch or resume a single private RSIComposer experiment on an R&D host."""

import argparse
import datetime
import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path

from industrial.contracts import datasets
from industrial.runtime import Settings, save

ROOT = Path(__file__).resolve().parent


def launch(
    config: Path, runs: Path, trigger: str, threshold: int, resume: bool
) -> None:
    """Run once per month, model version or fresh approved failure cohort."""
    opts = Settings.model_validate_json(config.read_bytes())
    cases = datasets(Path(opts.dataset))
    key = opts.version
    if trigger == "month":
        key = datetime.datetime.now().astimezone().strftime("%Y-%m")
    elif trigger == "failures":
        failures = sorted(
            hashlib.sha256(c.prompt.encode()).hexdigest()
            for c in cases["train"]
            if c.failure
        )
        completed = set()
        for log in runs.glob(".config/failures-*/consumed.json"):
            completed.update(json.loads(log.read_text()))
        if not resume and len(set(failures) - completed) < threshold:
            print("Insufficient approved failure cases")
            return
        key = hashlib.sha256(
            json.dumps(failures, ensure_ascii=False).encode()
        ).hexdigest()[:24]
    run = runs.resolve() / (trigger + "-" + key)
    workspace = runs.resolve() / ".config" / run.name
    count = len(cases["train"])
    document = {
        "objective": "Verified industrial response distillation",
        "max_decision_steps": count + 12,
        "framework": {
            "controller": {
                "name": "intovo",
                "config": {"count": count, "train": opts.train},
            },
            "labs": {"industrial": {"name": "industrial", "config": opts.model_dump()}},
        },
    }
    job = workspace / "experiment.json"
    if resume:
        if json.loads(job.read_text()) != document:
            raise ValueError("Changed configuration. Use a new version")
        args = ["resume"]
    else:
        try:
            workspace.mkdir(mode=0o700, parents=True)
        except FileExistsError:
            print("Already scheduled", workspace)
            return
        save(job, document)
        args = ["run", "--durable", "--config", str(job)]
    env = dict(
        os.environ,
        PYTHONPATH=str(ROOT.parent / "drivers-native" / "harness"),
        HF_HUB_OFFLINE="1",
        HF_DATASETS_OFFLINE="1",
        HF_HUB_DISABLE_TELEMETRY="1",
    )
    subprocess.run(
        [
            sys.executable,
            "-m",
            "rsicomposer",
            *args,
            "--plugin",
            str(ROOT / "industrial"),
            "--data-dir",
            str(run),
        ],
        env=env,
        check=True,
    )
    result = json.loads((run / "result.json").read_text())
    report = result.get("controller_report", {})
    if not report.get("completed"):
        raise RuntimeError("Run incomplete. Inspect private receipts before resuming")
    if trigger == "failures":
        save(workspace / "consumed.json", failures)
    print("Qualified release" if report["promoted"] else "No release", run)


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("config", type=Path)
    parser.add_argument("--runs", type=Path, default=ROOT / "runs")
    parser.add_argument(
        "--trigger", choices=["version", "month", "failures"], default="version"
    )
    parser.add_argument("--threshold", type=int, default=100)
    parser.add_argument("--resume", action="store_true")
    args = parser.parse_args()
    if args.threshold <= 0:
        parser.error("threshold must be positive")
    launch(args.config, args.runs, args.trigger, args.threshold, args.resume)
