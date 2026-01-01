"""Usage control for prepaid tokens: controls, alerts, usage, prices (reads; changes are console-only), and Standard Webhooks verification."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import unittest

import mirabase
from fake_server import FakeServer
from mirabase import Mirabase


class UsageControl(unittest.TestCase):
    def setUp(self) -> None:
        self.server = FakeServer()
        self.addCleanup(self.server.stop)

    def client(self) -> Mirabase:
        return Mirabase(api_key="mb_live_test", base_url=self.server.url, sleep=lambda _seconds: None)

    def test_the_methods_map_to_their_routes(self) -> None:
        self.server.route("GET", "/v2/billing/controls", {"json": {"monthly_budget_tokens": 100}})
        self.server.route("GET", "/v2/billing/usage", {"json": {"data": [{"tokens": 5, "charges": 1}], "group_by": ["day"], "from": "a", "to": "b"}})
        self.server.route("GET", "/v2/billing/alerts", {"json": {"data": [{"id": "bal_1"}], "unacknowledged": 1}})
        self.server.route("POST", "/v2/billing/alerts/acknowledge", {"json": {"acknowledged": 1}})
        self.server.route("GET", "/v2/billing/prices", {"json": {"version": "v"}})
        client = self.client()
        self.assertEqual(client.billing.controls(), {"monthly_budget_tokens": 100})
        # Changes to usage control are console-only (they bind every key): the SDK has no methods for them.
        for name in ("set_token_limit",):
            self.assertFalse(hasattr(client.keys, name))
        for name in ("update_controls", "set_alert_webhook", "remove_alert_webhook", "test_alert_webhook"):
            self.assertFalse(hasattr(client.billing, name))
        self.assertEqual(len(list(client.billing.usage(group_by=["day", "category"], from_="2026-11-01"))), 1)
        query = self.server.to("GET", "/v2/billing/usage")[0].query
        self.assertEqual(query.get("group_by"), "day,category")
        self.assertEqual(query.get("from"), "2026-11-01")
        self.assertEqual([alert["id"] for alert in client.billing.alerts(unacknowledged=True)], ["bal_1"])
        self.assertEqual(client.billing.acknowledge_alerts(), {"acknowledged": 1})
        self.assertEqual(client.billing.prices(), {"version": "v"})


class StandardWebhooks(unittest.TestCase):
    def test_a_billing_alert_verifies_and_tampering_does_not(self) -> None:
        key = bytes([3]) * 32
        secret = "whsec_" + base64.b64encode(key).decode()
        body = json.dumps({"type": "billing.alert", "alert": {"id": "bal_1", "kind": "debt"}})
        signature = base64.b64encode(hmac.new(key, f"bal_1.1700000000.{body}".encode(), hashlib.sha256).digest()).decode()
        headers = {"Webhook-Id": "bal_1", "webhook-timestamp": "1700000000", "webhook-signature": f"v1,AAAA v1,{signature}"}
        verify = mirabase.verify_standard_webhook
        self.assertTrue(verify(secret=secret, headers=headers, body=body, now_seconds=1_700_000_100))
        self.assertFalse(verify(secret=secret, headers=headers, body=body + " ", now_seconds=1_700_000_100))
        self.assertFalse(verify(secret=secret, headers=headers, body=body, now_seconds=1_700_000_301))
        self.assertFalse(verify(secret="whsec_" + base64.b64encode(bytes([4]) * 32).decode(), headers=headers, body=body, now_seconds=1_700_000_100))
        self.assertFalse(verify(secret="whsec_***", headers=headers, body=body, now_seconds=1_700_000_100))
        alert = mirabase.parse_billing_alert(secret=secret, headers=headers, body=body, now_seconds=1_700_000_100)
        self.assertEqual(alert["type"], "billing.alert")


if __name__ == "__main__":
    unittest.main()
