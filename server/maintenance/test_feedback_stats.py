"""Counts behind 大家的声音 (user 2026-11-30): every feedback counts, only numbers are public, grouped per computer."""
import json
import time
import unittest
import urllib.request

import test_capsules
import test_nicknames
from test_capsules import CLIENT, OTHER
from test_nicknames import MINE, feedback


def private(install_id, feedback_id):
    return {**feedback(install_id, feedback_id), "visibility": "private", "text": "只给开发者看的内容"}


class FeedbackStatsTest(unittest.TestCase):
    # The capsule tests' servers and helpers, without running their tests a second time.
    setUp, tearDown, post = test_capsules.CapsuleServiceTest.setUp, test_capsules.CapsuleServiceTest.tearDown, test_capsules.CapsuleServiceTest.post
    claim = test_nicknames.NicknameTest.claim

    def stats(self):
        with urllib.request.urlopen(self.origin + "/v1/feedback/stats") as response:
            return json.load(response)

    def test_counts_every_feedback_per_computer_without_text(self):
        empty = self.stats()
        self.assertEqual((0, 0, []), (empty["total"], empty["people"], empty["ranking"]))
        self.assertEqual(30, len(empty["days"]))
        # Days are Beijing dates; a run that crosses midnight may see yesterday as the last day.
        self.assertIn(empty["days"][-1]["date"], {time.strftime("%Y-%m-%d", time.gmtime(time.time() + 8 * 3600 - lag)) for lag in (0, 86400)})

        ids = [f"12345678-1234-1234-1234-1234567890b{index}" for index in range(5)]
        self.post("/v1/feedback", feedback(CLIENT["installId"], ids[0]))
        self.post("/v1/feedback", private(CLIENT["installId"], ids[1]))
        self.post("/v1/feedback", private(CLIENT["installId"], ids[2]))
        self.post("/v1/feedback", feedback(OTHER["installId"], ids[3]))
        self.post("/v1/feedback", feedback(OTHER["installId"], ids[4]))
        self.claim(CLIENT, "深圳王总", MINE)
        self.store.update_feedback({"id": ids[0], "status": "resolved"})
        # A post the developer hid from the public list no longer counts.
        self.store.update_feedback({"id": ids[4], "status": "pending", "hidden": True})

        stats = self.stats()
        self.assertEqual(4, stats["total"])
        self.assertEqual(2, stats["people"])
        self.assertEqual({"pending": 3, "in_progress": 0, "resolved": 1}, stats["statuses"])
        self.assertEqual(["深圳王总", 3], [stats["ranking"][0]["nickname"], stats["ranking"][0]["count"]], "private feedback counts too")
        self.assertRegex(stats["ranking"][1]["nickname"], r"^[一-鿿]{4,8}·\d{1,2}$")
        self.assertEqual(1, stats["ranking"][1]["count"])
        self.assertEqual(4, stats["days"][-1]["count"] + stats["days"][-2]["count"])
        self.assertEqual({"nickname", "avatarSeed", "count"}, set(stats["ranking"][0]))
        # The ranking is capped; the people count still covers everyone.
        self.store.STATS_RANKING = 1
        self.store.update_feedback({"id": ids[1], "status": "in_progress"})
        capped = self.stats()
        self.assertEqual((2, 1, 1), (capped["people"], len(capped["ranking"]), capped["statuses"]["in_progress"]), "a change shows at once")
        raw = json.dumps(stats, ensure_ascii=False)
        for secret in ("只给开发者看的内容", "导出卡住了", CLIENT["installId"], OTHER["installId"]):
            self.assertNotIn(secret, raw, "only numbers and public names leave the server")


if __name__ == "__main__":
    unittest.main()
