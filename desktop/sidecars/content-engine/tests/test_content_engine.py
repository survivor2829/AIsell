from __future__ import annotations

import json
import os
from pathlib import Path
import threading
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock


SIDECAR_ROOT = Path(__file__).resolve().parents[1]
if str(SIDECAR_ROOT) not in sys.path:
    sys.path.insert(0, str(SIDECAR_ROOT))

from content_engine import hashing
import content_engine.service as service_module
import worker as worker_module
from content_engine.database import Database
from content_engine.errors import ContentEngineError
from content_engine.media_probe import ProbeOutcome
from content_engine.service import ContentEngineService


def assert_public_payload(test_case: unittest.TestCase, payload, private_paths):
    encoded = json.dumps(payload, ensure_ascii=False)
    for private_path in private_paths:
        test_case.assertNotIn(str(private_path), encoded)

    def visit(value):
        if isinstance(value, dict):
            test_case.assertNotIn("absolute_path", value)
            test_case.assertNotIn("output_path", value)
            for child in value.values():
                visit(child)
        elif isinstance(value, list):
            for child in value:
                visit(child)

    visit(payload)


class DatabaseTests(unittest.TestCase):
    def test_migrations_are_idempotent_and_pragmas_are_enabled(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            data_dir = Path(temp_dir)
            first = Database(data_dir)
            first.open()
            first_count = first.connection.execute(
                "SELECT COUNT(*) FROM schema_migrations"
            ).fetchone()[0]
            journal_mode = first.connection.execute("PRAGMA journal_mode").fetchone()[0]
            foreign_keys = first.connection.execute("PRAGMA foreign_keys").fetchone()[0]
            busy_timeout = first.connection.execute("PRAGMA busy_timeout").fetchone()[0]
            first.close()

            second = Database(data_dir)
            second.open()
            second_count = second.connection.execute(
                "SELECT COUNT(*) FROM schema_migrations"
            ).fetchone()[0]
            tables = {
                row[0]
                for row in second.connection.execute(
                    "SELECT name FROM sqlite_master WHERE type = 'table'"
                )
            }
            second.close()

            self.assertGreaterEqual(first_count, 1)
            self.assertEqual(first_count, second_count)
            self.assertEqual("wal", journal_mode.lower())
            self.assertEqual(1, foreign_keys)
            self.assertGreaterEqual(busy_timeout, 5_000)
            self.assertTrue(
                {
                    "assets",
                    "asset_locations",
                    "content_tasks",
                    "finished_videos",
                    "settings",
                    "schema_migrations",
                }.issubset(tables)
            )



    def test_concurrent_first_open_applies_each_migration_once(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            data_dir = Path(temp_dir)
            barrier = threading.Barrier(2)
            errors = []

            def open_database():
                database = Database(data_dir)
                try:
                    barrier.wait(timeout=5)
                    database.open()
                except Exception as error:
                    errors.append(error)
                finally:
                    database.close()

            threads = [threading.Thread(target=open_database) for _ in range(2)]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join(timeout=10)

            self.assertEqual([], errors)
            database = Database(data_dir).open()
            migration_count = database.connection.execute(
                "SELECT COUNT(*) FROM schema_migrations"
            ).fetchone()[0]
            database.close()
            self.assertGreaterEqual(migration_count, 2)
class FingerprintTests(unittest.TestCase):
    def test_sparse_large_file_uses_bounded_reads(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            source = Path(temp_dir) / "large.mp4"
            with source.open("wb") as handle:
                handle.write(b"start")
                handle.seek(512 * 1024 * 1024 - 4)
                handle.write(b"tail")

            real_open = open
            bytes_read = 0

            class ReadSpy:
                def __init__(self, wrapped):
                    self._wrapped = wrapped

                def __enter__(self):
                    self._wrapped.__enter__()
                    return self

                def __exit__(self, *args):
                    return self._wrapped.__exit__(*args)

                def __getattr__(self, name):
                    return getattr(self._wrapped, name)

                def read(self, size=-1):
                    nonlocal bytes_read
                    data = self._wrapped.read(size)
                    bytes_read += len(data)
                    return data

            def spy_open(*args, **kwargs):
                return ReadSpy(real_open(*args, **kwargs))

            with mock.patch.object(hashing, "open_file", side_effect=spy_open):
                fingerprint = hashing.sampled_sha256(source, sample_bytes=64 * 1024)

            self.assertEqual(64, len(fingerprint))
            self.assertLessEqual(bytes_read, 3 * 64 * 1024)
            self.assertGreater(bytes_read, 0)


class ServiceTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.root = Path(self.temp_dir.name)
        self.data_dir = self.root / "data"
        self.source_dir = self.root / "source"
        self.source_dir.mkdir()
        self.service = ContentEngineService(self.data_dir)

    def tearDown(self):
        self.service.close()
        self.temp_dir.cleanup()

    def _make_video(self, name: str, content: bytes = b"video-content") -> Path:
        path = self.source_dir / name
        path.write_bytes(content)
        return path

    def test_duplicate_import_reuses_asset_without_copying_original(self):
        first = self._make_video("lesson.mp4")
        second = self._make_video("lesson-copy.mov")
        result = self.service.import_files([str(first), str(second)])

        self.assertEqual(1, result["created_assets"])
        self.assertEqual(2, result["created_locations"])
        self.assertEqual(2, len(result["items"]))
        self.assertEqual(result["items"][0]["asset_id"], result["items"][1]["asset_id"])
        self.assertTrue(first.exists())
        self.assertTrue(second.exists())
        self.assertFalse(any(self.data_dir.rglob("lesson.mp4")))

        assets = self.service.list_assets()
        self.assertEqual(1, len(assets["items"]))
        self.assertEqual("unknown", assets["items"][0]["rights_status"])
        self.assertEqual(2, assets["items"][0]["location_count"])
        assert_public_payload(self, assets, [first.resolve(), second.resolve()])

    def test_archive_and_reveal_do_not_delete_or_expose_path(self):
        source = self._make_video("archive-me.mp4")
        item = self.service.import_files([str(source)])["items"][0]

        reveal = self.service.reveal_asset(item["asset_id"])
        archived = self.service.archive_asset(item["asset_id"])

        self.assertTrue(source.exists())
        self.assertTrue(reveal["available"])
        self.assertTrue(archived["archived"])
        self.assertEqual([], self.service.list_assets()["items"])
        self.assertEqual(
            1, len(self.service.list_assets(include_archived=True)["items"])
        )
        assert_public_payload(self, reveal, [source.resolve()])
        assert_public_payload(self, archived, [source.resolve()])

    def test_import_folder_skips_unsupported_files_and_symlink(self):
        accepted = self._make_video("accepted.MP4")
        (self.source_dir / "notes.txt").write_text("not media", encoding="utf-8")
        outside = self.root / "outside.mp4"
        outside.write_bytes(b"outside")
        link = self.source_dir / "linked.mp4"
        try:
            os.symlink(outside, link)
        except OSError:
            link = None

        result = self.service.import_folder(str(self.source_dir))

        self.assertEqual(1, result["created_assets"])
        self.assertEqual("accepted.mp4", result["items"][0]["display_name"].lower())
        self.assertGreaterEqual(result["skipped_count"], 1)
        if link is not None:
            self.assertFalse(any(item["display_name"] == "linked.mp4" for item in result["items"]))
        self.assertTrue(accepted.exists())

    def test_invalid_paths_and_illegal_task_transition_are_rejected(self):
        relative = "relative.mp4"
        with self.assertRaisesRegex(ContentEngineError, "absolute"):
            self.service.import_files([relative])
        with self.assertRaisesRegex(ContentEngineError, "does not exist"):
            self.service.import_files([str((self.root / "missing.mp4").resolve())])

        unsupported = self.source_dir / "notes.txt"
        unsupported.write_text("notes", encoding="utf-8")
        result = self.service.import_files([str(unsupported)])
        self.assertEqual(0, result["created_assets"])
        self.assertEqual(1, result["skipped_count"])

        task = self.service.create_task("course_clipping", {"title": "lesson"})
        with self.assertRaisesRegex(ContentEngineError, "transition"):
            self.service.update_task(task["task_id"], "completed")

    def test_cancelling_completed_or_cancelled_task_is_idempotent(self):
        completed_task = self.service.create_task("course_clipping", {"title": "done"})
        self.service.update_task(completed_task["task_id"], "analyzing")
        self.service.update_task(completed_task["task_id"], "completed")

        res_completed = self.service.update_task(completed_task["task_id"], "cancelled")
        self.assertEqual("completed", res_completed["status"])

        cancelled_task = self.service.create_task("course_clipping", {"title": "abort"})
        first_cancel = self.service.update_task(cancelled_task["task_id"], "cancelled")
        self.assertEqual("cancelled", first_cancel["status"])
        second_cancel = self.service.update_task(cancelled_task["task_id"], "cancelled")
        self.assertEqual("cancelled", second_cancel["status"])
        self.assertEqual(first_cancel["updated_at"], second_cancel["updated_at"])

    def test_import_folder_rolls_back_corrupt_entry_savepoint_and_commits_batch(self):
        self._make_video("01-good.mp4", b"good-one")
        corrupt = self._make_video("02-corrupt.mp4", b"bad-two")
        self._make_video("03-good.mp4", b"good-three")

        original_import = self.service._import_file

        def flaky_import(path, *, progress_writer=None, connection=None):
            if path.name == corrupt.name:
                if connection is not None:
                    connection.execute(
                        "INSERT INTO assets(id, fingerprint, full_fingerprint, media_kind, extension, size_bytes, display_name, rights_status, created_at, updated_at) "
                        "VALUES ('asset_orphan_probe', 'fp', NULL, 'video', '.mp4', 7, 'orphan.mp4', 'unknown', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')"
                    )
                raise ContentEngineError("corrupt_media", "simulated corrupt file")
            return original_import(path, progress_writer=progress_writer, connection=connection)

        with mock.patch.object(self.service, "_import_file", side_effect=flaky_import):
            result = self.service.import_folder(str(self.source_dir), batch_size=10)

        self.assertEqual("completed", result["status"])
        self.assertEqual(2, result["created_assets"])
        self.assertEqual(1, result["skipped_count"])
        self.assertEqual(3, result["processed_entries"])
        names = sorted(item["display_name"] for item in self.service.list_assets()["items"])
        self.assertEqual(["01-good.mp4", "03-good.mp4"], names)
        orphan = self.service.connection.execute(
            "SELECT 1 FROM assets WHERE id = 'asset_orphan_probe'"
        ).fetchone()
        self.assertIsNone(orphan)

    def test_import_folder_100_files_batch_transaction_speed(self):
        import time

        for idx in range(100):
            self._make_video(f"clip-{idx:03d}.mp4", f"video-payload-{idx}".encode())

        started = time.perf_counter()
        result = self.service.import_folder(str(self.source_dir), batch_size=200)
        elapsed_ms = (time.perf_counter() - started) * 1000

        self.assertEqual("completed", result["status"])
        self.assertEqual(100, result["created_assets"])
        self.assertEqual(100, result["processed_entries"])
        self.assertLess(elapsed_ms, 5000, f"100-file batch import took too long: {elapsed_ms:.1f}ms")

    def test_inflight_tasks_are_paused_when_service_restarts(self):
        analyzing = self.service.create_task("course_clipping", {})
        rendering = self.service.create_task("smart_mix", {})
        self.service.update_task(analyzing["task_id"], "analyzing")
        self.service.update_task(rendering["task_id"], "analyzing")
        self.service.update_task(rendering["task_id"], "ready_for_review")
        self.service.update_task(rendering["task_id"], "rendering")
        self.service.close()

        self.service = ContentEngineService(self.data_dir)
        tasks = {item["task_id"]: item for item in self.service.list_tasks()["items"]}

        self.assertEqual("paused", tasks[analyzing["task_id"]]["status"])
        self.assertEqual("analyzing", tasks[analyzing["task_id"]]["resume_from_status"])
        self.assertEqual("paused", tasks[rendering["task_id"]]["status"])
        self.assertEqual("rendering", tasks[rendering["task_id"]]["resume_from_status"])

    def test_finished_videos_are_registered_without_exposing_output_path(self):
        output = self.root / "exports" / "final.mp4"
        output.parent.mkdir()
        output.write_bytes(b"finished")
        task = self.service.create_task("course_clipping", {})
        self.service.update_task(task["task_id"], "analyzing")
        self.service.update_task(task["task_id"], "ready_for_review")
        self.service.update_task(task["task_id"], "rendering")
        self.service.update_task(task["task_id"], "completed")

        registered = self.service.register_finished(
            str(output),
            title="课程精华",
            task_id=task["task_id"],
            metadata={"width": 1080, "height": 1920},
        )
        listed = self.service.list_finished()

        self.assertEqual(registered["finished_video_id"], listed["items"][0]["finished_video_id"])
        self.assertEqual("课程精华", listed["items"][0]["title"])
        self.assertTrue(registered["available"])
        self.assertTrue(listed["items"][0]["available"])
        assert_public_payload(self, registered, [output.resolve()])
        assert_public_payload(self, listed, [output.resolve()])

        output.unlink()
        missing = self.service.list_finished()
        self.assertEqual(registered["finished_video_id"], missing["items"][0]["finished_video_id"])
        self.assertFalse(missing["items"][0]["available"])



    def test_sample_collision_does_not_merge_different_large_files(self):
        first = self.source_dir / "collision-a.mp4"
        second = self.source_dir / "collision-b.mp4"
        with first.open("wb") as handle:
            handle.truncate(8 * 1024 * 1024)
        with second.open("wb") as handle:
            handle.truncate(8 * 1024 * 1024)
            handle.seek(2 * 1024 * 1024)
            handle.write(b"different-outside-samples")

        self.assertEqual(hashing.sampled_sha256(first), hashing.sampled_sha256(second))
        result = self.service.import_files([str(first), str(second)])

        self.assertEqual(2, result["created_assets"])
        self.assertNotEqual(result["items"][0]["asset_id"], result["items"][1]["asset_id"])

    def test_public_metadata_and_task_errors_redact_nested_paths(self):
        source = self._make_video("private-source.mp4")
        output = self.root / "exports" / "private-final.mp4"
        output.parent.mkdir()
        output.write_bytes(b"finished")
        asset = self.service.import_files([str(source)])["items"][0]
        finished = self.service.register_finished(
            str(output),
            metadata={
                "absolute_path": str(output),
                "nested": {"note": f"generated from {source.resolve()}"},
            },
        )

        task = self.service.create_task("course_clipping", {})
        self.service.update_task(task["task_id"], "analyzing")
        failed = self.service.update_task(
            task["task_id"], "failed", error_message=f"failed at {source.resolve()}"
        )

        public_payloads = [
            self.service.list_assets(),
            self.service.reveal_asset(asset["asset_id"]),
            finished,
            self.service.list_finished(),
            failed,
            self.service.list_tasks(),
        ]
        for payload in public_payloads:
            assert_public_payload(self, payload, [source.resolve(), output.resolve()])
        self.assertNotIn("absolute_path", finished["metadata"])
        self.assertIn("[redacted path]", failed["error_message"])

        asset_resolution = self.service.resolve_asset_path(asset["asset_id"])
        finished_resolution = self.service.resolve_finished_path(
            finished["finished_video_id"]
        )
        self.assertEqual(str(source.resolve()), asset_resolution["absolute_path"])
        self.assertEqual(str(output.resolve()), finished_resolution["absolute_path"])
        self.assertEqual("", finished_resolution["cover_path"], "no generated video, no cover")

    def test_finished_resolution_carries_the_cover_for_publishing(self):
        # One-click publishing uploads the finished video's own cover (2026-10-29: 视频号 posts went out with a frame instead).
        output = self.root / "exports" / "covered.mp4"
        output.parent.mkdir(exist_ok=True)
        output.write_bytes(b"finished")
        cover = self.service.creative_domain.data_dir / "generated" / "g1" / "cover.jpg"
        cover.parent.mkdir(parents=True)
        cover.write_bytes(b"cover")
        connection = self.service.connection
        connection.execute("PRAGMA foreign_keys=OFF")
        connection.execute(
            "INSERT INTO generated_videos (id, project_id, kind, status, selection_signature, recipe_json, duration_ms, thumbnail_path, created_at, updated_at)"
            " VALUES ('generated_video_c', 'project_x', 'mix', 'completed', 's', '{}', 1000, ?, 'now', 'now')", (str(cover),))
        connection.execute("PRAGMA foreign_keys=ON")
        finished = self.service.register_finished(str(output), metadata={"generated_video_id": "generated_video_c"})
        resolved = self.service.resolve_finished_path(finished["finished_video_id"])
        self.assertEqual(str(cover.resolve()), resolved["cover_path"])
        cover.unlink()
        self.assertEqual("", self.service.resolve_finished_path(finished["finished_video_id"])["cover_path"], "a missing cover file is left out")

    def test_finished_resolution_carries_what_the_video_says_for_copy(self):
        # Publish copy written from the title alone was too vague (customers, 2026-11-24).
        output = self.root / "exports" / "spoken.mp4"
        output.parent.mkdir(exist_ok=True)
        output.write_bytes(b"finished")
        recipe = {"captions": [{"text": "洗地机一趟"}, {"text": "洗一大片。"}], "packaging": {"brand": {"name": "新奔"}}}
        connection = self.service.connection
        connection.execute("PRAGMA foreign_keys=OFF")
        connection.execute(
            "INSERT INTO generated_videos (id, project_id, kind, status, selection_signature, recipe_json, duration_ms, thumbnail_path, created_at, updated_at)"
            " VALUES ('generated_video_s', 'project_x', 'mix', 'completed', 's', ?, 1000, NULL, 'now', 'now')", (json.dumps(recipe),))
        connection.execute("PRAGMA foreign_keys=ON")
        finished = self.service.register_finished(str(output), metadata={"generated_video_id": "generated_video_s"})
        resolved = self.service.resolve_finished_path(finished["finished_video_id"])
        self.assertEqual("洗地机一趟洗一大片。", resolved["spoken_text"])
        self.assertEqual("新奔", resolved["brand_name"])
        # A video without a recipe (scene video) uses the subtitles beside it.
        scene = self.root / "exports" / "scene.mp4"
        scene.write_bytes(b"finished")
        scene.with_suffix(".srt").write_text(chr(10).join(["1", "00:00:00,000 --> 00:00:02,000", "扫吸一体", "",
                                                         "2", "00:00:02,000 --> 00:00:04,000", "不扬尘", ""]), encoding="utf-8")
        plain = self.service.register_finished(str(scene), metadata={})
        resolved = self.service.resolve_finished_path(plain["finished_video_id"])
        self.assertEqual("扫吸一体不扬尘", resolved["spoken_text"])
        self.assertEqual("", resolved["brand_name"])
        # Cue text that is only digits stays; English cues keep a space; odd metadata never fails publishing.
        digits = self.root / "exports" / "digits.mp4"
        digits.write_bytes(b"finished")
        digits.with_suffix(".srt").write_text(chr(10).join(["1", "00:00:00,000 --> 00:00:01,000", "30", "",
                                                          "2", "00:00:01,000 --> 00:00:02,000", "分钟洗完 clean", "",
                                                          "3", "00:00:02,000 --> 00:00:03,000", "fast", ""]), encoding="utf-8")
        odd = self.service.register_finished(str(digits), metadata={})
        connection.execute("UPDATE finished_videos SET metadata_json='[]' WHERE id=?", (odd["finished_video_id"],))
        resolved = self.service.resolve_finished_path(odd["finished_video_id"])
        self.assertEqual(str(digits.resolve()), resolved["absolute_path"])
        self.assertEqual("30分钟洗完 clean fast", resolved["spoken_text"])

    def test_pause_is_idempotent_and_resume_clears_restart_error(self):
        private_path = str((self.root / "private" / "lesson.mp4").resolve())
        task = self.service.create_task("course_clipping", {})
        self.service.update_task(task["task_id"], "analyzing")
        paused = self.service.update_task(
            task["task_id"],
            "paused",
            error_code="application_restarted",
            error_message=f"paused at {private_path}",
        )
        paused_again = self.service.update_task(task["task_id"], "paused")

        self.assertEqual("analyzing", paused["resume_from_status"])
        self.assertEqual("analyzing", paused_again["resume_from_status"])
        self.assertNotIn(private_path, paused_again["error_message"])

        resumed = self.service.update_task(task["task_id"], "analyzing")
        self.assertIsNone(resumed["resume_from_status"])
        self.assertIsNone(resumed["error_code"])
        self.assertIsNone(resumed["error_message"])

    def test_second_service_for_same_data_directory_is_rejected(self):
        with self.assertRaisesRegex(ContentEngineError, "already using"):
            ContentEngineService(self.data_dir)

    def test_folder_import_resumes_from_file_checkpoint_after_restart(self):
        for index in range(3):
            self._make_video(f"batch-{index}.mp4", f"video-{index}".encode())

        with mock.patch.object(
            service_module,
            "stable_sampled_sha256",
            wraps=service_module.stable_sampled_sha256,
        ) as sampled:
            first = self.service.import_folder(str(self.source_dir), batch_size=1)
            self.assertTrue(first["has_more"])
            self.assertEqual(1, sampled.call_count)
            self.service.close()

            self.service = ContentEngineService(self.data_dir)
            tasks = {
                item["task_id"]: item for item in self.service.list_tasks()["items"]
            }
            self.assertEqual("paused", tasks[first["task_id"]]["status"])
            resumed = self.service.resume_import_folder(
                first["task_id"], batch_size=10
            )

        self.assertFalse(resumed["has_more"])
        self.assertEqual("completed", resumed["status"])
        self.assertEqual(3, resumed["created_assets"])
        self.assertEqual(3, sampled.call_count)
        self.assertEqual(3, len(self.service.list_assets()["items"]))

    def test_data_directory_rejects_symlink_ancestor(self):
        target = self.root / "actual-data-root"
        target.mkdir()
        link = self.root / "linked-data-root"
        try:
            os.symlink(target, link, target_is_directory=True)
        except OSError as error:
            self.skipTest(f"directory symlink unavailable: {error}")

        with self.assertRaisesRegex(ContentEngineError, "junction"):
            worker_module.validate_data_dir(str(link / "child"))

    def test_folder_checkpoint_survives_deletion_before_resume(self):
        sources = [
            self._make_video(f"stable-{name}.mp4", name.encode())
            for name in ("a", "b", "c")
        ]
        first = self.service.import_folder(str(self.source_dir), batch_size=1)
        self.assertTrue(first["has_more"])
        sources[0].unlink()
        self.service.close()

        self.service = ContentEngineService(self.data_dir)
        resumed = self.service.resume_import_folder(first["task_id"], batch_size=10)

        self.assertFalse(resumed["has_more"])
        self.assertEqual(3, resumed["processed_entries"])
        self.assertEqual(3, resumed["created_assets"])
        names = {item["display_name"] for item in self.service.list_assets()["items"]}
        self.assertTrue({"stable-b.mp4", "stable-c.mp4"}.issubset(names))

    def test_folder_checkpoint_distinguishes_casefold_collisions(self):
        names = ("strasse.mp4", "stra\N{LATIN SMALL LETTER SHARP S}e.mp4")
        sources = []
        for index, name in enumerate(names):
            try:
                sources.append(self._make_video(name, f"video-{index}".encode()))
            except OSError as error:
                self.skipTest(f"casefold-colliding filenames unavailable: {error}")
        if len({source.resolve() for source in sources}) != len(sources):
            self.skipTest("filesystem does not preserve casefold-colliding filenames")

        first = self.service.import_folder(str(self.source_dir), batch_size=1)
        self.assertTrue(first["has_more"])
        resumed = self.service.resume_import_folder(first["task_id"], batch_size=10)

        self.assertFalse(resumed["has_more"])
        self.assertEqual(2, resumed["created_assets"])
        imported_names = {
            item["display_name"] for item in self.service.list_assets()["items"]
        }
        self.assertEqual(set(names), imported_names)

    def test_asset_and_import_checkpoint_share_one_transaction(self):
        source = self._make_video("atomic.mp4")
        task = self.service.create_task("asset_import", {})

        def fail_progress_write(connection, _asset_created, _location_created):
            connection.execute(
                "UPDATE content_tasks SET result_json = ? WHERE id = ?",
                ('{"checkpoint_token":"atomic.mp4"}', task["task_id"]),
            )
            raise RuntimeError("simulated checkpoint failure")

        with self.assertRaisesRegex(RuntimeError, "checkpoint failure"):
            self.service._import_file(source, progress_writer=fail_progress_write)

        self.assertEqual([], self.service.list_assets()["items"])
        stored = self.service.connection.execute(
            "SELECT result_json FROM content_tasks WHERE id = ?", (task["task_id"],)
        ).fetchone()
        self.assertIsNone(stored["result_json"])

    def test_public_settings_redact_path_values(self):
        private_path = str((self.root / "private" / "cache").resolve())
        value = {
            "cache_path": private_path,
            "nested": {"note": f"stored under {private_path}"},
        }

        saved = self.service.set_setting("cache", value)
        loaded = self.service.get_setting("cache")

        assert_public_payload(self, saved, [private_path])
        assert_public_payload(self, loaded, [private_path])
        self.assertNotIn("cache_path", saved["value"])
        self.assertIn("[redacted path]", loaded["value"]["nested"]["note"])

    def test_paused_review_task_can_resume_to_review(self):
        task = self.service.create_task("course_clipping", {})
        self.service.update_task(task["task_id"], "analyzing")
        self.service.update_task(task["task_id"], "ready_for_review")
        paused = self.service.update_task(task["task_id"], "paused")

        self.assertEqual("ready_for_review", paused["resume_from_status"])
        resumed = self.service.update_task(task["task_id"], "ready_for_review")
        self.assertEqual("ready_for_review", resumed["status"])
        self.assertIsNone(resumed["resume_from_status"])

    def test_a_slow_shared_drive_never_holds_up_the_material_list(self):
        source = self._make_video("on-the-nas.mp4")
        asset_id = self.service.import_files([str(source)])["items"][0]["asset_id"]
        answer = threading.Event()
        self.addCleanup(answer.set)
        calls = []

        def slow_drive(row, _folders=None):
            calls.append(row["id"])
            answer.wait(20)
            return False

        with mock.patch.object(self.service, "_location_matches_file", slow_drive), \
                mock.patch("content_engine.service.LOCATION_CHECK_WAIT_S", .05):
            started = time.monotonic()
            for _ in range(3):
                listed = self.service.list_assets()["items"]
                self.assertEqual([(asset_id, 1)], [(item["asset_id"], item["available_location_count"]) for item in listed])
            self.assertLess(time.monotonic() - started, 5)
            self.assertEqual(1, len(calls), "one pass at a time")
            answer.set()
            self.assertTrue(self.service._location_check.done.wait(5))
            self.assertEqual(0, self.service.list_assets()["items"][0]["available_location_count"])

    def test_a_thumbnail_already_made_does_not_touch_the_source_drive(self):
        from content_engine.auto_mix_v2 import canonical_hash
        source = self._make_video("thumb.mp4")
        asset_id = self.service.import_files([str(source)])["items"][0]["asset_id"]
        self.assertIsNone(self.service._made_thumbnail(asset_id))
        info = source.stat()
        made = self.data_dir / "asset-previews" / (
            canonical_hash([asset_id, info.st_size, info.st_mtime_ns, "thumbnail"]) + ".jpg")
        made.parent.mkdir(parents=True, exist_ok=True)
        made.write_bytes(b"\xff\xd8\xff\xd9")
        with mock.patch.object(self.service, "resolve_asset_path", side_effect=AssertionError("source drive")):
            preview = self.service.resolve_asset_preview(asset_id, "thumbnail")
        self.assertEqual(str(made.resolve()), preview["absolute_path"])

    def test_a_file_imported_again_during_a_check_stays_available(self):
        source = self._make_video("again.mp4")
        self.service.import_files([str(source)])
        check = self.service._start_location_check([self.service.list_assets()["items"][0]["asset_id"]])
        self.assertTrue(check.done.wait(5))
        check.results = [({**row, "modified_ns": row["modified_ns"] - 1}, False) for row, _ in check.results]
        self.assertEqual(0, self.service._store_location_check(check))
        self.assertEqual(1, self.service.list_assets()["items"][0]["available_location_count"])

    def test_list_assets_recovers_reconnected_location_and_thumbnail_uses_keyframe_fallback(self):
        source = self._make_video("network-clip.mp4")
        imported = self.service.import_files([str(source)])["items"][0]
        asset_id = imported["asset_id"]
        with self.service.database.transaction() as connection:
            connection.execute(
                "UPDATE asset_locations SET is_available = 0 WHERE asset_id = ?",
                (asset_id,),
            )

        listed = self.service.list_assets()["items"]
        self.assertEqual(1, listed[0]["available_location_count"])

        source.unlink()
        with self.service.database.transaction() as connection:
            connection.execute(
                "UPDATE asset_locations SET is_available = 0 WHERE asset_id = ?",
                (asset_id,),
            )
            keyframe_rel = f"derivatives/{asset_id}/hash/frame-000.jpg"
            keyframe_path = self.data_dir / keyframe_rel
            keyframe_path.parent.mkdir(parents=True, exist_ok=True)
            keyframe_path.write_bytes(b"\xff\xd8\xff\xd9")
            connection.execute(
                """
                INSERT INTO asset_derivatives(
                    id, asset_id, derivative_kind, ordinal, config_hash,
                    relative_path, status, metadata_json, created_at, updated_at
                ) VALUES ('deriv_1', ?, 'keyframe', 0, 'cfg', ?, 'ready', '{}', 'now', 'now')
                """,
                (asset_id, keyframe_rel),
            )

        preview = self.service.resolve_asset_preview(asset_id, "thumbnail")
        self.assertEqual(asset_id, preview["asset_id"])
        self.assertEqual("thumbnail", preview["variant"])
        self.assertEqual("image/jpeg", preview["mime_type"])
        self.assertEqual(str(keyframe_path.resolve()), preview["absolute_path"])

    def test_zero_byte_thumbnail_is_ignored_and_removed(self):
        from content_engine.auto_mix_v2 import canonical_hash
        source = self._make_video("zero-thumb.mp4")
        asset_id = self.service.import_files([str(source)])["items"][0]["asset_id"]
        info = source.stat()
        made = self.data_dir / "asset-previews" / (
            canonical_hash([asset_id, info.st_size, info.st_mtime_ns, "thumbnail"]) + ".jpg")
        made.parent.mkdir(parents=True, exist_ok=True)
        made.write_bytes(b"")
        self.assertIsNone(self.service._made_thumbnail(asset_id))
        self.assertFalse(made.exists(), "0-byte cached thumbnail should be removed")

    def test_preview_caps_duration_and_uses_separate_executors(self):
        source = self._make_video("cap-preview.mp4")
        asset_id = self.service.import_files([str(source)])["items"][0]["asset_id"]
        self.service.creative_analyzer.ffmpeg_path = Path("ffmpeg.exe")
        seen_cmds = []

        class _FakeProc:
            returncode = 0
            def __init__(self, cmd, **_kwargs):
                seen_cmds.append(list(cmd))
                Path(cmd[-1]).write_bytes(b"\x00\x00\x00\x18ftypmp42")
            def communicate(self, timeout=None):
                return (b"", b"")
            def poll(self):
                return 0
            def kill(self):
                pass
            def wait(self, timeout=None):
                return 0

        with mock.patch("subprocess.Popen", side_effect=_FakeProc):
            res_prev = self.service.resolve_asset_preview(asset_id, "preview")
            if res_prev.get("pending"):
                list(self.service._asset_preview_jobs.values())[0].result(timeout=5)
                res_prev = self.service.resolve_asset_preview(asset_id, "preview")
            res_thumb = self.service.resolve_asset_preview(asset_id, "thumbnail")
            if res_thumb.get("pending"):
                for job in list(self.service._asset_preview_jobs.values()):
                    job.result(timeout=5)
                res_thumb = self.service.resolve_asset_preview(asset_id, "thumbnail")

        self.assertTrue(any("-t" in cmd and "30" in cmd for cmd in seen_cmds), f"preview command must include -t 30: {seen_cmds}")
        self.assertTrue(hasattr(self.service, "_asset_preview_executor"))
        self.assertTrue(hasattr(self.service, "_asset_thumb_executor"))
        self.assertIsNot(self.service._asset_preview_executor, self.service._asset_thumb_executor)
        self.assertTrue(Path(res_prev["absolute_path"]).is_file())
        self.assertTrue(Path(res_thumb["absolute_path"]).is_file())

    def test_preview_timeout_kills_process_and_cleans_part_file(self):
        import subprocess
        source = self._make_video("timeout-thumb.mp4")
        asset_id = self.service.import_files([str(source)])["items"][0]["asset_id"]
        self.service.creative_analyzer.ffmpeg_path = Path("ffmpeg.exe")
        killed = []
        created_parts = []

        class _TimeoutProc:
            returncode = -9
            def __init__(self, cmd, **_kwargs):
                part = Path(cmd[-1])
                part.write_bytes(b"partial")
                created_parts.append(part)
            def communicate(self, timeout=None):
                raise subprocess.TimeoutExpired(cmd="ffmpeg", timeout=timeout)
            def poll(self):
                return None
            def kill(self):
                killed.append(True)
            def wait(self, timeout=None):
                return -9

        with mock.patch("subprocess.Popen", side_effect=_TimeoutProc):
            res = self.service.resolve_asset_preview(asset_id, "thumbnail")
            self.assertTrue(res.get("pending"))
            job = list(self.service._asset_preview_jobs.values())[0]
            with self.assertRaises(ContentEngineError) as ctx:
                job.result(timeout=5)
        self.assertEqual("asset_preview_failed", ctx.exception.code)
        self.assertTrue(killed, "timed-out ffmpeg process must be killed")
        for part in created_parts:
            self.assertFalse(part.exists(), "partial temp file must be cleaned up on timeout")
        previews_dir = self.data_dir / "asset-previews"
        self.assertEqual([], list(previews_dir.glob("*.jpg")), "no 0-byte destination .jpg should be created")

    def test_adaptive_60fps_resolution_and_media_contract(self):
        from content_engine.creative_render import FFmpegCreativeRenderer
        from content_engine.remotion_render import RemotionRenderError
        renderer = FFmpegCreativeRenderer(ffmpeg_path="ffmpeg", ffprobe_path="ffprobe", data_dir=self.data_dir)
        recipe = {"visual_segments": [{"asset_id": "a1", "media_kind": "video"}, {"asset_id": "a2", "media_kind": "video"}]}
        resolver = lambda aid: str(self.data_dir / f"{aid}.mp4")

        with mock.patch.object(renderer, "_probe_source_fps", side_effect=[60.04, 59.94]):
            self.assertEqual(60, renderer._resolve_target_fps(recipe, resolver))
        renderer._source_fps_cache = {}
        with mock.patch.object(renderer, "_probe_source_fps", side_effect=[30.0, 29.97]):
            self.assertEqual(30, renderer._resolve_target_fps(recipe, resolver))

        base_meta = {
            "video_codec": "h264", "audio_codec": "aac", "width": 1080, "height": 1920,
            "fps": 60.0, "pixel_format": "yuv420p", "sample_rate": 48_000,
            "video_start_ms": 0, "audio_start_ms": 0,
            "duration_ms": 10_000, "video_duration_ms": 10_000, "audio_duration_ms": 10_000,
            "color_space": "bt709", "color_primaries": "bt709", "color_transfer": "bt709",
        }
        renderer._validate_media_contract(base_meta, expected_duration_ms=10_000, final=True, expected_fps=60)
        with self.assertRaises(RemotionRenderError):
            renderer._validate_media_contract({**base_meta, "fps": 30.0}, expected_duration_ms=10_000, final=True, expected_fps=60)

    def test_delete_finished_removes_generated_files_and_db_record(self):
        # (a) Generated video inside data_dir/generated/ should be wiped from disk + DB.
        gen_dir = self.data_dir / "generated" / "creative_project_test" / "generated_video_deadbeef"
        gen_dir.mkdir(parents=True, exist_ok=True)
        gen_video = gen_dir / "video.mp4"
        gen_cover = gen_dir / "cover.jpg"
        gen_video.write_bytes(b"\x00\x00\x00\x18ftypmp42")
        gen_cover.write_bytes(b"\xff\xd8\xff\xd9")
        registered = self.service.register_finished(
            str(gen_video),
            title="测试成片",
            metadata={"generated_video_id": "generated_video_deadbeef"},
        )
        fid = registered["finished_video_id"]
        res = self.service.delete_finished(fid)
        self.assertTrue(res["deleted"])
        self.assertTrue(res["disk_deleted"])
        self.assertFalse(gen_dir.exists(), "generated_video_* folder should be deleted completely")
        self.assertEqual([], self.service.list_finished()["items"])

        # (b) External video outside data_dir/generated/ should only remove DB record, keeping original file.
        ext_dir = self.data_dir / "external_videos"
        ext_dir.mkdir(parents=True, exist_ok=True)
        ext_video = ext_dir / "keep_me.mp4"
        ext_video.write_bytes(b"\x00\x00\x00\x18ftypmp42")
        ext_reg = self.service.register_finished(str(ext_video), title="外部成片", metadata={})
        ext_res = self.service.delete_finished(ext_reg["finished_video_id"])
        self.assertTrue(ext_res["deleted"])
        self.assertFalse(ext_res["disk_deleted"])
        self.assertTrue(ext_video.is_file(), "external file outside generated/ must never be deleted")


class WorkerProtocolTests(unittest.TestCase):
    def test_jsonl_protocol_emits_one_ready_and_echoes_request_ids(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            process = subprocess.Popen(
                [
                    sys.executable,
                    str(SIDECAR_ROOT / "worker.py"),
                    "--data-dir",
                    str(Path(temp_dir) / "data"),
                ],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                bufsize=1,
            )
            self.addCleanup(lambda: process.kill() if process.poll() is None else None)

            ready = json.loads(process.stdout.readline())
            self.assertEqual("ready", ready["type"])

            process.stdin.write(json.dumps({"id": "health-1", "method": "health"}) + "\n")
            process.stdin.flush()
            health = json.loads(process.stdout.readline())
            self.assertEqual("health-1", health["id"])
            self.assertTrue(health["ok"])


            source = Path(temp_dir) / "protocol-source.mp4"
            source.write_bytes(b"protocol-video")
            process.stdin.write(
                json.dumps(
                    {
                        "id": "import-1",
                        "method": "import_files",
                        "params": {"paths": [str(source.resolve())]},
                    }
                )
                + "\n"
            )
            process.stdin.flush()
            imported = json.loads(process.stdout.readline())
            asset_id = imported["result"]["items"][0]["asset_id"]
            assert_public_payload(self, imported["result"], [source.resolve()])

            process.stdin.write(
                json.dumps(
                    {
                        "id": "resolve-asset-1",
                        "method": "resolve_asset_path",
                        "params": {"asset_id": asset_id},
                    }
                )
                + "\n"
            )
            process.stdin.flush()
            resolved_asset = json.loads(process.stdout.readline())
            self.assertEqual(
                str(source.resolve()), resolved_asset["result"]["absolute_path"]
            )

            process.stdin.write(
                json.dumps(
                    {
                        "id": "finished-1",
                        "method": "register_finished",
                        "params": {"output_path": str(source.resolve())},
                    }
                )
                + "\n"
            )
            process.stdin.flush()
            finished = json.loads(process.stdout.readline())
            finished_id = finished["result"]["finished_video_id"]
            assert_public_payload(self, finished["result"], [source.resolve()])

            process.stdin.write(
                json.dumps(
                    {
                        "id": "resolve-finished-1",
                        "method": "resolve_finished_path",
                        "params": {"finished_video_id": finished_id},
                    }
                )
                + "\n"
            )
            process.stdin.flush()
            resolved_finished = json.loads(process.stdout.readline())
            self.assertEqual(
                str(source.resolve()), resolved_finished["result"]["absolute_path"]
            )
            process.stdin.write(
                json.dumps({"id": "bad-1", "method": "missing_method"}) + "\n"
            )
            process.stdin.flush()
            error = json.loads(process.stdout.readline())
            self.assertEqual("bad-1", error["id"])
            self.assertFalse(error["ok"])


            unicode_value = "\u8bfe\u7a0b\U0001f3ac"
            unicode_request = {
                "id": "unicode-1",
                "method": "set_setting",
                "params": {"key": "protocol_probe", "value": unicode_value},
            }
            process.stdin.write(
                json.dumps(unicode_request, ensure_ascii=False) + "\n"
            )
            process.stdin.flush()
            unicode_response = json.loads(process.stdout.readline())
            self.assertEqual(unicode_value, unicode_response["result"]["value"])

            process.stdin.write(
                '{"id":"nan-1","method":"set_setting","params":{"key":"x","value":NaN}}\n'
            )
            process.stdin.flush()
            nan_response = json.loads(process.stdout.readline())
            self.assertEqual("nan-1", nan_response["id"])
            self.assertFalse(nan_response["ok"])
            self.assertEqual("invalid_json", nan_response["error"]["code"])

            process.stdin.write('{"id":NaN,"method":"health"}\n')
            process.stdin.flush()
            invalid_id_response = json.loads(process.stdout.readline())
            self.assertIsNone(invalid_id_response["id"])
            self.assertFalse(invalid_id_response["ok"])
            self.assertEqual("invalid_json", invalid_id_response["error"]["code"])

            process.stdin.write(
                json.dumps({"id": "health-after-invalid", "method": "health"}) + "\n"
            )
            process.stdin.flush()
            health_after_invalid = json.loads(process.stdout.readline())
            self.assertTrue(health_after_invalid["ok"])
            process.stdin.write(json.dumps({"id": "stop-1", "method": "shutdown"}) + "\n")
            process.stdin.flush()
            stopped = json.loads(process.stdout.readline())
            self.assertEqual("stop-1", stopped["id"])
            self.assertTrue(stopped["ok"])
            process.wait(timeout=10)

            remaining_stdout = process.stdout.read()
            self.assertNotIn('"type": "ready"', remaining_stdout)
            remaining_stderr = process.stderr.read()
            process.stdin.close()
            process.stdout.close()
            process.stderr.close()
            self.assertEqual(0, process.returncode, remaining_stderr)


class ProbePendingBatchTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp_dir.cleanup)
        self.root = Path(self.temp_dir.name)
        self.data_dir = self.root / "data"
        self.media_dir = self.root / "media"
        self.media_dir.mkdir()
        self.service = ContentEngineService(self.data_dir)
        self.addCleanup(self.service.close)

    def _create_media_asset(self, index: int, content: bytes | None = None) -> tuple[Path, dict]:
        source = self.media_dir / f"clip_{index:02d}.mp4"
        payload = content if content is not None else f"video-bytes-{index}-".encode("utf-8") * 16
        source.write_bytes(payload)
        imported = self.service.import_files([str(source)])["items"][0]
        return source, imported

    def test_probe_pending_runs_concurrently_and_commits_in_one_transaction(self):
        assets = [self._create_media_asset(i)[1] for i in range(8)]
        for idx, asset in enumerate(assets):
            self.service.connection.execute(
                "UPDATE assets SET created_at = ? WHERE id = ?",
                (f"2026-01-01T00:00:{idx:02d}Z", asset["asset_id"]),
            )
        self.service.connection.commit()

        active_probes = 0
        max_concurrent = 0
        probe_lock = threading.Lock()

        def fake_probe(path: Path, media_kind: str) -> ProbeOutcome:
            nonlocal active_probes, max_concurrent
            with probe_lock:
                active_probes += 1
                max_concurrent = max(max_concurrent, active_probes)
            # Reverse sleep slightly so later-created assets finish earlier
            time.sleep(0.08)
            with probe_lock:
                active_probes -= 1
            return ProbeOutcome(
                status="ok",
                duration_ms=1_500,
                width=1280,
                height=720,
                fps=30.0,
                has_audio=True,
            )

        fake_adapter = mock.MagicMock()
        fake_adapter.available = True
        fake_adapter.probe.side_effect = fake_probe
        self.service.media_probe = fake_adapter

        tx_count = 0
        original_transaction = self.service.database.transaction

        def counting_transaction():
            nonlocal tx_count
            tx_count += 1
            return original_transaction()

        with mock.patch.object(
            self.service.database, "transaction", side_effect=counting_transaction
        ):
            started = time.perf_counter()
            result = self.service.probe_pending(limit=8)
            elapsed = time.perf_counter() - started

        self.assertEqual(8, result["processed_count"])
        self.assertEqual(0, result["remaining_count"])
        self.assertEqual(1, tx_count)
        self.assertGreater(max_concurrent, 1)
        self.assertLess(elapsed, 0.35)
        self.assertEqual(
            [a["asset_id"] for a in assets],
            [item["asset_id"] for item in result["items"]],
        )
        for item in result["items"]:
            self.assertEqual("ok", item["probe_status"])
            self.assertEqual(1_500, item["duration_ms"])

    def test_probe_pending_preserves_order_and_marks_missing_or_changed_locations(self):
        missing_path, missing_asset = self._create_media_asset(1)
        changed_path, changed_asset = self._create_media_asset(2)
        valid_path, valid_asset = self._create_media_asset(3)

        for idx, asset in enumerate((missing_asset, changed_asset, valid_asset)):
            self.service.connection.execute(
                "UPDATE assets SET created_at = ? WHERE id = ?",
                (f"2026-01-01T00:01:{idx:02d}Z", asset["asset_id"]),
            )
        self.service.connection.commit()

        missing_path.unlink()
        changed_path.write_bytes(b"modified-content-different-size")

        fake_adapter = mock.MagicMock()
        fake_adapter.available = True
        fake_adapter.probe.return_value = ProbeOutcome(
            status="ok",
            duration_ms=2_000,
            width=1920,
            height=1080,
            fps=24.0,
            has_audio=False,
        )
        self.service.media_probe = fake_adapter

        result = self.service.probe_pending(limit=10)

        self.assertEqual(3, result["processed_count"])
        self.assertEqual(0, result["remaining_count"])
        self.assertEqual(
            [
                missing_asset["asset_id"],
                changed_asset["asset_id"],
                valid_asset["asset_id"],
            ],
            [item["asset_id"] for item in result["items"]],
        )
        self.assertEqual("unavailable", result["items"][0]["probe_status"])
        self.assertEqual(
            "asset_file_unavailable", result["items"][0]["probe_error_code"]
        )
        self.assertEqual("unavailable", result["items"][1]["probe_status"])
        self.assertEqual("asset_file_changed", result["items"][1]["probe_error_code"])
        self.assertEqual("ok", result["items"][2]["probe_status"])
        fake_adapter.probe.assert_called_once_with(
            valid_path.resolve(strict=True), "video"
        )

        available_rows = self.service.connection.execute(
            "SELECT asset_id, is_available FROM asset_locations"
        ).fetchall()
        availability_by_asset = {
            row["asset_id"]: row["is_available"] for row in available_rows
        }
        self.assertEqual(0, availability_by_asset[missing_asset["asset_id"]])
        self.assertEqual(0, availability_by_asset[changed_asset["asset_id"]])
        self.assertEqual(1, availability_by_asset[valid_asset["asset_id"]])

    def test_probe_pending_raises_capability_unavailable_without_committing(self):
        _, asset_one = self._create_media_asset(1)
        _, asset_two = self._create_media_asset(2)

        def fake_probe(path: Path, media_kind: str) -> ProbeOutcome:
            if "clip_01" in path.name:
                return ProbeOutcome(
                    status="ok",
                    duration_ms=1_000,
                    width=640,
                    height=360,
                    fps=30.0,
                    has_audio=True,
                )
            return ProbeOutcome.failed("ffprobe_unavailable")

        fake_adapter = mock.MagicMock()
        fake_adapter.available = True
        fake_adapter.probe.side_effect = fake_probe
        self.service.media_probe = fake_adapter

        with self.assertRaises(ContentEngineError) as context:
            self.service.probe_pending(limit=10)

        self.assertEqual("capability_unavailable", context.exception.code)
        statuses = self.service.connection.execute(
            "SELECT id, probe_status FROM assets WHERE id IN (?, ?)",
            (asset_one["asset_id"], asset_two["asset_id"]),
        ).fetchall()
        for row in statuses:
            self.assertEqual("pending", row["probe_status"])


if __name__ == "__main__":
    unittest.main()
