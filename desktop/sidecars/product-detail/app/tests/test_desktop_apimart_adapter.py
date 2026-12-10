from __future__ import annotations

import base64
import io
import ssl
import urllib.error
from pathlib import Path

import pytest

import ai_image_apimart as adapter
import provider_transport


@pytest.mark.parametrize("trusted", [True, False])
def test_not_sent_requires_trusted_gateway_transport_receipt(monkeypatch, trusted):
    root = "https://gateway.invalid/v1/provider-gateway"
    monkeypatch.setattr(adapter, "_gateway_receipt_base", lambda: root if trusted else "")
    headers = {"X-Xiaoxi-Error-Origin": "gateway_transport", "X-Xiaoxi-Request-Not-Sent": "1"}
    def fail(*args, **kwargs):
        raise urllib.error.HTTPError(root+"/apimart/images/generations", 503, "unavailable", headers, io.BytesIO(b'{"_gateway_request_not_sent":true}'))
    monkeypatch.setattr(adapter, "_open_apimart", fail)
    code, body = adapter._http_post_json(root+"/apimart/images/generations", {}, "test")
    assert code == 503
    assert body.get("_gateway_request_not_sent", False) is trusted


def test_gateway_tls_is_verified_and_only_applies_to_gateway_requests(monkeypatch):
    origin = "https://gateway.invalid"
    gateway_url = origin + "/v1/provider-gateway/apimart/tasks/example"
    pem = (Path(__file__).resolve().parents[4] / "src/main/cloud-test-ca.crt").read_text()
    monkeypatch.setenv("XIAOXI_PROVIDER_GATEWAY_ORIGIN", origin)
    monkeypatch.setenv("XIAOXI_PROVIDER_GATEWAY_CA_PEM", pem)
    opener = adapter._build_apimart_opener(gateway_url, direct=True)
    handler = next(item for item in opener.handlers if isinstance(item, adapter.urllib.request.HTTPSHandler))
    assert handler._context.check_hostname is True
    assert handler._context.verify_mode == ssl.CERT_REQUIRED
    assert ssl.PEM_cert_to_DER_cert(pem) in handler._context.get_ca_certs(binary_form=True)
    for url in ("https://api.apimart.ai/v1/tasks/example", origin + ".other/v1/provider-gateway/a",
                origin + "/cdn/result.png"):
        assert provider_transport.gateway_tls_context(url) is None
    redirect = next(item for item in opener.handlers if isinstance(item, provider_transport._GatewayNoRedirect))
    with pytest.raises(urllib.error.HTTPError):
        redirect.redirect_request(adapter.urllib.request.Request(gateway_url), None, 302, "redirect", {}, "https://other.invalid/")
    monkeypatch.delenv("XIAOXI_PROVIDER_GATEWAY_CA_PEM")
    with pytest.raises(ValueError, match="证书未配置"):
        provider_transport.build_provider_opener(gateway_url, proxies={})


@pytest.fixture(autouse=True)
def _configured_adapter(monkeypatch):
    monkeypatch.setenv("REFINE_API_BASE_URL", "https://provider.invalid/v1")
    monkeypatch.setattr(adapter.time, "sleep", lambda _seconds: None)
    with adapter._UPLOAD_CACHE_LOCK:
        adapter._UPLOAD_CACHE.clear()
    yield
    with adapter._UPLOAD_CACHE_LOCK:
        adapter._UPLOAD_CACHE.clear()


def _png_data_url() -> str:
    return "data:image/png;base64," + base64.b64encode(b"fake-png-bytes").decode("ascii")


def test_data_url_upload_is_reused_and_generation_uses_provider_url(monkeypatch):
    upload_calls = []
    generation_payloads = []

    def fake_upload(url, image_bytes, mime, filename, api_key, timeout=60):
        upload_calls.append((url, image_bytes, mime, filename, api_key, timeout))
        return 200, {"url": "https://cdn.invalid/reference.png"}

    def fake_post(url, payload, api_key, timeout=60):
        generation_payloads.append((url, payload, api_key, timeout))
        return 200, {"code": 200, "data": [{"task_id": "task-upload-1"}]}

    monkeypatch.setattr(adapter, "_http_post_image_upload", fake_upload)
    monkeypatch.setattr(adapter, "_http_post_json", fake_post)
    value = _png_data_url()
    assert adapter.submit_image_task("prompt", value, "secret") == "task-upload-1"
    assert adapter.submit_image_task("prompt", value, "secret") == "task-upload-1"

    assert len(upload_calls) == 1
    assert len(generation_payloads) == 2
    payload = generation_payloads[0][1]
    assert payload["model"] == "gpt-image-2"
    assert payload["resolution"] == "1k"
    assert payload["image_urls"] == ["https://cdn.invalid/reference.png"]
    assert "thinking" not in payload
    assert "reasoning_effort" not in payload
    assert value not in str(payload)
    # A new-task preflight must exercise today's upload route, not a 71h cache hit.
    assert adapter.upload_data_url(value, "secret", force_refresh=True) == "https://cdn.invalid/reference.png"
    assert len(upload_calls) == 2
    assert adapter.upload_data_url(value, "secret") == "https://cdn.invalid/reference.png"
    assert len(upload_calls) == 2


def test_reference_upload_keeps_saved_proxy_route_then_falls_back_to_direct(monkeypatch):
    attempts = []

    class FakeResponse:
        status = 200

        def read(self):
            return b'{"url":"https://cdn.invalid/reference.png"}'

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

    class FakeOpener:
        def __init__(self, route):
            self.route = route

        def open(self, _request, timeout):
            attempts.append((self.route, timeout))
            if self.route == "system-proxy":
                raise urllib.error.URLError(OSError(10060, "synthetic connect timeout"))
            return FakeResponse()

    def fake_build_opener(proxy_handler):
        route = "system-proxy" if proxy_handler.proxies else "direct"
        return FakeOpener(route)

    monkeypatch.setattr(adapter, "_APIMART_PROXY_SETTINGS", {
        "https": "http://proxy.invalid:7890",
    })
    monkeypatch.setattr(adapter.urllib.request, "build_opener", fake_build_opener)

    assert adapter.upload_data_url(_png_data_url(), "secret") == "https://cdn.invalid/reference.png"
    assert attempts == [("system-proxy", 60), ("direct", 60)]


def test_reference_upload_transport_failure_does_not_submit_generation(monkeypatch):
    attempts = []
    generation_calls = []

    class FailingOpener:
        def __init__(self, route):
            self.route = route

        def open(self, _request, timeout):
            attempts.append((self.route, timeout))
            raise urllib.error.URLError(OSError(10060, "synthetic connect timeout"))

    def fake_build_opener(proxy_handler):
        route = "system-proxy" if proxy_handler.proxies else "direct"
        return FailingOpener(route)

    def unexpected_generation(*_args, **_kwargs):
        generation_calls.append(True)
        raise AssertionError("generation must not be submitted after upload failure")

    monkeypatch.setattr(adapter, "_APIMART_PROXY_SETTINGS", {
        "https": "http://proxy.invalid:7890",
    })
    monkeypatch.setattr(adapter.urllib.request, "build_opener", fake_build_opener)
    monkeypatch.setattr(adapter, "_http_post_json", unexpected_generation)

    with pytest.raises(adapter.APIMartReferenceUploadTransportError) as caught:
        adapter.submit_image_task("prompt", _png_data_url(), "secret")

    assert "未提交生图任务" in str(caught.value)
    assert attempts == [("system-proxy", 60), ("direct", 60)]
    assert generation_calls == []


def test_direct_reference_route_is_reused_for_submit_and_poll(monkeypatch):
    calls = []

    def fake_upload(url, image_bytes, mime, filename, api_key, timeout=60, *, direct=False):
        calls.append(("upload", direct))
        if not direct:
            raise urllib.error.URLError(OSError(10060, "synthetic proxy timeout"))
        return 200, {"url": "https://cdn.invalid/reference.png"}

    def fake_post(url, payload, api_key, timeout=30, *, direct=False):
        calls.append(("submit", direct))
        return 200, {"data": {"task_id": "task-direct-route-1"}}

    def fake_get(url, api_key, timeout=30, *, direct=False):
        calls.append(("poll", direct))
        return {
            "data": {
                "status": "completed",
                "result": {"images": [{"url": "https://cdn.invalid/result.png"}]},
            }
        }

    monkeypatch.setattr(adapter, "_APIMART_PROXY_SETTINGS", {
        "https": "http://proxy.invalid:7890",
    })
    monkeypatch.setattr(adapter, "_http_post_image_upload", fake_upload)
    monkeypatch.setattr(adapter, "_http_post_json", fake_post)
    monkeypatch.setattr(adapter, "_http_get_json", fake_get)

    assert (
        adapter.default_api_call("prompt", _png_data_url(), "secret")
        == "https://cdn.invalid/result.png"
    )
    assert calls == [
        ("upload", False),
        ("upload", True),
        ("submit", True),
        ("poll", True),
    ]


def test_submit_503_is_outcome_unknown_without_retry(monkeypatch):
    calls = []

    def fake_post(url, payload, api_key, timeout=60):
        calls.append(payload)
        return 503, {"error": {"message": "temporarily unavailable"}}

    monkeypatch.setattr(adapter, "_http_post_json", fake_post)
    with pytest.raises(adapter.APIMartOutcomeUnknown):
        adapter.submit_image_task("prompt", None, "secret")
    assert len(calls) == 1


@pytest.mark.parametrize(
    "response",
    [
        (200, {"data": []}),
        (500, {"error": {"message": "server error"}}),
    ],
)
def test_submit_2xx_without_task_or_5xx_is_outcome_unknown(monkeypatch, response):
    calls = []

    def fake_post(url, payload, api_key, timeout=60):
        calls.append(payload)
        return response

    monkeypatch.setattr(adapter, "_http_post_json", fake_post)
    with pytest.raises(adapter.APIMartOutcomeUnknown):
        adapter.submit_image_task("prompt", None, "secret")
    assert len(calls) == 1


def test_submit_explicit_4xx_is_definite_failure(monkeypatch):
    calls = []

    def fake_post(url, payload, api_key, timeout=60):
        calls.append(payload)
        return 400, {"error": {"message": "invalid request"}}

    monkeypatch.setattr(adapter, "_http_post_json", fake_post)
    with pytest.raises(adapter.APIMartError) as caught:
        adapter.submit_image_task("prompt", None, "secret")
    assert not isinstance(caught.value, adapter.APIMartOutcomeUnknown)
    assert len(calls) == 1



def test_submit_refused_for_supplier_balance_says_api_balance(monkeypatch):
    def fake_post(url, payload, api_key, timeout=60):
        return 402, {"error": {"code": "insufficient_user_quota", "message": "quota"}}

    monkeypatch.setattr(adapter, "_http_post_json", fake_post)
    with pytest.raises(adapter.APIMartNotSubmitted) as caught:
        adapter.submit_image_task("prompt", None, "secret")
    assert "API余额不足" in str(caught.value)

def test_ambiguous_submit_response_is_not_retried(monkeypatch):
    calls = []

    def fail_post(url, payload, api_key, timeout=60):
        calls.append(payload)
        raise TimeoutError("synthetic timeout")

    monkeypatch.setattr(adapter, "_http_post_json", fail_post)
    with pytest.raises(adapter.APIMartOutcomeUnknown) as caught:
        adapter.submit_image_task("prompt", None, "secret")
    assert caught.value.task_id == ""
    assert len(calls) == 1


def test_poll_uses_same_task_and_parses_current_result_shape(monkeypatch):
    seen = []

    def fake_get(url, api_key, timeout=30):
        seen.append((url, api_key))
        return {
            "data": {
                "status": "completed",
                "result": {"images": [{"url": ["https://cdn.invalid/result.png"]}]},
            }
        }

    monkeypatch.setattr(adapter, "_http_get_json", fake_get)
    assert adapter.poll_image_task("task-poll-1", "secret") == "https://cdn.invalid/result.png"
    assert seen == [("https://provider.invalid/v1/tasks/task-poll-1?language=en", "secret")]


def test_default_api_call_polls_pending_task_to_completion_without_resubmit(monkeypatch):
    submit_calls = []
    poll_calls = []
    responses = iter(
        [
            {"data": {"status": "pending"}},
            {"data": {"status": "processing"}},
            {
                "data": {
                    "status": "completed",
                    "result": {"images": [{"url": "https://cdn.invalid/final.png"}]},
                }
            },
        ]
    )

    def fake_post(url, payload, api_key, timeout=30):
        submit_calls.append((url, payload, api_key, timeout))
        return 200, {"data": {"task_id": "task-pending-1"}}

    def fake_get(url, api_key, timeout=30):
        poll_calls.append((url, api_key, timeout))
        return next(responses)

    monkeypatch.setattr(adapter, "_http_post_json", fake_post)
    monkeypatch.setattr(adapter, "_http_get_json", fake_get)

    assert (
        adapter.default_api_call("prompt", None, "secret")
        == "https://cdn.invalid/final.png"
    )
    assert len(submit_calls) == 1
    assert [call[0] for call in poll_calls] == [
        "https://provider.invalid/v1/tasks/task-pending-1?language=en",
        "https://provider.invalid/v1/tasks/task-pending-1?language=en",
        "https://provider.invalid/v1/tasks/task-pending-1?language=en",
    ]


def test_default_api_call_checkpoints_task_id_before_poll_and_completed_url(monkeypatch):
    events = []

    def fake_post(url, payload, api_key, timeout=30):
        return 200, {"data": {"task_id": "task-checkpoint-1"}}

    def fake_get(url, api_key, timeout=30):
        assert events == [
            {
                "event": "submitted",
                "provider_task_id": "task-checkpoint-1",
                "route": "system",
            }
        ]
        return {
            "data": {
                "status": "completed",
                "result": {"images": [{"url": "https://cdn.invalid/final.png"}]},
            }
        }

    monkeypatch.setattr(adapter, "_http_post_json", fake_post)
    monkeypatch.setattr(adapter, "_http_get_json", fake_get)

    assert adapter.default_api_call(
        "prompt", None, "secret", lifecycle_callback=events.append,
    ) == "https://cdn.invalid/final.png"
    assert events == [
        {
            "event": "submitted",
            "provider_task_id": "task-checkpoint-1",
            "route": "system",
        },
        {
            "event": "completed",
            "provider_task_id": "task-checkpoint-1",
            "raw_url": "https://cdn.invalid/final.png",
            "route": "system",
        },
    ]


def test_gateway_receipt_waits_for_original_submission_without_resubmitting(monkeypatch):
    import uuid
    operation = str(uuid.uuid4())
    monkeypatch.setattr(adapter, "_gateway_receipt_base", lambda: "https://gateway.invalid")
    replies = iter([(202, {"status": "pending"}), (200, {"data": [{"task_id": "original-paid-task"}]})])
    calls = []
    def get(url, key):
        calls.append(url)
        return next(replies)
    monkeypatch.setattr(adapter, "_http_get_json_response", get)
    monkeypatch.setattr(adapter.time, "sleep", lambda _: None)
    assert adapter.recover_gateway_task_id(operation, "secret") == "original-paid-task"
    assert calls == [f"https://gateway.invalid/operations/{operation}"] * 2


def test_poll_recovers_from_transient_connection_failure_on_same_task(monkeypatch):
    calls = []

    def flaky_get(url, api_key, timeout=30):
        calls.append(url)
        if len(calls) == 1:
            raise ConnectionError("synthetic transient disconnect")
        return {
            "data": {
                "status": "completed",
                "result": {"images": [{"url": "https://cdn.invalid/recovered.png"}]},
            }
        }

    monkeypatch.setattr(adapter, "_http_get_json", flaky_get)
    assert (
        adapter.poll_image_task("task-transient-1", "secret")
        == "https://cdn.invalid/recovered.png"
    )
    assert calls == [
        "https://provider.invalid/v1/tasks/task-transient-1?language=en",
        "https://provider.invalid/v1/tasks/task-transient-1?language=en",
    ]


@pytest.mark.parametrize("status_code", [None, 429, 503])
def test_poll_errors_stop_at_the_configured_limit_without_resubmitting(monkeypatch, status_code):
    calls = []
    task_id = "task-uncertain-1"
    monkeypatch.setattr(adapter, "_MAX_CONSECUTIVE_POLL_ERRORS", 3)

    def fail_get(url, api_key, timeout=30):
        calls.append(url)
        if status_code is None:
            raise ConnectionError("synthetic disconnect")
        raise urllib.error.HTTPError(url, status_code, "synthetic response", None, None)

    monkeypatch.setattr(adapter, "_http_get_json", fail_get)
    with pytest.raises(adapter.APIMartOutcomeUnknown) as caught:
        adapter.poll_image_task(task_id, "secret")
    assert caught.value.task_id == task_id
    assert calls == [f"https://provider.invalid/v1/tasks/{task_id}?language=en"] * 3


@pytest.mark.parametrize(
    "poll_response",
    [
        [],
        {"data": {"status": "completed", "result": []}},
        {"data": {"status": "completed", "result": {"images": ["invalid"]}}},
        {"data": {"status": "completed", "result": {"images": [{"url": 123}]}}},
        {"data": {"status": "completed", "result": {"images": [{"url": {"x": 1}}]}}},
        {"data": {"status": "completed", "result": {"images": [{"url": [123]}]}}},
        {"data": {"status": "completed", "result": {"images": [{"url": "ftp://invalid"}]}}},
    ],
)
def test_malformed_poll_result_never_resubmits_paid_task(monkeypatch, poll_response):
    submit_calls = []
    poll_calls = []

    def fake_post(url, payload, api_key, timeout=30):
        submit_calls.append((url, payload, api_key, timeout))
        return 200, {"data": {"task_id": "task-malformed-1"}}

    def fake_get(url, api_key, timeout=30):
        poll_calls.append((url, api_key, timeout))
        return poll_response

    monkeypatch.setattr(adapter, "_http_post_json", fake_post)
    monkeypatch.setattr(adapter, "_http_get_json", fake_get)

    with pytest.raises(adapter.APIMartOutcomeUnknown) as caught:
        adapter.default_api_call("prompt", None, "secret")
    assert caught.value.task_id == "task-malformed-1"
    assert len(submit_calls) == 1
    assert len(poll_calls) == 1


def _missing_receipt(url):
    import io, urllib.error
    return urllib.error.HTTPError(url, 404, "Not Found", {}, io.BytesIO(b"{\"error\": \"receipt_not_found\"}"))


def test_gateway_without_any_receipt_means_never_bought_and_may_try_again(monkeypatch):
    # Customer PC 2026-11-09: a dropped submit, then the gateway said "no receipt" every time.
    import uuid
    operation = str(uuid.uuid4())
    monkeypatch.setattr(adapter, "_gateway_receipt_base", lambda: "https://gateway.invalid")
    calls = []
    def get(url, key):
        calls.append(url)
        raise _missing_receipt(url)
    monkeypatch.setattr(adapter, "_http_get_json_response", get)
    monkeypatch.setattr(adapter.time, "sleep", lambda _: None)
    with pytest.raises(adapter.APIMartGatewayNeverReceived) as caught:
        adapter.recover_gateway_task_id(operation, "secret")
    assert len(calls) == 4
    assert caught.value.not_submitted and not caught.value.outcome_unknown
    assert caught.value.do_not_retry, "never an automatic new purchase for the screen"


def test_one_pending_or_unclear_answer_keeps_the_outcome_unknown(monkeypatch):
    import io, urllib.error, uuid
    operation = str(uuid.uuid4())
    monkeypatch.setattr(adapter, "_gateway_receipt_base", lambda: "https://gateway.invalid")
    answers = iter([_missing_receipt("u"), urllib.error.HTTPError("u", 404, "Not Found", {}, io.BytesIO(b"<html>proxy</html>")),
                    _missing_receipt("u"), _missing_receipt("u")])
    def get(url, key):
        raise next(answers)
    monkeypatch.setattr(adapter, "_http_get_json_response", get)
    monkeypatch.setattr(adapter.time, "sleep", lambda _: None)
    with pytest.raises(adapter.APIMartOutcomeUnknown):
        adapter.recover_gateway_task_id(operation, "secret")


@pytest.mark.parametrize("second_send_lands", [True, False])
def test_a_dropped_submit_is_resent_once_as_the_same_operation(monkeypatch, second_send_lands):
    # The run resends the very same request (id and bytes); the gateway de-duplicates it, so a late
    # original can never be a second purchase. A second "never received" stops instead of buying anew.
    root = "https://gateway.invalid/v1/provider-gateway"
    monkeypatch.setenv("XIAOXI_PROVIDER_GATEWAY_ORIGIN", "https://gateway.invalid")
    monkeypatch.setenv("REFINE_API_BASE_URL", root + "/apimart")
    monkeypatch.setattr(adapter, "_gateway_receipt_base", lambda: root)
    posts, events = [], []
    def open_(request, **kwargs):
        if request.method == "POST":
            posts.append((request.get_header("X-xiaoxi-operation-id"), request.data))
            if len(posts) == 1 or not second_send_lands:
                raise ConnectionResetError("dropped by a busy gateway")
            return io.BytesIO(b'{"data": [{"task_id": "paid-once"}]}')
        raise _missing_receipt(request.full_url)
    class Reply(io.BytesIO):
        status = 200
    monkeypatch.setattr(adapter, "_open_apimart", lambda request, **kw: Reply(open_(request).getvalue()))
    monkeypatch.setattr(adapter, "poll_image_task", lambda task_id, key, **kw: f"https://cdn.invalid/{task_id}.png")
    call = lambda: adapter.default_api_call("prompt", None, "secret", lifecycle_callback=events.append)
    if second_send_lands:
        assert call() == "https://cdn.invalid/paid-once.png"
    else:
        with pytest.raises(adapter.APIMartGatewayNeverReceived):
            call()
    assert len(posts) == 2 and posts[0] == posts[1], "the same operation id and the same bytes"
    assert posts[0][0] == events[0]["gateway_operation_id"]


@pytest.mark.parametrize("busy_replies", [2, 4])
def test_busy_or_rate_limited_submit_waits_and_resends_the_same_request(monkeypatch, busy_replies):
    root = "https://gateway.invalid/v1/provider-gateway"
    monkeypatch.setenv("XIAOXI_PROVIDER_GATEWAY_ORIGIN", "https://gateway.invalid")
    monkeypatch.setenv("REFINE_API_BASE_URL", root + "/apimart")
    monkeypatch.setattr(adapter, "_gateway_receipt_base", lambda: root)
    posts, waits = [], []
    monkeypatch.setattr(adapter.time, "sleep", waits.append)
    busy = {"X-Xiaoxi-Error-Origin": "gateway_transport", "X-Xiaoxi-Request-Not-Sent": "1"}
    def open_(request, **kwargs):
        posts.append((request.get_header("X-xiaoxi-operation-id"), request.data))
        if len(posts) <= busy_replies:
            if len(posts) % 2:
                raise urllib.error.HTTPError(request.full_url, 503, "busy", busy, io.BytesIO(b'{"error":"server_busy"}'))
            raise urllib.error.HTTPError(request.full_url, 429, "limit", {"X-Xiaoxi-Error-Origin": "maintenance_rate_limit"}, io.BytesIO(b'{"error":"rate_limit"}'))
        reply = io.BytesIO(b'{"data": [{"task_id": "paid-once"}]}')
        reply.status = 200
        return reply
    monkeypatch.setattr(adapter, "_open_apimart", open_)
    monkeypatch.setattr(adapter, "poll_image_task", lambda task_id, key, **kw: f"https://cdn.invalid/{task_id}.png")
    call = lambda: adapter.default_api_call("prompt", None, "secret", lifecycle_callback=lambda event: None)
    if busy_replies <= 3:
        assert call() == "https://cdn.invalid/paid-once.png"
        assert len(posts) == busy_replies + 1
    else:
        with pytest.raises(adapter.APIMartNotSubmitted):
            call()
        assert len(posts) == 4, "three waits, then the screen is reported as not sent"
    assert len(set(posts)) == 1, "every send is the same operation and the same bytes"
    assert waits[:3] == [5, 15, 45][:len(waits)]


@pytest.mark.parametrize("status_code", [429, 502, 503, 504])
def test_upload_retries_transient_http_statuses_and_recovers(monkeypatch, status_code):
    attempts = []
    waits = []
    monkeypatch.setattr(adapter.time, "sleep", waits.append)

    def fake_upload(url, image_bytes, mime, filename, api_key, timeout=60, *, direct=False):
        attempts.append(len(attempts) + 1)
        if len(attempts) < 3:
            return status_code, {"error": f"transient-{status_code}"}
        return 200, {"url": "https://cdn.invalid/recovered.png"}

    monkeypatch.setattr(adapter, "_http_post_image_upload", fake_upload)
    assert adapter.upload_data_url(_png_data_url(), "secret") == "https://cdn.invalid/recovered.png"
    assert len(attempts) == 3
    assert waits == [1.0, 2.5]


@pytest.mark.parametrize("status_code", [429, 502, 503, 504])
def test_upload_exhausts_transient_retries_across_bounded_waits(monkeypatch, status_code):
    attempts = []
    waits = []
    monkeypatch.setattr(adapter.time, "sleep", waits.append)

    def fake_upload(url, image_bytes, mime, filename, api_key, timeout=60, *, direct=False):
        attempts.append(len(attempts) + 1)
        return status_code, {"error": f"transient-{status_code}"}

    monkeypatch.setattr(adapter, "_http_post_image_upload", fake_upload)
    with pytest.raises(adapter.APIMartNotSubmitted) as caught:
        adapter.upload_data_url(_png_data_url(), "secret")
    assert caught.value.http_status == status_code
    assert len(attempts) == 3
    assert waits == [1.0, 2.5]


@pytest.mark.parametrize("status_code", [400, 401, 403, 413])
def test_upload_fast_fails_on_non_transient_http_statuses(monkeypatch, status_code):
    attempts = []
    waits = []
    monkeypatch.setattr(adapter.time, "sleep", waits.append)

    def fake_upload(url, image_bytes, mime, filename, api_key, timeout=60, *, direct=False):
        attempts.append(len(attempts) + 1)
        return status_code, {"error": f"rejected-{status_code}"}

    monkeypatch.setattr(adapter, "_http_post_image_upload", fake_upload)
    with pytest.raises(adapter.APIMartNotSubmitted) as caught:
        adapter.upload_data_url(_png_data_url(), "secret")
    assert caught.value.http_status == status_code
    assert len(attempts) == 1
    assert waits == []


def test_concurrent_upload_does_not_block_cache_hits_while_retrying(monkeypatch):
    import threading

    cached_url_input = _png_data_url()
    other_url_input = "data:image/png;base64," + base64.b64encode(b"other-png-bytes").decode("ascii")
    upload_started = threading.Event()
    allow_finish = threading.Event()
    errors = []

    def fake_upload(url, image_bytes, mime, filename, api_key, timeout=60, *, direct=False):
        if image_bytes == b"fake-png-bytes":
            return 200, {"url": "https://cdn.invalid/cached.png"}
        upload_started.set()
        assert allow_finish.wait(timeout=5)
        return 200, {"url": "https://cdn.invalid/other.png"}

    monkeypatch.setattr(adapter, "_http_post_image_upload", fake_upload)
    assert adapter.upload_data_url(cached_url_input, "secret") == "https://cdn.invalid/cached.png"

    worker_result = []

    def upload_other():
        try:
            worker_result.append(adapter.upload_data_url(other_url_input, "secret"))
        except BaseException as exc:
            errors.append(exc)

    thread = threading.Thread(target=upload_other, daemon=True)
    thread.start()
    try:
        assert upload_started.wait(timeout=5)
        assert adapter.upload_data_url(cached_url_input, "secret") == "https://cdn.invalid/cached.png"
    finally:
        allow_finish.set()
        thread.join(timeout=5)

    assert errors == []
    assert worker_result == ["https://cdn.invalid/other.png"]
