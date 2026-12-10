import base64
import io
import json
import os
import socket
import ssl
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from unittest import mock

from service import GatewayConfig, GatewayServer, Handler
from service import _HandshakeRetryHTTPSConnection, _HandshakeRetryHTTPSHandler
from prompt_library import PromptLibrary


class FakeResponse:
    def __init__(self, status=200, body=b"{}", headers=None):
        self.status = status
        self.code = status
        self.headers = headers or {"Content-Type": "application/json"}
        self._body = body

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False

    def read(self, _limit=-1):
        return self._body


class GatewayTest(unittest.TestCase):
    def test_only_connection_establishment_is_retried_before_request_bytes(self):
        handler = _HandshakeRetryHTTPSHandler(context=ssl.create_default_context())
        with mock.patch.object(handler, "do_open") as do_open:
            handler.https_open(urllib.request.Request("https://api.apimart.ai"))
        self.assertTrue(do_open.call_args.kwargs["context"].check_hostname)
        connection = _HandshakeRetryHTTPSConnection("api.apimart.ai")
        with mock.patch("http.client.HTTPSConnection.connect", side_effect=[ssl.SSLEOFError(), ConnectionResetError(), None]) as connect, mock.patch("service.time.sleep"):
            connection.connect()
        self.assertEqual(connect.call_count, 3)
        with mock.patch("http.client.HTTPSConnection.connect", side_effect=ssl.SSLEOFError()) as connect, mock.patch("service.time.sleep"):
            with self.assertRaises(ssl.SSLEOFError) as error:
                connection.connect()
        self.assertEqual(connect.call_count, 3)
        self.assertTrue(error.exception.provider_request_not_sent)
        with mock.patch("http.client.HTTPSConnection.connect", side_effect=ssl.SSLCertVerificationError()) as connect:
            with self.assertRaises(ssl.SSLCertVerificationError):
                connection.connect()
        self.assertEqual(connect.call_count, 1)

    def setUp(self):
        self.receipt_dir = tempfile.TemporaryDirectory(dir=os.path.dirname(__file__))
        self.upstream_requests = []
        self.config = GatewayConfig.from_environment({
            "XIAOXI_GATEWAY_DEEPSEEK_API_KEY": "deepseek-server-secret",
            "XIAOXI_GATEWAY_VOLCENGINE_ARK_API_KEY": "ark-server-secret",
            "XIAOXI_GATEWAY_VOLCENGINE_TTS_API_KEY": "tts-server-secret",
            "XIAOXI_GATEWAY_VOLCENGINE_ASR_API_KEY": "asr-server-secret",
            "XIAOXI_GATEWAY_APIMART_API_KEY": "apimart-server-secret",
            "XIAOXI_GATEWAY_SESSION_SECRET": "stable-test-secret",
        })
        self.config.license_validator = lambda _code: {
            "license_id": "license-test-001",
            "expires_at": (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat(),
        }

        def upstream_open(operation, timeout):
            self.upstream_requests.append((operation, timeout))
            return FakeResponse(
                body=json.dumps({"choices": [{"message": {"content": "ok"}}]}).encode()
            )

        self.config.upstream_open = upstream_open
        self.config.receipt_db_path = self.receipt_dir.name + "/receipts.sqlite3"
        self.server = GatewayServer(("127.0.0.1", 0), Handler, self.config)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.origin = f"http://127.0.0.1:{self.server.server_port}"

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.receipt_dir.cleanup()

    def test_completed_operation_can_be_read_after_disconnect_and_restart_without_reposting(self):
        token = self.session()
        route = "/v1/provider-gateway/deepseek/chat/completions"
        headers = {"Authorization": f"Bearer {token}", "X-Xiaoxi-Operation-Id": "receipt-1"}
        with self.post_json(route, {"model": "deepseek-v4-flash", "messages": []}, headers) as response:
            expected = response.read()
        self.assertEqual(len(self.upstream_requests), 1)
        self.server.shutdown()
        self.server.server_close()
        self.config = GatewayConfig.from_environment({
            "XIAOXI_GATEWAY_DEEPSEEK_API_KEY": "deepseek-server-secret",
            "XIAOXI_GATEWAY_SESSION_SECRET": "stable-test-secret",
        })
        def upstream_after_restart(operation, timeout):
            self.upstream_requests.append((operation, timeout))
            return FakeResponse(body=b'{"choices":[{"message":{"content":"ok"}}]}')
        self.config.upstream_open = upstream_after_restart
        self.config.receipt_db_path = self.receipt_dir.name + "/receipts.sqlite3"
        self.server = GatewayServer(("127.0.0.1", 0), Handler, self.config)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.origin = f"http://127.0.0.1:{self.server.server_port}"
        receipt = urllib.request.Request(self.origin + "/v1/provider-gateway/operations/receipt-1",
                                         headers={"Authorization": f"Bearer {token}"})
        with urllib.request.urlopen(receipt) as response:
            self.assertEqual(response.read(), expected)
        with self.post_json(route, {"model": "deepseek-v4-flash", "messages": []}, headers) as response:
            self.assertEqual(response.read(), expected)
        self.assertEqual(len(self.upstream_requests), 1)
        with self.post_json(route, {"model": "different", "messages": []}, headers) as response:
            self.assertEqual(response.status, 200)
        self.assertEqual(len(self.upstream_requests), 2)
        with self.assertRaises(urllib.error.HTTPError) as ambiguous:
            urllib.request.urlopen(receipt)
        self.assertEqual(ambiguous.exception.code, 409)

    def test_rate_limit_allows_same_operation_to_retry(self):
        token = self.session()
        calls = []

        def upstream(_operation, timeout):
            calls.append(1)
            return FakeResponse(status=429 if len(calls) == 1 else 200,
                                body=b'{"error":"rate_limited"}' if len(calls) == 1 else b'{"ok":true}')

        self.config.upstream_open = upstream
        route = "/v1/provider-gateway/deepseek/chat/completions"
        headers = {"Authorization": f"Bearer {token}", "X-Xiaoxi-Operation-Id": "rate-limit-retry"}
        with self.assertRaises(urllib.error.HTTPError) as limited:
            self.post_json(route, {"model": "deepseek-v4-flash", "messages": []}, headers)
        self.assertEqual(limited.exception.code, 429)
        with self.post_json(route, {"model": "deepseek-v4-flash", "messages": []}, headers) as response:
            self.assertEqual(response.status, 200)
        self.assertEqual(len(calls), 2)

    def post_json(self, route, body, headers=None):
        request = urllib.request.Request(
            self.origin + route,
            data=json.dumps(body).encode("utf-8"),
            headers={"Content-Type": "application/json", **(headers or {})},
            method="POST",
        )
        return urllib.request.urlopen(request)

    def session(self, channel="test"):
        with self.post_json("/v1/provider-gateway/session", {
            "licenseCode": "signed-license-fixture",
            "appId": "com.aihuoke.desktop.test",
            "channel": channel,
            "version": "1.1.19",
            "buildId": "build-test",
            "installId": "12345678-1234-1234-1234-123456789012",
        }) as response:
            payload = json.load(response)
        self.assertTrue(payload["ok"])
        self.assertNotIn("deepseek-server-secret", json.dumps(payload))
        return payload["token"]

    def test_beta_channel_session_uses_test_app_id(self):
        token = self.session(channel="beta")
        self.assertTrue(token)

    def test_session_and_capabilities_are_authenticated_and_redacted(self):
        token = self.session()
        request = urllib.request.Request(
            self.origin + "/v1/provider-gateway/capabilities",
            headers={"Authorization": f"Bearer {token}"},
        )
        with urllib.request.urlopen(request) as response:
            payload = json.load(response)
        self.assertTrue(payload["ok"])
        self.assertTrue(payload["capabilities"]["deepseek"])
        self.assertTrue(payload["capabilities"]["volcengine_ark"])
        self.assertTrue(payload["capabilities"]["volcengine_asr"])
        self.assertTrue(payload["capabilities"]["apimart"])
        self.assertNotIn("server-secret", json.dumps(payload))
        for filename in os.listdir(self.receipt_dir.name):
            with open(os.path.join(self.receipt_dir.name, filename), "rb") as persisted:
                self.assertNotIn(b"signed-license-fixture", persisted.read(), filename)

    def test_capabilities_public_price_uses_dedicated_route_without_credentials(self):
        token = self.session()
        calls = []
        model = "gpt-image-2.5-ext"
        price = {"success": True, "data": {"model_name": model,
                 "billing_type": "version_resolution",
                 "version_resolution_prices": {"sunburst": {"2K": 0.0175}}}}
        def read_price(request, timeout):
            calls.append((request, timeout))
            return FakeResponse(body=json.dumps(price).encode())
        self.config.apimart_open = read_price
        url = self.origin + "/v1/provider-gateway/capabilities?price_model=" + model
        request = urllib.request.Request(url, headers={"Authorization": f"Bearer {token}"})
        for _ in range(2):
            with urllib.request.urlopen(request) as response:
                value = json.load(response)
            self.assertEqual(value["apimart_pricing"]["payload"], price)
            self.assertEqual(value["apimart_pricing"]["source"],
                             "https://apimart.ai/api/pricing/model?model=" + model)
            self.assertGreater(value["apimart_pricing"]["checked_at"], time.time() - 5)
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][0].get_method(), "GET")
        self.assertIsNone(calls[0][0].get_header("Authorization"))
        self.assertNotIn("server-secret", json.dumps(value))
        self.assertEqual(self.upstream_requests, [])

    def test_price_query_cannot_select_untrusted_targets_or_skip_session(self):
        token = self.session()
        for query, auth, status in [
            ("gpt-image-2.5-ext", "", 401),
            ("https://example.com/", token, 400),
            ("gpt-image-2&price_model=gpt-image-2.5-ext", token, 400),
        ]:
            request = urllib.request.Request(
                self.origin + "/v1/provider-gateway/capabilities?price_model=" + query,
                headers={"Authorization": f"Bearer {auth}"})
            with self.assertRaises(urllib.error.HTTPError) as rejected:
                urllib.request.urlopen(request)
            self.assertEqual(rejected.exception.code, status)
        self.assertEqual(self.upstream_requests, [])

    def test_unavailable_price_does_not_disable_ordinary_capabilities(self):
        token = self.session()
        self.config.apimart_open = mock.Mock(side_effect=urllib.error.URLError("offline"))
        headers = {"Authorization": f"Bearer {token}"}
        request = urllib.request.Request(self.origin +
            "/v1/provider-gateway/capabilities?price_model=gpt-image-2.5-ext", headers=headers)
        with self.assertRaises(urllib.error.HTTPError) as unavailable:
            urllib.request.urlopen(request)
        self.assertEqual(unavailable.exception.code, 503)
        with self.assertRaises(urllib.error.HTTPError) as repeated:
            urllib.request.urlopen(request)
        self.assertEqual(repeated.exception.code, 503)
        self.config.apimart_open.assert_called_once()
        with urllib.request.urlopen(urllib.request.Request(
                self.origin + "/v1/provider-gateway/capabilities", headers=headers)) as response:
            ordinary = json.load(response)
        self.assertTrue(ordinary["capabilities"]["apimart"])
        self.assertNotIn("apimart_pricing", ordinary)

    def test_provider_route_requires_session_and_injects_only_server_credential(self):
        body = {"model": "deepseek-v4-flash", "messages": [{"role": "user", "content": "hello"}]}
        request = urllib.request.Request(
            self.origin + "/v1/provider-gateway/deepseek/v1/chat/completions",
            data=json.dumps(body).encode("utf-8"),
            headers={
                "Content-Type": "application/json",
                "Authorization": "Bearer client-session-is-not-valid",
                "X-Api-Key": "client-provider-secret",
            },
            method="POST",
        )
        with self.assertRaises(urllib.error.HTTPError) as error:
            urllib.request.urlopen(request)
        self.assertEqual(error.exception.code, 401)
        self.assertEqual(self.upstream_requests, [])

        token = self.session()
        request = urllib.request.Request(
            self.origin + "/v1/provider-gateway/deepseek/v1/chat/completions",
            data=json.dumps(body).encode("utf-8"),
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {token}",
                "X-Api-Key": "client-provider-secret",
            },
            method="POST",
        )
        with urllib.request.urlopen(request) as response:
            self.assertEqual(response.status, 200)
            self.assertEqual(json.load(response)["choices"][0]["message"]["content"], "ok")
        operation, _timeout = self.upstream_requests[-1]
        self.assertEqual(operation.full_url, "https://api.deepseek.com/v1/chat/completions")
        self.assertEqual(operation.get_header("Authorization"), "Bearer deepseek-server-secret")
        self.assertIsNone(operation.get_header("X-api-key"))
        self.assertEqual(json.loads(operation.data), body)

    def test_prompt_tokens_are_expanded_on_the_server_and_unknown_ones_are_never_sent(self):
        library_path = os.path.join(self.receipt_dir.name, "prompt-library.json")
        with open(library_path, "w", encoding="utf-8") as handle:
            json.dump({"demo.system@1": "服务器上的提示词原文"}, handle, ensure_ascii=False)
        self.server.prompts = PromptLibrary(library_path)
        token = self.session()

        def post(body):
            return urllib.request.Request(
                self.origin + "/v1/provider-gateway/deepseek/v1/chat/completions",
                data=json.dumps(body, ensure_ascii=False).encode("utf-8"),
                headers={"Content-Type": "application/json", "Authorization": f"Bearer {token}"},
                method="POST",
            )

        body = {"model": "deepseek-v4-flash", "messages": [
            {"role": "system", "content": "⟦xiaoxi-prompt:demo.system@1⟧"},
            {"role": "user", "content": "客户资料：扫地机"}]}
        with urllib.request.urlopen(post(body)) as response:
            self.assertEqual(response.status, 200)
        operation, _timeout = self.upstream_requests[-1]
        sent = json.loads(operation.data)
        self.assertEqual(sent["messages"][0]["content"], "服务器上的提示词原文")
        self.assertEqual(sent["messages"][1]["content"], "客户资料：扫地机")

        # A retry of the same operation after the wording changed is the same request: replayed, never sent again.
        retry = post(body)
        retry.add_header("X-Xiaoxi-Operation-Id", "op-prompt-retry-0001")
        with urllib.request.urlopen(retry) as response:
            self.assertEqual(response.status, 200)
        sent_once = len(self.upstream_requests)
        with open(library_path, "w", encoding="utf-8") as handle:
            json.dump({"demo.system@1": "改过的提示词原文"}, handle, ensure_ascii=False)
        os.utime(library_path, (time.time() + 30, time.time() + 30))
        retry = post(body)
        retry.add_header("X-Xiaoxi-Operation-Id", "op-prompt-retry-0001")
        with urllib.request.urlopen(retry) as response:
            self.assertEqual(response.status, 200)
        self.assertEqual(len(self.upstream_requests), sent_once, "a retry is matched on the bytes the app sent")

        before = len(self.upstream_requests)
        body["messages"][0]["content"] = "⟦xiaoxi-prompt:demo.unknown@1⟧"
        with self.assertRaises(urllib.error.HTTPError) as error:
            urllib.request.urlopen(post(body))
        self.assertEqual(error.exception.code, 422)
        self.assertEqual(json.load(error.exception)["error"], "prompt_unknown")
        self.assertEqual(len(self.upstream_requests), before, "an unknown prompt is never paid for")

    def test_fixed_routes_cover_sse_and_multipart_without_open_proxy(self):
        token = self.session()
        for route, method, expected_url, expected_auth in [
            (
                "/v1/provider-gateway/volcengine/tts/sse",
                "POST",
                "https://openspeech.bytedance.com/api/v3/tts/unidirectional/sse",
                "Bearer tts-server-secret",
            ),
            (
                "/v1/provider-gateway/apimart/uploads/images",
                "POST",
                "https://api.apimart.ai/v1/uploads/images",
                "Bearer apimart-server-secret",
            ),
        ]:
            request = urllib.request.Request(
                self.origin + route,
                data=b"multipart-or-sse-fixture",
                headers={
                    "Content-Type": "multipart/form-data; boundary=fixture",
                    "Authorization": f"Bearer {token}",
                },
                method=method,
            )
            with urllib.request.urlopen(request) as response:
                self.assertEqual(response.status, 200)
            operation, _timeout = self.upstream_requests[-1]
            self.assertEqual(operation.full_url, expected_url)
            if "tts" in route:
                self.assertEqual(operation.get_header("X-api-key"), "tts-server-secret")
                self.assertIsNone(operation.get_header("Authorization"))
            else:
                self.assertEqual(operation.get_header("Authorization"), expected_auth)

        request = urllib.request.Request(
            self.origin + "/v1/provider-gateway/https://evil.example/steal",
            headers={"Authorization": f"Bearer {token}"},
        )
        with self.assertRaises(urllib.error.HTTPError) as error:
            urllib.request.urlopen(request)
        self.assertEqual(error.exception.code, 404)

    def test_bailian_workspace_origin_keeps_its_host_and_rejects_nonofficial_targets(self):
        host = "https://llm-fixture.cn-beijing.maas.aliyuncs.com"
        config = GatewayConfig.from_environment({"XIAOXI_GATEWAY_BAILIAN_ORIGIN": host})
        self.assertEqual(config.origins["bailian"], host)
        for invalid in ("http://llm-fixture.cn-beijing.maas.aliyuncs.com",
                        host + ".evil.example", host + "/api/v1", host + ":8443",
                        "https://user:password@llm-fixture.cn-beijing.maas.aliyuncs.com"):
            with self.subTest(origin=invalid):
                config = GatewayConfig.from_environment({"XIAOXI_GATEWAY_BAILIAN_ORIGIN": invalid})
                self.assertEqual(config.origins["bailian"], "https://dashscope.aliyuncs.com")
        config = GatewayConfig.from_environment({"XIAOXI_GATEWAY_DEEPSEEK_ORIGIN": host})
        self.assertEqual(config.origins["deepseek"], "https://api.deepseek.com")

    def test_apimart_proxy_is_isolated_verified_and_does_not_inherit_bypass(self):
        proxy_calls = []

        def proxy_open(operation, timeout):
            proxy_calls.append((operation, timeout))
            return FakeResponse(body=b'{"data":[{"task_id":"proxy-task"}]}')

        with mock.patch("service.build_opener") as build:
            build.return_value.open = proxy_open
            configured = GatewayConfig.from_environment({
                "XIAOXI_GATEWAY_APIMART_PROXY_URL": "http://user:fixture-password@proxy.invalid:8080",
            })
        self.config.apimart_open = configured.apimart_open
        proxy, tls, redirect = build.call_args.args
        self.assertTrue(tls._context.check_hostname)
        self.assertEqual(tls._context.verify_mode, ssl.CERT_REQUIRED)
        probe = urllib.request.Request("https://api.apimart.ai/v1/tasks/example")
        with mock.patch("urllib.request.proxy_bypass", return_value=True):
            proxy.proxy_open(probe, "unused", "https")
        self.assertEqual(probe.host, "proxy.invalid:8080")
        self.assertEqual(probe._tunnel_host, "api.apimart.ai")
        with self.assertRaises(urllib.error.URLError):
            redirect.redirect_request(probe, None, 302, "redirect", {}, "https://other.invalid/")

        token = self.session()
        for route in ("apimart/images/generations", "deepseek/chat/completions", "volcengine/tts/sse"):
            with self.post_json("/v1/provider-gateway/" + route, {}, {"Authorization": f"Bearer {token}"}) as response:
                self.assertEqual(response.status, 200)
        self.assertEqual(len(proxy_calls), 1)
        self.assertEqual(proxy_calls[0][0].full_url, "https://api.apimart.ai/v1/images/generations")
        self.assertEqual(proxy_calls[0][0].get_header("Authorization"), "Bearer apimart-server-secret")
        self.assertEqual(len(self.upstream_requests), 2)
        self.assertIsNone(GatewayConfig.from_environment({}).apimart_open)

    def test_apimart_proxy_failure_never_falls_back_or_reposts(self):
        token = self.session()
        for index, (reason, kind) in enumerate((
            ("http://user:fixture-password@proxy.invalid", "URLError"),
            (ssl.SSLEOFError("fixture-password"), "URLError.SSLEOFError"),
        )):
            calls = []
            def failed_proxy(operation, timeout):
                calls.append(operation)
                raise urllib.error.URLError(reason)
            self.config.apimart_open = failed_proxy
            headers = {"Authorization": f"Bearer {token}", "X-Xiaoxi-Operation-Id": f"apimart-proxy-failure-{index}"}
            for _ in range(2):
                with self.assertRaises(urllib.error.HTTPError) as error:
                    self.post_json("/v1/provider-gateway/apimart/images/generations", {}, headers)
                self.assertEqual(error.exception.code, 503)
                self.assertEqual(error.exception.headers.get("X-Xiaoxi-Transport-Phase"), "awaiting_headers")
                self.assertEqual(error.exception.headers.get("X-Xiaoxi-Transport-Error"), kind)
                self.assertNotIn("fixture-password", str(error.exception.headers))
                self.assertEqual(json.load(error.exception), {"error": "provider_unavailable"})
            self.assertEqual(len(calls), 1)
        self.assertEqual(self.upstream_requests, [])

    def test_invalid_apimart_proxy_configuration_does_not_echo_the_url(self):
        for value in ("https://user:fixture-password@proxy.invalid", "socks5://proxy.invalid:1080",
                      "http://user:fixture-password@proxy.invalid:invalid", "http://proxy.invalid/path",
                      "http://proxy.invalid/?secret=fixture-password", "http://proxy.invalid\nsecret"):
            with self.subTest(value=value.split(":", 1)[0]):
                with self.assertRaises(ValueError) as error:
                    GatewayConfig.from_environment({"XIAOXI_GATEWAY_APIMART_PROXY_URL": value})
                self.assertEqual(str(error.exception), "apimart_proxy_config_invalid")

    def test_provider_without_server_key_fails_before_upstream(self):
        self.config.keys["deepseek"] = ""
        token = self.session()
        request = urllib.request.Request(
            self.origin + "/v1/provider-gateway/deepseek/chat/completions",
            data=b"{}",
            headers={"Content-Type": "application/json", "Authorization": f"Bearer {token}"},
            method="POST",
        )
        with self.assertRaises(urllib.error.HTTPError) as error:
            urllib.request.urlopen(request)
        self.assertEqual(error.exception.code, 503)
        self.assertEqual(self.upstream_requests, [])

    def test_asr_route_uses_dedicated_server_key(self):
        token = self.session()
        request = urllib.request.Request(
            self.origin + "/v1/provider-gateway/volcengine/asr/recognize/flash",
            data=b"{}",
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {token}",
                "X-Api-Key": "client-provider-secret",
            },
            method="POST",
        )
        with urllib.request.urlopen(request) as response:
            self.assertEqual(response.status, 200)
        operation, _timeout = self.upstream_requests[-1]
        self.assertEqual(operation.full_url, "https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash")
        self.assertEqual(operation.get_header("X-api-key"), "asr-server-secret")
        self.assertIsNone(operation.get_header("Authorization"))

    def test_generic_volcengine_key_does_not_enable_speech(self):
        config = GatewayConfig.from_environment({
            "XIAOXI_GATEWAY_VOLCENGINE_API_KEY": "volcengine-unified-secret",
        })
        self.assertEqual(config.keys["volcengine_ark"], "volcengine-unified-secret")
        self.assertEqual(config.keys["volcengine_tts"], "")
        self.assertEqual(config.keys["volcengine_asr"], "")
        self.assertTrue(config.capabilities()["volcengine_ark"])
        self.assertFalse(config.capabilities()["volcengine_tts"])
        self.assertFalse(config.capabilities()["volcengine_asr"])

        asr_config = GatewayConfig.from_environment({
            "XIAOXI_GATEWAY_VOLCENGINE_API_KEY": "volcengine-unified-secret",
            "XIAOXI_GATEWAY_VOLCENGINE_ASR_API_KEY": "asr-api-secret",
        })
        self.assertEqual(asr_config.keys["volcengine_asr"], "asr-api-secret")
        self.assertTrue(asr_config.capabilities()["volcengine_asr"])

    def test_each_customer_has_an_own_allowance_behind_the_local_proxy(self):
        # Every request arrives from 127.0.0.1; limiting that address limited all customers together.
        minute = int(time.time() / 60)
        self.server.rates["127.0.0.1"] = (minute, 240)
        request = urllib.request.Request(self.origin + "/v1/provider-gateway/health", headers={"X-Xiaoxi-Client-Ip": "203.0.113.7"})
        with urllib.request.urlopen(request) as response:
            self.assertEqual(response.status, 200)
        self.server.rates["203.0.113.7"] = (minute, 240)
        with self.assertRaises(urllib.error.HTTPError) as error:
            urllib.request.urlopen(request)
        self.assertEqual(error.exception.code, 429)

    def test_a_full_gateway_says_busy_and_not_sent(self):
        held = [self.server.slots.acquire(False) for _ in range(48)]
        try:
            self.assertTrue(all(held))
            with self.assertRaises(urllib.error.HTTPError) as error:
                urllib.request.urlopen(self.origin + "/v1/provider-gateway/health", timeout=10)
            self.assertEqual(error.exception.code, 503)
            self.assertEqual(error.exception.headers.get("X-Xiaoxi-Error-Origin"), "gateway_transport")
            self.assertEqual(error.exception.headers.get("X-Xiaoxi-Request-Not-Sent"), "1")
        finally:
            for _ in held:
                self.server.slots.release()

    def test_gateway_rate_limit_identifies_scope_and_wait(self):
        minute = int(time.time() / 60)
        self.server.rates["global"] = (minute, 1200)
        with self.assertRaises(urllib.error.HTTPError) as error:
            urllib.request.urlopen(self.origin + "/v1/provider-gateway/health")
        self.assertEqual(error.exception.code, 429)
        self.assertEqual(error.exception.headers.get("X-Xiaoxi-Error-Origin"), "gateway_rate_limit")
        self.assertRegex(error.exception.headers.get("Retry-After", ""), r"^[1-9][0-9]?$|^60$")
        payload = json.loads(error.exception.read())
        self.assertEqual(payload["error"], "rate_limit")
        self.assertEqual(payload["scope"], "global")

    def test_health_exposes_runtime_timeout_contract(self):
        with urllib.request.urlopen(self.origin + "/v1/provider-gateway/health") as response:
            payload = json.load(response)
        self.assertTrue(payload["ok"])
        self.assertRegex(payload["runtime_revision"], r"^[0-9a-f]{16}$")
        self.assertEqual(180, payload["upstream_timeout_seconds"])
        self.assertNotIn("apimart_route", payload, "the node state stays off the public health route")
        with urllib.request.urlopen(self.origin + "/v1/gateway-internal/apimart-route") as response:
            self.assertEqual("unchecked", json.load(response)["apimart_route"]["state"])
        self.assertEqual([], self.upstream_requests, "health reads must not contact the supplier")

    def test_apimart_route_probe_is_keyless_and_only_transport_failure_is_unreachable(self):
        seen = []
        def answer(operation, timeout):
            seen.append(operation)
            raise urllib.error.HTTPError(operation.full_url, 401, "Unauthorized", {}, io.BytesIO(b""))
        self.config.upstream_open = answer
        self.assertEqual("ok", self.server.probe_apimart_route()["state"])
        self.assertEqual("https://api.apimart.ai/v1/models", seen[0].full_url)
        self.assertIsNone(seen[0].get_header("Authorization"))
        def broken(_operation, timeout):
            raise urllib.error.URLError(ConnectionRefusedError("http://user:secret@node.invalid:8080 refused"))
        self.config.upstream_open = broken
        result = self.server.probe_apimart_route()
        self.assertEqual({"state", "checked_at", "error"}, set(result))
        self.assertEqual(("unreachable", "URLError.ConnectionRefusedError"), (result["state"], result["error"]))
        with urllib.request.urlopen(self.origin + "/v1/gateway-internal/apimart-route") as response:
            payload = json.load(response)
        self.assertEqual("unreachable", payload["apimart_route"]["state"])
        self.assertNotIn("secret", json.dumps(payload))

    def test_apimart_route_probe_uses_the_fixed_outbound_node_when_configured(self):
        node, direct = [], []
        self.config.apimart_open = lambda operation, timeout: node.append(operation) or FakeResponse()
        self.config.upstream_open = lambda operation, timeout: direct.append(operation) or FakeResponse()
        self.assertEqual("ok", self.server.probe_apimart_route()["state"])
        self.assertEqual((1, 0), (len(node), len(direct)))

    def test_apimart_route_probe_counts_5xx_as_down_and_a_rejected_redirect_as_up(self):
        def edge_down(operation, timeout):
            raise urllib.error.HTTPError(operation.full_url, 502, "Bad Gateway", {}, io.BytesIO(b""))
        self.config.upstream_open = edge_down
        self.assertEqual(("unreachable", "http_502"), tuple(self.server.probe_apimart_route()[k] for k in ("state", "error")))
        def redirected(_operation, timeout):
            raise urllib.error.URLError("provider_redirect_rejected")
        self.config.upstream_open = redirected
        self.assertEqual({"state": "ok"}, {"state": self.server.probe_apimart_route()["state"]})

    def test_ark_timeout_is_traceable_and_uses_multimodal_timeout_contract(self):
        token = self.session()
        observed = []

        def timed_out(_operation, timeout):
            observed.append(timeout)
            raise socket.timeout("provider did not finish before the gateway deadline")

        self.config.upstream_open = timed_out
        request = urllib.request.Request(
            self.origin + "/v1/provider-gateway/volcengine/ark/chat/completions",
            data=b"{}",
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {token}",
            },
            method="POST",
        )
        with self.assertRaises(urllib.error.HTTPError) as error:
            urllib.request.urlopen(request)
        self.assertEqual(504, error.exception.code)
        self.assertEqual("gateway_transport", error.exception.headers.get("X-Xiaoxi-Error-Origin"))
        self.assertEqual({"error": "provider_timeout"}, json.loads(error.exception.read()))
        self.assertEqual([180], observed)

    def test_upstream_rejection_is_marked_without_exposing_body(self):
        token = self.session()
        private = b'{"error":{"message":"private customer text"}}'

        def rejected(_operation, timeout):
            del timeout
            raise urllib.error.HTTPError(
                "https://ark.cn-beijing.volces.com/api/v3/chat/completions",
                429,
                "rate limited",
                {"Retry-After": "3", "X-Api-Status-Code": "45000010"},
                __import__("io").BytesIO(private),
            )

        self.config.upstream_open = rejected
        request = urllib.request.Request(
            self.origin + "/v1/provider-gateway/deepseek/chat/completions",
            data=b"{}",
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {token}",
                "X-Xiaoxi-Operation-Id": "op-upstream-429",
            },
            method="POST",
        )
        with self.assertRaises(urllib.error.HTTPError) as error:
            urllib.request.urlopen(request)
        self.assertEqual(error.exception.code, 429)
        self.assertEqual(error.exception.headers.get("X-Xiaoxi-Error-Origin"), "upstream")
        self.assertEqual(error.exception.headers.get("Retry-After"), "3")
        self.assertEqual(error.exception.headers.get("X-Api-Status-Code"), "45000010")
        self.assertEqual(error.exception.read(), private)

    def test_identical_inflight_post_is_coalesced_only_with_valid_operation_id(self):
        token = self.session()
        started = threading.Event()
        release = threading.Event()
        calls = []

        def upstream(operation, timeout):
            del timeout
            calls.append(operation)
            started.set()
            self.assertTrue(release.wait(5))
            return FakeResponse(body=b'{"choices":[{"message":{"content":"ok"}}]}')

        self.config.upstream_open = upstream
        body = b'{"model":"deepseek-v4-flash","messages":[]}'
        responses = []

        def send():
            request = urllib.request.Request(
                self.origin + "/v1/provider-gateway/deepseek/chat/completions",
                data=body,
                headers={
                    "Content-Type": "application/json",
                    "Authorization": f"Bearer {token}",
                    "X-Xiaoxi-Operation-Id": "op-coalesce-1",
                },
                method="POST",
            )
            with urllib.request.urlopen(request) as response:
                responses.append((response.status, response.read()))

        def lookup(operation_id):
            request = urllib.request.Request(
                self.origin + "/v1/provider-gateway/operations/" + operation_id,
                headers={"Authorization": f"Bearer {token}"},
            )
            return urllib.request.urlopen(request)

        first = threading.Thread(target=send)
        second = threading.Thread(target=send)
        first.start()
        self.assertTrue(started.wait(5))
        with lookup("op-coalesce-1") as pending:
            self.assertEqual(pending.status, 202)
            self.assertEqual(json.load(pending)["status"], "pending")
        second.start()
        time.sleep(0.05)
        release.set()
        first.join(2)
        second.join(2)
        self.assertFalse(first.is_alive() or second.is_alive())
        self.assertEqual(len(calls), 1)
        self.assertEqual(responses, [(200, b'{"choices":[{"message":{"content":"ok"}}]}')] * 2)

        # A durable pending row without a live worker cannot promise progress.
        self.server.receipts.begin(self.config.sessions.subject(token), "orphan-operation", "orphan-fingerprint")
        for operation_id, status, code in (("orphan-operation", 409, "operation_outcome_unknown"),
                                            ("absent-operation", 404, "receipt_not_found")):
            with self.assertRaises(urllib.error.HTTPError) as error:
                lookup(operation_id)
            self.assertEqual(error.exception.code, status)
            self.assertEqual(json.load(error.exception)["error"], code)
        self.assertEqual(len(calls), 1)

    def test_inflight_posts_are_isolated_by_subject_and_semantic_headers(self):
        first_token = self.session()
        second_token, _ = self.config.sessions.issue('another-license', datetime.now(timezone.utc) + timedelta(hours=1))
        barrier = threading.Barrier(3)
        calls, responses, errors = [], [], []
        def upstream(operation, timeout):
            calls.append(operation)
            barrier.wait(timeout=3)
            return FakeResponse(body=b'{"ok":true}')
        self.config.upstream_open = upstream
        def send(token, resource):
            try:
                with self.post_json('/v1/provider-gateway/deepseek/chat/completions',
                    {'model': 'deepseek-v4-flash', 'messages': []},
                    {'Authorization': f'Bearer {token}', 'X-Xiaoxi-Operation-Id': 'same-operation',
                     'X-Api-Resource-Id': resource}) as response:
                    responses.append(response.status)
            except Exception as error:
                errors.append(error)
        workers = [threading.Thread(target=send, args=args) for args in
                   [(first_token, 'one'), (second_token, 'one'), (first_token, 'two')]]
        for worker in workers:
            worker.start()
        for worker in workers:
            worker.join(5)
        self.assertFalse(errors)
        self.assertEqual(responses, [200] * 3)
        self.assertEqual(len(calls), 3)


if __name__ == "__main__":
    unittest.main()
