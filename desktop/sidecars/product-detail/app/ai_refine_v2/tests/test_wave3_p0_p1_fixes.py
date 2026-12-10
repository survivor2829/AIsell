"""Wave 3A P0/P1 regression tests for product-detail Python sidecar."""
from __future__ import annotations

import base64
import io
import json
import os
import sys
import zipfile
from pathlib import Path
from unittest.mock import MagicMock, patch

os.environ.setdefault("FLASK_ENV", "development")
os.environ.setdefault("SECRET_KEY", "wave3-test-secret-key-0123456789abcdef")

import pytest
from PIL import Image
from werkzeug.datastructures import FileStorage

APP_DIR = Path(__file__).resolve().parents[2]
if str(APP_DIR) not in sys.path:
    sys.path.insert(0, str(APP_DIR))


def _make_png_bytes(size=(16, 16), mode="RGB", color=(20, 120, 220)) -> bytes:
    buf = io.BytesIO()
    Image.new(mode, size, color).save(buf, format="PNG")
    return buf.getvalue()


def _make_cmyk_jpeg_bytes(size=(32, 32)) -> bytes:
    buf = io.BytesIO()
    Image.new("CMYK", size, (10, 80, 120, 0)).save(buf, format="JPEG")
    return buf.getvalue()


# ── Fix 1: _safe_download_name + export_generic ─────────────────────────────

class TestSafeDownloadNameAndExport:
    def test_safe_download_name_strips_controls_and_illegal_chars(self):
        import app as app_mod

        assert app_mod._safe_download_name('220V/380V 12"刷盘') == "220V_380V 12_刷盘"
        assert app_mod._safe_download_name("型号\r\nA\x00\x1fB") == "型号AB"
        assert app_mod._safe_download_name("a:b*c?d<e>f|g\\h") == "a_b_c_d_e_f_g_h"
        assert app_mod._safe_download_name("...///...") == "product"

    def test_safe_download_name_guards_windows_reserved_names(self):
        import app as app_mod

        for reserved in ("CON", "prn", "Aux", "NUL", "COM1", "com9", "LPT1", "lpt9"):
            safe = app_mod._safe_download_name(reserved)
            assert safe.upper() != reserved.upper()
            assert safe.startswith("_")
        assert app_mod._safe_download_name("con.png").startswith("_")

    def test_safe_download_name_caps_length(self):
        import app as app_mod

        long_name = "超长产品型号名称" * 30
        safe = app_mod._safe_download_name(long_name)
        assert len(safe) <= 80

    def test_export_generic_sanitizes_server_filename_and_cleans_temp_html(self, tmp_path):
        import app as app_mod

        src = (APP_DIR / "app.py").read_text(encoding="utf-8")
        assert "safe_model_name = _safe_download_name(model_name, product_type)" in src
        assert 'server_filename = f"{safe_product_type}_{safe_model_name}{scope_suffix}_{timestamp}.{ext}"' in src
        assert "temp_html.unlink()" in src


# ── Fix 2: Upload validation (/api/upload + _save_upload) ───────────────────

class TestUploadValidation:
    def test_validate_uploaded_image_rejects_bad_extensions_and_corrupt_files(self):
        import app as app_mod

        # .html / .svg rejected
        for name, data in [
            ("xss.html", b"<script>alert(1)</script>"),
            ("vector.svg", b"<svg></svg>"),
            ("empty.png", b""),
            ("corrupt.png", b"not-a-valid-png-file"),
        ]:
            fs = FileStorage(stream=io.BytesIO(data), filename=name)
            with pytest.raises(app_mod._UploadValidationError):
                app_mod._validate_uploaded_image(fs)

    def test_validate_uploaded_image_rejects_decompression_bomb(self):
        import app as app_mod

        fs = FileStorage(stream=io.BytesIO(_make_png_bytes()), filename="huge.png")
        with patch("PIL.Image.open", side_effect=Image.DecompressionBombError("too many pixels")):
            with pytest.raises(app_mod._UploadValidationError) as exc_info:
                app_mod._validate_uploaded_image(fs)
        assert "分辨率过高" in str(exc_info.value)

    def test_validate_uploaded_image_accepts_valid_png_and_preserves_stream(self):
        import app as app_mod

        raw = _make_png_bytes((24, 24), "RGBA", (255, 0, 0, 128))
        fs = FileStorage(stream=io.BytesIO(raw), filename="valid.png")
        app_mod._validate_uploaded_image(fs)
        assert fs.stream.read() == raw

    def test_save_upload_rejects_html_and_corrupt_before_persist(self):
        import app as app_mod

        with app_mod.app.test_request_context(
            "/build/设备类",
            method="POST",
            data={"product_image": (io.BytesIO(b"<html></html>"), "evil.html")},
            content_type="multipart/form-data",
        ):
            with patch.object(app_mod, "_persist_upload") as mock_persist:
                with pytest.raises(app_mod._UploadValidationError):
                    app_mod._save_upload("product_image")
                mock_persist.assert_not_called()

        with app_mod.app.test_request_context(
            "/build/设备类",
            method="POST",
            data={"product_image": (io.BytesIO(b"bad-bytes"), "fake.png")},
            content_type="multipart/form-data",
        ):
            with patch.object(app_mod, "_persist_upload") as mock_persist:
                with pytest.raises(app_mod._UploadValidationError):
                    app_mod._save_upload("product_image")
                mock_persist.assert_not_called()

    def test_upload_validation_error_handler_returns_400_json(self):
        import app as app_mod

        with app_mod.app.app_context():
            resp, status = app_mod._handle_upload_validation_error(
                app_mod._UploadValidationError("图片文件已损坏")
            )
            assert status == 400
            assert resp.get_json()["error"] == "图片文件已损坏"


# ── Fix 3: Corrupt archive JSON in desktop_entry.py ─────────────────────────

class TestCorruptRefineArchive:
    def test_desktop_entry_survives_corrupt_archive_json(self, tmp_path):
        import subprocess

        db_dir = tmp_path / "database"
        db_dir.mkdir(parents=True, exist_ok=True)
        archive_path = db_dir / "desktop-ai-refine-archive.json"
        archive_path.write_text("{truncated json", encoding="utf-8")

        script = f"""
import os, sys
from pathlib import Path
data_dir = Path({str(tmp_path)!r})
os.environ["XIAOXI_DESKTOP_MODE"] = "1"
os.environ["XIAOXI_PRODUCT_DETAIL_DATA_DIR"] = str(data_dir)
sys.path.insert(0, {str(APP_DIR)!r})
import app as app_mod
import desktop_entry

config = desktop_entry.DesktopConfig(
    host="127.0.0.1",
    port=0,
    data_dir=data_dir,
    bootstrap_token="b" * 40,
    control_token="c" * 40,
)
desktop_entry._install_desktop_contract(
    app_mod.app,
    config=config,
    shutdown_callback=lambda: None,
    capabilities={{}},
)
read_archive = app_mod.app.config["DESKTOP_AI_REFINE_ARCHIVED_TASKS"]
assert read_archive() == {{}}, f"expected empty dict for corrupt json, got {{read_archive()!r}}"

archive_path = data_dir / "database" / "desktop-ai-refine-archive.json"
archive_path.write_text("[]", encoding="utf-8")
assert read_archive() == {{}}
assert read_archive(include_reopened=True) == {{}}
print("OK")
"""
        proc = subprocess.run(
            [sys.executable, "-c", script],
            capture_output=True,
            text=True,
            timeout=30,
        )
        assert proc.returncode == 0, f"stderr:\n{proc.stderr}\nstdout:\n{proc.stdout}"
        assert "OK" in proc.stdout


# ── Fix 4: Batch ZIP bomb limits & Windows filename sanitization ────────────

class TestBatchUploadZipSafety:
    def test_rejects_excessive_entry_count(self, tmp_path):
        import batch_upload

        zp = tmp_path / "many.zip"
        with zipfile.ZipFile(zp, "w") as zf:
            for i in range(batch_upload.MAX_ZIP_ENTRIES + 1):
                zf.writestr(f"p/f_{i}.txt", "x")

        with pytest.raises(ValueError, match="条目数超出限制"):
            batch_upload.extract_zip_safe(zp, tmp_path / "out")

    def test_rejects_oversized_single_file_and_total_bytes(self, tmp_path):
        import batch_upload

        zp = tmp_path / "big_file.zip"
        with zipfile.ZipFile(zp, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("prod/a.txt", b"A" * 2048)

        with pytest.raises(ValueError, match="单文件"):
            batch_upload.extract_zip_safe(zp, tmp_path / "out1", max_file_bytes=1024)

        zp2 = tmp_path / "big_total.zip"
        with zipfile.ZipFile(zp2, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("prod/a.txt", b"A" * 800)
            zf.writestr("prod/b.txt", b"B" * 800)

        with pytest.raises(ValueError, match="总大小"):
            batch_upload.extract_zip_safe(
                zp2, tmp_path / "out2", max_file_bytes=1024, max_total_bytes=1200
            )

    def test_sanitizes_windows_illegal_chars_and_reserved_names(self, tmp_path):
        import batch_upload

        zp = tmp_path / "win_chars.zip"
        with zipfile.ZipFile(zp, "w") as zf:
            zf.writestr('产品A:12"刷盘/主图<1>?.jpg', _make_png_bytes())
            zf.writestr("CON/AUX.txt", "hello")

        out = tmp_path / "out"
        count = batch_upload.extract_zip_safe(zp, out)
        assert count == 2
        extracted_files = sorted(str(p.relative_to(out)) for p in out.rglob("*") if p.is_file())
        assert len(extracted_files) == 2
        for rel in extracted_files:
            for ch in ':*?"<>|':
                assert ch not in rel
        assert any("_CON" in rel and "_AUX.txt" in rel for rel in extracted_files)


# ── Fix 5: PIL edge cases ───────────────────────────────────────────────────

class TestPilEdgeCases:
    def test_color_extractor_extreme_aspect_ratio_and_bomb(self, tmp_path):
        from ai_refine_v2 import color_extractor

        img_path = tmp_path / "tall.png"
        # 10x2000 -> ratio = 200/2000 = 0.1 -> int(10*0.1)=1; 1x2000 -> int(1*0.1)=0 without max(1,...)
        Image.new("RGB", (2, 2000), (20, 60, 200)).save(img_path)
        # Must not raise ValueError
        color_extractor.extract_color_anchor(img_path, downsample_to=200)

        with patch("PIL.Image.open", side_effect=Image.DecompressionBombError("bomb")):
            assert color_extractor.extract_color_anchor(img_path) is None

    def test_refine_generator_converts_small_cmyk_and_guards_extreme_aspect(self, tmp_path):
        from ai_refine_v2 import refine_generator

        cmyk_path = tmp_path / "small_cmyk.jpg"
        cmyk_path.write_bytes(_make_cmyk_jpeg_bytes((40, 40)))
        assert cmyk_path.stat().st_size < 1_500_000

        data_url = refine_generator._to_data_url(str(cmyk_path))
        assert data_url.startswith("data:image/jpeg;base64,")
        decoded = base64.b64decode(data_url.split(",", 1)[1])
        with Image.open(io.BytesIO(decoded)) as out_img:
            assert out_img.mode == "RGB"

        # Extreme aspect ratio > max_bytes triggers resize without ValueError
        tall_path = tmp_path / "tall.png"
        Image.new("RGB", (2, 2000), (10, 120, 240)).save(tall_path)
        url2 = refine_generator._to_data_url(str(tall_path), max_bytes=10, max_dim=200)
        assert url2.startswith("data:image/jpeg;base64,")

        # DecompressionBombError raises ValueError cleanly
        with patch("PIL.Image.open", side_effect=Image.DecompressionBombError("bomb")):
            with pytest.raises(ValueError, match="分辨率过高"):
                refine_generator._to_data_url(str(cmyk_path))

    def test_pipeline_runner_assembler_handles_rgba_alpha_and_closes_handles(self, tmp_path):
        from ai_refine_v2 import pipeline_runner

        block_path = tmp_path / "b0.png"
        # Transparent pixel at (0, 0) with RGB=(0,0,0), A=0; opaque red at (10, 10)
        im = Image.new("RGBA", (750, 200), (0, 0, 0, 0))
        im.putpixel((10, 10), (220, 20, 20, 255))
        im.save(block_path)

        blocks = [{"block_id": "hero", "file": "b0.png", "success": True}]
        with patch.object(pipeline_runner, "_validate_assembled_png"):
            pipeline_runner._run_assembler_v2(tmp_path, blocks)

        assembled = tmp_path / "assembled.png"
        assert assembled.is_file()
        with Image.open(assembled) as out:
            assert out.mode == "RGB"
            # Transparent pixel must be composited onto white, not raw black
            assert out.getpixel((0, 0)) == (255, 255, 255)
            assert out.getpixel((10, 10)) == (220, 20, 20)

        # File handle must be closed (Windows would raise PermissionError on unlink if leaked)
        block_path.unlink()
        assert not block_path.exists()

    def test_pipeline_runner_assembler_catches_decompression_bomb(self, tmp_path):
        from ai_refine_v2 import pipeline_runner

        block_path = tmp_path / "b0.png"
        Image.new("RGB", (10, 10), (255, 0, 0)).save(block_path)
        blocks = [{"block_id": "hero", "file": "b0.png", "success": True}]
        with patch("PIL.Image.open", side_effect=Image.DecompressionBombError("bomb")):
            with pytest.raises(RuntimeError, match="分辨率过高"):
                pipeline_runner._run_assembler_v2(tmp_path, blocks)

    def test_offline_cutout_catches_decompression_bomb(self, tmp_path):
        import offline_cutout

        src = tmp_path / "in.png"
        dst = tmp_path / "out.png"
        src.write_bytes(_make_png_bytes())
        with patch("PIL.Image.open", side_effect=Image.DecompressionBombError("bomb")):
            with pytest.raises(RuntimeError, match="CUTOUT_IMAGE_TOO_LARGE"):
                offline_cutout.remove_background(src, dst)
