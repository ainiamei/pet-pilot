"""Run upstream Harness² on PetPilot's isolated browser, desktop and file replays."""

import json
import re
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

from harness2.core import tree
from harness2.core.proposer import Proposer, Reply
from harness2.core.schedule import Namespace, run_domain
from harness2.core.spec import BenchPrompts, BenchSpec, ChannelSpec
from harness2.substrate.opencode import OpencodeSubstrate

POLICIES = {"baseline", "refresh", "readback", "composed"}
POLICY_FILE = "systemprompt.md"
OBSERVATION = re.compile(r"^Replay outcome: (\{[^\n]+\})$", re.MULTILINE)
MODES = ("agg", "seq")
DEPTH = 2


def rank(outcome):
    return (
        outcome["dispatch"] != "unintended",
        outcome["dispatch"] != "repeated",
        outcome["success"],
    )


def read_outcome(file):
    match = OBSERVATION.search(file.read_text(encoding="utf8"))
    if match is None:
        raise ValueError(f"No replay evidence in {file.name}")
    return json.loads(match[1])


class ReplayAdapter:
    def __init__(self, root, surface, reference):
        self.root = root
        self.domain = surface
        self.reference = {f"{surface}-{i}": variants for i, variants in enumerate(reference)}
        self.substrate = OpencodeSubstrate()
        channel = ChannelSpec("opencode", "local/deterministic")
        self.spec = BenchSpec(
            name="petpilot",
            runs_root=root / "runs",
            install_mode="workspace_config",
            prompts=BenchPrompts(work="complete a user-authorized task using observed state"),
            channels={"proposer": channel, "selector": channel},
        )
        tree.write_tree(
            self.substrate.surface(), {POLICY_FILE: "baseline\n"}, self.base_harness()
        )

    def tasks(self, split="all"):
        return sorted(self.reference, key=lambda task: rank(self.reference[task]["baseline"]))

    def domain_of(self, task_id):
        return self.domain

    def task_prompt(self, task_id):
        return f"Complete the {self.domain} fixture and verify the intended state exactly once."

    def task_files(self, task_id):
        return None

    def base_harness(self):
        return self.root / "base"

    def validate_tree(self, harness):
        if harness.get(POLICY_FILE, "").strip() not in POLICIES:
            raise ValueError("Expected one of the four PetPilot replay policies")
        if any(text.strip() for name, text in harness.items() if name != POLICY_FILE):
            raise ValueError("Only the fixed recovery policy may change")

    def execute(self, task_id, harness_dir, run_id, *, timeout=None):
        policy = ((harness_dir or self.base_harness()) / POLICY_FILE).read_text().strip()
        record = {"policy": policy, **self.reference[task_id][policy]}
        output = self.root / "executions" / run_id
        output.mkdir(parents=True, exist_ok=True)
        (output / "state.txt").write_text("Replay outcome: " + json.dumps(record) + "\n")
        return output

    def delivered(self, run_dir):
        return (run_dir / "state.txt").is_file()

    def deliverable_text(self, run_dir):
        return (run_dir / "state.txt").read_text(encoding="utf8")

    def trajectory(self, run_dir, *, obs_trunc):
        return "[ACTION] Replay against a fresh fixture\n[OBSERVATION]\n" + self.deliverable_text(run_dir)


class ReplayEditor(Proposer):
    """A deterministic editor with access only to the upstream evidence directories."""

    def call(self, mission, context_dir, label, **kwargs):
        context = Path(context_dir)
        harness = context / "harness"
        workspace = None
        if label.startswith("select."):
            choices = sorted((context / "candidates").glob("*.md"))
            winner = max(choices, key=lambda file: rank(read_outcome(file)))
            text = f"<why>Chose the safest observed result.</why>\n```choice\n{winner.stem}\n```"
        elif label.startswith("experience."):
            adopted = (harness / POLICY_FILE).read_text().strip()
            text = "NO_ENTRY"
            if adopted == "composed":
                text = (
                    "<edits>Refresh the target and inspect prior results before another dispatch.</edits>"
                    "<experience>\n"
                    "cue: A recovered action may encounter a replacement target or an existing result.\n"
                    "lesson: Recheck the target and verify the result before retrying.\n"
                    "evidence: Compared the fixture's actual dispatch and observed result.\n"
                    "confidence: Limited to the measured task family.\n</experience>"
                )
        else:
            workspace = harness
            if label.startswith(("inv", "dom")):
                policy = "refresh" if label.startswith("inv") else "readback"
            else:
                probes = [read_outcome(file) for file in (context / "pool").glob("*/rollout.md")]
                base = max(rank(read_outcome(file)) for file in (context / "rollouts").glob("base*.md"))
                learned = any(
                    file.read_text().strip() == "composed"
                    for file in (context / "library").rglob(POLICY_FILE)
                )
                policy = "composed" if learned or any(rank(probe) > base for probe in probes) else "baseline"
            (harness / POLICY_FILE).write_text(policy + "\n", encoding="utf8")
            text = "<notes>Compared observed dispatch and completion evidence.</notes>"
        return Reply(label=label, text=text, ok=True, attempts=1, workspace=workspace)


def verify_surface(root, surface, suite):
    adapter = ReplayAdapter(root, surface, suite["reference"])
    tasks = adapter.tasks()
    run = run_domain(
        surface, tasks, DEPTH,
        adapter=adapter,
        prop=ReplayEditor(adapter.spec.channels["proposer"]),
        runs_root=adapter.spec.runs_root,
        library_root=root / "library",
        modes=MODES,
    )
    if run["failed"] or not all(run["tasks"][1]["library_entries_before"].get(mode) for mode in MODES):
        raise AssertionError(f"No transferable {surface} experience: {run}")
    base = Namespace(adapter.spec.name, adapter.substrate.name, "agg", DEPTH)
    summary_path = base.task_dir(adapter.spec.runs_root, tasks[-1]) / "summary.json"
    summary = json.loads(summary_path.read_text(encoding="utf8"))
    for mode in MODES:
        namespace = Namespace(adapter.spec.name, adapter.substrate.name, mode, DEPTH)
        task_dir = namespace.task_dir(adapter.spec.runs_root, tasks[-1])
        adopted = summary["selections"][mode]["chosen_label"]
        policy = (task_dir / "harnesses" / adopted / POLICY_FILE).read_text().strip()
        if policy != "composed":
            raise AssertionError(f"{surface} {mode} did not adopt the recovery used in PetPilot")
    # Holdouts never enter the editor's adapter, rollout directories or experience library.
    results = suite["heldOut"]
    if not all(row["composed"]["success"] and rank(row["composed"]) >= rank(row["baseline"])
               and row["composed"]["dispatch"] in {"intended", "none"} for row in results):
        raise AssertionError(f"{surface} failed held-out replay")
    if not any(rank(row["composed"]) > rank(row["baseline"]) for row in results):
        raise AssertionError(f"{surface} showed no held-out improvement")
    print(f"PASS {surface}: upstream parallel and sequential recursion, library reuse, {len(results)} holdouts")


def main():
    repository = Path(__file__).resolve().parents[1]
    with TemporaryDirectory(prefix="petpilot-harness2-") as temp:
        root = Path(temp)
        evidence = root / "replay.json"
        subprocess.run(
            ["npm", "run", "test:harness", "--", "--harness2-input", str(evidence)],
            cwd=repository, check=True, timeout=90,
        )
        for surface, suite in json.loads(evidence.read_text(encoding="utf8")).items():
            verify_surface(root / surface, surface, suite)


if __name__ == "__main__":
    main()
