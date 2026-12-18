"""Team accounts (user 2026-11-30): a main account's sub-accounts share its 算力 pool, each may have a cap,
never outlive the main account, and every management step, charge and login leaves a trace."""
import time
import unittest

import test_billing
from test_billing import ADMIN, PREFIX

INSTALL_OWNER = "44444444-4444-4444-4444-444444444444"
INSTALL_MEMBER = "55555555-5555-5555-5555-555555555555"
INSTALL_OTHER = "66666666-6666-6666-6666-666666666666"


class TeamTest(unittest.TestCase):
    # The billing tests' server (with a fake paid upstream) and helpers, without running their tests again.
    setUp, tearDown, call = test_billing.BillingTest.setUp, test_billing.BillingTest.tearDown, test_billing.BillingTest.call

    def login(self, phone, install, password="abc12345"):
        status, body = self.call(PREFIX + "/session", {"appId": "com.aihuoke.desktop.test", "channel": "test", "version": "1.3.89",
                                                       "installId": install, "phone": phone, "password": password})
        self.assertEqual(200, status, body)
        return body

    def owner(self, phone="13900000001", install=INSTALL_OWNER, points=50_000_000):
        status, created = self.call("/v1/accounts-admin/accounts", {"phone": phone, "password": "abc12345"}, admin=ADMIN)
        self.assertEqual(200, status, created)
        session = self.login(phone, install)
        # Bring the pool to exactly this many points (a new account starts with the grant).
        adjust = points - self.balance(session["token"])["balance"]
        if adjust:
            self.assertEqual(200, self.call(f"/v1/accounts-admin/accounts/{created['id']}/recharge", {"points": adjust}, admin=ADMIN)[0])
        self.assertTrue(session["account"]["isOwner"])
        return created["id"], session["token"], self.ticket(session["token"])

    def ticket(self, token):
        status, body = self.app("/ticket", {"password": "abc12345"}, token)
        self.assertEqual(200, status, body)
        return body["ticket"]

    def app(self, route, body=None, token="", ticket=None):
        return self.call(PREFIX + "/account/admin" + route, body, token, headers={"X-Xiaoxi-Admin-Ticket": ticket} if ticket else None)

    def member(self, token, ticket, phone="13900000002", **extra):
        status, created = self.app("/accounts", {"phone": phone, "password": "abc12345", **extra}, token, ticket)
        self.assertEqual(200, status, created)
        return created["id"]

    def chat(self, token):
        return self.call(PREFIX + "/deepseek/chat/completions", {"model": "deepseek-v4-flash", "messages": []}, token)

    def balance(self, token):
        return self.call(PREFIX + "/billing/balance", token=token)[1]

    def listed(self, token, ticket):
        status, body = self.app("/accounts", token=token, ticket=ticket)
        self.assertEqual(200, status, body)
        return {item["id"]: item for item in body["accounts"]}

    def test_sub_accounts_spend_from_the_pool_and_are_counted_per_person(self):
        owner_id, token, ticket = self.owner()
        member_id = self.member(token, ticket)
        member = self.login("13900000002", INSTALL_MEMBER)
        self.assertTrue(member["account"]["isMember"])
        before = self.balance(token)["balance"]
        self.assertEqual(200, self.chat(member["token"])[0])
        spent = before - self.balance(token)["balance"]
        self.assertGreater(spent, 0, "the sub-account's call comes off the main account's balance")
        shared = self.balance(member["token"])
        self.assertEqual((before - spent, True), (shared["balance"], shared["shared"]))
        listed = self.listed(token, ticket)
        self.assertEqual({owner_id, member_id}, set(listed), "a main account sees only its own team")
        self.assertEqual(spent, listed[member_id]["usage"]["totalPoints"])
        self.assertEqual(0, listed[owner_id]["usage"]["totalPoints"])
        self.assertEqual(before - spent, listed[owner_id]["balance"])
        charges = self.app(f"/charges?accountId={member_id}", token=token, ticket=ticket)[1]["charges"]
        self.assertEqual([(member_id, spent)], [(item["accountId"], item["points"]) for item in charges])

    def test_a_cap_stops_only_that_sub_account_until_raised(self):
        _, token, ticket = self.owner()
        member_id = self.member(token, ticket, quotaPoints=1)
        member = self.login("13900000002", INSTALL_MEMBER)["token"]
        self.assertEqual(200, self.chat(member)[0], "the first call starts under the cap")
        status, refused = self.chat(member)
        self.assertEqual((402, "credit_exhausted", "member_quota"), (status, refused["error"], refused["reason"]))
        self.assertTrue(self.balance(member)["quotaReached"])
        self.assertEqual(200, self.chat(token)[0], "the main account and the pool are untouched")
        self.assertEqual(200, self.app(f"/accounts/{member_id}/quota", {"quotaPoints": None}, token, ticket)[0])
        self.assertEqual(200, self.chat(member)[0])
        self.assertEqual("quota_invalid", self.app(f"/accounts/{member_id}/quota", {"quotaPoints": -1}, token, ticket)[1]["error"])

    def test_an_empty_pool_stops_the_whole_team(self):
        owner_id, token, ticket = self.owner(points=1)
        self.member(token, ticket)
        member = self.login("13900000002", INSTALL_MEMBER)["token"]
        self.assertEqual(200, self.chat(member)[0])
        status, refused = self.chat(member)
        self.assertEqual((402, "credit_exhausted"), (status, refused.get("error")))
        self.assertEqual(402, self.chat(token)[0])

    def test_a_sub_account_never_outlives_its_main_account(self):
        owner_id, token, ticket = self.owner()
        soon = time.time() + 3600
        self.assertEqual(200, self.call(f"/v1/accounts-admin/accounts/{owner_id}/expires", {"expiresAt": soon}, admin=ADMIN)[0])
        status, refused = self.app("/accounts", {"phone": "13900000002", "password": "abc12345", "expiresAt": soon + 60}, token, ticket)
        self.assertEqual((400, "expires_after_owner"), (status, refused["error"]))
        member_id = self.member(token, ticket)
        self.assertIsNone(self.listed(token, ticket)[member_id]["expiresAt"], "no date of its own: it follows the main account")
        self.assertEqual("expires_after_owner", self.app(f"/accounts/{member_id}/expires", {"expiresAt": soon + 60}, token, ticket)[1]["error"])
        self.assertEqual(200, self.app(f"/accounts/{member_id}/expires", {"expiresAt": soon - 1800}, token, ticket)[0])
        member = self.login("13900000002", INSTALL_MEMBER)["token"]
        self.assertEqual(200, self.call(PREFIX + "/capabilities", token=member)[0])
        # Renewing the main account carries a sub-account without its own date along.
        self.assertEqual(200, self.app(f"/accounts/{member_id}/expires", {"expiresAt": None}, token, ticket)[0])
        self.assertEqual(200, self.call(f"/v1/accounts-admin/accounts/{owner_id}/expires", {"expiresAt": soon + 86400}, admin=ADMIN)[0])
        self.assertIsNone(self.listed(token, ticket)[member_id]["expiresAt"])
        # The main account stops: its sub-accounts stop with it, sessions included.
        self.assertEqual(200, self.call(f"/v1/accounts-admin/accounts/{owner_id}/status", {"status": "disabled"}, admin=ADMIN)[0])
        self.assertEqual(401, self.call(PREFIX + "/capabilities", token=member)[0])
        self.assertIsNone(self.server.config.sessions.subject(member), "every route reading the session refuses it, not just some")
        status, refused = self.call(PREFIX + "/session", {"appId": "com.aihuoke.desktop.test", "channel": "test", "version": "1.3.89",
                                                          "installId": INSTALL_MEMBER, "phone": "13900000002", "password": "abc12345"})
        self.assertEqual((403, "account_disabled"), (status, refused["error"]))

    def test_a_main_account_manages_only_its_own_sub_accounts(self):
        owner_id, token, ticket = self.owner()
        other_id, other_token, other_ticket = self.owner("13900000003", INSTALL_OTHER)
        member_id = self.member(token, ticket)
        for route, body in ((f"/accounts/{member_id}/status", {"status": "disabled"}), (f"/accounts/{other_id}/reset-password", {"password": "new12345"}),
                            (f"/accounts/{owner_id}/quota", {"quotaPoints": 5})):
            self.assertEqual(404, self.app(route, body, other_token, other_ticket)[0], route)
        self.assertEqual(404, self.app(f"/accounts/{member_id}/recharge", {"points": 5}, token, ticket)[0], "money stays with administrators")
        self.assertEqual(404, self.app(f"/accounts/{member_id}/multi-device", {"enabled": True}, token, ticket)[0], "seats stay with administrators")
        self.assertEqual(404, self.app(f"/accounts/{owner_id}/quota", {"quotaPoints": 5}, token, ticket)[0], "a main account cannot cap itself")
        member = self.login("13900000002", INSTALL_MEMBER)["token"]
        self.assertEqual(403, self.app("/ticket", {"password": "abc12345"}, member)[0], "a sub-account manages nothing")
        self.assertEqual(404, self.app(f"/charges?accountId={other_id}", token=token, ticket=ticket)[0])
        self.assertEqual(200, self.app(f"/accounts/{member_id}/status", {"status": "disabled"}, token, ticket)[0])
        self.assertEqual(401, self.call(PREFIX + "/capabilities", token=member)[0], "disabling signs the sub-account out")

    def test_every_change_charge_and_login_is_on_the_trail(self):
        owner_id, token, ticket = self.owner()
        member_id = self.member(token, ticket, quotaPoints=500)
        self.app(f"/accounts/{member_id}/quota", {"quotaPoints": 800}, token, ticket)
        self.app(f"/accounts/{member_id}/reset-password", {"password": "secret987"}, token, ticket)
        self.login("13900000002", INSTALL_MEMBER, "secret987")
        other_id, other_token, other_ticket = self.owner("13900000003", INSTALL_OTHER)
        events = self.app("/events", token=token, ticket=ticket)[1]["events"]
        actions = [(item["action"], item["accountId"]) for item in events]
        for expected in (("create_member", member_id), ("quota", member_id), ("reset_password", member_id), ("login", member_id), ("login", owner_id)):
            self.assertIn(expected, actions)
        self.assertNotIn(other_id, {item["accountId"] for item in events}, "a main account sees its own team only")
        self.assertEqual("13900000001", next(item for item in events if item["action"] == "quota")["actor"])
        self.assertEqual({"from": 500, "to": 800}, next(item for item in events if item["action"] == "quota")["detail"])
        self.assertNotIn("secret987", str(events), "a new password is never written down")
        # The administrator sees everything and can top a team up from the app; it goes into the shared pool.
        admin_id = self.owner("13900000009", "77777777-7777-7777-7777-777777777777")[0]
        self.assertEqual(200, self.call(f"/v1/accounts-admin/accounts/{admin_id}/admin", {"enabled": True}, admin=ADMIN)[0])
        admin_token = self.login("13900000009", "77777777-7777-7777-7777-777777777777")["token"]
        admin_ticket = self.ticket(admin_token)
        before = self.balance(token)["balance"]
        status, body = self.app(f"/accounts/{member_id}/recharge", {"points": 300, "note": "补算力"}, admin_token, admin_ticket)
        self.assertEqual(200, status, body)
        self.assertEqual(before + 300, self.balance(token)["balance"])
        admin_before = self.balance(admin_token)["balance"]
        self.assertEqual((200, {"ok": True, "balance": admin_before + 300}),
                         self.app(f"/accounts/{admin_id}/recharge", {"points": 300}, admin_token, admin_ticket))
        self.assertEqual("cannot_change_self", self.app(f"/accounts/{admin_id}/status", {"status": "disabled"}, admin_token, admin_ticket)[1]["error"])
        listed = self.listed(admin_token, admin_ticket)
        self.assertEqual(admin_before + 300, listed[admin_id]["balance"])
        charges = self.app("/charges", token=admin_token, ticket=admin_ticket)
        self.assertEqual(200, charges[0], "an administrator reads everyone's charges without a filter")
        everything = self.app("/events", token=admin_token, ticket=admin_ticket)[1]["events"]
        self.assertIn(other_id, {item["accountId"] for item in everything})
        recharge = next(item for item in everything if item["action"] == "recharge")
        self.assertEqual(("13900000009", 300), (recharge["actor"], recharge["detail"]["points"]))
        self.assertIn(("recharge", member_id), [(item["action"], item["accountId"]) for item in self.app("/events", token=token, ticket=ticket)[1]["events"]])

    def test_an_administrator_opens_a_sub_account_for_any_main_account(self):
        owner_id, token, ticket = self.owner()
        admin_id = self.owner("13900000009", "77777777-7777-7777-7777-777777777777")[0]
        self.call(f"/v1/accounts-admin/accounts/{admin_id}/admin", {"enabled": True}, admin=ADMIN)
        admin_token = self.login("13900000009", "77777777-7777-7777-7777-777777777777")["token"]
        admin_ticket = self.ticket(admin_token)
        status, body = self.app("/accounts", {"phone": "13900000005", "password": "abc12345", "parentId": owner_id, "quotaPoints": 10}, admin_token, admin_ticket)
        self.assertEqual(200, status, body)
        self.assertEqual((owner_id, 10), (self.listed(token, ticket)[body["id"]]["parentId"], self.listed(token, ticket)[body["id"]]["quotaPoints"]))
        self.assertEqual("owner_invalid", self.app("/accounts", {"phone": "13900000006", "password": "abc12345", "parentId": body["id"]}, admin_token, admin_ticket)[1]["error"],
                         "no sub-account of a sub-account")


    def test_a_reused_running_job_cannot_run_far_past_the_cap(self):
        _, token, ticket = self.owner()
        member_id = self.member(token, ticket, quotaPoints=1000)
        self.login("13900000002", INSTALL_MEMBER)
        billing, subject = self.server.billing, self.server.accounts.admin_subject(member_id)
        self.assertTrue(billing.admit(subject, "job-aaaaaaaa"))

        def spent(points):
            billing._used_locked = lambda _subject: points
        spent(1001)
        self.assertFalse(billing.admit(subject, "job-bbbbbbbb"), "nothing new starts past the cap")
        self.assertTrue(billing.admit(subject, "job-aaaaaaaa"), "the running job may finish")
        spent(1000 + billing.debt_floor_points)
        self.assertFalse(billing.admit(subject, "job-aaaaaaaa"), "but not without end")

    def test_customers_never_see_the_operators_remarks_and_a_retry_is_logged_once(self):
        owner_id, token, ticket = self.owner()
        admin_id = self.owner("13900000009", "77777777-7777-7777-7777-777777777777")[0]
        self.call(f"/v1/accounts-admin/accounts/{admin_id}/admin", {"enabled": True}, admin=ADMIN)
        admin_token = self.login("13900000009", "77777777-7777-7777-7777-777777777777")["token"]
        admin_ticket = self.ticket(admin_token)
        with self.server.accounts.lock:
            self.server.accounts.db.execute("UPDATE accounts SET note='谨慎续期' WHERE id=?", (owner_id,))
            self.server.accounts.db.commit()
        body = {"points": 300, "note": "内部备注", "requestId": "retry-12345678"}
        before = self.balance(token)["balance"]
        for _ in range(2):
            self.assertEqual(200, self.app(f"/accounts/{owner_id}/recharge", body, admin_token, admin_ticket)[0])
        self.assertEqual(before + 300, self.balance(token)["balance"])
        events = self.app("/events", token=token, ticket=ticket)[1]["events"]
        topups = [item for item in events if item["detail"].get("points") == 300]
        self.assertEqual(["管理员"], [item["actor"] for item in topups], "credited once, logged once, by 管理员")
        seen = str((events, self.listed(token, ticket), self.app("/charges", token=token, ticket=ticket)[1]))
        for secret in ("内部备注", "谨慎续期", "13900000009"):
            self.assertNotIn(secret, seen)
        self.assertIn("谨慎续期", str(self.listed(admin_token, admin_ticket)))

    def test_an_administrator_cannot_top_themselves_up_through_a_sub_account(self):
        owner_id, token, ticket = self.owner()
        member_id = self.member(token, ticket)
        self.call(f"/v1/accounts-admin/accounts/{owner_id}/admin", {"enabled": True}, admin=ADMIN)
        before = self.balance(token)["balance"]
        self.assertEqual("cannot_change_self", self.app(f"/accounts/{member_id}/recharge", {"points": 300}, token, ticket)[1]["error"])
        self.assertEqual(before, self.balance(token)["balance"])

    def test_a_cap_on_an_unblocked_team_still_names_the_cap(self):
        owner_id, token, ticket = self.owner(points=-10)
        self.call(f"/v1/accounts-admin/accounts/{owner_id}/billing-access", {"unblocked": True}, admin=ADMIN)
        self.member(token, ticket, quotaPoints=0)
        member = self.login("13900000002", INSTALL_MEMBER)["token"]
        self.assertEqual("member_quota", self.chat(member)[1].get("reason"))


if __name__ == "__main__":
    unittest.main()
