from __future__ import annotations

import llm_client
import json
import sys
import types

import pytest


def _install_fake_openai(monkeypatch, create_impl):
    class FakeOpenAI:
        def __init__(self, api_key=None, base_url=None, max_retries=0, default_headers=None):
            self.chat = types.SimpleNamespace(
                completions=types.SimpleNamespace(create=create_impl)
            )
            self.responses = types.SimpleNamespace(create=create_impl)

    fake_module = types.SimpleNamespace(OpenAI=FakeOpenAI)
    monkeypatch.setitem(sys.modules, "openai", fake_module)


@pytest.mark.parametrize("fails", [False, True])
def test_twitter_comment_client_closes_on_success_and_failure(monkeypatch, fails):
    monkeypatch.setenv("DEEPSEEK_API_KEY", "fixture")
    closed = []

    def create(**kwargs):
        if fails:
            raise RuntimeError("offline")
        function = types.SimpleNamespace(arguments=json.dumps({"summary_text": "评论摘要"}))
        message = types.SimpleNamespace(tool_calls=[types.SimpleNamespace(function=function)])
        return types.SimpleNamespace(model="fixture", choices=[types.SimpleNamespace(message=message)])

    _install_fake_openai(monkeypatch, create)
    monkeypatch.setattr(sys.modules["openai"].OpenAI, "close", lambda self: closed.append(self), raising=False)
    args = dict(title="标题", source="X", comments_text="评论", comment_count=1, model="fixture")
    if fails:
        with pytest.raises(llm_client.LLMClientError, match="DEEPSEEK_CALL_FAILED"):
            llm_client.generate_twitter_comments_summary(**args)
    else:
        assert llm_client.generate_twitter_comments_summary(**args)["summary_text"] == "评论摘要"
    assert len(closed) == 1


def test_generate_article_ai_success(monkeypatch):
    monkeypatch.setenv("DEEPSEEK_API_KEY", "fake-key")

    arguments = json.dumps(
        {
            "key_points_zh": ["要点一", "要点二", "要点三"],
            "conclusion_zh": "一句话结论",
            "body_zh": "中" * 260,
        },
        ensure_ascii=False,
    )

    called = {}

    def create_impl(**kwargs):
        called.update(kwargs)
        tool_call = types.SimpleNamespace(
            function=types.SimpleNamespace(arguments=arguments)
        )
        msg = types.SimpleNamespace(tool_calls=[tool_call])
        choice = types.SimpleNamespace(message=msg)
        return types.SimpleNamespace(model="deepseek-v4-flash", choices=[choice])

    _install_fake_openai(monkeypatch, create_impl)

    out = llm_client.generate_article_ai(
        title="Test Title",
        source="Reuters",
        content="English body " * 50,
    )
    assert out["model"] == "deepseek-v4-flash"
    assert out["conclusion_zh"] == "一句话结论"
    assert out["key_points_zh"] == ["要点一", "要点二", "要点三"]
    assert len(out["body_zh"]) >= 200
    assert called["model"] == "deepseek-v4-flash"
    assert called["extra_body"] == {"thinking": {"type": "disabled"}}


def test_generate_article_ai_invalid_tool_payload(monkeypatch):
    monkeypatch.setenv("DEEPSEEK_API_KEY", "fake-key")

    def create_impl(**kwargs):
        tool_call = types.SimpleNamespace(
            function=types.SimpleNamespace(arguments='{"oops": 1}')
        )
        msg = types.SimpleNamespace(tool_calls=[tool_call])
        choice = types.SimpleNamespace(message=msg)
        return types.SimpleNamespace(model="deepseek-v4-flash", choices=[choice])

    _install_fake_openai(monkeypatch, create_impl)

    with pytest.raises(llm_client.LLMClientError) as exc:
        llm_client.generate_article_ai(
            title="Test Title",
            source="Reuters",
            content="English body " * 50,
        )
    assert "INVALID_KEY_POINTS" in str(exc.value)


def test_generate_article_ai_reads_key_from_keychain(monkeypatch):
    monkeypatch.delenv("DEEPSEEK_API_KEY", raising=False)

    arguments = json.dumps(
        {
            "key_points_zh": ["要点一", "要点二", "要点三"],
            "conclusion_zh": "一句话结论",
            "body_zh": "中" * 260,
        },
        ensure_ascii=False,
    )

    def create_impl(**kwargs):
        tool_call = types.SimpleNamespace(
            function=types.SimpleNamespace(arguments=arguments)
        )
        msg = types.SimpleNamespace(tool_calls=[tool_call])
        choice = types.SimpleNamespace(message=msg)
        return types.SimpleNamespace(model="deepseek-v4-flash", choices=[choice])

    _install_fake_openai(monkeypatch, create_impl)

    monkeypatch.setattr(llm_client, "read_secret", lambda name: "keychain-secret")
    out = llm_client.generate_article_ai(
        title="Test Title",
        source="Reuters",
        content="English body " * 50,
    )
    assert out["model"] == "deepseek-v4-flash"


def test_generate_article_ai_uses_configured_model_and_fallback(monkeypatch):
    monkeypatch.setenv("DEEPSEEK_API_KEY", "fake-key")
    monkeypatch.setenv("NEWS_READER_LLM_MODEL", "deepseek-v4-pro")

    arguments = json.dumps(
        {
            "key_points_zh": ["要点一", "要点二", "要点三"],
            "conclusion_zh": "一句话结论",
            "body_zh": "中" * 260,
        },
        ensure_ascii=False,
    )

    called = {}

    def create_impl(**kwargs):
        called.update(kwargs)
        tool_call = types.SimpleNamespace(
            function=types.SimpleNamespace(arguments=arguments)
        )
        msg = types.SimpleNamespace(tool_calls=[tool_call])
        choice = types.SimpleNamespace(message=msg)
        return types.SimpleNamespace(model=None, choices=[choice])

    _install_fake_openai(monkeypatch, create_impl)

    out = llm_client.generate_article_ai(
        title="Test Title",
        source="Reuters",
        content="English body " * 50,
    )
    assert called["model"] == "deepseek-v4-pro"
    assert called["extra_body"] == {"thinking": {"type": "disabled"}}
    assert out["model"] == "deepseek-v4-pro"


def test_generate_article_ai_accepts_short_chinese_body(monkeypatch):
    monkeypatch.setenv("DEEPSEEK_API_KEY", "fake-key")
    arguments = json.dumps(
        {
            "key_points_zh": ["要点一", "要点二", "要点三"],
            "conclusion_zh": "一句话结论",
            "body_zh": "该快讯较短，但中文翻译完整。",
        },
        ensure_ascii=False,
    )

    def create_impl(**kwargs):
        tool_call = types.SimpleNamespace(
            function=types.SimpleNamespace(arguments=arguments)
        )
        msg = types.SimpleNamespace(tool_calls=[tool_call])
        choice = types.SimpleNamespace(message=msg)
        return types.SimpleNamespace(model="deepseek-v4-flash", choices=[choice])

    _install_fake_openai(monkeypatch, create_impl)

    out = llm_client.generate_article_ai(
        title="Short Brief",
        source="Reuters",
        content="Short english brief.",
    )
    assert out["body_zh"] == "该快讯较短，但中文翻译完整。"


def test_generate_body_translation_only_disables_deepseek_thinking(monkeypatch):
    monkeypatch.setenv("DEEPSEEK_API_KEY", "fake-key")
    arguments = json.dumps({"body_zh": "这是完整的推文正文翻译。"}, ensure_ascii=False)
    called = {}

    def create_impl(**kwargs):
        called.update(kwargs)
        tool_call = types.SimpleNamespace(
            function=types.SimpleNamespace(arguments=arguments)
        )
        msg = types.SimpleNamespace(tool_calls=[tool_call])
        choice = types.SimpleNamespace(message=msg)
        return types.SimpleNamespace(model="deepseek-v4-flash", choices=[choice])

    _install_fake_openai(monkeypatch, create_impl)

    out = llm_client.generate_body_translation_only(
        title="Tweet",
        source="Twitter/X",
        content="English tweet body.",
    )
    assert out["body_zh"] == "这是完整的推文正文翻译。"
    assert out["key_points_zh"] == []
    assert out["conclusion_zh"] == ""
    assert called["model"] == "deepseek-v4-flash"
    assert called["extra_body"] == {"thinking": {"type": "disabled"}}


def test_generate_article_ai_rejects_non_chinese_body(monkeypatch):
    monkeypatch.setenv("DEEPSEEK_API_KEY", "fake-key")
    arguments = json.dumps(
        {
            "key_points_zh": ["要点一", "要点二", "要点三"],
            "conclusion_zh": "一句话结论",
            "body_zh": "This is still English.",
        },
        ensure_ascii=False,
    )

    def create_impl(**kwargs):
        tool_call = types.SimpleNamespace(
            function=types.SimpleNamespace(arguments=arguments)
        )
        msg = types.SimpleNamespace(tool_calls=[tool_call])
        choice = types.SimpleNamespace(message=msg)
        return types.SimpleNamespace(model="deepseek-v4-flash", choices=[choice])

    _install_fake_openai(monkeypatch, create_impl)

    with pytest.raises(llm_client.LLMClientError) as exc:
        llm_client.generate_article_ai(
            title="Short Brief",
            source="Reuters",
            content="Short english brief.",
        )
    assert str(exc.value) == "INVALID_BODY_ZH"
