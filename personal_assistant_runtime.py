"""Persistent native sessions for the personal assistant, separate from News Chat."""
from __future__ import annotations

import json
import os
from pathlib import Path
import selectors
import shutil
import subprocess
import sys
import time

import codex_client
import oar_client
from llm_client import _pi_subprocess_env

ROOT = Path(__file__).resolve().parent
MAX_BYTES = 2 * 1024 * 1024


def tool_config(db, workspace, state_db, job_id=None):
    return {"command": str(Path(sys.executable).resolve()), "args": [str(ROOT / "personal_assistant_tools.py"),
            "--db", str(db), "--workspace", str(workspace), "--state-db", str(state_db), *(["--job-id", job_id] if job_id else [])]}


def run(*, profile, system_instructions, build_prompt, state_dir, workspace, db, state_db, emit, stopped, job_id=None, timeout=300):
    deadline = time.monotonic() + timeout
    compact_start = None

    def remaining():
        return (compact_start + 45 if compact_start is not None else deadline) - time.monotonic()

    def progress(event):
        nonlocal compact_start, deadline
        if event.get("type") == "oar_progress":
            if event["phase"] == "compacting":
                if compact_start is None:
                    compact_start = time.monotonic()
            elif compact_start is not None:
                deadline += min(45, time.monotonic() - compact_start)
                compact_start = None
        emit(event)

    mapping = state_dir / ("codex-session.json" if profile["runtime"] == "codex" else "session.json")
    recoverable = {"assistant_compaction_failed", "oar_invalid_session", "oar_legacy_session_missing", "codex_session_invalid"}
    for attempt in range(2):
        if stopped():
            raise RuntimeError("assistant_stopped")
        had_mapping = mapping.exists()
        if not had_mapping and state_dir.exists():
            shutil.rmtree(state_dir)
        try:
            return _run_turn(profile, system_instructions, build_prompt, had_mapping, state_dir, workspace, db, state_db, job_id,
                             progress, stopped, remaining, lambda: compact_start is not None)
        except RuntimeError as exc:
            if stopped():
                raise RuntimeError("assistant_stopped") from None
            if attempt or not had_mapping or str(exc) not in recoverable:
                raise
            progress({"type": "oar_progress", "phase": "thinking"})
            shutil.rmtree(state_dir)
            if remaining() <= 0:
                raise RuntimeError("assistant_timeout") from None


def _run_turn(profile, system_instructions, build_prompt, resumed, state_dir, workspace, db, state_db, job_id, emit, stopped, remaining, compacting):
    state_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    marker = state_dir / "compact-next"
    compact_before_turn = resumed and marker.exists()
    prompt = build_prompt(resumed, compact_before_turn=compact_before_turn)
    config = tool_config(db, workspace, state_db, job_id)
    runtime = profile["runtime"]
    request = None
    if runtime == "codex":
        native_id = codex_client.read_thread(state_dir, profile["codex"])
        parser = codex_client.OarEventParser(native_id)
        request = codex_client.oar_request(profile["codex"], prompt, state_dir=state_dir,
            thread_id=native_id, cwd=workspace, resume_prompt="")
        parse = parser.parse
    else:
        choice = profile[runtime]
        if not choice.get("provider") or not choice.get("model"):
            raise RuntimeError(f"{runtime}_model_not_selected")
        request = oar_client.bridge_request(prompt=prompt, resume_prompt="", state_dir=state_dir,
            runtime=runtime, task="personal_assistant", provider=choice["provider"], model=choice["model"], reasoning_effort=choice.get("reasoning_effort", ""))
        parse = oar_client.parse_event
    if resumed:
        request["resume_prompt"] = request.pop("prompt")
    else:
        del request["resume_prompt"]
    if runtime == "antigravity":
        from personal_assistant_tools import REMINDER_TOOLS, TOOLS
        config["enabled_tools"] = [tool["name"] for tool in TOOLS + REMINDER_TOOLS]
    request.update(task="personal_assistant", system_instructions=system_instructions, cwd=str(workspace), nr_tools=config)
    if compact_before_turn:
        request["compact_before_turn"] = True
    argv = oar_client.bridge_command(state_dir.parent.name)
    pending = memoryview(json.dumps(request, ensure_ascii=False).encode())
    if len(pending) > MAX_BYTES:
        raise RuntimeError("assistant_prompt_too_long")
    process = None
    selector = selectors.DefaultSelector()
    terminal, buffer = None, b""
    try:
        if stopped():
            raise RuntimeError("assistant_stopped")
        process = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                   cwd=workspace, env=_pi_subprocess_env() if runtime != "codex" else codex_client.oar_environment(),
                                   start_new_session=True, bufsize=0)
        os.set_blocking(process.stdin.fileno(), False)
        selector.register(process.stdin, selectors.EVENT_WRITE, "stdin")
        selector.register(process.stdout, selectors.EVENT_READ, "stdout")
        selector.register(process.stderr, selectors.EVENT_READ, "stderr")

        def event(raw):
            nonlocal terminal
            if terminal is not None:
                raise RuntimeError("oar_protocol_error")
            value = parse(raw.decode("utf-8"))
            if value["type"] == "oar_result":
                terminal = value
            else:
                emit(value)

        while selector.get_map() or process.poll() is None:
            if stopped():
                raise RuntimeError("assistant_stopped")
            if remaining() <= 0:
                raise RuntimeError("assistant_compaction_failed" if compacting() else "assistant_timeout")
            for key, _ in selector.select(0.1):
                if key.data == "stdin":
                    try:
                        pending = pending[os.write(key.fileobj.fileno(), pending[:4096]):]
                    except BrokenPipeError:
                        pending = b""
                    if not pending:
                        selector.unregister(key.fileobj)
                        key.fileobj.close()
                    continue
                chunk = os.read(key.fileobj.fileno(), 4096)
                if not chunk:
                    selector.unregister(key.fileobj)
                elif key.data == "stdout":
                    buffer += chunk
                    if len(buffer) > MAX_BYTES:
                        raise RuntimeError("oar_protocol_error")
                    while b"\n" in buffer:
                        line, buffer = buffer.split(b"\n", 1)
                        if line.strip():
                            event(line)
                # Drain stderr without ever exposing raw credentials/diagnostics.
        if buffer.strip():
            event(buffer)
        if stopped():
            raise RuntimeError("assistant_stopped")
        if not terminal or terminal.get("outcome") != "completed" or not terminal.get("answer", "").strip():
            raise RuntimeError((terminal or {}).get("error") or ("codex_runtime_failed" if runtime == "codex" else "oar_protocol_error"))
        if process.returncode:
            raise RuntimeError("oar_runtime_failed")
        if runtime == "codex":
            codex_client.write_thread(state_dir, profile["codex"], parser.thread_id)
        if terminal.get("compact_next") is True:
            marker.touch(mode=0o600)
        else:
            marker.unlink(missing_ok=True)
        return terminal["answer"]
    finally:
        if process:
            oar_client.terminate_group(process)
            for pipe in (process.stdin, process.stdout, process.stderr):
                if pipe:
                    pipe.close()
        selector.close()
        if request:
            oar_client.cleanup_config(state_dir, request["config_id"])
