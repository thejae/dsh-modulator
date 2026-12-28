"""Start Strix with the rules of Modulator: `python launch.py --target ./app`, with the options of `strix`.
The build rules apply. `--modulator-role chat` turns them off.

Strix has no plugins. This program replaces the two functions of Strix that start a scan and build an agent,
and then runs Strix. It needs the Python that Strix is installed in. hook.mjs owns all state and policy.
"""

import argparse
import asyncio
from contextvars import ContextVar
from copy import copy
import functools
import json
import logging
import os
from pathlib import Path
import re
import subprocess
import sys


_HOOK = Path(__file__).resolve().with_name("hook.mjs")
_HOOK_TIMEOUT_S = 25
_OBSERVED_TOOLS = ("exec_command", "apply_patch")
# The header of a command result, up to its output.
_RUNNING = re.compile(r"\AChunk ID: .*\nWall time: .*\nProcess running with session ID (\d+)\n(?:Original token count: .*\n)?Output:\n")
_EXITED = re.compile(r"\AChunk ID: .*\nWall time: .*\nProcess exited with code -?\d+\n(?:Original token count: .*\n)?Output:\n(?!write_stdin failed: |stdin is not available )")
_LOG = logging.getLogger("strix.modulator")  # Strix writes it to the `strix.log` of the scan.
_current = ContextVar("modulator_scan", default=None)


class Scan:
    """One Strix scan of a local folder."""

    def __init__(self, scan_id, source, model):
        self.base = {
            "session": f"strix-{scan_id}",
            "project": str(Path(source["source_path"]).expanduser().resolve()),
            "mount": f"/workspace/{source['workspace_subdir']}",
            "model": model,
        }
        self.facts = None
        self.running = {}  # Commands in a terminal that the model polls, by session ID: the call and its output so far.
        self.held = False
        self.failed = False

    def _run_hook(self, payload):
        run = subprocess.run(  # noqa: S603
            ["node", str(_HOOK)], input=json.dumps(payload).encode(), capture_output=True, timeout=_HOOK_TIMEOUT_S, check=False,
        )
        if run.returncode:
            lines = run.stderr.decode(errors="replace").splitlines()
            raise RuntimeError(next((line for line in lines if "Error" in line), f"the hook ended with {run.returncode}"))
        return json.loads(run.stdout)

    async def ask(self, event, ctx=None, **fields):
        """The answer of Modulator to one event: `text` for the model and `block` with the reason of a refusal."""
        context = getattr(ctx, "context", None)
        # Only the root agent has no parent.
        agent = context.get("agent_id") if isinstance(context, dict) and context.get("parent_id") else None
        try:
            return await asyncio.to_thread(self._run_hook, {**self.base, "event": event, "agent": agent, **fields})
        except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
            if self.failed:
                return {}
            self.failed = True
            return {"failed": True, "text": f"modulator: a check did not run, so its rules are not in force ({error}). Tell the user. "
                    "Modulator needs Node.js 22.19 or later on PATH."}

    def observe(self, tool):
        """Check each call of a tool before it runs, and add the reminders to its result."""
        invoke_tool = tool.on_invoke_tool

        async def invoke(ctx, raw_input):
            call = {"tool": tool.name, "input": raw_input, "call_id": getattr(ctx, "tool_call_id", None) or tool.name}
            before = await self.ask("call", ctx, **call)
            if before.get("block"):
                return f"The call did not run. {before['block']}"
            result = await invoke_tool(ctx, raw_input)
            session = _session_id(raw_input, result)
            if session is None:
                after = await self.ask("result", ctx, **call, output=result)
            else:  # The command has no result yet.
                after = {}
                self.running[session] = (call, result[_RUNNING.match(result).end():])
            return _with_texts(result, before, after)

        tool.on_invoke_tool = invoke

    def observe_polls(self, tool):
        """Report a command in a terminal once it ends, with its whole output."""
        invoke_tool = tool.on_invoke_tool

        async def invoke(ctx, raw_input):
            result = await invoke_tool(ctx, raw_input)
            session = _argument(raw_input, "session_id")
            if session not in self.running or not isinstance(result, str):
                return result
            call, output = self.running[session]
            if header := _RUNNING.match(result):
                self.running[session] = (call, output + result[header.end():])
            elif header := _EXITED.match(result):
                del self.running[session]
                after = await self.ask("result", ctx, **call, output=header.group() + output + result[header.end():])
                return _with_texts(result, after)
            return result

        tool.on_invoke_tool = invoke

    def hold(self, tool):
        """Refuse to end the scan while a rule asks for more work. Strix goes on after a result without success."""
        invoke_tool = tool.on_invoke_tool

        async def invoke(ctx, raw_input):
            answer = await self.ask("finish", ctx, again=self.held)
            self.held = bool(answer.get("block"))
            text = answer.get("text")
            # A result of a scan that ends reaches nobody, so a failed check also needs one more turn.
            if self.held or answer.get("failed"):
                return json.dumps({"success": False, "error": answer.get("block") or text})
            if text:
                _LOG.warning(text)
            return await invoke_tool(ctx, raw_input)

        tool.on_invoke_tool = invoke

    def attach(self, agent, finish_tool):
        if self.facts and isinstance(agent.instructions, str):
            agent.instructions = f"{agent.instructions}\n\n# Project facts\n\n{self.facts}"
        # Strix shares the object of a tool between agents.
        agent.tools = [copy(tool) if tool.name == finish_tool else tool for tool in agent.tools]
        for tool in agent.tools:
            if tool.name == finish_tool:
                self.hold(tool)
        for capability in agent.capabilities:
            if capability.type in ("shell", "filesystem"):
                capability.configure_tools = self._configurator(capability.configure_tools)

    def _configurator(self, configure):
        def configure_tools(toolset):
            configure(toolset)
            for tool in vars(toolset).values():
                name = getattr(tool, "name", None)
                if name in _OBSERVED_TOOLS:
                    self.observe(tool)
                elif name == "write_stdin":
                    self.observe_polls(tool)

        return configure_tools


def _argument(raw_input, name):
    try:
        return json.loads(raw_input).get(name)
    except (ValueError, TypeError, AttributeError):
        return None


def _session_id(raw_input, result):
    """The session of a command that still runs and that the model can poll. Strix allows that only in a terminal."""
    running = _RUNNING.match(result) if isinstance(result, str) and _argument(raw_input, "tty") is True else None
    return int(running.group(1)) if running else None


def _with_texts(result, *answers):
    texts = [answer["text"] for answer in answers if answer.get("text")]
    return "\n\n".join([result, *texts]) if texts and isinstance(result, str) else result


def install():
    """Replace the functions before the interface of Strix imports them."""
    from strix.agents import factory
    from strix.config import load_settings
    from strix.core import runner
    from strix.runtime.backends import backend_supports_bind_mounts

    build, run = factory.build_strix_agent, runner.run_strix_scan

    @functools.wraps(build)
    def build_strix_agent(**options):
        agent = build(**options)
        scan = _current.get()
        if scan is not None:
            finish_tool = getattr(options.get("finish_tool"), "name", "finish_scan") if options["is_root"] else None
            scan.attach(agent, finish_tool)
        return agent

    @functools.wraps(run)
    async def run_strix_scan(**options):
        settings = load_settings()
        source = next((entry for entry in options.get("local_sources") or [] if Path(entry["source_path"]).expanduser().is_dir()), None)
        # The rules check the files on this machine, so the agent has to work on them and not on a copy.
        if source is not None and backend_supports_bind_mounts(settings.runtime.backend):
            scan = Scan(options.get("scan_id") or options["scan_config"].get("scan_id"), source, options.get("model") or settings.llm.model)
            scan.facts = (await scan.ask("start")).get("text")
            _current.set(scan)
        return await run(**options)

    factory.build_strix_agent = runner.build_strix_agent = build_strix_agent
    runner.run_strix_scan = run_strix_scan


def main():
    parser = argparse.ArgumentParser(add_help=False, allow_abbrev=False)
    parser.add_argument("--modulator-role", choices=("chat", "build"))
    own, rest = parser.parse_known_args()
    if own.modulator_role:
        os.environ["MODULATOR_ROLE"] = own.modulator_role  # For the hooks, which this process starts.
    try:
        install()
    except (ImportError, AttributeError) as error:
        sys.exit(f"modulator: this Python has no supported Strix ({error}). Run launch.py with a Python that has strix-agent 1.8.")
    from strix.interface.main import main as strix_main

    sys.argv = ["strix", *rest]
    strix_main()


if __name__ == "__main__":
    main()
