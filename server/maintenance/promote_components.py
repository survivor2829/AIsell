"""SSH-only v2 publication. Signed client envelope is locally verified by publisher."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import sys
from contextlib import contextmanager
from service import APP_IDS, HEX, VERSION
from legacy_releases import effective_full_manifest

COMPONENTS = {"application", "content-engine", "product-detail", "video"}

@contextmanager
def publication_lock(file):
    # Production is Linux; Windows branch supports the isolated publication fixture.
    with file.open("a+b") as lock:
        if os.name == "nt":
            import msvcrt
            lock.write(b"0")
            lock.flush()
            lock.seek(0)
            msvcrt.locking(lock.fileno(), msvcrt.LK_LOCK, 1)
        else:
            import fcntl
            fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            yield
        finally:
            if os.name == "nt":
                lock.seek(0)
                msvcrt.locking(lock.fileno(), msvcrt.LK_UNLCK, 1)

def promote(envelope_path, incoming_dir, root="/var/lib/ai-maintenance", target_channel=None):
    envelope = json.loads(Path(envelope_path).read_text(encoding="utf-8"))
    manifest = json.loads(envelope["payload"])
    manifest_channel = manifest.get("channel")
    channel = target_channel or manifest_channel
    update_protocol = manifest.get("updateProtocol", 4)
    names = COMPONENTS | {"updater", "assets"} if update_protocol == 5 else COMPONENTS
    channel_ok = manifest_channel == channel or (channel == "beta" and manifest_channel == "test")
    if (manifest.get("schema") != 2 or channel not in APP_IDS or not channel_ok
            or manifest.get("appId") != APP_IDS[channel]
            or not VERSION.fullmatch(str(manifest.get("version", "")))
            or manifest.get("platform") != "win32" or manifest.get("arch") != "x64"
            or type(manifest.get("sequence")) is not int or manifest["sequence"] < 1
            or update_protocol not in (4, 5) or set(manifest.get("components", {})) != names):
        raise ValueError("release_identity")
    root, incoming = Path(root), Path(incoming_dir)
    root.mkdir(parents=True, exist_ok=True)
    artifacts, releases = root / "components", root / "releases" / channel
    artifacts.mkdir(exist_ok=True)
    releases.mkdir(parents=True, exist_ok=True)
    with publication_lock(root / "publish.lock"):
        # Both v1 and v2 publishers use this lock. Keep legacy installations able
        # to reach this exact target, even when an upload overlaps another release.
        fallback_file = releases / "latest.json"
        allowed_fallback_channels = {channel}
        if channel == "beta" and not fallback_file.exists():
            fallback_file = root / "releases" / "test" / "latest.json"
            allowed_fallback_channels = {"beta", "test"}
        try:
            full = effective_full_manifest(json.loads(fallback_file.read_text(encoding="utf-8")))
        except (OSError, ValueError, KeyError, TypeError) as error:
            raise ValueError("full_fallback_missing") from error
        digest = full.get("sha256", "")
        bridge = full.get("componentBase") or {}
        compatible_bridge = (bridge.get("updateProtocol") == update_protocol
                             and bridge.get("version") == manifest.get("base", {}).get("version")
                             and bridge.get("fingerprint") == manifest.get("base", {}).get("fingerprint")
                             and bridge.get("dataSchema") == manifest.get("dataSchema")
                             and VERSION.fullmatch(str(full.get("version", "")))
                             and tuple(map(int, full["version"].split("."))) < tuple(map(int, manifest["version"].split("."))))
        if (full.get("schema") != 1 or (full.get("version") != manifest["version"] and not compatible_bridge)
                or full.get("appId") != manifest["appId"] or full.get("channel") not in allowed_fallback_channels
                or full.get("platform") != "win32" or full.get("arch") != "x64"
                or not HEX.fullmatch(digest) or full.get("file") != f"/artifacts/{digest}.exe"):
            raise ValueError("full_fallback_mismatch")
        installer = root / "artifacts" / (digest + ".exe")
        if installer.is_symlink() or not installer.is_file():
            raise ValueError("full_fallback_missing")
        with installer.open("rb") as stream:
            actual = hashlib.file_digest(stream, "sha256").hexdigest()
        if actual != digest or installer.stat().st_size != full.get("size"):
            raise ValueError("full_fallback_hash")
        latest = releases / "latest-components.json"
        if latest.exists():
            previous = json.loads(json.loads(latest.read_text(encoding="utf-8"))["payload"])
            if (manifest["sequence"] <= previous["sequence"] or
                    tuple(map(int, manifest["version"].split("."))) <= tuple(map(int, previous["version"].split(".")))):
                raise ValueError("release_must_advance")
        for name, component in manifest["components"].items():
            digest = component.get("sha256", "")
            if (component.get("name") != name or not HEX.fullmatch(digest)
                    or component.get("file") != f"/components/{digest}.zip"
                    or type(component.get("size")) is not int or not 0 < component["size"] <= 512 * 1024**2):
                raise ValueError("component_path")
            target = artifacts / (digest + ".zip")
            source = target if target.exists() else incoming / target.name
            if source.is_symlink() or not source.is_file():
                raise ValueError("component_missing")
            with source.open("rb") as stream:
                actual = hashlib.file_digest(stream, "sha256").hexdigest()
            if actual != digest or source.stat().st_size != component["size"]:
                raise ValueError("component_hash")
            if source != target:
                temporary = artifacts / (digest + ".part")
                shutil.copyfile(source, temporary)
                with temporary.open("r+b") as stream:
                    os.fsync(stream.fileno())
                os.replace(temporary, target)
        document = json.dumps(envelope)
        history = releases / f'components-{manifest["sequence"]}.json'
        with history.open("x", encoding="utf-8") as stream:
            stream.write(document)
            stream.flush()
            os.fsync(stream.fileno())
        temporary = releases / "latest-components.tmp"
        with temporary.open("w", encoding="utf-8") as stream:
            stream.write(document)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, latest)
    return {"published": True, "version": manifest["version"], "channel": channel}

if __name__ == "__main__":
    target = sys.argv[3] if len(sys.argv) > 3 else None
    print(json.dumps(promote(sys.argv[1], sys.argv[2], target_channel=target)))
