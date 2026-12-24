import unittest

from content_engine.narrated_production import match_footage_to_words


def shot(segment_id, start, said='', asset='a1', **extra):
    return {'segment_id': segment_id, 'asset_id': asset, 'media_kind': 'video', 'source_start_ms': start,
            'source_end_ms': start + 4000, 'target_duration_ms': 4000, 'verifiable_text': said,
            'tags': ['室内', '清洁设备'], 'quality_score': .7, **extra}


class WordMatchingTest(unittest.TestCase):
    def setUp(self):
        self.pool = [shot('walk', 0, '啊？这是录啥呢？'), shot('bucket', 4000, '你这个桶怎么卖的？'),
                     shot('crowd', 8000), shot('valve', 12000, '把吸水阀抬起。', shot_type='operation'),
                     shot('back', 16000, '倒退再吸回来，把水刮干。', shot_type='operation'),
                     shot('end', 20000, '好的。'), shot('spare', 0, asset='a2')]
        self.phrases = [{'text': '地面洗完，验收不好过。', 'shot_ids': ['walk']},
                        {'text': '把吸水阀抬起，倒退再吸回来，就能把水刮干。', 'shot_ids': ['bucket', 'crowd']},
                        {'text': '你最怕留下什么？', 'shot_ids': ['valve']}]
        self.required = [3000, 7000, 3000]

    def ids(self, phrases):
        return [phrase['shot_ids'] for phrase in phrases]

    def test_a_sentence_runs_over_the_footage_that_shows_it(self):
        out = match_footage_to_words(self.phrases, self.pool, self.required)
        self.assertEqual(['valve', 'back'], out[1]['shot_ids'], 'the demonstration, unbroken and in order')
        self.assertEqual(['walk'], out[0]['shot_ids'], 'a sentence without a match keeps its footage')
        self.assertEqual([p['text'] for p in self.phrases], [p['text'] for p in out], 'the words never change')
        flat = sum(self.ids(out), [])
        self.assertEqual(len(flat), len(set(flat)), 'no window twice')
        for phrase, need in zip(out, self.required):
            self.assertGreaterEqual(len(phrase['shot_ids']) * 4000, need, 'every sentence stays covered')

    def test_silent_footage_keeps_the_plan(self):
        pool = [dict(item, verifiable_text='') for item in self.pool]
        self.assertEqual(self.phrases, match_footage_to_words(self.phrases, pool, self.required))

    def test_a_shared_topic_word_is_not_a_match(self):
        phrases = [dict(self.phrases[1], text='清洁设备怎么选？')]
        self.assertEqual(phrases, match_footage_to_words(phrases, self.pool, [7000]))

    def test_a_match_that_leaves_too_little_footage_is_given_up(self):
        # Exactly enough footage for the plan: taking one long window for a short need starves another sentence.
        pool = [shot('a', 0, target_duration_ms=6000), shot('b', 6000, '把吸水阀抬起，倒退再吸。', target_duration_ms=9000)]
        phrases = [{'text': '把吸水阀抬起，倒退再吸。', 'shot_ids': ['a']}, {'text': '另外一句很长。', 'shot_ids': ['b']}]
        self.assertEqual(phrases, match_footage_to_words(phrases, pool, [5000, 8000]))

    def test_the_opening_differs_from_the_other_works(self):
        phrases = [dict(self.phrases[1], shot_ids=['walk', 'bucket'])]
        out = match_footage_to_words(phrases, self.pool, [7000], opening_avoid=[self.pool[3]])
        self.assertNotEqual('valve', out[0]['shot_ids'][0])

    def test_a_fresh_take_wins_over_one_another_work_used(self):
        pool = self.pool + [shot('valve2', 4000, '把吸水阀抬起。', 'a2', shot_type='operation'),
                            shot('back2', 8000, '倒退再吸回来，把水刮干。', 'a2', shot_type='operation')]
        out = match_footage_to_words(self.phrases, pool, self.required, used_elsewhere={'valve', 'back'})
        self.assertEqual(['valve2', 'back2'], out[1]['shot_ids'])


if __name__ == '__main__':
    unittest.main()
