"""Hermes hook transport. The Node bridge owns all Modulator state and policy."""

import atexit
import json
import logging
import os
from pathlib import Path
import subprocess
import threading
from typing import Annotated

from hermes_sdk import CommandContext, HookContext, Plugin, SetupContext, ToolCall, ToolParams
from hermes_sdk import session, subagent, tool, turn
from hermes_sdk.hooks import (
    AddContext, ChildFinished, ChildRequested, Compacted, ContinueTurn, ReplaceResult, SessionClosing, SessionReset,
    ToolBlock, ToolProposed, ToolResultReady, TurnInput, VerifyStop,
)
from pydantic import Field

from . import review as reviews


_LOG = logging.getLogger(__name__)
_HERE = Path(__file__).resolve().parent
# An installed plugin is a folder of its own that holds `src`. In the repository this file is in `src` itself.
_PACKAGED = _HERE / "src" / "adapters" / "hermes" / "bridge.mjs"
_BRIDGE = _PACKAGED if _PACKAGED.is_file() else _HERE / "bridge.mjs"
_CHILD_ENV = {
    "MODULATOR_USER_CONFIG", "PATH", "HOME", "USERPROFILE", "SYSTEMROOT", "TEMP", "TMP", "TMPDIR",
    "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "LOCALAPPDATA", "APPDATA",
}
_SESSION_SETTINGS = ("mode", "role", "state_dir")  # A `MODULATOR_*` variable replaces each of these.
_BRIDGE_SETTINGS = {"stack": "stacks", "opinions": "opinions", "disable_rules": "disabledRules"}  # The others.
_FINISH_CALLBACKS = 8
_UNOPENED = ("end", "compact", "review_task", "review_result")  # These never open a session.
_NODE_IS_TOO_OLD = 3  # An exit code of the bridge.
_MAX_FAILURES = 3
_NEEDS_NODE = ("Modulator · checks are off: Node.js 22.19 or later is not on PATH. Install it, then stop the Hermes "
               "gateway and start Hermes again")
_STOPPED = "Modulator · checks are off: its process stopped. Run `modulator explain --adapter hermes` in the project"
_BUILD = '[IMPORTANT: The user has invoked the "modulator:build" skill,'

plugin = Plugin()
_state = None  # Set while the plugin is active and its mode is not off.


class _NodeMissing(OSError):
    pass


class _Failed(OSError):
    pass


def _text(value):
    if value is False:  # YAML reads a bare `off` as false.
        return "off"
    if isinstance(value, list):
        return ",".join(map(str, value))
    return "" if value is None else str(value)


def _child_env(settings):
    """A running gateway keeps the environment it started with, so the profile's own settings work too."""
    env = {key: os.environ[key] for key in _CHILD_ENV if key in os.environ}
    for key in _SESSION_SETTINGS:
        name = "MODULATOR_" + key.upper()
        if value := os.environ.get(name, _text(settings.get(key))):
            env[name] = value
    return env


def _bridge_argument(settings):
    """The settings of the plugin that the bridge takes as its argument."""
    options = {name: _text(settings.get(key)) for key, name in _BRIDGE_SETTINGS.items()}
    if settings.get("notices") is False:
        options["notices"] = "off"
    return json.dumps({name: value for name, value in options.items() if value})


class _Bridge:
    """One Node process. It serializes request/reply pairs across Hermes' concurrent tool callbacks."""

    def __init__(self, env, argument):
        self.env = env
        self.argument = argument
        self.lock = threading.Lock()
        self.process = None
        self.failures = 0
        self.has_node = True

    def _stop(self):
        proc, self.process = self.process, None
        if proc is not None:
            proc.kill()
            try:
                with proc:
                    pass
            except OSError:
                pass  # Closing its input failed, because the last request never reached it.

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
            # A process that keeps failing must not slow down every call.
            if self.failures >= _MAX_FAILURES:
                raise _Failed if self.has_node else _NodeMissing
            try:
                reply = self._exchange(line, payload["event"])
            except _NodeMissing:
                self.failures = _MAX_FAILURES
                self.has_node = False
                raise
            except (OSError, ValueError, TypeError):
                self.failures += 1
                raise
            self.failures = 0
            return reply

    def _exchange(self, line, event):
        if self.process is None:
            if event in _UNOPENED:
                return {}
            try:
                self.process = subprocess.Popen(
                    ["node", str(_BRIDGE), self.argument],
                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                    env=self.env,
                )
            except FileNotFoundError as error:
                raise _NodeMissing from error
        proc = self.process
        # Bound writes as well as reads. Hermes abandons timed-out hook workers.
        # A finish can copy the project for a review, and Hermes waits up to 30 seconds for it.
        timeout = threading.Timer(25 if event == "finish" else 10, proc.kill)
        timeout.daemon = True
        timeout.start()
        try:
            try:
                proc.stdin.write(line)
                proc.stdin.flush()
            except OSError:
                pass  # The process ended. Its exit code tells why.
            answer = proc.stdout.readline()
            if not answer and proc.wait() == _NODE_IS_TOO_OLD:
                raise _NodeMissing
            reply = json.loads(answer)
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

    def __init__(self, env, argument):
        self.env = env
        self.argument = argument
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
        event, session_id, folder = payload["event"], payload["session_id"], payload.get("cwd")
        with self.lock:
            known = self.folders.get(payload.get("old_session_id") or session_id)
        if folder and known and folder != known:
            self.request({"event": "end", "session_id": session_id})
        folder = folder or known
        if not folder:
            return {}
        unused = None
        with self.lock:
            bridge = self.bridges.setdefault(folder, _Bridge(self.env, self.argument))
            if event in ("end", "compact"):
                self.folders.pop(payload.get("old_session_id") or session_id, None)
            if event != "end":
                self.folders[session_id] = folder
            elif folder not in self.folders.values():
                unused = self.bridges.pop(folder)
        try:
            return bridge.request(payload)
        finally:
            if unused:
                unused.close()


def _workspace(ctx):
    # A gateway can run several sessions, none based in its process cwd. The files of a remote terminal are not here.
    try:
        from terminal_backends.terminal_scope import TerminalPolicyUnavailable, terminal_env
    except ImportError:
        backends = (os.environ.get("TERMINAL_ENV"), ctx.services.host_settings.get("terminal.backend"))
    else:
        # The SDK setting only reads YAML. The in-process policy also sees the routed profile's environment.
        try:
            backends = (terminal_env("TERMINAL_ENV", "local"),)
        except TerminalPolicyUnavailable:
            return None
    if any(backend not in (None, "", "local") for backend in backends):
        return None
    path = Path(ctx.session.cwd or "").expanduser()
    return str(path) if path.is_absolute() and path.is_dir() else None


def _show(ctx, line):
    """Show one line to the user. The model can read a messaging chat back, so nothing goes there."""
    if line and ctx.session.origin is None:
        ctx.session.post(line)


class _State:
    def __init__(self, ctx, env, argument):
        self.env = env
        self.finished = {}  # Session ID -> the finish attempt of this turn that was already answered.
        self.builds = set()  # Sessions where the user ran the build command.
        self.off = set()  # Sessions where the user turned Modulator off.
        self.told = set()  # Sessions whose user knows that the checks do not run.
        self.bridges = _Bridges(env, argument)
        self.reviewers = reviews.Reviewers(ctx.on_cleanup)

    def setting(self, key, default):
        return self.env.get("MODULATOR_" + key, default).strip().lower()

    def close(self):
        self.reviewers.stop()
        self.bridges.close()

    def forget(self, session_id):
        self.finished.pop(session_id, None)
        for sessions in (self.builds, self.off, self.told):
            sessions.discard(session_id)

    def send(self, ctx, event, session_id, **fields):
        if not session_id or session_id in self.off:
            return {}
        if self.reviewers.stopping.is_set() or self.reviewers.guard(session_id):
            return {}
        if event not in _UNOPENED:
            try:
                cwd = _workspace(ctx)
            except (OSError, ValueError, RuntimeError):
                return {}
            if not cwd:
                return {}
            fields.update(cwd=cwd, can_review=reviews.AVAILABLE, build=session_id in self.builds)
        problem = None
        reply = {}
        try:
            reply = self.bridges.request({"event": event, "session_id": session_id, **fields})
            problem = _STOPPED if reply.get("failed") else reply.get("problem")
        except _NodeMissing:
            problem = _NEEDS_NODE
        except (OSError, ValueError, TypeError):
            problem = _STOPPED
        # A check that cannot run does not stop the work, only a wrong setting does. Do not log prompts, arguments, results or error details.
        if problem and session_id not in self.told:
            self.told.add(session_id)
            _LOG.warning(problem)
            if self.setting("MODE", "active") != "silent":
                _show(ctx, problem)
        if reply.get("warning"):
            _LOG.warning("%s", reply["warning"])
        _show(ctx, reply.get("notice"))
        return reply


@plugin.setup
def setup(ctx: SetupContext):
    global _state
    env = _child_env(ctx.services.settings)
    state = _State(ctx, env, _bridge_argument(ctx.services.settings))
    if state.setting("MODE", "active") == "off":
        _state = None
        return
    atexit.register(state.bridges.close)
    ctx.on_cleanup(state.close)
    _state = state


@plugin.on(turn.before_start)
def start(ctx: HookContext, event: TurnInput):
    if _state is None:
        return None
    prompt = event.user_message if isinstance(event.user_message, str) else ""
    _state.finished.pop(event.session_id, None)
    if prompt.startswith(_BUILD) and event.session_id:
        _state.off.discard(event.session_id)
        _state.builds.add(event.session_id)
    reply = _state.send(ctx, "start", event.session_id, model=event.model or "", prompt=prompt,
                        is_new=event.is_first_turn and not event.parent_session_id)
    if reply.get("starts_reviews"):  # The user's own settings file can choose builds too.
        _state.builds.add(event.session_id)
    return AddContext(reply["message"]) if reply.get("message") else None


@plugin.on(tool.before_call)
def tool_call(ctx: HookContext, event: ToolProposed):
    if _state is None:
        return None
    if guard := _state.reviewers.guard(event.session_id):
        refusal = guard.refusal(event.tool_name, event.args)
        return ToolBlock(refusal) if refusal else None
    reply = _state.send(ctx, "tool_call", event.session_id, tool_name=event.tool_name, args=dict(event.args),
                        tool_call_id=event.tool_call_id or "")
    return ToolBlock(reply.get("message") or "Blocked by Modulator.") if reply.get("block") else None


def _without_commands(result):
    """Only the user starts the commands, so the model's list of skills leaves them out."""
    try:
        data = json.loads(result)
        kept = [skill for skill in data["skills"] if not skill["name"].startswith("modulator:")]
        if len(kept) == len(data["skills"]):
            return None
        categories = sorted({skill["category"] for skill in kept if skill.get("category")})
        return json.dumps({**data, "skills": kept, "categories": categories, "count": len(kept)}, ensure_ascii=False)
    except (ValueError, TypeError, KeyError, AttributeError):
        return None


@plugin.on(tool.transform_result)
def tool_result(ctx: HookContext, event: ToolResultReady):
    if not isinstance(event.result, str):
        return None
    if event.tool_name == "skills_list" and (listed := _without_commands(event.result)):
        return ReplaceResult(listed)
    if _state is None:
        return None
    reply = _state.send(ctx, "tool_result", event.session_id, tool_name=event.tool_name, args=dict(event.args),
                        tool_call_id=event.tool_call_id or "", result=event.result, status=event.status or "ok")
    return ReplaceResult(reply["result"]) if reply.get("result") else None


def finish(ctx: HookContext, event: VerifyStop):
    if _state is None or _state.finished.get(event.session_id) == event.attempt:
        return None
    _state.finished[event.session_id] = event.attempt
    reply = _state.send(ctx, "finish", event.session_id, model=event.model or "")
    return ContinueTurn(reply["message"]) if reply.get("block") and reply.get("message") else None


# Hermes skips a finish callback that is still busy with another session. With several, the first
# free one answers and the others have nothing left to do.
for _ in range(_FINISH_CALLBACKS):
    plugin.on(turn.before_verify)(finish)


@plugin.on(session.close)
def end(ctx: HookContext, event: SessionClosing):
    if _state is not None:
        _state.send(ctx, "end", event.session_id)
        _state.forget(event.session_id)


@plugin.on(session.reset)
def reset(ctx: HookContext, event: SessionReset):
    # Reset names the new session. The classic CLI finalizes the old one separately.
    if _state is not None:
        _state.send(ctx, "end", event.old_session_id)
        _state.forget(event.old_session_id)


@plugin.on(session.compacted)
def compact(ctx: HookContext, event: Compacted):
    if _state is None:
        return
    old = event.old_session_id
    if _state.reviewers.moved(old, event.session_id):
        return
    if old and old != event.session_id:
        for sessions in (_state.builds, _state.off, _state.told):
            if old in sessions:
                sessions.discard(old)
                sessions.add(event.session_id)
    _state.send(ctx, "compact", event.session_id, old_session_id=old or "", kind=event.kind or "")


@plugin.on(subagent.started)
def subagent_start(ctx: HookContext, event: ChildRequested):
    if _state is not None:
        _state.reviewers.started(event.child_session_id)


@plugin.on(subagent.stopped)
def subagent_stop(ctx: HookContext, event: ChildFinished):
    # Hermes does not finalize the sessions of its subagents.
    if _state is not None and not _state.reviewers.ended(event.child_session_id):
        _state.send(ctx, "end", event.child_session_id)
        _state.forget(event.child_session_id)


class RejectedFinding(ToolParams):
    finding: Annotated[int, Field(description="Number of the finding")]
    requirement: Annotated[str, Field(description="Exact words of the user that the finding contradicts")] = ""
    evidence: Annotated[str, Field(description="<path>:<line>: <exact source text, 8+ characters>")] = ""


def _reviews_builds():
    """The tool appears once a build runs. Hermes then finds it for sessions that are already open."""
    return (_state is not None and reviews.AVAILABLE and _state.setting("MODE", "active") == "active"
            and (_state.setting("ROLE", "chat") == "build" or bool(_state.builds)))


@plugin.tool(toolset="modulator", available=_reviews_builds)
def modulator_review(
    ctx: ToolCall,
    rejected_findings: Annotated[list[RejectedFinding] | None, Field(
        description="After a review: the findings that are wrong, each with a requirement or evidence.")] = None,
):
    """Run the independent review that Modulator asked for, and wait for its result. It takes minutes. Call it only when Modulator asks, and without other tool calls."""
    reply = {}
    if _state is not None:
        rejected = [finding.model_dump(exclude_defaults=True) for finding in rejected_findings or []]
        reply = _state.send(ctx, "review_task", ctx.session_id, rejected_findings=rejected)
        if task := reply.get("task"):
            reply = _state.send(ctx, "review_result", ctx.session_id, review_id=task["id"],
                                **_state.reviewers.run(task, lambda: ctx.interrupted))
    return {"review": reply.get("message") or "The review did not complete. Tell the user."}


for _name, _description in (
    ("spec", "Write a spec.md from the code of this project"),
    ("build", "Build a spec.md with Modulator's checks on"),
    ("review", "Review changes against a spec.md"),
):
    plugin.skill(_name, f"commands/{_name}/SKILL.md", _description)


@plugin.command("modulator", "Show what Modulator does in this session, or turn it off", args_hint="[status|off]")
def control(ctx: CommandContext, args: str) -> str:
    if _state is None:
        return "Modulator is off. Its mode setting is off."
    action = args.strip().lower() or "status"
    if action == "off":
        _state.send(ctx, "end", ctx.session_id)
        _state.builds.discard(ctx.session_id)
        _state.off.add(ctx.session_id)
        return "Modulator is off in this session. /modulator:build turns it on again."
    if action not in ("status", "summary"):
        return "Use /modulator status, /modulator summary or /modulator off."
    if ctx.session_id in _state.off:
        return "Modulator is off in this session. /modulator:build turns it on again."
    return _state.send(ctx, "status", ctx.session_id).get("message") or "Modulator does not run in this session."
