import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
import uuid
from unittest import mock

from content_engine.creative_domain import CreativeDomain
from content_engine.creative_render import HybridCreativeRenderer, FFmpegCreativeRenderer
from content_engine.apimart_cover import APIMartOutcomeUnknown
from content_engine.narration_alignment import CAPTION_LINE_WIDTH, _line_width, reference_caption_cues, spoken_key
from content_engine.video_presentation import presentation, validate_headlines
from content_engine.errors import ContentEngineError
from content_engine.database import Database


class VideoPresentationTests(unittest.TestCase):
    def test_original_frame_cover_uses_adopted_source_without_text_or_brand(self):
        with tempfile.TemporaryDirectory() as temporary:
            renderer = FFmpegCreativeRenderer(Path(temporary))
            packaging = {'title': '不应添加的课程标题', 'brand': {'logo_asset_id': 'logo'},
                         'cover': {'mode': 'local_frame', 'preserve_source': True}}
            recipe = {'kind': 'mix', 'packaging': packaging, 'visual_segments': [
                {'asset_id': 'footage', 'start_ms': 2000, 'end_ms': 5000, 'media_kind': 'video'}]}
            with mock.patch.object(renderer, '_render_cover') as render:
                renderer.render_cover_for_candidate(Path('finished.mp4'), Path('cover.jpg'), recipe,
                                                    lambda _: Path('original.mp4'))
                self.assertEqual(Path('original.mp4'), render.call_args.args[0])
                self.assertEqual(2.5, render.call_args.kwargs['seek_seconds'])
            args = renderer._cover_video_args(Path('original.mp4'), packaging,
                                             lambda _: self.fail('Original frame must not resolve a logo'))
            self.assertNotIn('drawtext', ' '.join(args))
            self.assertNotIn('drawbox', ' '.join(args))
            # The old purple "course" title band is gone: a local cover is the clean frame.
            plain = renderer._cover_filter({'title': '课程标题', 'cover': {'mode': 'local_frame'}})
            self.assertNotIn('drawbox', plain)
            self.assertNotIn('drawtext', plain)

    def test_narration_v2_mix_has_fades_ducking_and_verified_loudness(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / 'base.mp4').write_bytes(b'fixture')
            (root / 'music.wav').write_bytes(b'fixture')
            renderer = FFmpegCreativeRenderer(root)
            recipe = {'imported_base_video': 'base.mp4', 'imported_music_path': 'music.wav',
                      'imported_audio_profile': 'narration_v2'}
            output = root / 'output.mp4'
            with mock.patch.object(renderer, 'probe_audio_duration_ms', return_value=14500), \
                 mock.patch.object(renderer, '_encode_mezzanine') as encode, \
                 mock.patch.object(renderer, 'calibrate_final_loudness') as calibrate:
                renderer.render_mezzanine(recipe=recipe, output=output, temp_dir=root, resolve_asset_path=lambda _: '')
                args = encode.call_args.args[0]
                filters = args[args.index('-filter_complex') + 1]
                self.assertIn('sidechaincompress', filters)
                self.assertIn('afade=t=out:st=13.700', filters)
                self.assertIn('loudnorm=I=-26', filters)
                self.assertNotIn('afftdn', filters)
                self.assertNotIn('atempo', filters)
                calibrate.assert_called_once_with(output, target_lufs=-16, max_true_peak=-1.5)
                encode.reset_mock(); calibrate.reset_mock()
                recipe.pop('imported_audio_profile')
                renderer.render_mezzanine(recipe=recipe, output=output, temp_dir=root, resolve_asset_path=lambda _: '')
                calibrate.assert_not_called()
                self.assertIn('volume=0.15', encode.call_args.args[0][encode.call_args.args[0].index('-filter_complex') + 1])

    def test_persisted_course_words_keep_measured_times_in_reference_packaging(self):
        captions = [{"text": "先看现场，再做判断。", "start_ms": 1000, "end_ms": 2800,
                     "words": [{"text": text, "start": start, "end": end, "confidence": None}
                               for text, start, end in [('先看', 1000, 1400), ('现场', 1400, 1800),
                                                        ('再做', 1900, 2300), ('判断', 2400, 2800)]]}]
        recipe = {"captions": captions, "voice_segment": {"start_ms": 1000, "end_ms": 2800},
                  "caption_presentation": "reference_narration", "presentation": presentation(captions, '现场判断'),
                  "packaging": {}}
        cues = HybridCreativeRenderer._public_props(recipe, {})['captions']
        self.assertEqual(captions[0]['text'], ''.join(cue['text'] for cue in cues))
        self.assertEqual([(0, 400), (400, 800), (900, 1300), (1400, 1800)],
                         [(word['startMs'], word['endMs']) for cue in cues for word in cue['words']])
        self.assertNotIn('start_ms', captions[0]['words'][0])
        props = HybridCreativeRenderer._public_props(recipe, {})
        self.assertEqual((0, 1800), (props['presentation']['points'][0]['startMs'],
                                    props['presentation']['points'][0]['endMs']))
        self.assertEqual(1000, recipe['presentation']['points'][0]['startMs'])

    def test_narration_opener_uses_complete_quoted_heading(self):
        title = '有人问：「学完了觉得没用怎么办」——这问题我每期都答，今天再答一遍。'
        self.assertEqual('学完了觉得没用怎么办', presentation([], title)['topic'])
        unbroken = '产品功能和适用环境需要结合实际现场条件以及完整产品资料进行判断'
        self.assertEqual(unbroken, presentation([], unbroken)['topic'])

    def test_sentence_page_preserves_every_observed_word_and_time(self):
        words = [{"text": text, "start_ms": index * 200, "end_ms": (index + 1) * 200}
                 for index, text in enumerate(['清洁', '机器人', '现场', '培训', '需要', '结合', '实际', '场景'])]
        text = ''.join(word['text'] for word in words)
        recipe = {"voice_segment": {"end_ms": 1600}, "caption_presentation": "reference_narration",
                  "presentation": presentation([], '现场培训'), "packaging": {},
                  "captions": [{"text": text, "start_ms": 0, "end_ms": 1600,
                                "alignment": {"source": "asr_words", "words": words}}]}
        cues = HybridCreativeRenderer._public_props(recipe, {})['captions']
        # One line per page (2026-11-19): the large presentation style fits 10 wide.
        self.assertEqual(['清洁机器人现场培训', '需要结合实际场景'], [cue['text'] for cue in cues])
        self.assertEqual(text, ''.join(cue['text'] for cue in cues))
        self.assertEqual([(w['text'], w['start_ms'], w['end_ms']) for w in words],
                         [(w['text'], w['startMs'], w['endMs']) for cue in cues for w in cue['words']])

    def test_observed_words_survive_grouping_and_remotion_manifest(self):
        words = [{"text": "看清", "start_ms": 100, "end_ms": 400}, {"text": "细节。", "start_ms": 450, "end_ms": 950}]
        captions = [{"text": "看清细节。", "start_ms": 100, "end_ms": 950,
                     "alignment": {"source": "asr_words", "words": words}}]
        cues = reference_caption_cues(captions)
        self.assertEqual(words, cues[0]["words"])
        recipe = {"voice_segment": {"end_ms": 1000}, "captions": captions, "caption_presentation": "reference_narration",
                  "presentation": presentation(captions, "看清细节"), "packaging": {}}
        props = HybridCreativeRenderer._public_props(recipe, {})
        self.assertEqual(1, len(props["captions"]))
        self.assertEqual(450, props["captions"][0]["words"][1]["startMs"])
        self.assertEqual("topic_fixed", props["presentation"]["templateId"])
        recipe.pop("presentation")
        self.assertNotIn("words", HybridCreativeRenderer._public_props(recipe, {})["captions"][0])

    def test_phrase_timing_paginates_long_sentences_without_inventing_word_times(self):
        text = '我们已经办了4期了，这次第5期，课程新增了机器人二开定制化服务；'
        pages = reference_caption_cues([{'text': text, 'start_ms': 100, 'end_ms': 6500}],
                                       sentence_pages=True)
        self.assertGreaterEqual(len(pages), 2)
        self.assertTrue(all(_line_width(page['text']) <= CAPTION_LINE_WIDTH for page in pages))
        self.assertEqual(text, ''.join(page['text'] for page in pages))
        self.assertEqual((100, 6500), (pages[0]['start_ms'], pages[-1]['end_ms']))
        self.assertTrue(all(page['timing_source'] == 'audio_measured_proportional' and 'words' not in page for page in pages))

    def test_long_opener_uses_semantic_pages_with_original_word_times(self):
        parts = ["干清洁设备这行久一点的老板，应该都吃过这种亏——",
                 "一个项目跟了半年，临到成交，",
                 "被一句「这个品牌本地已经有人备案了」给卡死，"]
        text = "".join(parts)
        words = [{"text": char, "start_ms": index * 180, "end_ms": index * 180 + 120}
                 for index, char in enumerate(text)]
        caption = {"text": text, "start_ms": 0, "end_ms": len(text) * 180,
                   "alignment": {"source": "asr_words", "words": words}}
        pages = reference_caption_cues([caption], sentence_pages=True)
        # One line per page: clauses stay whole where they fit, longer ones become even pages.
        self.assertEqual(text, "".join(p["text"] for p in pages))
        self.assertIn("一个项目跟了半年，临到成交，", [p["text"] for p in pages])
        self.assertTrue(all(_line_width(p["text"]) <= CAPTION_LINE_WIDTH and len(spoken_key(p["text"])) > 3 for p in pages))
        self.assertEqual(words, [w for p in pages for w in p["words"]])
        self.assertEqual([p["start_ms"] for p in pages[1:]], [p["end_ms"] for p in pages[:-1]])
        internal_short_clause = "这个项目已经经过多次现场沟通并且马上就要进入合同签订阶段，好，我们还需要继续跟进客户的现场需求以及采购计划才能完成交付，"
        no_flash = reference_caption_cues([{"text": internal_short_clause, "start_ms": 0, "end_ms": 9000}], sentence_pages=True)
        self.assertEqual(internal_short_clause, "".join(p["text"] for p in no_flash))
        self.assertTrue(all(len(spoken_key(p["text"])) > 3 and _line_width(p["text"]) <= CAPTION_LINE_WIDTH for p in no_flash))


    def test_sentence_pages_split_at_full_stop_not_comma(self):
        words = [{"text": text, "start_ms": index * 600, "end_ms": (index + 1) * 600}
                 for index, text in enumerate(["先看现场，", "再做判断。", "需要时，", "回来复训。"])]
        text = "".join(word["text"] for word in words)
        for alignment in ({"source": "asr_words", "words": words}, {}):
            cues = reference_caption_cues([{"text": text, "start_ms": 0, "end_ms": 2400,
                                            "alignment": alignment}], sentence_pages=True)
            self.assertEqual(["先看现场，再做判断。", "需要时，回来复训。"], [c["text"] for c in cues])
            self.assertEqual((0, 2400), (cues[0]["start_ms"], cues[-1]["end_ms"]))

    def test_unpunctuated_long_copy_paginates_without_changing_text_or_word_times(self):
        tokens = ['选择', '清洁机器人', '需要', '结合', '实际', '场地', '条件', '仔细', '判断'] * 3
        text = ''.join(tokens)
        words = [{'text': token, 'start_ms': index * 500, 'end_ms': (index + 1) * 500}
                 for index, token in enumerate(tokens)]
        for alignment in ({'source': 'asr_words', 'words': words}, {}):
            pages = reference_caption_cues([{'text': text, 'start_ms': 0, 'end_ms': len(words) * 500,
                                            'alignment': alignment}], sentence_pages=True)
            self.assertEqual(text, ''.join(page['text'] for page in pages))
            self.assertTrue(all(3 < len(page['text']) and _line_width(page['text']) <= CAPTION_LINE_WIDTH for page in pages))
            if alignment:
                self.assertEqual(words, [word for page in pages for word in page['words']])
            else:
                self.assertTrue(all(page['timing_source'] == 'audio_measured_proportional' for page in pages))

    def test_outline_uses_observed_sentence_boundaries(self):
        captions = [{"text": "先看外观。再看细节。", "start_ms": 0, "end_ms": 3000, "alignment": {"sentences": [
            {"text": "先看外观。", "start_ms": 100, "end_ms": 1200}, {"text": "再看细节。", "start_ms": 1700, "end_ms": 2800}]}}]
        result = presentation(captions, "看清产品", "key_points")
        self.assertEqual([100, 1700], [point["startMs"] for point in result["points"]])
        self.assertEqual(["先看外观", "再看细节"], [point["text"] for point in result["points"]])

    def test_title_only_edit_composes_saved_background_without_provider(self):
        with tempfile.TemporaryDirectory() as root:
            background, target = Path(root) / "background.png", Path(root) / "cover.jpg"
            background.write_bytes(b"test")
            row = {"id": "generated_video_" + "a" * 32, "status": "completed", "thumbnail_path": str(target),
                   "recipe_json": json.dumps({"packaging": {"cover": {"background_path": str(background), "plan": {}}}})}
            calls = []
            fake = SimpleNamespace(_generated_row=lambda _: row, _validate_generated_path=lambda value: Path(value),
                renderer=SimpleNamespace(compose_cover=lambda *args, **kwargs: calls.append(args)),
                connection=SimpleNamespace(execute=lambda *args: None), _resolve_asset_path=None,
                _json=json.dumps, _now=lambda: "now", _public_generated=lambda value: value)
            CreativeDomain.update_cover_title(fake, row["id"], ["先看细节", "再做选择"])
            self.assertEqual(background, calls[0][0])
            self.assertEqual(["先看细节", "再做选择"], calls[0][2]["cover"]["plan"]["headline_lines"])
            self.assertTrue(background.is_file())

    def test_rejects_overlong_cover_headline(self):
        with self.assertRaises(ContentEngineError):
            validate_headlines(["这是一个超过十二个字符的封面标题"])

    def test_import_without_music_registers_video_even_when_cover_is_unavailable(self):
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            source = root / "source.mp4"
            source.write_bytes(b"isolated-video-fixture")
            database = Database(root / "engine").open()
            def render(**request):
                self.assertNotIn("imported_music_path", request["recipe"])
                target = request["output_dir"]
                target.mkdir(parents=True)
                (target / "video.mp4").write_bytes(source.read_bytes())
                (target / "cover.jpg").write_bytes(b"local-cover")
                return {"video_path": target / "video.mp4", "thumbnail_path": target / "cover.jpg"}
            cloud = SimpleNamespace(configured=True, transcribe=lambda *_args: [
                {"transcript": "看清细节。", "start_ms": 100, "end_ms": 2800,
                 "metadata": {"words": [{"text": "看清", "begin_time": 100, "end_time": 1000},
                                          {"text": "细节", "begin_time": 1100, "end_time": 2800}]}}])
            analyzer = SimpleNamespace(cloud_client=cloud, ffmpeg_path="fake", _command=lambda *_args: None)
            renderer = SimpleNamespace(_probe_rendered_media=lambda _: {"duration_ms": 3000}, render=render)
            try:
                with mock.patch.object(CreativeDomain, "_sync_configured_voice_persona"):
                    domain = CreativeDomain(database, new_id=lambda prefix: prefix + "_" + uuid.uuid4().hex,
                        now=lambda: "2026-09-22T12:00:00Z", analyzer=analyzer, renderer=renderer,
                        cover_client=SimpleNamespace(configured=False))
                task = domain.import_base_video({"source_id": "digital_human_" + uuid.uuid4().hex,
                    "input_video_path": str(source), "title": "看清细节", "confirmed_script": "看清细节。",
                    "template_id": "topic_fixed", "cover_mode": "apimart"})
                result = domain.run_task(task["task_id"])
                self.assertEqual("completed", result["status"], result)
                self.assertTrue(result["generated_video_id"].startswith("generated_video_"))
                self.assertEqual(1, database.connection.execute("SELECT count(*) FROM finished_videos").fetchone()[0])
                self.assertEqual("completed", database.connection.execute("SELECT status FROM generated_videos").fetchone()[0])
                cover_task = database.connection.execute("SELECT status,error_code FROM content_tasks WHERE task_type='creative_cover'").fetchone()
                self.assertNotEqual("completed", cover_task["status"])
                self.assertEqual("apimart_not_configured", cover_task["error_code"])
            finally:
                database.close()

    def test_prepared_transcript_reuses_paid_result_and_rejects_changed_source(self):
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            source = root / "source.mp4"
            source.write_bytes(b"frozen-video-fixture")
            database = Database(root / "engine").open()
            def render(**request):
                target = request["output_dir"]
                target.mkdir(parents=True)
                (target / "video.mp4").write_bytes(source.read_bytes())
                (target / "cover.jpg").write_bytes(b"local-cover")
                return {"video_path": target / "video.mp4", "thumbnail_path": target / "cover.jpg"}
            analyzer = SimpleNamespace(cloud_client=None, ffmpeg_path="not-needed",
                _command=lambda *_args: self.fail("Prepared speech must not be transcribed again"))
            renderer = SimpleNamespace(_probe_rendered_media=lambda _: {"duration_ms": 3000}, render=render)
            try:
                with mock.patch.object(CreativeDomain, "_sync_configured_voice_persona"):
                    domain = CreativeDomain(database, new_id=lambda prefix: prefix + "_" + uuid.uuid4().hex,
                        now=lambda: "2026-10-08T12:00:00Z", analyzer=analyzer, renderer=renderer,
                        cover_client=SimpleNamespace(configured=False))
                request = {"source_id": "digital_human_" + uuid.uuid4().hex, "input_video_path": str(source),
                    "title": "看清细节", "confirmed_script": "看清细节。", "cover_mode": "local_frame",
                    "prepared_transcript": {"source_sha256": domain._sha256_file(source), "time_unit": "ms",
                        "utterances": [{"text": "看清细节。", "start_time": 100, "end_time": 2800,
                            "words": [{"text": "看清", "start_time": 100, "end_time": 1000},
                                      {"text": "细节", "start_time": 1100, "end_time": 2800}]}]}}
                task = domain.import_base_video(request)
                result = domain.run_task(task["task_id"])
                self.assertEqual("completed", result["status"], result)
                recipe = json.loads(database.connection.execute("SELECT recipe_json FROM generated_videos WHERE id = ?", (result["generated_video_id"],)).fetchone()[0])
                self.assertFalse(recipe["presentation"]["showTitle"])
                self.assertEqual("reference_narration", recipe["caption_presentation"])
                props = HybridCreativeRenderer._public_props(recipe, {})
                self.assertFalse(props["presentation"]["showTitle"])
                self.assertTrue(props["captions"])
                # Full-cover queries cannot purchase, and a lost poll resumes
                # the same provider receipt without ASR, planning or a new POST.
                design = {"mode": "full_design", "aspect": "3:4", "title": "看清细节",
                          "style": "paper", "frame_seconds": 1, "request_id": str(uuid.uuid4())}
                video_id = result["generated_video_id"]
                with self.assertRaises(ContentEngineError) as caught:
                    domain.regenerate_cover(video_id, design, recover_only=True)
                self.assertEqual("cover_not_submitted", caught.exception.code)
                self.assertEqual(0, database.connection.execute("SELECT count(*) FROM cover_generation_ledger").fetchone()[0])
                cover_task = domain.regenerate_cover(video_id, design)
                with self.assertRaises(ContentEngineError) as caught:
                    domain.regenerate_cover(video_id, design, recover_only=True)
                self.assertEqual("cover_not_submitted", caught.exception.code)
                local_failure = domain.run_task(cover_task["task_id"])
                self.assertNotEqual("completed", local_failure["status"])
                self.assertEqual("planned", database.connection.execute("SELECT status FROM cover_generation_ledger").fetchone()[0], "local preparation failure must not mark a paid submission")
                self.assertEqual(cover_task["task_id"], domain.regenerate_cover(video_id, design)["task_id"])
                # Recovery fixtures need no image library; production uses FFmpeg.
                import struct
                import zlib
                def png(file, width, height):
                    def chunk(kind, data):
                        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
                    header = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
                    pixels = (b"\0" + b"\0\x80\0" * width) * height
                    Path(file).write_bytes(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header)
                        + chunk(b"IDAT", zlib.compress(pixels)) + chunk(b"IEND", b""))
                analyzer._command = lambda args: png(args[-1], 300, 400)
                submit = mock.Mock(return_value="provider-original-id")
                poll = mock.Mock(side_effect=[APIMartOutcomeUnknown("poll_lost", "lost poll"), "https://example.com/cover.png"])
                domain.cover_client = SimpleNamespace(configured=True, submit=submit, poll=poll,
                    download=lambda _url, target: png(target, 600, 800))
                from content_engine.media_probe import FFprobeAdapter, ProbeOutcome
                def probe_cover(_adapter, file, kind):
                    width, height = struct.unpack(">II", Path(file).read_bytes()[16:24])
                    return ProbeOutcome(status="ok", width=width, height=height)
                probe_patch = mock.patch.object(FFprobeAdapter, "probe", probe_cover)
                probe_patch.start()
                self.addCleanup(probe_patch.stop)
                renderer.ffprobe_path = renderer.ffmpeg_path = "fixture"
                def convert_cover(args, **_kwargs):
                    self.assertEqual("scale=1080:1440:flags=lanczos", args[args.index("-vf") + 1])
                    png(args[-1], 1080, 1440)
                renderer._command = convert_cover
                renderer.compose_cover = lambda *args, **kwargs: FFmpegCreativeRenderer.compose_cover(renderer, *args, **kwargs)
                failed_poll = domain.run_task(cover_task["task_id"])
                self.assertNotEqual("completed", failed_poll["status"])
                self.assertEqual(1, submit.call_count)
                self.assertEqual("3:4", submit.call_args.kwargs["size"])
                self.assertIn("Exact headline: 看清细节", submit.call_args.args[0])
                with self.assertRaises(ContentEngineError):
                    domain.regenerate_cover(video_id, {**design, "title": "不能覆盖进行中"})
                resumed = domain.regenerate_cover(video_id, design, recover_only=True)
                self.assertEqual(cover_task["task_id"], resumed["task_id"])
                self.assertEqual("completed", domain.run_task(resumed["task_id"])["status"])
                self.assertEqual(1, submit.call_count)
                self.assertEqual(2, poll.call_count)
                self.assertEqual(cover_task["task_id"], domain.regenerate_cover(video_id, design)["task_id"])
                thumbnail = domain._validate_generated_path(domain._generated_row(video_id)["thumbnail_path"])
                self.assertEqual((1080, 1440), struct.unpack(">II", thumbnail.read_bytes()[16:24]))
                preserved = thumbnail.read_bytes()
                wrong = root / 'wrong-ratio.png'
                png(wrong, 900, 1600)
                with self.assertRaises(RuntimeError):
                    renderer.compose_cover(wrong, thumbnail, {"cover": {"design": design}})
                self.assertEqual(preserved, thumbnail.read_bytes(), "bad cloud ratio cannot replace the usable cover")
                source.write_bytes(b"changed-video")
                with self.assertRaises(ContentEngineError) as caught:
                    domain.import_base_video({**request, "source_id": "digital_human_" + uuid.uuid4().hex})
                self.assertEqual("invalid_video_transcript", caught.exception.code)
            finally:
                database.close()

    def test_finished_product_video_gets_one_automatic_ai_cover(self):
        import struct
        import zlib
        from content_engine.cover_design import auto_design, cover_headline, validate_design
        from content_engine.media_probe import FFprobeAdapter, ProbeOutcome

        def png(file, width, height):
            def chunk(kind, data):
                return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
            header = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
            Path(file).write_bytes(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header)
                + chunk(b"IDAT", zlib.compress((b"\0" + b"\0\x80\0" * width) * height)) + chunk(b"IEND", b""))

        # Automatic designs: headline fits 24 characters, styles rotate, the request id is stable per video.
        self.assertEqual("清洁设备怎么选", cover_headline("清洁设备怎么选"))
        self.assertEqual("三十五升垃圾箱的洗地机，到底值不值得买", cover_headline("三十五升垃圾箱的洗地机，到底值不值得买？我们实测了三个月给你答案"))
        first = auto_design("generated_video_a", "看清细节", "product", 30000)
        self.assertEqual(first, auto_design("generated_video_a", "看清细节", "product", 30000))
        self.assertEqual(9.0, first["frame_seconds"])
        validate_design(first, 30000)
        self.assertGreater(len({auto_design(f"v{n}", "t", "scene", 30000)["style"] for n in range(12)}), 1)
        with self.assertRaises(ContentEngineError):
            validate_design({**first, "subject": "logo"}, 30000)

        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            source = root / "source.mp4"
            source.write_bytes(b"product-video-fixture")
            database = Database(root / "engine").open()

            def render(**request):
                target = request["output_dir"]
                target.mkdir(parents=True)
                (target / "video.mp4").write_bytes(source.read_bytes())
                (target / "cover.jpg").write_bytes(b"local-cover")
                return {"video_path": target / "video.mp4", "thumbnail_path": target / "cover.jpg"}
            analyzer = SimpleNamespace(cloud_client=None, ffmpeg_path="fixture", _command=lambda args: png(args[-1], 300, 400))
            renderer = SimpleNamespace(_probe_rendered_media=lambda _: {"duration_ms": 3000}, render=render,
                                       ffprobe_path="fixture", ffmpeg_path="fixture",
                                       _command=lambda args, **_kwargs: png(args[-1], 1080, 1440))
            renderer.compose_cover = lambda *args, **kwargs: FFmpegCreativeRenderer.compose_cover(renderer, *args, **kwargs)
            probe_patch = mock.patch.object(FFprobeAdapter, "probe", lambda _adapter, file, kind: ProbeOutcome(
                status="ok", width=struct.unpack(">II", Path(file).read_bytes()[16:24])[0],
                height=struct.unpack(">II", Path(file).read_bytes()[16:24])[1]))
            probe_patch.start()
            self.addCleanup(probe_patch.stop)
            submit = mock.Mock(return_value="provider-cover-id")
            cover_client = SimpleNamespace(configured=True, submit=submit, poll=lambda *_a, **_k: "https://example.com/cover.png",
                                           download=lambda _url, target: png(target, 768, 1024))
            try:
                with mock.patch.object(CreativeDomain, "_sync_configured_voice_persona"):
                    domain = CreativeDomain(database, new_id=lambda prefix: prefix + "_" + uuid.uuid4().hex,
                        now=lambda: "2026-10-26T12:00:00Z", analyzer=analyzer, renderer=renderer, cover_client=cover_client)
                task = domain.import_base_video({"source_id": "product_video_" + uuid.uuid4().hex,
                    "input_video_path": str(source), "title": "看清细节", "confirmed_script": "看清细节。",
                    "cover_mode": "ai_design",
                    "prepared_transcript": {"source_sha256": domain._sha256_file(source), "time_unit": "ms",
                        "utterances": [{"text": "看清细节。", "start_time": 100, "end_time": 2800,
                            "words": [{"text": "看清", "start_time": 100, "end_time": 1000},
                                      {"text": "细节", "start_time": 1100, "end_time": 2800}]}]}})
                with mock.patch.dict("os.environ", {"APIMART_COVER_MODEL": "gpt-image-2.5-ext"}):
                    result = domain.run_task(task["task_id"])
                self.assertEqual("completed", result["status"], result)
                video_id = result["generated_video_id"]
                # One paid request, 3:4, on the cover model, with the product-specific prompt.
                self.assertEqual(1, submit.call_count)
                self.assertEqual("3:4", submit.call_args.kwargs["size"])
                self.assertEqual({"model": "gpt-image-2.5-ext", "version": "sunburst", "resolution": "1K"},
                                 submit.call_args.kwargs["profile"])
                self.assertIn("product reference", submit.call_args.args[0])
                self.assertIn("Exact headline: 看清细节", submit.call_args.args[0])
                ledger = database.connection.execute("SELECT status FROM cover_generation_ledger").fetchall()
                self.assertEqual(["completed"], [row[0] for row in ledger])
                recipe = json.loads(domain._generated_row(video_id)["recipe_json"])
                self.assertEqual("gpt-image-2.5-ext", recipe["packaging"]["cover"]["model_profile"]["model"])
                self.assertEqual("product", recipe["packaging"]["cover"]["design"]["subject"])
                thumbnail = domain._validate_generated_path(domain._generated_row(video_id)["thumbnail_path"])
                self.assertEqual((1080, 1440), struct.unpack(">II", thumbnail.read_bytes()[16:24]))
                # Asking again for the same automatic design never buys a second cover.
                design = recipe["packaging"]["cover"]["design"]
                domain.regenerate_cover(video_id, design)
                self.assertEqual(1, submit.call_count)
                self.assertEqual(1, database.connection.execute("SELECT count(*) FROM cover_generation_ledger").fetchone()[0])
                # A generic regenerate without a confirmed design is refused instead of buying silently.
                with self.assertRaises(ContentEngineError) as caught:
                    domain.regenerate_cover(video_id)
                self.assertEqual("cover_confirmation_required", caught.exception.code)
                # A recovery query without a design checks the current request and never buys.
                domain.regenerate_cover(video_id, recover_only=True)
                self.assertEqual(1, submit.call_count)
                # 重新生成 after a confirmed quote: next style, new request, same source frame.
                reference = Path(recipe["packaging"]["cover"]["plan"]["reference_path"]).read_bytes()
                redo = domain.regenerate_cover(video_id, redesign=True)
                self.assertEqual("completed", domain.run_task(redo["task_id"])["status"])
                self.assertEqual(2, submit.call_count)
                redone = json.loads(domain._generated_row(video_id)["recipe_json"])["packaging"]["cover"]
                self.assertNotEqual(design["request_id"], redone["design"]["request_id"])
                self.assertNotEqual(design["style"], redone["design"]["style"])
                self.assertEqual(design["title"], redone["design"]["title"])
                self.assertEqual(reference, Path(redone["plan"]["reference_path"]).read_bytes())
                self.assertEqual(2, database.connection.execute("SELECT count(*) FROM cover_generation_ledger").fetchone()[0])
                # An older-style request that was never submitted does not block a confirmed redesign.
                old = domain.import_base_video({"source_id": "digital_human_" + uuid.uuid4().hex,
                    "input_video_path": str(source), "title": "老封面", "confirmed_script": "看清细节。", "cover_mode": "local_frame",
                    "prepared_transcript": {"source_sha256": domain._sha256_file(source), "time_unit": "ms",
                        "utterances": [{"text": "看清细节。", "start_time": 100, "end_time": 2800,
                            "words": [{"text": "看清", "start_time": 100, "end_time": 1000},
                                      {"text": "细节", "start_time": 1100, "end_time": 2800}]}]}})
                old_id = domain.run_task(old["task_id"])["generated_video_id"]
                domain.cover_client = SimpleNamespace(configured=False)
                domain.regenerate_cover(old_id)
                stale = database.connection.execute("SELECT id,status FROM cover_generation_ledger WHERE generated_video_id=?", (old_id,)).fetchone()
                self.assertEqual("planned", stale["status"])
                domain.regenerate_cover(old_id, redesign=True)
                statuses = [row[0] for row in database.connection.execute(
                    "SELECT status FROM cover_generation_ledger WHERE generated_video_id=? ORDER BY created_at,rowid", (old_id,))]
                self.assertEqual(["cancelled", "planned"], statuses)
                self.assertEqual("person", json.loads(domain._generated_row(old_id)["recipe_json"])["packaging"]["cover"]["design"]["subject"])
            finally:
                database.close()

    def test_automatic_cover_retries_once_and_backfills_older_videos(self):
        import struct
        import zlib
        from content_engine.apimart_cover import APIMartReferenceUploadFailed, APIMartTaskFailed
        from content_engine.media_probe import FFprobeAdapter, ProbeOutcome

        def png(file, width, height):
            def chunk(kind, data):
                return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
            header = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
            Path(file).write_bytes(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header)
                + chunk(b"IDAT", zlib.compress((b"\0" + b"\0\x80\0" * width) * height)) + chunk(b"IEND", b""))

        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            source = root / "source.mp4"
            source.write_bytes(b"cover-retry-fixture")
            database = Database(root / "engine").open()

            def render(**request):
                target = request["output_dir"]
                target.mkdir(parents=True)
                (target / "video.mp4").write_bytes(source.read_bytes())
                (target / "cover.jpg").write_bytes(b"local-cover")
                return {"video_path": target / "video.mp4", "thumbnail_path": target / "cover.jpg"}
            analyzer = SimpleNamespace(cloud_client=None, ffmpeg_path="fixture", _command=lambda args: png(args[-1], 300, 400))
            renderer = SimpleNamespace(_probe_rendered_media=lambda _: {"duration_ms": 3000}, render=render,
                                       ffprobe_path="fixture", ffmpeg_path="fixture",
                                       _command=lambda args, **_kwargs: png(args[-1], 1080, 1440))
            renderer.compose_cover = lambda *args, **kwargs: FFmpegCreativeRenderer.compose_cover(renderer, *args, **kwargs)
            probe_patch = mock.patch.object(FFprobeAdapter, "probe", lambda _adapter, file, kind: ProbeOutcome(
                status="ok", width=struct.unpack(">II", Path(file).read_bytes()[16:24])[0],
                height=struct.unpack(">II", Path(file).read_bytes()[16:24])[1]))
            probe_patch.start()
            self.addCleanup(probe_patch.stop)
            outcomes = []
            def poll(*_args, **_kwargs):
                outcome = outcomes.pop(0)
                if isinstance(outcome, Exception):
                    raise outcome
                return outcome
            submit = mock.Mock(return_value="provider-cover-id")
            cover_client = SimpleNamespace(configured=True, submit=submit, poll=poll,
                                           download=lambda _url, target: png(target, 768, 1024))
            transcript = lambda: {"source_sha256": domain._sha256_file(source), "time_unit": "ms",
                "utterances": [{"text": "看清细节。", "start_time": 100, "end_time": 2800,
                    "words": [{"text": "看清", "start_time": 100, "end_time": 1000},
                              {"text": "细节", "start_time": 1100, "end_time": 2800}]}]}
            try:
                with mock.patch.object(CreativeDomain, "_sync_configured_voice_persona"):
                    domain = CreativeDomain(database, new_id=lambda prefix: prefix + "_" + uuid.uuid4().hex,
                        now=lambda: "2026-10-27T12:00:00Z", analyzer=analyzer, renderer=renderer, cover_client=cover_client)
                # 1. Two definite failures: one retry, then the clean local frame stays; no third purchase.
                outcomes[:] = [APIMartTaskFailed("failed"), APIMartTaskFailed("failed")]
                product = domain.import_base_video({"source_id": "product_video_" + uuid.uuid4().hex, "input_video_path": str(source),
                    "title": "看清细节", "confirmed_script": "看清细节。", "cover_mode": "ai_design", "prepared_transcript": transcript()})
                product_id = domain.run_task(product["task_id"])["generated_video_id"]
                self.assertEqual(2, submit.call_count)
                recipe = json.loads(domain._generated_row(product_id)["recipe_json"])
                self.assertFalse(recipe["presentation"]["showTitle"], "no topic bar over product videos")
                self.assertEqual(2, recipe["packaging"]["cover"]["auto_attempts"])
                self.assertEqual("local", domain.finished_cover_states([product_id])[product_id]["cover_state"])
                # 2. An unknown result is never retried.
                outcomes[:] = [APIMartOutcomeUnknown("provider-cover-id", "lost")]
                unknown = domain.import_base_video({"source_id": "product_video_" + uuid.uuid4().hex, "input_video_path": str(source),
                    "title": "结果不明", "confirmed_script": "看清细节。", "cover_mode": "ai_design", "prepared_transcript": transcript()})
                unknown_id = domain.run_task(unknown["task_id"])["generated_video_id"]
                self.assertEqual(3, submit.call_count)
                # 3. An older video without an AI cover is covered by the backfill, once.
                old = domain.import_base_video({"source_id": "digital_human_" + uuid.uuid4().hex, "input_video_path": str(source),
                    "title": "老视频", "confirmed_script": "看清细节。", "cover_mode": "local_frame", "prepared_transcript": transcript()})
                old_id = domain.run_task(old["task_id"])["generated_video_id"]
                older = domain.import_base_video({"source_id": "digital_human_" + uuid.uuid4().hex, "input_video_path": str(source),
                    "title": "更老的视频", "confirmed_script": "看清细节。", "cover_mode": "local_frame", "prepared_transcript": transcript()})
                older_id = domain.run_task(older["task_id"])["generated_video_id"]
                self.assertEqual(3, submit.call_count, "local_frame imports do not buy a cover by themselves")
                outcomes[:] = ["https://example.com/cover.png", "https://example.com/cover.png"]
                backfill = domain.create_cover_backfill_task()
                self.assertEqual(backfill["task_id"], domain.create_cover_backfill_task()["task_id"], "one backfill at a time")
                self.assertEqual("generating", domain.finished_cover_states([old_id])[old_id]["cover_state"])
                result = domain.run_task(backfill["task_id"])
                self.assertEqual("completed", result["status"], result)
                self.assertEqual(5, submit.call_count, "only the old videos are bought; failed and unknown ones are not")
                styles = [json.loads(domain._generated_row(i)["recipe_json"])["packaging"]["cover"]["design"]["style"] for i in (old_id, older_id)]
                self.assertNotEqual(styles[0], styles[1], "neighbouring covers use different colourways")
                states = domain.finished_cover_states([old_id, product_id, unknown_id])
                self.assertEqual(["ai", "local", "local"], [states[i]["cover_state"] for i in (old_id, product_id, unknown_id)])
                self.assertEqual("person", json.loads(domain._generated_row(old_id)["recipe_json"])["packaging"]["cover"]["design"]["subject"])
                domain.run_task(domain.create_cover_backfill_task()["task_id"])
                self.assertEqual(5, submit.call_count, "a second backfill buys nothing")
                # 4. A finished mix does not wait for its cover: it follows in its own queued task.
                mix = domain.import_base_video({"source_id": "digital_human_" + uuid.uuid4().hex, "input_video_path": str(source),
                    "title": "混剪成片", "confirmed_script": "看清细节。", "cover_mode": "local_frame", "prepared_transcript": transcript()})
                mix_id = domain.run_task(mix["task_id"])["generated_video_id"]
                producing = domain._create_task("narrated_batch_v1", {})["task_id"]
                queued = []
                domain.enqueue_background_task = queued.append
                domain._start_auto_cover(producing, mix_id, "scene")
                self.assertEqual(5, submit.call_count, "nothing is bought while the mix finishes")
                self.assertEqual(1, len(queued))
                self.assertEqual("generating", domain.finished_cover_states([mix_id])[mix_id]["cover_state"])
                outcomes[:] = ["https://example.com/cover.png"]
                domain.run_task(queued[0])
                self.assertEqual(6, submit.call_count)
                self.assertEqual("ai", domain.finished_cover_states([mix_id])[mix_id]["cover_state"])
                # Other video kinds keep their cover inside the producing task.
                other = domain.import_base_video({"source_id": "digital_human_" + uuid.uuid4().hex, "input_video_path": str(source),
                    "title": "口播成片", "confirmed_script": "看清细节。", "cover_mode": "local_frame", "prepared_transcript": transcript()})
                other_id = domain.run_task(other["task_id"])["generated_video_id"]
                outcomes[:] = ["https://example.com/cover.png"]
                domain._start_auto_cover(other["task_id"], other_id, "person")
                self.assertEqual(1, len(queued))
                self.assertEqual(7, submit.call_count)
                domain.enqueue_background_task = None
                # 5. A reference upload that failed bought nothing: no second try now, none of the
                # two purchases used up, and the next backfill tries again.
                down = domain.import_base_video({"source_id": "digital_human_" + uuid.uuid4().hex, "input_video_path": str(source),
                    "title": "上传失败", "confirmed_script": "看清细节。", "cover_mode": "local_frame", "prepared_transcript": transcript()})
                down_id = domain.run_task(down["task_id"])["generated_video_id"]
                submit.side_effect = APIMartReferenceUploadFailed("HTTP 503")
                calls = submit.call_count
                self.assertEqual("failed", domain._run_auto_cover(down_id, "person"))
                self.assertEqual(calls + 1, submit.call_count)
                self.assertEqual(0, json.loads(domain._generated_row(down_id)["recipe_json"])["packaging"]["cover"].get("auto_attempts"))
                self.assertEqual("reference_upload_failed", database.connection.execute(
                    "SELECT error_code FROM cover_generation_ledger WHERE generated_video_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1",
                    (down_id,)).fetchone()[0])
                submit.side_effect = None
                outcomes[:] = ["https://example.com/cover.png"]
                domain.run_task(domain.create_cover_backfill_task()["task_id"])
                self.assertEqual("ai", domain.finished_cover_states([down_id])[down_id]["cover_state"])
            finally:
                database.close()


    def test_prepared_transcript_tolerates_aac_muxing_duration_overflow(self):
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            source = root / "source.mp4"
            source.write_bytes(b"aac-rounding-video-fixture")
            database = Database(root / "engine").open()
            def render(**request):
                target = request["output_dir"]
                target.mkdir(parents=True)
                (target / "video.mp4").write_bytes(source.read_bytes())
                (target / "cover.jpg").write_bytes(b"local-cover")
                return {"video_path": target / "video.mp4", "thumbnail_path": target / "cover.jpg"}
            analyzer = SimpleNamespace(cloud_client=None, ffmpeg_path="not-needed",
                _command=lambda *_args: self.fail("Prepared speech must not be transcribed again"))
            probed_ms = {"value": 4999}
            renderer = SimpleNamespace(_probe_rendered_media=lambda _: {"duration_ms": probed_ms["value"]}, render=render)
            try:
                with mock.patch.object(CreativeDomain, "_sync_configured_voice_persona"):
                    domain = CreativeDomain(database, new_id=lambda prefix: prefix + "_" + uuid.uuid4().hex,
                        now=lambda: "2026-12-10T12:00:00Z", analyzer=analyzer, renderer=renderer,
                        cover_client=SimpleNamespace(configured=False))
                def make_request():
                    return {"source_id": "digital_human_" + uuid.uuid4().hex, "input_video_path": str(source),
                        "title": "看清细节", "confirmed_script": "看清细节。", "cover_mode": "local_frame",
                        "prepared_transcript": {"source_sha256": domain._sha256_file(source), "time_unit": "ms",
                            "utterances": [{"text": "看清细节。", "start_time": 100, "end_time": 5000,
                                "words": [{"text": "看清", "start_time": 100, "end_time": 2500},
                                          {"text": "细节", "start_time": 2600, "end_time": 5000}]}]}}
                # 1ms AAC truncation passes and clamps end_ms to actual duration
                task = domain.import_base_video(make_request())
                result = domain.run_task(task["task_id"])
                self.assertEqual("completed", result["status"], result)
                recipe = json.loads(database.connection.execute("SELECT recipe_json FROM generated_videos WHERE id = ?", (result["generated_video_id"],)).fetchone()[0])
                self.assertEqual(4999, recipe["captions"][0]["alignment"]["words"][-1]["end_ms"])
                self.assertEqual(4999, recipe["captions"][0]["alignment"]["sentences"][-1]["end_ms"])
                # 150ms overflow exceeds 100ms tolerance and still fails
                probed_ms["value"] = 4850
                overflow_task = domain.import_base_video(make_request())
                overflow_result = domain.run_task(overflow_task["task_id"])
                self.assertEqual("failed", overflow_result["status"])
                self.assertEqual("digital_human_script_mismatch", overflow_result["error_code"])
            finally:
                database.close()


if __name__ == "__main__":
    unittest.main()


class MixTemplateChoiceTests(unittest.TestCase):
    def test_random_takes_the_templates_in_turn(self):
        from content_engine.video_presentation import mix_caption_style, MIX_RANDOM_STYLES
        picks = [mix_caption_style("random", "batch-a", order) for order in range(6)]
        self.assertEqual({"tagline_v5", "redbar_v5", "songti_v5"}, set(MIX_RANDOM_STYLES))
        self.assertEqual(set(MIX_RANDOM_STYLES), set(picks[:3]), "every copied look shows up within three videos")
        self.assertTrue(all(left != right for left, right in zip(picks, picks[1:])), "neighbouring videos differ")
        self.assertEqual(picks, [mix_caption_style("random", "batch-a", order) for order in range(6)], "a video keeps its template on rerun")
        starts = {mix_caption_style("random", f"batch-{index}", 0) for index in range(30)}
        self.assertGreater(len(starts), 1, "batches start from different templates")
        self.assertEqual("kinetic_v5", mix_caption_style("kinetic_v5", "batch-a", 4))
        self.assertEqual("rise_v5", mix_caption_style(None, "batch-a", 0), "a batch saved without a template keeps the old default")


class MixLookTests(unittest.TestCase):
    def test_each_video_of_a_batch_gets_its_own_picture(self):
        from content_engine.video_presentation import mix_look, MIX_LOOKS
        looks = [mix_look(order) for order in range(len(MIX_LOOKS))]
        self.assertEqual({"zoom": 1.0, "originX": 0.5, "originY": 0.5, "grade": "none"}, looks[0], "the first keeps the source picture")
        self.assertEqual(len(looks), len({json.dumps(look, sort_keys=True) for look in looks}), "no two videos share framing and grade")
        self.assertTrue(all(1 <= look["zoom"] <= 1.12 for look in looks), "framing stays mild")
        self.assertEqual(looks[0], mix_look(len(MIX_LOOKS)), "a long batch cycles")
        looks[1]["zoom"] = 9
        self.assertNotEqual(9, mix_look(1)["zoom"], "callers get their own copy")


class MixEmphasisTests(unittest.TestCase):
    def test_keywords_are_what_the_title_and_voice_over_share(self):
        from content_engine.video_presentation import mix_emphasis
        narration = "演示现场有人提到，水痕特别多。验收这关就不好过。倒退再吸回来，就把水全部刮干了。"
        self.assertEqual(["验收", "水痕", "刮干"], mix_emphasis("验收总卡在水痕上？现场这招把水刮干", narration))

    def test_numbers_with_units_count_and_fragments_do_not(self):
        from content_engine.video_presentation import mix_emphasis
        phrases = mix_emphasis("一万平怎么配？", "一万平以内配小型的，两万平以上配大型的。")
        self.assertIn("一万平以内", phrases)
        self.assertIn("两万平以上", phrases)
        self.assertEqual([], mix_emphasis("现场把水", "现场有人把水抬起"))
