"""Parallel isolated Python unittest runner with fast HTTPServer shutdown polling."""
from __future__ import annotations

import argparse
import concurrent.futures
import io
import json
import os
import pathlib
import socketserver
import subprocess
import sys
import time
import unittest

WORKER_MARKER = "__XIAOXI_PY_WORKER__:"


def run_worker(target: str, poll_interval: float, start_dir: str = ".") -> int:
    if poll_interval > 0:
        original_serve_forever = socketserver.BaseServer.serve_forever

        def fast_serve_forever(self, poll_interval=poll_interval):  # type: ignore[override]
            return original_serve_forever(self, poll_interval=poll_interval)

        socketserver.BaseServer.serve_forever = fast_serve_forever  # type: ignore[method-assign]

    cwd_path = pathlib.Path(os.getcwd()).resolve()
    start_path = (cwd_path / start_dir).resolve()
    for path_entry in (str(start_path), str(cwd_path)):
        if path_entry not in sys.path:
            sys.path.insert(0, path_entry)

    started = time.perf_counter()
    stream = io.StringIO()
    suite = unittest.defaultTestLoader.loadTestsFromName(target)
    result = unittest.TextTestRunner(stream=stream, verbosity=1).run(suite)
    elapsed_ms = round((time.perf_counter() - started) * 1000)

    payload = {
        "target": target,
        "testsRun": result.testsRun,
        "ok": result.wasSuccessful() and result.testsRun > 0,
        "elapsedMs": elapsed_ms,
        "output": stream.getvalue(),
    }
    sys.stdout.write(WORKER_MARKER + json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()
    return 0 if payload["ok"] else 1


def path_to_module(file_path: pathlib.Path, cwd: pathlib.Path) -> str:
    rel = file_path.relative_to(cwd).with_suffix("")
    return ".".join(rel.parts)


def resolve_targets(cwd: pathlib.Path, start_dir: str, pattern: str | None, targets: list[str]) -> list[str]:
    start_root = (cwd / start_dir).resolve()
    resolved: list[str] = []
    for item in targets:
        candidate = cwd / item
        if candidate.is_file() and candidate.suffix == ".py":
            resolved.append(path_to_module(candidate, cwd))
        elif item.endswith(".py"):
            resolved.append(item[:-3].replace("/", ".").replace("\\", "."))
        else:
            resolved.append(item)

    if pattern:
        if not start_root.is_dir():
            raise FileNotFoundError(f"Test start directory does not exist: {start_root}")
        found = sorted(start_root.rglob(pattern))
        for file_path in found:
            if file_path.is_file() and "__pycache__" not in file_path.parts:
                mod = path_to_module(file_path.resolve(), start_root)
                if mod not in resolved:
                    resolved.append(mod)

    return resolved


def invoke_worker_subprocess(target: str, cwd: pathlib.Path, start_dir: str, poll_interval: float) -> dict:
    script_path = str(pathlib.Path(__file__).resolve())
    cmd = [
        sys.executable,
        script_path,
        "--worker-target",
        target,
        "--start-dir",
        start_dir,
        "--poll-interval",
        str(poll_interval),
    ]
    env = os.environ.copy()
    env.setdefault("PYTHONUTF8", "1")
    existing_no_proxy = env.get("NO_PROXY") or env.get("no_proxy") or ""
    loopback = "127.0.0.1,localhost"
    if "127.0.0.1" not in existing_no_proxy:
        env["NO_PROXY"] = f"{existing_no_proxy},{loopback}".strip(",")
        env["no_proxy"] = env["NO_PROXY"]
    started = time.perf_counter()
    proc = subprocess.run(
        cmd,
        cwd=str(cwd),
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    elapsed_ms = round((time.perf_counter() - started) * 1000)

    payload = None
    extra_stdout: list[str] = []
    for line in (proc.stdout or "").splitlines():
        if line.startswith(WORKER_MARKER):
            payload = json.loads(line[len(WORKER_MARKER):])
        else:
            extra_stdout.append(line)

    if payload is None:
        return {
            "target": target,
            "testsRun": 0,
            "ok": False,
            "elapsedMs": elapsed_ms,
            "output": "\n".join(filter(None, [*extra_stdout, proc.stderr or ""])),
            "exitCode": proc.returncode,
        }

    if extra_stdout or proc.stderr:
        combined = "\n".join(filter(None, [payload.get("output", ""), *extra_stdout, proc.stderr or ""]))
        payload["output"] = combined
    payload["exitCode"] = proc.returncode
    return payload


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Run Python unittest targets in parallel isolated workers.")
    parser.add_argument("targets", nargs="*", help="Module names, dotted test names, or .py files.")
    parser.add_argument("--cwd", default=".", help="Working directory for test discovery and execution.")
    parser.add_argument("--start-dir", default=".", help="Subdirectory under --cwd when using --pattern.")
    parser.add_argument("--pattern", default=None, help="Glob pattern of test files to discover (e.g. test_*.py).")
    parser.add_argument("--workers", type=int, default=min(os.cpu_count() or 4, 6), help="Max worker processes.")
    parser.add_argument("--poll-interval", type=float, default=0.005, help="HTTPServer serve_forever poll interval in seconds.")
    parser.add_argument("--json", action="store_true", help="Emit JSON summary.")
    parser.add_argument("--worker-target", default=None, help=argparse.SUPPRESS)
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    if args.worker_target is not None:
        return run_worker(args.worker_target, args.poll_interval, args.start_dir)

    cwd = pathlib.Path(args.cwd).resolve()
    targets = resolve_targets(cwd, args.start_dir, args.pattern, args.targets)
    if not targets:
        print(f"No Python test targets matched in {cwd}", file=sys.stderr)
        return 1

    workers = max(1, min(args.workers, len(targets), 16))
    overall_start = time.perf_counter()
    results: list[dict] = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
        future_map = {
            pool.submit(invoke_worker_subprocess, target, cwd, args.start_dir, args.poll_interval): target
            for target in targets
        }
        for future in concurrent.futures.as_completed(future_map):
            results.append(future.result())

    by_target = {item["target"]: item for item in results}
    ordered = [by_target[target] for target in targets]
    total_tests = sum(int(item.get("testsRun", 0)) for item in ordered)
    failed = [item for item in ordered if not item.get("ok") or item.get("exitCode") != 0]
    total_ms = round((time.perf_counter() - overall_start) * 1000)

    if args.json:
        print(json.dumps({
            "cwd": str(cwd),
            "workers": workers,
            "totalTests": total_tests,
            "totalMs": total_ms,
            "failedCount": len(failed),
            "results": [{k: v for k, v in item.items() if k != "output"} for item in ordered],
        }, indent=2, ensure_ascii=False))
    else:
        print(f"Running {len(targets)} Python test target(s) across {workers} workers in {cwd}...")
        for item in ordered:
            status = "PASS" if (item.get("ok") and item.get("exitCode") == 0) else "FAIL"
            print(f"  [{status}] {item['target']}: {item['testsRun']} tests ({item['elapsedMs']} ms)")
            if status == "FAIL":
                print(item.get("output", ""), file=sys.stderr)
        print(f"Python tests total: {total_tests} tests in {total_ms} ms ({len(failed)} failed)")

    if failed or total_tests <= 0:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
