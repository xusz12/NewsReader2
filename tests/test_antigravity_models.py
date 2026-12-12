import json
from pathlib import Path
import subprocess
import sys

import pytest

import antigravity_models as models


def test_catalog_refresh_is_explicit_persisted_and_profile_scoped(tmp_path, monkeypatch):
    monkeypatch.setenv("NEWS_READER_APP_SETTINGS_PATH", str(tmp_path / "settings.json"))
    monkeypatch.setenv("GEMINI_HOME", str(tmp_path / "profile-a"))
    model = {"provider": "antigravity", "model": "gemini-test", "reasoning_effort": "low"}
    row = {"provider": "antigravity", "value": "gemini-test", "reasoning_efforts": ["low"]}
    monkeypatch.setattr(models, "_query", lambda: pytest.fail("implicit native model query"))
    assert models.catalog()["cached"] is False
    assert models.validate_effort(model) == model
    monkeypatch.setattr(models, "_query", lambda: {"options": [row], "error": "", "notice": ""})
    assert models.catalog(refresh=True)["options"] == [row]
    monkeypatch.setattr(models, "_query", lambda: pytest.fail("implicit native model query"))
    assert models.catalog()["options"] == [row]
    with pytest.raises(ValueError, match="invalid_antigravity_reasoning_effort"):
        models.validate_effort({**model, "reasoning_effort": "high"})
    assert models.normalize_config({"model": "different"}, model) == {"provider": "antigravity", "model": "different"}
    with pytest.raises(ValueError):
        models.normalize_config({"provider": "pi", "model": "wrong"})
    monkeypatch.setenv("GEMINI_HOME", str(tmp_path / "profile-b"))
    assert models.catalog()["options"] == []


def test_failed_refresh_clears_stale_models(tmp_path, monkeypatch):
    monkeypatch.setenv("NEWS_READER_APP_SETTINGS_PATH", str(tmp_path / "settings.json"))
    result = {"options": [{"provider": "antigravity", "value": "previous", "reasoning_efforts": []}], "error": ""}
    monkeypatch.setattr(models, "_query", lambda: result)
    models.catalog(refresh=True)
    result = {"options": [], "error": "oar_antigravity_auth", "notice": "登录"}
    assert models.catalog(refresh=True) == result
    assert models.catalog()["options"] == []


def test_profile_isolates_native_settings_mcp_and_history(tmp_path, monkeypatch):
    source = tmp_path / "source" / "antigravity-cli"
    source.mkdir(parents=True)
    saved = {"model": "native-model", "modelProvider": "gemini", "trustedWorkspaces": ["/original"],
             "permissions": {"allow": ["command(*)"]}, "statusLine": {"command": "irrelevant"}}
    (source / "settings.json").write_text(json.dumps(saved))
    (source / "antigravity-oauth-token").write_text("fixture")
    (source / "conversations").mkdir()
    monkeypatch.setenv("GEMINI_HOME", str(source.parent))
    if not (models.pi_models.ROOT / "node_modules/@botiverse/oar").is_dir():
        pytest.skip("OAR dependencies unavailable")
    script = "import {prepareAntigravityEnv} from './scripts/antigravity_models.mjs'; console.log(JSON.stringify(await prepareAntigravityEnv(process.argv[1])))"
    result = subprocess.run([models.pi_models.command()[0], "--input-type=module", "-e", script, str(tmp_path / "private")],
                            capture_output=True, text=True, check=True, cwd=models.pi_models.ROOT)
    env = json.loads(result.stdout)
    private = Path(env["GEMINI_HOME"]) / "antigravity-cli"
    settings = json.loads((private / "settings.json").read_text())
    assert settings["model"] == "native-model"
    assert settings["modelProvider"] == "gemini"
    assert settings["permissions"]["allow"] == []
    assert {"command(*)", "mcp(*)", "write_file(*)", "read_file(*)"} <= set(settings["permissions"]["deny"])
    assert "trustedWorkspaces" not in settings and "statusLine" not in settings
    token = private / "antigravity-oauth-token"
    assert token.read_text() == "fixture" and token.stat().st_mode & 0o777 == 0o600
    assert not (private / "conversations").exists()
    assert json.loads((source / "settings.json").read_text()) == saved


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS login keychain")
def test_web_tools_can_use_newsreader_keychain_with_gemini_api_profile(tmp_path, monkeypatch):
    if not (models.pi_models.ROOT / "node_modules/@botiverse/oar").is_dir():
        pytest.skip("OAR dependencies unavailable")
    home = tmp_path / "user"
    profile = home / ".gemini" / "antigravity-cli"
    profile.mkdir(parents=True)
    (profile / "settings.json").write_text(json.dumps({"modelProvider": "gemini"}))
    keychain = Path("Library/Keychains/login.keychain-db")
    (home / keychain).parent.mkdir(parents=True)
    (home / keychain).touch()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.delenv("GEMINI_HOME", raising=False)
    monkeypatch.delenv("DEEPSEEK_API_KEY", raising=False)
    script = "import {prepareAntigravityEnv} from './scripts/antigravity_models.mjs'; await prepareAntigravityEnv(process.argv[1],{mcpServers:['nr_web']})"
    subprocess.run([models.pi_models.command()[0], "--input-type=module", "-e", script, str(tmp_path / "private")],
                   check=True, cwd=models.pi_models.ROOT)
    assert (tmp_path / "private" / "home" / keychain).resolve() == (home / keychain).resolve()
