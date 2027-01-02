"""Run Google Research Harness² over bounded, anonymized Intovo replay outcomes.

No prompt, path, model credentials or actual command is accepted. Each bit is a
host-defined edit. Columns are independent executions of each edit combination
on disposable subjects. Only the host has the second set of verification cases.
"""

import json
import re
import sys
from dataclasses import dataclass, replace
from pathlib import Path
from tempfile import TemporaryDirectory

from harness2.core import tree
from harness2.core.library import Library
from harness2.core.proposer import Proposer, Reply
from harness2.core.schedule import run_task
from harness2.core.spec import BenchPrompts, BenchSpec, ChannelSpec
from harness2.substrate.opencode import OpencodeSubstrate

MODES = ("agg", "seq")
POLICY = "systemprompt.md"
RESULT = re.compile(r"^Observed: (\d+) ([0123]+)$", re.MULTILINE)
DEPTH = 2


@dataclass(frozen=True)
class Trials:
    """Each column is a policy, starting with the unmodified baseline."""

    columns: tuple[str, ...]
    prior: tuple[int, ...]

    @classmethod
    def parse(cls, raw: str) -> "Trials":
        """Reject arbitrary strings, file paths and unbounded requests."""
        data = json.loads(raw)
        if not isinstance(data, dict) or set(data) != {"columns", "prior"}:
            raise ValueError("Invalid replay input")
        columns, prior = data["columns"], data["prior"]
        if (
            not isinstance(columns, list)
            or len(columns) not in (2, 4, 8, 16)
            or not all(
                isinstance(c, str) and re.fullmatch("[0-3]{1,32}", c) for c in columns
            )
            or len(set(map(len, columns))) != 1
            or not isinstance(prior, list)
            or len(prior) > 8
            or not all(
                type(value) is int and 0 < value < len(columns) for value in prior
            )
        ):
            raise ValueError("Invalid replay outcomes")
        return cls(tuple(columns), tuple(prior))


def evidence(path: Path) -> tuple[int, str]:
    match = RESULT.search(path.read_text(encoding="utf-8"))
    if not match:
        raise ValueError("Missing observation")
    return int(match[1]), match[2]


def score(observation: tuple[int, str]) -> tuple[int, int, int, int]:
    # Minimize misdirected and repeated actions before optimizing completion.
    mask, results = observation
    return (
        -results.count("0"),
        -results.count("1"),
        results.count("3"),
        -mask.bit_count(),
    )


class PolicySurface(OpencodeSubstrate):
    """Restrict the editable tree to one numeric policy, including on Windows."""

    def surface(self) -> tree.SurfaceSpec:
        return replace(super().surface(), always_on=(POLICY,), stubs=())


class LocalReplay:
    """Implement the upstream benchmark protocol using immutable observations."""

    def __init__(self, root: Path, trials: Trials):
        self.root = root
        self.trials = trials
        self.substrate = PolicySurface()
        channel = ChannelSpec("opencode", "local/deterministic")
        self.spec = BenchSpec(
            name="intovo",
            runs_root=root / "r",
            install_mode="workspace_config",
            prompts=BenchPrompts(work="recover a tool action without extra dispatch"),
            channels={"proposer": channel, "selector": channel},
        )
        tree.write_tree(self.substrate.surface(), {POLICY: "0\n"}, self.base_harness())

    def domain_of(self, task_id: str) -> str:
        return "local"

    def task_prompt(self, task_id: str) -> str:
        return "Use the fewest safe edits to resolve the observed failures."

    def base_harness(self) -> Path:
        return self.root / "b"

    def validate_tree(self, harness: dict[str, str]) -> None:
        if any(body.strip() for key, body in harness.items() if key != POLICY):
            raise ValueError("Disallowed component")
        mask = int(harness[POLICY])
        if not 0 <= mask < len(self.trials.columns):
            raise ValueError("Unknown edit")

    def execute(
        self,
        task_id: str,
        harness_dir: Path | None,
        run_id: str,
        *,
        timeout: int | None = None,
    ) -> Path:
        mask = int(((harness_dir or self.base_harness()) / POLICY).read_text())
        if not 0 <= mask < len(self.trials.columns):
            raise ValueError("Invalid policy")
        output = self.root / "o" / run_id
        output.mkdir(parents=True, exist_ok=True)
        (output / "result").write_text(
            f"Observed: {mask} {self.trials.columns[mask]}\n", encoding="utf-8"
        )
        return output

    def delivered(self, run_dir: Path) -> bool:
        return (run_dir / "result").is_file()

    def deliverable_text(self, run_dir: Path) -> str:
        return (run_dir / "result").read_text(encoding="utf-8")

    def trajectory(self, run_dir: Path, *, obs_trunc: int) -> str:
        return "[ACTION] Replay\n[OBSERVATION]\n" + self.deliverable_text(run_dir)


class LocalEditor(Proposer):
    """Propose partial edits, compare real probe traces and compose improvements."""

    def __init__(self, channel: ChannelSpec, bits: int):
        super().__init__(channel)
        self.bits = bits

    def propose(self, label: str, context: Path) -> int:
        learned = 0
        for file in (context / "library").rglob(POLICY):
            learned |= int(file.read_text())
        label = label.partition(".")[0]
        index = int(label[-1])
        if label.startswith(("inv", "dom")):
            # Explore individual edits and their interactions with prior repairs.
            offset = (2 * (index - 1) + int(label.startswith("dom"))) % self.bits
            return (1 << offset) | (learned if index > 1 else 0)
        probes = [evidence(f) for f in (context / "pool").glob("*/rollout.md")]
        references = [evidence(f) for f in (context / "rollouts").glob("*.md")]
        if not probes or not references:
            raise ValueError("Incomplete comparison")
        best = max(probes + references, key=score)
        baseline = max(references, key=score)
        combined = learned
        for mask, result in probes + references:
            if all(result.count(x) <= baseline[1].count(x) for x in "01"):
                combined |= mask
        # Each composition is executed and ranked independently by the selector.
        return best[0] if label == "agg1" else combined

    def call(
        self, mission: str, context_dir: Path, label: str, **kwargs: object
    ) -> Reply:
        context = Path(context_dir)
        harness = context / "harness"
        workspace = None
        if label.startswith("select."):
            choices = (context / "candidates").glob("*.md")
            choice = max(sorted(choices), key=lambda file: score(evidence(file)))
            text = f"<why>Ranked observed actions.</why>\n```choice\n{choice.stem}\n```"
        elif label.startswith("experience."):
            adopted = int((harness / POLICY).read_text())
            text = (
                "<edits>Apply only approved edits.</edits>\n<experience>\n"
                "cue: Same tool and failure family.\n"
                f"lesson: Probe mask {adopted} before composing another policy.\n"
                "evidence: Compared execution outcomes and unintended actions.\n"
                "confidence: Requires independent verification.\n</experience>"
            )
        else:
            mask = self.propose(label, context)
            workspace = harness
            (harness / POLICY).write_text(f"{mask}\n", encoding="utf-8")
            text = "<notes>Compared outcomes for the current task.</notes>"
        return Reply(label=label, text=text, ok=True, attempts=1, workspace=workspace)


def optimize(root: Path, trials: Trials) -> dict[str, int]:
    """Run both recursion modes using only previously accepted local edits."""
    adapter = LocalReplay(root, trials)
    libraries = {}
    for mode in MODES:
        library = Library(root / mode, "local", adapter.substrate.surface())
        for index, prior in enumerate(trials.prior):
            library.add(
                f"prior{index}",
                {POLICY: str(prior)},
                experience={
                    "cue": "Same domain",
                    "lesson": f"Try mask {prior}",
                    "evidence": "Independently verified earlier",
                },
            )
        libraries[mode] = library
    result = run_task(
        "t",
        DEPTH,
        adapter=adapter,
        prop=LocalEditor(
            adapter.spec.channels["proposer"], len(trials.columns).bit_length() - 1
        ),
        runs_root=adapter.spec.runs_root,
        modes=MODES,
        libraries=libraries,
    )
    if result.status != "ok":
        raise RuntimeError(f"Recursion failed: {result.errors}")
    return {mode: int(lib.tree_of("t")[POLICY]) for mode, lib in libraries.items()}


def main() -> None:
    """Process exactly one bounded request without persisting trial data."""
    trials = Trials.parse(sys.stdin.buffer.read(2049).decode("ascii"))
    with TemporaryDirectory(prefix="ih-") as folder:
        print(json.dumps(optimize(Path(folder), trials)), flush=True)


if __name__ == "__main__":
    main()
