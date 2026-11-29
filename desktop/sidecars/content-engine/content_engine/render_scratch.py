"""Files a render only needs while it runs.

They used to be installed next to the finished video and were never read again: on the development machine 6.3 GB
of 7.9 GB under generated/, and every full upgrade copied them into its backup too (customer C: drive full, 2026-11-29).
Keep the names in step with src/main/render-scratch.cjs.
"""

from __future__ import annotations

from pathlib import Path
import os
import re
import shutil
import stat
import time
import uuid

_FILES = ("visual-track.mp4", "mezzanine-base.mp4", "video-base.mp4")
_VISUAL = re.compile(r"(?:visual|bounded)-\d+\.mp4|concat\.txt")
_ORPHAN = re.compile(r"\.creative-render-[0-9a-f]{32}|\.generated_video_[0-9a-f]{32}\.rendering")
_ORPHAN_AGE_SECONDS = 24 * 3600


def _plain_dir(path: Path) -> bool:
    """A real directory; never a link or a junction (Path.is_symlink misses junctions)."""
    try:
        info = os.lstat(path)
    except OSError:
        return False
    reparse = getattr(info, "st_file_attributes", 0) & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)
    return stat.S_ISDIR(info.st_mode) and not reparse


def discard_render_scratch(directory: Path) -> int:
    """Remove the scratch files of one finished render; returns the bytes freed. Never raises."""
    directory = Path(directory)
    try:
        if not _plain_dir(directory) or (directory / "video.mp4").stat().st_size <= 0:
            return 0
    except OSError:
        return 0
    targets = [directory / name for name in _FILES]
    visuals = directory / "visuals"
    if _plain_dir(visuals):
        try:
            targets += [path for path in visuals.iterdir() if _VISUAL.fullmatch(path.name)]
        except OSError:
            pass
    freed = 0
    for path in targets:
        try:
            info = os.lstat(path)
            if stat.S_ISREG(info.st_mode):
                path.unlink()
                freed += info.st_size
        except OSError:
            continue  # In use or already gone; the next start tries again.
    if _plain_dir(visuals):
        try:
            visuals.rmdir()  # Only when empty: anything we do not know stays.
        except OSError:
            pass
    return freed


def sweep_render_scratch(data_dir: Path, *, stopped=lambda: False, now=time.time) -> int:
    """Clean what earlier versions left under generated/, and renders a crash cut off over a day ago."""
    root = Path(data_dir) / "generated"
    freed = 0

    def children(directory):
        try:
            return [path for path in directory.iterdir() if _plain_dir(path)]
        except OSError:
            return []

    def orphan(path):
        try:
            # Any change inside counts: a directory's own time does not move while a file in it grows.
            newest = max([path.stat().st_mtime, *(item.stat().st_mtime for item in path.rglob("*"))])
        except (OSError, ValueError):
            return False
        return now() - newest > _ORPHAN_AGE_SECONDS

    def discard(path):
        # Renamed first: a render that resumes now gets its own fresh folder, never one being deleted.
        aside = path.with_name(f".creative-render-{uuid.uuid4().hex}")
        try:
            path.rename(aside)
        except OSError:
            return
        shutil.rmtree(aside, ignore_errors=True)

    if not _plain_dir(root):
        return 0
    for project in children(root):
        if stopped():
            break
        if _ORPHAN.fullmatch(project.name):
            if orphan(project):
                discard(project)
            continue
        if not project.name.startswith("creative_project_"):
            continue
        for video in children(project):
            if stopped():
                break
            if _ORPHAN.fullmatch(video.name):
                if orphan(video):
                    discard(video)
            elif video.name.startswith("generated_video_"):
                freed += discard_render_scratch(video)
    return freed
