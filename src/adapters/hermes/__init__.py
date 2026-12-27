"""Hermes hook transport. The adjacent Node bridge owns all Modulator state and policy."""

import atexit
from contextvars import ContextVar, copy_context
import json
import logging
import os
from pathlib import Path
import subprocess
import sys
import threading
import time
from types import ModuleType


_LOG = logging.getLogger(__name__)
_BRIDGE = Path(__file__).resolve().with_name("bridge.mjs")
_CHILD_ENV = {
    "MODULATOR_MODEL_PROFILES", "MODULATOR_PROFILE_CONTEXT",
    "PATH", "HOME", "USERPROFILE", "SYSTEMROOT", "TEMP", "TMP", "TMPDIR",
    "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "LOCALAPPDATA", "APPDATA",
}
_SETTINGS = ("MODE", "ROLE", "STACK", "OPINIONS", "DISABLE_RULES", "STATE_DIR")
_FINISH_CALLBACKS = 8
# Hermes reloads the plugin module while children may still be stopping. Keep
# their access restrictions in memory for the lifetime of the gateway.
_runtime = sys.modules.setdefault("_modulator_hermes_runtime", ModuleType("_modulator_hermes_runtime"))
_reviewers = vars(_runtime).setdefault("reviewers", {})
_launching = vars(_runtime).setdefault("launching", ContextVar("modulator_review", default=None))
_UNOPENED = ("end", "compact", "review_task", "review_result")  # These never open a session.
_REVIEW_SCHEMA = {
    "name": "modulator_review",
    "description": "Run the independent review that Modulator asked for, and wait for its result. "
                   "It takes minutes. Call it only when Modulator asks, and without other tool calls.",
    "parameters": {
        "type": "object",
        "properties": {
            "rejected_findings": {
                "type": "array",
                "description": "After a review: the findings that are wrong, each with a requirement or evidence.",
                "items": {
                    "type": "object",
                    "properties": {
                        "finding": {"type": "integer", "description": "Number of the finding"},
                        "requirement": {"type": "string", "description": "Exact words of the user that the finding contradicts"},
                        "evidence": {"type": "string", "description": "<path>:<line>: <exact source text, 8+ characters>"},
                    },
                    "required": ["finding"],
                },
            },
        },
    },
}


def _child_env(ctx):
    """A running gateway keeps the environment it started with, so the profile's own settings work too."""
    env = {key: os.environ[key] for key in _CHILD_ENV if key in os.environ}
    for key in _SETTINGS:
        names = ("HERMES_MODULATOR_" + key, "MODULATOR_" + key)
        env.update({name: os.environ[name] for name in names if name in os.environ})
        if hasattr(ctx, "get_config") and not any(name in env for name in names):
            value = ctx.get_config(key.lower())
            if value is False:  # YAML reads a bare `off` as false.
                value = "off"
            if isinstance(value, list):
                value = ",".join(map(str, value))
            if value not in (None, ""):
                env[names[0]] = str(value)
    return env


def _outside_copy(folder, tool_name, args):
    """Why a reviewer cannot make this call. It shares the session's tools, but may only read the copy."""
    path = (args or {}).get("path")
    if tool_name in ("read_file", "search_files") and isinstance(path, str) and os.path.isabs(path):
        if Path(path).resolve().is_relative_to(Path(folder).resolve()):
            return None
    return f"A review can only use read_file and search_files, with an absolute path inside {folder}."


def _forget_reviewer(guard):
    # A compaction can give the same child several session IDs.
    for session, active in _reviewers.copy().items():
        if active is guard:
            _reviewers.pop(session, None)


class _Bridge:
    """One Node process. It serializes request/reply pairs across Hermes' concurrent tool callbacks."""

    def __init__(self, env):
        self.env = env
        self.lock = threading.Lock()
        self.process = None

    def _stop(self):
        proc, self.process = self.process, None
        if proc is not None:
            with proc:
                proc.kill()

    def close(self):
        with self.lock:
            if self.process is not None:
                # The end of its input lets the process delete the copies of open reviews.
                try:
                    self.process.stdin.close()
                    self.process.wait(2)
                except (OSError, subprocess.TimeoutExpired):
                    pass
            self._stop()

    def request(self, payload):
        # Encode first: a value that JSON cannot hold must not end the other sessions' process.
        line = json.dumps(payload, allow_nan=False).encode() + b"\n"
        with self.lock:
            if self.process is None:
                if payload["event"] in _UNOPENED:
                    return {}
                self.process = subprocess.Popen(
                    ["node", str(_BRIDGE)],
                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                    env=self.env,
                )
            proc = self.process
            # Bound writes as well as reads. Hermes abandons timed-out hook workers.
            # A finish can copy the project for a review, and Hermes waits up to 30 seconds for it.
            timeout = threading.Timer(25 if payload["event"] == "finish" else 10, proc.kill)
            timeout.daemon = True
            timeout.start()
            try:
                proc.stdin.write(line)
                proc.stdin.flush()
                reply = json.loads(proc.stdout.readline())
                if not isinstance(reply, dict):
                    raise ValueError("Invalid Modulator reply")
                return reply
            except (OSError, ValueError, TypeError):
                self._stop()
                raise
            finally:
                timeout.cancel()


class _Bridges:
    """One process for each project, so that slow work in one does not hold up sessions in another."""

    def __init__(self, env):
        self.env = env
        self.lock = threading.Lock()
        self.bridges = {}  # Project folder -> its bridge.
        self.folders = {}  # Session ID -> project folder.

    def close(self):
        with self.lock:
            bridges = list(self.bridges.values())
            self.bridges.clear()
            self.folders.clear()
        for bridge in bridges:
            bridge.close()
        atexit.unregister(self.close)

    def request(self, payload):
        event, session, folder = payload["event"], payload["session_id"], payload.get("cwd")
        with self.lock:
            known = self.folders.get(payload.get("old_session_id") or session)
        if folder and known and folder != known:
            self.request({"event": "end", "session_id": session})
        folder = folder or known
        if not folder:
            return {}
        unused = None
        with self.lock:
            bridge = self.bridges.setdefault(folder, _Bridge(self.env))
            if event in ("end", "compact"):
                self.folders.pop(payload.get("old_session_id") or session, None)
            if event != "end":
                self.folders[session] = folder
            elif folder not in self.folders.values():
                unused = self.bridges.pop(folder)
        try:
            return bridge.request(payload)
        finally:
            if unused:
                unused.close()


def _interrupted():
    try:
        from tools.context import is_interrupted
    except ImportError:
        return False
    return is_interrupted()


def _workspace(ctx):
    # A gateway can run several sessions, none based in its process cwd.
    try:
        from terminal_backends.terminal_scope import terminal_env
    except ImportError:
        terminal_env = os.environ.get
    if terminal_env("TERMINAL_ENV", "local") != "local":
        return None
    raw = ctx.session_cwd() if hasattr(ctx, "session_cwd") else terminal_env("TERMINAL_CWD")
    if raw:
        path = Path(raw).expanduser()
        if path.is_absolute() and path.is_dir():
            return str(path)
    return None


def register(ctx):
    env = _child_env(ctx)

    def setting(key, default):
        return env.get("HERMES_MODULATOR_" + key, env.get("MODULATOR_" + key, default)).strip().lower()

    mode = setting("MODE", "active")
    if mode == "off":
        return
    can_review = hasattr(ctx, "register_tool") and hasattr(ctx, "subagent_lifecycle")
    finished = {}  # Session ID -> the finish attempt of this turn that was already answered.
    unloading = threading.Event()
    cancellations = {}
    bridges = _Bridges(env)
    atexit.register(bridges.close)

    def send(event, session_id, **fields):
        if not session_id:
            return {}
        if unloading.is_set() or session_id in _reviewers:
            return {}
        if event not in _UNOPENED:
            try:
                cwd = _workspace(ctx)
            except (OSError, ValueError, RuntimeError):
                return {}
            if not cwd:
                return {}
            fields.update(cwd=cwd, can_review=can_review)
        try:
            reply = bridges.request({"event": event, "session_id": session_id, **fields})
        except (OSError, ValueError, TypeError):
            # Do not log prompts, tool arguments, results or exception details.
            message = ("Modulator bridge unavailable. Check that Node.js 22.19 or later is on PATH, "
                       "or start Hermes with HERMES_MODULATOR_MODE=off to work without Modulator.")
            _LOG.warning(message)
            return {"block": mode != "silent", "message": message} if event == "tool_call" else {}
        if reply.get("warning"):
            _LOG.warning("%s", reply["warning"])
        return reply

    def start(session_id=None, model="", user_message="", **_):
        finished.pop(session_id, None)
        reply = send("start", session_id, model=model, prompt=user_message if isinstance(user_message, str) else "")
        if reply.get("message"):
            return {"context": reply["message"]}

    def tool_call(session_id=None, tool_name="", args=None, tool_call_id="", **_):
        guard = _reviewers.get(session_id)
        if guard:
            folder, stopping = guard
            if stopping.is_set():
                return {"action": "block", "message": "This review has been cancelled."}
            refusal = _outside_copy(folder, tool_name, args)
            return {"action": "block", "message": refusal} if refusal else None
        reply = send("tool_call", session_id, tool_name=tool_name, args=args or {}, tool_call_id=tool_call_id)
        if reply.get("block"):
            return {"action": "block", "message": reply.get("message") or "Blocked by Modulator."}

    def tool_result(session_id=None, tool_name="", args=None, tool_call_id="", result="", status="ok", **_):
        if not isinstance(result, str):
            return None
        reply = send("tool_result", session_id, tool_name=tool_name, args=args or {},
                     tool_call_id=tool_call_id, result=result, status=status)
        return reply.get("result")

    def finish(session_id=None, model="", attempt=0, **_):
        if finished.get(session_id) == attempt:
            return None
        finished[session_id] = attempt
        reply = send("finish", session_id, model=model)
        if reply.get("block") and reply.get("message"):
            return {"action": "continue", "message": reply["message"]}

    def end(session_id=None, **_):
        finished.pop(session_id, None)
        send("end", session_id)

    def reset(old_session_id=None, **_):
        # Reset names the new session. The classic CLI finalizes the old one separately.
        send("end", old_session_id)

    def subagent_stop(child_session_id=None, **_):
        # Hermes does not finalize the sessions of its subagents.
        guard = _reviewers.get(child_session_id)
        if guard:
            _forget_reviewer(guard)
        else:
            send("end", child_session_id)

    def subagent_start(child_session_id=None, **_):
        if _launching.get() and child_session_id:
            _reviewers[child_session_id] = _launching.get()

    def run_reviewer(task):
        """Run one reviewer with the model and credentials of this session. Returns the fields of its result."""
        service = ctx.subagent_lifecycle
        # No correlation_id: Hermes refuses one it saw before, and a resumed session counts its reviews from 1 again.
        request = {"goal": task["goal"], "allowed_toolsets": ["file"]}
        if unloading.is_set():
            return {"cancelled": True}
        guard = (task["folder"], unloading)
        token = _launching.set(guard)
        try:
            handle = service.launch(request)
        finally:
            _launching.reset(token)
        if guard not in _reviewers.copy().values():
            service.cancel(handle, reason="Modulator cannot limit this reviewer")
            return {"error": "Hermes did not report the reviewer's session, so its file access could not be limited"}
        # The lifecycle service only accepts cancellation in the launching parent's context.
        parent = copy_context()

        def cancel():
            parent.run(service.cancel, handle, reason="Modulator is unloading")

        cancellations[guard] = cancel
        try:
            if unloading.is_set():
                cancel()
                return {"cancelled": True}
            deadline = time.monotonic() + task["seconds"]
            while not (state := service.wait(handle, timeout_seconds=1)).completed:
                if _interrupted():
                    service.cancel(handle, reason="The review was interrupted")
                    return {"cancelled": True}
                if time.monotonic() > deadline:
                    service.cancel(handle, reason="The review took too long")
                    return {"error": f"The review took longer than {task['seconds']} seconds"}
        finally:
            cancellations.pop(guard, None)
        if getattr(state, "diagnostic", None) == "UNKNOWN_HANDLE":
            return {"error": "Hermes lost the reviewer's handle"}
        # A cancellation request alone does not mean the child has stopped.
        _forget_reviewer(guard)
        if unloading.is_set():
            return {"cancelled": True}
        result = service.result(handle)
        if result.error_classification or not result.summary:
            return {"error": f"The reviewer stopped without an answer ({result.error_classification or 'empty'})"}
        return {"answer": result.summary}

    def review(args, session_id=None, **_):
        reply = send("review_task", session_id, rejected_findings=(args or {}).get("rejected_findings") or [])
        task = reply.get("task")
        if task:
            try:
                fields = run_reviewer(task)
            except Exception as error:  # Any failure must release the agent. Details can be private.
                fields = {"error": f"Hermes could not run the reviewer ({type(error).__name__})"}
            reply = send("review_result", session_id, review_id=task["id"], **fields)
        return json.dumps({"review": reply.get("message") or "The review did not complete. Tell the user."})

    def compact(session_id=None, old_session_id="", kind="", **_):
        guard = _reviewers.get(old_session_id or session_id)
        if guard and session_id:
            _reviewers[session_id] = guard
            return
        send("compact", session_id, old_session_id=old_session_id, kind=kind)

    def unload():
        unloading.set()
        for cancel in cancellations.copy().values():
            try:
                cancel()
            except Exception:
                _LOG.warning("Hermes could not cancel a running review.")
        bridges.close()

    ctx.register_hook("pre_llm_call", start)
    ctx.register_hook("pre_tool_call", tool_call)
    ctx.register_hook("transform_tool_result", tool_result)
    # Hermes skips a finish callback that is still busy with another session. With several, the first
    # free one answers and the others have nothing left to do.
    for _ in range(_FINISH_CALLBACKS):
        ctx.register_hook("pre_verify", lambda **event: finish(**event))
    ctx.register_hook("on_session_finalize", end)
    ctx.register_hook("on_session_reset", reset)
    ctx.register_hook("subagent_stop", subagent_stop)
    ctx.register_hook("post_compaction", compact)
    if can_review:
        ctx.register_hook("subagent_start", subagent_start)
        if setting("ROLE", "chat") == "build" and mode == "active":
            ctx.register_tool(name="modulator_review", toolset="modulator", schema=_REVIEW_SCHEMA, handler=review)
    # Hermes disposes registrations in reverse order. Stop children before removing the guard.
    if hasattr(ctx, "on_unload"):
        ctx.on_unload(unload)
