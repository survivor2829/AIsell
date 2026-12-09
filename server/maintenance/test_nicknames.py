"""Custom nicknames (user 2026-11-29): one per computer, unique, shown in 大家的声音, searchable by the administrator."""
import json
import unittest
import urllib.request
from urllib.parse import quote

from feedback import normalize_nickname
import test_capsules
from test_capsules import CLIENT, OTHER, capsule

MINE, THEIRS = "a" * 64, "b" * 64


def feedback(install_id, feedback_id):
    return {"schema": 2, "id": feedback_id, "receiptToken": "1" * 64, "text": "导出卡住了", "category": "problem",
            "createdAt": "2026-11-29T10:00:00.000Z", "visibility": "public",
            "client": {**CLIENT, "installId": install_id}, "context": {}, "diagnostics": []}


class NicknameTest(unittest.TestCase):
    # The capsule tests' servers and helpers, without running their tests a second time.
    setUp, tearDown, post, rejected, get = (test_capsules.CapsuleServiceTest.setUp, test_capsules.CapsuleServiceTest.tearDown,
                                            test_capsules.CapsuleServiceTest.post, test_capsules.CapsuleServiceTest.rejected,
                                            test_capsules.CapsuleServiceTest.get)

    def claim(self, client, nickname, token):
        return self.post("/v1/nickname", {"installId": client["installId"], "nickname": nickname, "token": token})

    def test_rules(self):
        self.assertEqual(("深圳王总", "深圳王总"), normalize_nickname(" 深圳王总 "))
        self.assertEqual(("ABC科技", "abc科技"), normalize_nickname("ＡＢＣ科技"), "full width folds to half width")
        for bad in ("王", "一二三四五六七八九十一二三", "王总😀", "王 总", "王总13800138000", "小玺官方", "管理员", 42, None):
            with self.assertRaises(ValueError, msg=repr(bad)):
                normalize_nickname(bad)

    def test_claim_rename_and_uniqueness(self):
        self.assertEqual("深圳王总", self.claim(CLIENT, "深圳王总", MINE)["nickname"])
        self.assertEqual("深圳王总", self.claim(CLIENT, "深圳王总", MINE)["nickname"], "repeating the same claim is fine")
        self.assertEqual(409, self.rejected("/v1/nickname", {"installId": OTHER["installId"], "nickname": "深圳王总", "token": THEIRS}))
        self.claim(CLIENT, "ABC科技", MINE)
        self.assertEqual(409, self.rejected("/v1/nickname", {"installId": OTHER["installId"], "nickname": "abc科技", "token": THEIRS}), "case does not make a new name")
        self.claim(CLIENT, "深圳王总", MINE)
        # Only the secret that claimed a computer's nickname may change it.
        self.assertEqual(403, self.rejected("/v1/nickname", {"installId": CLIENT["installId"], "nickname": "别人改的", "token": THEIRS}))
        self.assertEqual(400, self.rejected("/v1/nickname", {"installId": CLIENT["installId"], "nickname": "王", "token": MINE}))
        self.assertEqual("广州王总", self.claim(CLIENT, "广州王总", MINE)["nickname"])
        # The old name is free again once its computer moved on.
        self.assertEqual("深圳王总", self.claim(OTHER, "深圳王总", THEIRS)["nickname"])
        self.assertEqual({"广州王总", "深圳王总"}, {item["nickname"] for item in self.get("/api/nicknames")["items"]})
        # A computer that lost its secret is reset by the administrator, then claims again with a new one.
        self.assertEqual(403, self.rejected("/v1/nickname", {"installId": CLIENT["installId"], "nickname": "新名字", "token": THEIRS}))
        request = urllib.request.Request(self.admin_origin + "/api/nicknames/release", json.dumps({"installId": CLIENT["installId"]}).encode(),
                                         {"Content-Type": "application/json", "Origin": self.admin_origin})
        with urllib.request.urlopen(request) as response:
            self.assertEqual({"ok": True}, json.load(response))
        self.assertEqual("新名字", self.claim(CLIENT, "新名字", THEIRS)["nickname"])

    def test_public_feedback_and_administrator_views_use_the_nickname(self):
        self.post("/v1/feedback", feedback(CLIENT["installId"], "12345678-1234-1234-1234-1234567890a1"))
        self.post("/v1/feedback", feedback(OTHER["installId"], "12345678-1234-1234-1234-1234567890a2"))
        self.claim(CLIENT, "深圳王总", MINE)
        public = {item["id"]: item for item in self.store.public_feedback()["items"]}
        self.assertEqual("深圳王总", public["12345678-1234-1234-1234-1234567890a1"]["nickname"])
        self.assertRegex(public["12345678-1234-1234-1234-1234567890a2"]["nickname"], r"^[一-鿿]{4,8}·\d{1,2}$", "others keep the random persona")
        admin = {item["id"]: item for item in self.store.feedback_overview()["items"]}
        self.assertEqual("深圳王总", admin["12345678-1234-1234-1234-1234567890a1"]["nickname"])
        self.post("/v1/capsules", {"client": CLIENT, "capsule": capsule()})
        found = self.get("/api/capsules?nickname=" + quote("深圳王总"))
        self.assertEqual(1, found["total"])
        self.assertEqual("深圳王总", found["items"][0]["nickname"])
        self.assertEqual(0, self.get("/api/capsules?nickname=" + quote("没有这个"))["total"], "unknown nickname finds nothing")


if __name__ == "__main__":
    unittest.main()
