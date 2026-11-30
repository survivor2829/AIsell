"""TLS configuration for the private provider gateway, plus compute-credit job tags."""

from __future__ import annotations

import os
import ssl
import urllib.request

from .errors import ContentEngineError


GATEWAY_ORIGIN_ENV = "XIAOXI_PROVIDER_GATEWAY_ORIGIN"
GATEWAY_CA_ENV = "XIAOXI_PROVIDER_GATEWAY_CA_PEM"
GATEWAY_PREFIX = "/v1/provider-gateway/"


def billing_feature(task_type: str) -> str:
    task_type = str(task_type or "")
    if task_type.startswith("product_"):
        return "product_video"
    if task_type == "import_base_video":
        return "digital_human"
    return "mix"


def tag_billing(operation) -> None:
    """Mark a gateway request with the content task it belongs to. The gateway holds the
    task's charges until the task finishes and drops them if it fails."""
    from . import billing_outbox
    from .provider_usage import current_usage_context, current_usage_data_dir

    origin = os.environ.get(GATEWAY_ORIGIN_ENV, "").strip().rstrip("/")
    url = operation.full_url if isinstance(operation, urllib.request.Request) else ""
    if not origin or not url.startswith(origin + GATEWAY_PREFIX):
        return
    context = current_usage_context()
    if context.get("task_id"):
        job = billing_outbox.open_run(current_usage_data_dir(), context["task_id"])
        if job:
            # Protocol 2 promises that the outcome will be reported. Without a saved run there is no such
            # promise, and the gateway charges the call at once.
            operation.add_header("X-Xiaoxi-Billing-Job", job)
            operation.add_header("X-Xiaoxi-Billing-Protocol", "2")
        operation.add_header("X-Xiaoxi-Billing-Feature", billing_feature(context.get("task_type")))


def gateway_handlers(context) -> list:
    """Openers for our own gateway. Like the main process, connect directly: a local
    proxy or accelerator that is stopped must not block requests to our server."""
    return [urllib.request.ProxyHandler({}), urllib.request.HTTPSHandler(context=context)]


def gateway_tls_context(url: str, *, method: str = "POST"):
    """Return a verified TLS context for private gateway URLs only."""

    if os.environ.get("XIAOXI_DISABLE_PAID_CALLS") == "1" and method.upper() not in {"GET", "HEAD"}:
        raise ContentEngineError(
            "paid_calls_disabled", "本轮验收禁止外部付费调用，未提交请求。"
        )
    origin = os.environ.get(GATEWAY_ORIGIN_ENV, "").strip().rstrip("/")
    if not origin or not str(url).startswith(f"{origin}/v1/provider-gateway/"):
        return None
    ca_pem = os.environ.get(GATEWAY_CA_ENV, "").strip()
    if not ca_pem:
        raise ContentEngineError(
            "provider_gateway_tls_not_configured",
            "统一 AI 网关证书未配置，已停止请求。",
        )
    try:
        return ssl.create_default_context(cadata=ca_pem)
    except (ssl.SSLError, ValueError):
        raise ContentEngineError(
            "provider_gateway_tls_invalid",
            "统一 AI 网关证书无效，已停止请求。",
        ) from None
