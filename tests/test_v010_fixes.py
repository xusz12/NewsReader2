"""Translation catalog regressions; no real credentials or provider requests."""

import urllib

from nr import preferences
import pytest
from api_fixtures import _setup_agent_api_fixture


@pytest.mark.parametrize('saved_model', ['', 'deepseek-custom'])
def test_no_credentials_has_no_default_model_candidates(tmp_path, monkeypatch, saved_model):
    app, client, *_ = _setup_agent_api_fixture(tmp_path, monkeypatch)
    monkeypatch.delenv('DEEPSEEK_API_KEY', raising=False)
    monkeypatch.setattr(preferences, 'has_secret', lambda name: False)
    monkeypatch.setattr(preferences, 'urlopen', lambda *args, **kwargs: pytest.fail('No model lookup without credentials'))
    snapshot = preferences.deepseek_settings_snapshot(saved_model)
    assert snapshot['service']['configured'] is False
    assert snapshot['service']['used_fallback'] is False
    assert snapshot['catalog']['source'] == 'unavailable'
    options = snapshot['catalog']['options']
    assert [option['value'] for option in options] == ([saved_model] if saved_model else [])
    assert all(option['source'] == 'saved' for option in options)
    assert client.post('/api/settings/apis/deepseek/models', json={}).json['error'] == 'missing_api_key'


def test_settings_read_and_save_use_local_catalog_until_explicit_refresh(tmp_path, monkeypatch):
    _, client, *_ = _setup_agent_api_fixture(tmp_path, monkeypatch)
    monkeypatch.setenv("DEEPSEEK_API_KEY", "sk-fixture-deepseek")
    calls = []

    def offline(request, timeout):
        calls.append(request.full_url)
        raise urllib.error.URLError("offline")

    monkeypatch.setattr(preferences, "urlopen", offline)
    for response in (client.get("/api/settings"), client.put("/api/settings", json={"llm": {}})):
        assert response.status_code == 200
        assert response.json["api_status"]["deepseek"]["models_endpoint_reachable"] is None
        assert response.json["model_catalogs"]["translation"]["options"]
    assert calls == []
    assert client.post("/api/settings/apis/deepseek/models").status_code == 502
    assert calls == [preferences.DEEPSEEK_MODELS_URL]


def test_removing_credentials_clears_candidates(tmp_path, monkeypatch):
    app, client, *_ = _setup_agent_api_fixture(tmp_path, monkeypatch)
    monkeypatch.delenv('DEEPSEEK_API_KEY', raising=False)
    secrets = {'DEEPSEEK_API_KEY': 'sk-isolated-test-key'}
    monkeypatch.setattr(preferences, 'has_secret', lambda name: name in secrets)
    monkeypatch.setattr(preferences, 'read_secret', lambda name: secrets.get(name, ''))
    monkeypatch.setattr(preferences, 'delete_secret', lambda name: secrets.pop(name, None))
    monkeypatch.setattr(preferences, 'pi_chat_settings_snapshot', lambda *args: {'service': {}, 'catalog': {}})
    monkeypatch.setattr(preferences, 'urlopen', lambda *args, **kwargs: (_ for _ in ()).throw(urllib.error.URLError('offline')))
    assert len(preferences.deepseek_settings_snapshot('')['catalog']['options']) == 2
    response = client.delete('/api/settings/secrets/deepseek')
    assert response.status_code == 200
    assert response.json['api_status']['deepseek']['configured'] is False
    assert response.json['model_catalogs']['translation']['options'] == []
