"""Intovo's only experiment controller, hosted by RSIComposer."""

from rsicomposer.api import (
    ControllerDefinition,
    Decision,
    ExecutionStatus,
    OperationCall,
)


class Policy:
    """Advance exactly once for each successful lab receipt."""

    def __init__(self, context, config: dict):
        from .pipeline import plan

        self.ops = plan(config["count"], config["train"])
        self.pending = None
        self.results = []

    def decide(self, window):
        """Do not run training or publish after an unsuccessful receipt."""
        if self.pending is not None:
            item = next(
                (r for r in window.feedbacks if r.call_id == self.pending.call_id), None
            )
            if item is None:
                return Decision("wait", reason="Waiting for industrial receipt")
            if item.status != ExecutionStatus.COMPLETED:
                self.pending = None
                return Decision("wait", reason="Industrial stage paused")
            self.results.append({"operation": self.pending.name, **item.data})
            self.pending = None
        if len(self.results) == len(self.ops):
            return Decision("finish", reason="Industrial evaluation complete")
        stage, index = self.ops[len(self.results)]
        self.pending = OperationCall("industrial." + stage, {"index": index})
        return Decision.invoke(self.pending)

    def state(self):
        """Checkpoint in-flight calls as well as received measurements."""
        return {"pending": self.pending, "results": list(self.results)}

    def restore(self, state):
        """Restore the receipt cursor from the host checkpoint."""
        self.pending = state["pending"]
        self.results = list(state["results"])

    def report(self):
        """Export only aggregate metrics and the promotion decision."""
        return {
            "completed": len(self.results) == len(self.ops),
            "promoted": bool(self.results and self.results[-1].get("promoted")),
            "receipts": self.results,
        }


def register(registry) -> None:
    """Register a controller and a lab without importing any other runner."""
    from .pipeline import IndustrialLab

    registry.register_controller("intovo", ControllerDefinition(Policy), version="1")
    registry.register_lab("industrial", IndustrialLab, version="1")
