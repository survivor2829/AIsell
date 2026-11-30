from pathlib import Path
import os
import tempfile
import time
import unittest

from content_engine.render_scratch import discard_render_scratch, link_batch_exports, sweep_render_scratch

SCRATCH = ("visual-track.mp4", "mezzanine-base.mp4", "video-base.mp4",
           "visuals/visual-000.mp4", "visuals/bounded-012.mp4", "visuals/concat.txt")
KEPT = ("video.mp4", "cover.jpg", "cover-background.png", "candidate-manifest.json", "captions.srt", "captions.ass",
        "cover-evidence/frame-0.jpg")


def fill(directory, names):
    for name in names:
        path = directory / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"x" * 10)


class RenderScratchTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.project = self.root / "generated" / ("creative_project_" + "a" * 32)
        self.video = self.project / ("generated_video_" + "b" * 32)

    def left(self, directory):
        return sorted(path.relative_to(directory).as_posix() for path in directory.rglob("*") if path.is_file())

    def test_only_scratch_goes(self):
        fill(self.video, SCRATCH + KEPT)
        self.assertEqual(sweep_render_scratch(self.root), 10 * len(SCRATCH))
        self.assertEqual(self.left(self.video), sorted(KEPT))
        self.assertFalse((self.video / "visuals").exists())
        self.assertEqual(sweep_render_scratch(self.root), 0)

    def test_without_a_finished_video_nothing_goes(self):
        fill(self.video, SCRATCH)
        self.assertEqual(discard_render_scratch(self.video), 0)
        (self.video / "video.mp4").touch()
        self.assertEqual(discard_render_scratch(self.video), 0)
        self.assertEqual(self.left(self.video), sorted(SCRATCH + ("video.mp4",)))

    def test_unknown_files_and_folders_stay(self):
        fill(self.video, ("video.mp4", "visuals/mine.mp4", "visuals/visual-000.mp4"))
        other = self.root / "generated" / "cover-references"
        fill(other, ("video.mp4", "visual-track.mp4"))
        sweep_render_scratch(self.root)
        self.assertEqual(self.left(self.video), ["video.mp4", "visuals/mine.mp4"])
        self.assertEqual(self.left(other), ["video.mp4", "visual-track.mp4"])

    def test_only_old_interrupted_renders_go(self):
        old = self.root / "generated" / (".creative-render-" + "c" * 32)
        running = self.root / "generated" / (".creative-render-" + "d" * 32)
        old_ffmpeg = self.project / (".generated_video_" + "e" * 32 + ".rendering")
        for directory in (old, running, old_ffmpeg):
            fill(directory, ("mezzanine.mp4",))
        past = time.time() - 3 * 24 * 3600
        for path in (old / "mezzanine.mp4", old, old_ffmpeg / "mezzanine.mp4", old_ffmpeg, running):
            os.utime(path, (past, past))  # `running` is old itself, but a file in it is still being written.
        sweep_render_scratch(self.root)
        self.assertFalse(old.exists())
        self.assertFalse(old_ffmpeg.exists())
        self.assertTrue((running / "mezzanine.mp4").exists())

    @unittest.skipUnless(os.name == "nt", "junctions are a Windows feature")
    def test_links_are_never_followed(self):
        import _winapi
        outside = self.root / "outside"
        fill(outside, ("video.mp4", "visual-track.mp4", "visual-000.mp4"))
        self.project.mkdir(parents=True)
        _winapi.CreateJunction(str(outside), str(self.video))
        second = self.project / ("generated_video_" + "f" * 32)
        fill(second, ("video.mp4",))
        _winapi.CreateJunction(str(outside), str(second / "visuals"))
        sweep_render_scratch(self.root)
        self.assertEqual(self.left(outside), ["video.mp4", "visual-000.mp4", "visual-track.mp4"])
        self.assertTrue((second / "visuals").exists())


    def test_batch_export_copies_become_links(self):
        # 2026-11-30: exports were full second copies of finished videos.
        self.video.mkdir(parents=True)
        (self.video / "video.mp4").write_bytes(b"finished video bytes")
        exports = self.root / "batch-exports" / "narrated_batch_1"
        exports.mkdir(parents=True)
        same, edited = exports / "01-标题-abc.mp4", exports / "02-改过-def.mp4"
        same.write_bytes(b"finished video bytes")
        edited.write_bytes(b"finished video BYTES")
        self.assertEqual(link_batch_exports(self.root), len(b"finished video bytes"))
        self.assertTrue(os.path.samefile(same, self.video / "video.mp4"))
        self.assertEqual(same.read_bytes(), b"finished video bytes")
        self.assertFalse(os.path.samefile(edited, self.video / "video.mp4"), "a copy that differs stays its own file")
        self.assertEqual(link_batch_exports(self.root), 0, "nothing left for a second run")
        self.assertEqual(sorted(p.name for p in exports.iterdir()), ["01-标题-abc.mp4", "02-改过-def.mp4"])

if __name__ == "__main__":
    unittest.main()
