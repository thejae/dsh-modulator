"""Run one reviewer as a Hermes subagent and limit what it can open."""

from contextvars import ContextVar, copy_context
import logging
import os
from pathlib import Path
import sys
import threading
import time
from types import ModuleType

# The SDK has no service for subagents. This module is in the public API of Hermes, but not in `hermes_sdk`.
try:
    from agent.subagent_lifecycle import SubagentLifecycleService, get_active_subagent_parent
    AVAILABLE = True
except ImportError:  # A plugin that runs in its own process has no agent.
    AVAILABLE = False


_LOG = logging.getLogger(__name__)
# Hermes reloads the plugin module while children may still be stopping. Keep
# their access restrictions in memory for the lifetime of the gateway.
_runtime = sys.modules.setdefault("_modulator_hermes_runtime", ModuleType("_modulator_hermes_runtime"))
_guards = vars(_runtime).setdefault("reviewers", {})  # Session ID of a reviewer -> its guard.
_launching = vars(_runtime).setdefault("launching", ContextVar("modulator_review", default=None))


class _Guard:
    """A reviewer shares the session's tools, but may only read the copy of the project."""

    def __init__(self, folder, stopping):
        self.folder = folder
        self.stopping = stopping

    def refusal(self, tool_name, args):
        """Why the reviewer cannot make this call, or None."""
        if self.stopping.is_set():
            return "This review has been cancelled."
        path = (args or {}).get("path")
        if tool_name in ("read_file", "search_files") and isinstance(path, str) and os.path.isabs(path):
            if Path(path).resolve().is_relative_to(Path(self.folder).resolve()):
                return None
        return f"A review can only use read_file and search_files, with an absolute path inside {self.folder}."


def _forget(guard):
    # A compaction can give the same child several session IDs.
    for session, active in _guards.copy().items():
        if active is guard:
            _guards.pop(session, None)


class Reviewers:
    def __init__(self, on_cleanup):
        self.stopping = threading.Event()
        self.cancellations = {}
        self.on_cleanup = on_cleanup

    def guard(self, session_id):
        return _guards.get(session_id)

    def started(self, session_id):
        if _launching.get() and session_id:
            _guards[session_id] = _launching.get()

    def ended(self, session_id):
        guard = _guards.get(session_id)
        if guard:
            _forget(guard)
        return bool(guard)

    def moved(self, old, new):
        guard = _guards.get(old or new)
        if guard and new:
            _guards[new] = guard
        return bool(guard)

    def stop(self):
        self.stopping.set()
        for cancel in self.cancellations.copy().values():
            try:
                cancel()
            except Exception:
                _LOG.warning("Hermes could not cancel a running review.")

    def run(self, task, interrupted):
        """Run one reviewer with the model and credentials of this session. Returns the fields of its result."""
        try:
            return self._run(task, interrupted)
        except Exception as error:  # Any failure must release the agent. Details can be private.
            return {"error": f"Hermes could not run the reviewer ({type(error).__name__})"}

    def _run(self, task, interrupted):
        if self.on_cleanup:
            # Hermes cleans up in reverse order. This stops children before Hermes removes the hook that limits them.
            self.on_cleanup(self.stop)
            self.on_cleanup = None
        service = SubagentLifecycleService(get_active_subagent_parent)
        # No correlation_id: Hermes refuses one it saw before, and a resumed session counts its reviews from 1 again.
        request = {"goal": task["goal"], "allowed_toolsets": ["file"]}
        if self.stopping.is_set():
            return {"cancelled": True}
        guard = _Guard(task["folder"], self.stopping)
        token = _launching.set(guard)
        try:
            handle = service.launch(request)
        finally:
            _launching.reset(token)
        if guard not in _guards.copy().values():
            service.cancel(handle, reason="Modulator cannot limit this reviewer")
            return {"error": "Hermes did not report the reviewer's session, so its file access could not be limited"}
        # The lifecycle service only accepts cancellation in the launching parent's context.
        parent = copy_context()

        def cancel():
            parent.run(service.cancel, handle, reason="Modulator is unloading")

        self.cancellations[guard] = cancel
        try:
            if self.stopping.is_set():
                cancel()
                return {"cancelled": True}
            deadline = time.monotonic() + task["seconds"]
            while not (state := service.wait(handle, timeout_seconds=1)).completed:
                if interrupted():
                    service.cancel(handle, reason="The review was interrupted")
                    return {"cancelled": True}
                if time.monotonic() > deadline:
                    service.cancel(handle, reason="The review took too long")
                    return {"error": f"The review took longer than {task['seconds']} seconds"}
        finally:
            self.cancellations.pop(guard, None)
        if getattr(state, "diagnostic", None) == "UNKNOWN_HANDLE":
            return {"error": "Hermes lost the reviewer's handle"}
        # A cancellation request alone does not mean the child has stopped.
        _forget(guard)
        if self.stopping.is_set():
            return {"cancelled": True}
        result = service.result(handle)
        if result.error_classification or not result.summary:
            return {"error": f"The reviewer stopped without an answer ({result.error_classification or 'empty'})"}
        return {"answer": result.summary}
