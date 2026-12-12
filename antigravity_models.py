import hashlib
from functools import lru_cache
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import threading

import oar_client
import pi_models

_refresh_lock = threading.Lock()
_unread_notice = "点击刷新，从本机 Antigravity 读取当前账户的模型。"
MAX_PROMPT_BYTES = 185_000


@lru_cache(maxsize=1)
def report_capacities():
    return pi_models.metadata({"action": "antigravity_report_models"})


def report_metadata(model):
    metadata = report_capacities().get(model)
    if not metadata:
        raise ValueError("report_model_capacity_unknown")
    return metadata


def report_catalog(*, refresh=False):
    data = catalog(refresh=refresh)
    if not data["options"]:
        return data
    capacities = report_capacities()
    options = [row for row in data["options"] if row["value"] in capacities]
    if len(options) == len(data["options"]):
        return data
    notice = "报告只列出已核实容量的模型。" if options else "当前目录中没有已核实容量的报告模型。"
    return {**data, "options": options, "notice": " ".join(filter(None, (data.get("notice"), notice)))}


def normalize_config(value, defaults=None):
    if not isinstance(value, dict) or value.get("provider", "") not in ("", "antigravity"):
        raise ValueError("invalid_antigravity_settings")
    defaults = defaults or {}
    model = value.get("model", defaults.get("model", ""))
    if not isinstance(model, str) or len(model.strip()) > 120 or any(ord(char) < 32 for char in model):
        raise ValueError("invalid_antigravity_model")
    model = model.strip()
    same = model == defaults.get("model", "")
    effort = value.get("reasoning_effort", defaults.get("reasoning_effort", "") if same else "")
    if not isinstance(effort, str) or (effort and (not model or not re.fullmatch(r"[a-zA-Z0-9_-]{1,32}", effort))):
        raise ValueError("invalid_antigravity_reasoning_effort")
    result = {"model": model, "provider": "antigravity"}
    if effort:
        result["reasoning_effort"] = effort
    return result


def _cache_path():
    from settings import resolve_app_settings_path

    profile = os.environ.get("GEMINI_HOME") or str(Path.home() / ".gemini")
    identity = [str(Path(profile).expanduser().resolve()), os.environ.get("OAR_ANTIGRAVITY_BIN", "agy")]
    key = hashlib.sha256(json.dumps(identity).encode()).hexdigest()
    return resolve_app_settings_path().expanduser().with_suffix(".model-catalogs") / f"antigravity-{key}.json"


def _query():
    try:
        command = [pi_models.command()[0], str(pi_models.ROOT / "scripts/antigravity_models.mjs")]
        with tempfile.TemporaryDirectory(prefix="nr-antigravity-models-") as directory:
            with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.DEVNULL, text=True, start_new_session=True) as proc:
                try:
                    output, _ = proc.communicate(json.dumps({"temp_dir": directory}), timeout=45)
                finally:
                    if proc.poll() is None:
                        oar_client.terminate_group(proc)
                if proc.returncode:
                    raise ValueError()
                return json.loads(output)
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError):
        return {"options": [], "error": "oar_antigravity_catalog_failed",
                "notice": "读取 Antigravity 模型目录失败，请检查 Node.js、OAR 依赖和本机 agy。"}


def _cached(path):
    try:
        if path.stat().st_size <= 2 * 1024 * 1024:
            data = json.loads(path.read_text(encoding="utf-8"))
            if (isinstance(data, dict) and isinstance(data.get("options"), list)
                    and isinstance(data.get("error"), str)
                    and all(isinstance(row, dict) and row.get("provider") == "antigravity"
                            and isinstance(row.get("value"), str) and isinstance(row.get("reasoning_efforts"), list)
                            for row in data["options"])):
                return {**data, "cached": True}
    except (OSError, ValueError):
        pass
    return {"options": [], "error": "", "notice": _unread_notice, "cached": False}


def catalog(*, refresh=False):
    path = _cache_path()
    if not refresh:
        return _cached(path)
    with _refresh_lock:
        data = _query()
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as stream:
                temporary = Path(stream.name)
                try:
                    json.dump(data, stream, ensure_ascii=False)
                    stream.close()
                    os.replace(temporary, path)
                finally:
                    temporary.unlink(missing_ok=True)
        except OSError:
            if not data.get("error"):
                return {**data, "notice": "模型目录已获取，但无法保存到本地。请检查配置目录的写入权限。"}
    return data


def validate_effort(config, *, report=False):
    config = normalize_config(config)
    if report:
        if not config["model"]:
            raise ValueError("antigravity_model_not_selected")
        report_metadata(config["model"])
    effort = config.get("reasoning_effort")
    if effort or report:
        available = catalog()
        if available.get("cached") and not available.get("error"):
            row = next((entry for entry in available["options"] if entry["value"] == config["model"]), {})
            if report and not row:
                raise ValueError("report_model_selection_invalid")
            if effort and effort not in row.get("reasoning_efforts", []):
                raise ValueError("invalid_antigravity_reasoning_effort")
    return config
