"""Managed HTTP model providers and their native connection probes.

TypeSafe contracts: https://docs.typesafe.ai/api/system-one and /api/list-models.
Credentials stay in the existing environment/Keychain store, never in settings.
"""
from __future__ import annotations

import json
import math
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from uuid import uuid4

import decision_protocol


# urllib applies this to blocking socket operations, including HTTPS handshakes.
MODEL_CATALOG_TIMEOUT_SECONDS = 25


def client_headers(provider: str, *, session_id: str = "") -> dict[str, str]:
    headers = {"User-Agent": "news-reader-settings/1.0"}
    if provider == "opencode-go":
        headers["x-opencode-session"] = session_id or f"newsreader-{uuid4()}"
    return headers


def request_headers(api_key: str, provider: str = "") -> dict[str, str]:
    # OpenCode rejects urllib's default client signature with Cloudflare 1010.
    # Identify this application, consistently with the existing DeepSeek client.
    auth = {"x-goog-api-key": api_key} if provider == "gemini-decisions" else {"Authorization": f"Bearer {api_key}"}
    return {**auth, "Accept": "application/json", **client_headers(provider)}


def http_error_details(error) -> dict:
    """Translate known upstream errors without returning arbitrary response text."""
    try:
        payload = json.loads(error.read(8192).decode("utf-8"))
    except (OSError, ValueError, TypeError, AttributeError):
        payload = {}
    finally:
        error.close()
    payload = payload if isinstance(payload, dict) else {}
    nested = payload.get("error")
    nested = nested if isinstance(nested, dict) else {}
    codes = [nested.get("type"), nested.get("code"), payload.get("error_name"), payload.get("error_code")]
    google_details = nested.get("details")
    if isinstance(google_details, list):
        codes.extend(detail.get("reason") for detail in google_details if isinstance(detail, dict)
                     and detail.get("@type") == "type.googleapis.com/google.rpc.ErrorInfo")
    known = {
        "API_KEY_INVALID": ("authentication_failed", "密钥鉴权失败，请检查密钥是否有效。"),
        "FreeUsageLimitError": ("free_usage_limit", "免费模型的使用限制已触发。请在 OpenCode 控制台检查免费额度与访问限制，或选择支持外部应用调用的模型。"),
        "FreeTierError": ("free_model_restricted", "所选免费模型仅允许在 OpenCode 内使用，第三方应用不可调用。请选择支持外部调用的文本模型。"),
        "GoUsageLimitError": ("subscription_limit", "OpenCode Go 的用量限制已触发。请在控制台检查用量与恢复时间。"),
        "MonthlyLimitError": ("budget_limit", "账户的月度消费上限已达到。请在服务商控制台检查消费限制。"),
        "InsufficientBalanceError": ("insufficient_balance", "账户可用余额不足。请在服务商控制台检查余额。"),
        "insufficient_quota": ("insufficient_quota", "账户可用额度不足。请在服务商控制台检查额度与用量限制。"),
        "quota_exceeded": ("insufficient_quota", "账户可用额度不足。请在服务商控制台检查额度与用量限制。"),
        "RateLimitError": ("rate_limit", "服务端请求频率限制已触发。请稍后重试。"),
        "rate_limit_error": ("rate_limit", "服务端请求频率限制已触发。请稍后重试。"),
        "rate_limit_exceeded": ("rate_limit", "服务端请求频率限制已触发。请稍后重试。"),
        "browser_signature_banned": ("client_blocked", "服务端拒绝了客户端标识，请检查应用版本与请求配置。"),
    }
    reason, message = "http_error", ""
    for code in codes:
        if isinstance(code, str) and code in known:
            reason, message = known[code]
            break
    else:
        reason, message = {
            401: ("authentication_failed", "密钥鉴权失败，请检查密钥是否有效。"),
            402: ("billing_required", "服务端要求检查计费配置，请在控制台确认余额与可用额度。"),
            403: ("access_denied", "服务端拒绝访问，请检查所选模型、账户权限及客户端限制。"),
            429: ("usage_limited", "服务端限制了请求，可能涉及请求频率或使用额度。请查看服务商控制台；当前响应未说明具体原因。"),
        }.get(error.code, (reason, message))

    result = {"upstream_status": error.code, "reason": reason, "message": message}
    headers = error.headers or {}
    value = headers.get("Retry-After")
    seconds = None
    if value:
        try:
            seconds = float(value)
        except (ValueError, TypeError):
            try:
                deadline = parsedate_to_datetime(value)
                seconds = (deadline - datetime.now(timezone.utc)).total_seconds()
            except (ValueError, TypeError, OverflowError):
                pass
    elif headers.get("retry-after-ms"):
        try:
            seconds = float(headers["retry-after-ms"]) / 1000
        except (ValueError, TypeError):
            pass
    if seconds is not None and math.isfinite(seconds) and 0 <= seconds <= 365 * 86400:
        seconds = max(1, math.ceil(seconds))
        result["retry_after_seconds"] = seconds
        wait = f"{seconds} 秒" if seconds < 60 else f"{math.ceil(seconds / 60)} 分钟"
        result["message"] += f"服务端建议等待 {wait} 后再试。"
    return result


API_PROVIDERS = {
    "deepseek": {
        "label": "DeepSeek", "secret_name": "DEEPSEEK_API_KEY",
        "models_url": "https://api.deepseek.com/models",
        "test_url": "https://api.deepseek.com/beta/chat/completions",
        "translation_base_url": "https://api.deepseek.com/beta",
        "model_path": "llm.translation.model",
        "description": "用于正文翻译、中文精读、X 评论总结及旧版标签。Pi、DSH 和 Antigravity 的联网搜索与网页抓取共用此密钥，按成功请求单独计费。",
        "fallback": "正文翻译与精读按上方顺序切换 API，全部失败后可尝试选定的 Pi、DSH 或 Antigravity。原文保留，可重新翻译。X 评论总结及旧版功能仍单独使用 DeepSeek。",
    },
    "jev": {
        "label": "Jev", "secret_name": "TYPESAFE_API_KEY",
        "models_url": "https://api.typesafe.ai/v1/models",
        "test_url": "https://api.typesafe.ai/v1/systemone",
        "model_path": "api_models.jev.model", "default_model": "jev-latest",
        "description": "TypeSafe 的判断模型，用于新闻分类、主题新闻归属和重要进展筛选。",
        "fallback": "临时错误自动退避重试，限流时降低并发；密钥失效时暂停等待修复。已有分类与主题内容保留，未分类新闻仍可在「全部」阅读；仅在开启自动备用时切换判断服务。",
    },
    "openai-decisions": {
        "label": "OpenAI Decisions", "secret_name": "OPENAI_API_KEY",
        "models_url": "https://api.openai.com/v1/models",
        "test_url": "https://api.openai.com/v1/decisions",
        "model_path": "api_models.openai-decisions.model", "default_model": "gpt-6-luna",
        "description": "用于新闻分类、主题新闻归属和重要进展筛选；在上方选择判断服务后保存生效。当前支持 gpt-6-luna，使用独立的 OpenAI API 密钥。",
        "fallback": "临时错误退避重试，限流时降低并发；凭据或额度问题暂停。保留已有结果；仅在开启自动备用时切换判断服务。",
        "docs_url": "https://developers.openai.com/api/docs/guides/decisions",
    },
    "gemini-decisions": {
        "label": "Gemini Decision 1", "secret_name": "GEMINI_API_KEY",
        "models_url": f"https://generativelanguage.googleapis.com/v1beta/models/{decision_protocol.GEMINI_MODEL}",
        "test_url": "https://generativelanguage.googleapis.com/v1beta/decisions",
        "model_path": "api_models.gemini-decisions.model", "default_model": decision_protocol.GEMINI_MODEL,
        "description": "使用 Gemini API 密钥判断新闻分类、主题归属、重要进展和个性化推荐。",
        "fallback": "开启自动备用后，首选服务暂不可用时按顺序尝试已配置的判断服务。",
        "docs_url": "https://aistudio.google.com/api-reference/decisions",
    },
    "opencode-go": {
        # Reuse the original managed key slot when replacing the OpenCode card.
        "label": "OpenCode Go 订阅", "secret_name": "OPENCODE_API_KEY",
        "models_url": "https://opencode.ai/inference/go/v1/models",
        "test_url": "https://opencode.ai/inference/go/openai/v1/chat/completions",
        "translation_base_url": "https://opencode.ai/inference/go/openai/v1",
        "model_path": "api_models.opencode-go.model", "default_model": "",
        "description": "使用 Go 订阅完成新闻正文翻译与精读。沿用原 OpenCode 分区保存的密钥与模型；密钥须属于已开通 Go 的账户。可在上方设为首选翻译服务。Pi 功能使用 Pi 自身的登录配置。",
        "fallback": "订阅额度不足或调用失败时，按上方开关尝试 DeepSeek 及选定的 Pi、DSH 或 Antigravity 后备。目录只显示适用于此翻译接口的非免费订阅模型。",
        "docs_url": "https://opencode.ai/v2/docs/console/go/",
    },
}

TRANSLATION_PROVIDERS = tuple(provider for provider, config in API_PROVIDERS.items() if config.get("translation_base_url"))
TRANSLATION_FALLBACK_RUNTIMES = ("pi", "dsh", "antigravity")


def canonical_provider(provider: str) -> str:
    """Old HTTP settings/routes now refer to the Go subscription entry."""
    value = (provider or "").strip().lower()
    return "opencode-go" if value == "opencode" else value


def normalize_translation(value: object, *, defaults: dict | None = None) -> dict:
    if not isinstance(value, dict):
        raise ValueError("invalid_llm_settings")
    result = {"provider": "deepseek", "model": "", "fallback_enabled": True, "pi_fallback_enabled": True, "fallback_runtime": "pi"}
    result.update({key: val for key, val in (defaults or {}).items() if key in result})
    result.update({key: val for key, val in value.items() if key in result})
    provider, model = result["provider"], result["model"]
    if not isinstance(provider, str) or canonical_provider(provider) not in TRANSLATION_PROVIDERS:
        raise ValueError("unsupported_translation_provider")
    if not isinstance(model, str) or len(model.strip()) > 120 or any(ord(c) < 32 for c in model):
        raise ValueError("invalid_translation_model")
    if result["fallback_runtime"] not in TRANSLATION_FALLBACK_RUNTIMES:
        raise ValueError("invalid_translation_fallback")
    for key in ("fallback_enabled", "pi_fallback_enabled"):
        if type(result[key]) is not bool:
            raise ValueError("invalid_translation_fallback")
    result.update(provider=canonical_provider(provider), model=model.strip())
    return result


def normalize_api_models(value: object, *, defaults: dict | None = None) -> dict:
    if not isinstance(value, dict):
        raise ValueError("invalid_api_models")
    normalized = {}
    legacy = value.get("opencode", (defaults or {}).get("opencode", {}))
    if not isinstance(legacy, dict):
        raise ValueError("invalid_api_models")
    legacy_model = legacy.get("model", "")
    if not isinstance(legacy_model, str) or len(legacy_model.strip()) > 120 or any(ord(c) < 32 for c in legacy_model):
        raise ValueError("invalid_model")
    for provider in API_PROVIDERS:
        if provider == "deepseek":
            continue  # Keep the existing translation setting as the single source.
        config = value.get(provider, {})
        if not isinstance(config, dict):
            raise ValueError("invalid_api_models")
        model = config.get("model", (defaults or {}).get(provider, {}).get("model", ""))
        if not isinstance(model, str) or len(model.strip()) > 120 or any(ord(c) < 32 for c in model):
            raise ValueError("invalid_model")
        # Existing explicit Go selections win. An empty newly added Go entry
        # migrates the old model; the normalized result no longer has that alias.
        if provider == "opencode-go" and not model.strip():
            model = legacy_model
        if provider in decision_protocol.SUPPORTED_MODELS and model.strip() and model.strip() not in decision_protocol.SUPPORTED_MODELS[provider]:
            raise ValueError("unsupported_decision_model")
        normalized[provider] = {"model": model.strip()}
    return normalized


def is_hidden_model(provider: str, model: str, metadata: dict | None = None) -> bool:
    """Hide OpenCode free models from catalogs; preserve explicit saved settings."""
    if provider not in {"opencode", "opencode-go"}:
        return False
    name = (model or "").strip().lower().rsplit("/", 1)[-1]
    if name.endswith("-free") or name == "big-pickle":
        return True
    cost = (metadata or {}).get("cost")
    if not isinstance(cost, dict):
        return False
    # Console and Pi expose prices in different public metadata shapes.
    text_cost = cost.get("text")
    prices = [text_cost.get(direction) for direction in ("input", "output")] if isinstance(text_cost, dict) else []
    prices = [item.get("price") if isinstance(item, dict) else None for item in prices] if prices else [cost.get("input"), cost.get("output")]
    return all(type(price) in (int, float) and price == 0 for price in prices)


def parse_model_options(provider: str, payload: object) -> list[dict]:
    if not isinstance(payload, dict):
        return []
    if provider == "gemini-decisions":
        model = decision_protocol.GEMINI_MODEL
        return [{"value": model, "label": model, "source": "official"}] if payload.get("name") == f"models/{model}" else []
    rows = payload.get("models" if provider == "jev" else "data")
    if not isinstance(rows, list):
        return []
    result, seen = [], set()
    for row in rows:
        name = row.get("name" if provider == "jev" else "id") if isinstance(row, dict) else None
        if not isinstance(name, str) or not name.strip() or name.strip() in seen:
            continue
        name = name.strip()
        seen.add(name)
        if provider in decision_protocol.SUPPORTED_MODELS and name not in decision_protocol.SUPPORTED_MODELS[provider]:
            continue
        if is_hidden_model(provider, name, row):
            continue
        # These HTTP translation clients use Chat Completions. Pi has its own
        # catalog and supports other API families; do not filter that catalog.
        if provider in {"opencode", "opencode-go"} and isinstance(row.get("api"), dict):
            if "chat-completions" not in row["api"]:
                continue
        result.append({"value": name, "label": name, "source": "official"})
    return result


def probe_payload(provider: str, model: str) -> dict:
    if provider in decision_protocol.PROVIDERS:
        return decision_protocol.request_payload(provider, model, "The sky is blue.", {
            "connection_check": {"type": "noul", "instructions": "Does the text mention the sky?"},
        })
    return {"model": model, "messages": [{"role": "user", "content": "Reply OK."}],
            "max_tokens": 128 if provider in {"opencode", "opencode-go"} else 16}


def valid_probe_response(provider: str, payload: object) -> bool:
    if not isinstance(payload, dict) or payload.get("error"):
        return False
    if provider in decision_protocol.SUPPORTED_MODELS:
        try:
            decision_protocol.normalize_response(provider, payload, {"connection_check": {"type": "noul"}})
        except ValueError:
            return False
        return True
    if provider == "jev":
        answers = payload.get("answers")
        answer = answers.get("connection_check") if isinstance(answers, dict) else None
        return isinstance(answer, dict) and answer.get("type") == "noul" and decision_protocol.probability(answer.get("noul"))
    choices = payload.get("choices")
    if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
        return False
    message = choices[0].get("message")
    if not isinstance(message, dict):
        return False
    # Reasoning models may exhaust this small probe's budget before final text.
    return any(isinstance(message.get(key), str) and message[key].strip()
               for key in ("content", "reasoning_content"))
