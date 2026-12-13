import contextlib
import importlib.util
import io
import os
import shutil
import sys
import tempfile
import threading
import unittest
import unittest.mock
import zipfile
from http.server import HTTPServer, SimpleHTTPRequestHandler
from pathlib import Path


MODULE_PATH = Path(__file__).resolve().parents[1] / "self updater" / "updater.py"
spec = importlib.util.spec_from_file_location("updater_module", MODULE_PATH)
updater = importlib.util.module_from_spec(spec)
assert spec is not None and spec.loader is not None
spec.loader.exec_module(updater)


class UpdaterTests(unittest.TestCase):
    def test_normalize_argv_start_cmd(self) -> None:
        argv = [
            "update-from-github",
            "--start-cmd",
            "python",
            "index.js",
            "--backup",
        ]
        normalized = updater._normalize_argv_start_cmd(argv)
        self.assertEqual(
            normalized,
            ["update-from-github", "--start-cmd", "python index.js", "--backup"],
        )

    def test_resolve_release_tag(self) -> None:
        self.assertEqual(updater._resolve_release_tag(None, "stable"), "latest")
        self.assertEqual(updater._resolve_release_tag(None, "nightly"), "nightly")
        self.assertEqual(updater._resolve_release_tag("v1.2.3", "beta"), "v1.2.3")

    def test_state_file_for_file_target_uses_parent(self) -> None:
        file_target = Path("/tmp/test-program.bin")
        state_path = updater._state_file_for_target(file_target)
        self.assertEqual(state_path, Path("/tmp/.updater_state.json"))

    def test_verify_sha256_mismatch_raises(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "file.txt"
            p.write_text("hello", encoding="utf-8")
            with self.assertRaises(updater.UpdaterError):
                updater._verify_sha256(p, "deadbeef")

    def test_extract_zip_path_traversal_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            base = Path(td)
            zip_path = base / "bad.zip"
            extract_dir = base / "extract"
            extract_dir.mkdir(parents=True, exist_ok=True)

            with zipfile.ZipFile(zip_path, "w") as zf:
                zf.writestr("../escape.txt", "nope")

            with self.assertRaises(updater.UpdaterError):
                updater._extract_asset_to_dir(zip_path, extract_dir)

    def test_sync_directory_include_exclude_and_protected(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            source = root / "source"
            target = root / "target"
            source.mkdir(parents=True)
            target.mkdir(parents=True)

            (source / "keep.py").write_text("print('x')", encoding="utf-8")
            (source / "ignore.log").write_text("log", encoding="utf-8")
            (source / ".env").write_text("SHOULD_NOT_COPY=1", encoding="utf-8")

            changed = updater._sync_directory(
                source_dir=source,
                target_dir=target,
                backup=False,
                delete_missing=True,
                include_patterns=["*.py", ".env"],
                exclude_patterns=["*.log"],
            )

            self.assertTrue(changed)
            self.assertTrue((target / "keep.py").exists())
            self.assertFalse((target / "ignore.log").exists())
            self.assertFalse((target / ".env").exists())

    def test_read_pid_file_accepts_plain_and_json(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            plain = Path(td) / "bot.pid"
            plain.write_text("1234\n", encoding="utf-8")
            self.assertEqual(updater._read_pid_file(plain), 1234)

            lock = Path(td) / ".discord-bot.lock"
            lock.write_text(
                '{"pid": 4321, "startedAt": "2026-12-03T00:00:00.000Z"}',
                encoding="utf-8",
            )
            self.assertEqual(updater._read_pid_file(lock), 4321)

    def test_parse_pid_lines_filters_noise(self) -> None:
        self.assertEqual(updater._parse_pid_lines(" 123 \n\n456\nabc\n123\n"), [123, 456])

    def test_parse_posix_bot_pids_prefers_the_bot_folder(self) -> None:
        raw = (
            "  101 /usr/bin/node --no-deprecation index.js\n"
            "  102 /usr/bin/node /opt/other/index.js\n"
            "  103 python3 updater.py\n"
            "  104 /usr/bin/node /srv/bots/discordbotlast/index.js\n"
        )

        self.assertEqual(
            updater._parse_posix_bot_pids(raw, Path("/srv/bots/discordbotlast")),
            [104],
        )
        self.assertEqual(updater._parse_posix_bot_pids(raw, None), [101, 102, 104])

    def test_pid_discovery_can_be_disabled(self) -> None:
        with unittest.mock.patch.dict(os.environ, {"UPDATER_DISCOVER_BOT": "0"}):
            self.assertFalse(updater._pid_discovery_enabled())
        with unittest.mock.patch.dict(os.environ, {"UPDATER_DISCOVER_BOT": "1"}):
            self.assertTrue(updater._pid_discovery_enabled())

    def test_start_env_sets_unattended_flags(self) -> None:
        with unittest.mock.patch.dict(os.environ, {}, clear=True):
            normal = updater._start_env(False)
            forced = updater._start_env(True)

        self.assertEqual(normal["BOT_NO_PAUSE"], "1")
        self.assertNotIn("BOT_FORCE_RESTART", normal)
        self.assertEqual(forced["BOT_NO_PAUSE"], "1")
        self.assertEqual(forced["BOT_FORCE_RESTART"], "1")

    def test_start_command_passes_the_unattended_environment(self) -> None:
        with unittest.mock.patch.object(updater.subprocess, "Popen") as popen:
            updater._start_command("start.bat --bg", force_restart=True)

        env = popen.call_args.kwargs["env"]
        self.assertEqual(env["BOT_NO_PAUSE"], "1")
        self.assertEqual(env["BOT_FORCE_RESTART"], "1")

    def test_stop_process_discovers_bot_when_lock_is_missing(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            bot_dir = Path(td)
            terminated: list[int] = []

            def fake_terminate(pids, grace_seconds=5):
                terminated.extend(pids)
                return list(pids)

            with unittest.mock.patch.object(
                updater, "_find_bot_pids", return_value=[4242]
            ), unittest.mock.patch.object(
                updater, "_terminate_pids", side_effect=fake_terminate
            ), unittest.mock.patch.object(
                updater, "_remove_stale_bot_pid_files"
            ) as cleanup:
                updater._stop_process(
                    None,
                    pid_file=bot_dir / ".discord-bot.lock",
                    discover=True,
                    bot_dir=bot_dir,
                )

            self.assertEqual(terminated, [4242])
            cleanup.assert_called_once()

    def test_stop_process_falls_back_to_the_pid_file(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            bot_dir = Path(td)
            lock = bot_dir / ".discord-bot.lock"
            lock.write_text('{"pid": 555}', encoding="utf-8")
            terminated: list[int] = []

            def fake_terminate(pids, grace_seconds=5):
                terminated.extend(pids)
                return list(pids)

            with unittest.mock.patch.object(
                updater, "_find_bot_pids", return_value=[]
            ), unittest.mock.patch.object(
                updater, "_is_pid_alive", side_effect=lambda pid: pid == 555
            ), unittest.mock.patch.object(
                updater, "_terminate_pids", side_effect=fake_terminate
            ), unittest.mock.patch.object(
                updater, "_remove_stale_bot_pid_files"
            ):
                updater._stop_process(
                    None,
                    pid_file=lock,
                    discover=True,
                    bot_dir=bot_dir,
                )

            self.assertEqual(terminated, [555])

    def test_stop_then_start_discovers_when_process_management_is_configured(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            bot_dir = Path(td)
            pid_file = bot_dir / ".discord-bot.lock"

            with unittest.mock.patch.object(
                updater, "_stop_process"
            ) as stop, unittest.mock.patch.object(updater, "_start_command"):
                updater._stop_then_start_if_changed(
                    changed=True,
                    start_cmd="start.bat --bg",
                    pid_file=pid_file,
                )

            kwargs = stop.call_args.kwargs
            self.assertTrue(kwargs["discover"])
            self.assertEqual(kwargs["bot_dir"], bot_dir)

    def test_stop_then_start_does_not_discover_for_in_bot_updates(self) -> None:
        with unittest.mock.patch.object(updater, "_stop_process") as stop:
            updater._stop_then_start_if_changed(changed=True)

        self.assertFalse(stop.call_args.kwargs["discover"])

    def test_remove_stale_pid_files_only_removes_matching_pids(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            bot_dir = Path(td)
            (bot_dir / "bot.pid").write_text("111", encoding="utf-8")
            (bot_dir / ".discord-bot.lock").write_text('{"pid": 222}', encoding="utf-8")

            updater._remove_stale_bot_pid_files(bot_dir, [111])

            self.assertFalse((bot_dir / "bot.pid").exists())
            self.assertTrue((bot_dir / ".discord-bot.lock").exists())

    def test_windows_lock_releases_at_the_locked_offset(self) -> None:
        class FakeMsvcrt:
            LK_NBLCK = 1
            LK_UNLCK = 2

            def __init__(self) -> None:
                self.calls: list[tuple[int, int]] = []

            def locking(self, fd: int, mode: int, nbytes: int) -> None:
                position = os.lseek(fd, 0, os.SEEK_CUR)
                self.calls.append((mode, position))
                if mode == self.LK_UNLCK and position != 0:
                    raise PermissionError(13, "Permission denied")

        fake = FakeMsvcrt()
        with tempfile.TemporaryDirectory() as td:
            lock = Path(td) / "updater.lock"
            with unittest.mock.patch.object(updater.os, "name", "nt"), unittest.mock.patch.dict(
                sys.modules, {"msvcrt": fake}
            ):
                with updater._acquire_single_instance_lock(lock):
                    pass

        self.assertEqual([mode for mode, _ in fake.calls], [fake.LK_NBLCK, fake.LK_UNLCK])
        self.assertEqual([position for _, position in fake.calls], [0, 0])

    def test_windows_lock_contention_does_not_try_to_unlock(self) -> None:
        class BusyMsvcrt:
            LK_NBLCK = 1
            LK_UNLCK = 2

            def __init__(self) -> None:
                self.calls: list[int] = []

            def locking(self, fd: int, mode: int, nbytes: int) -> None:
                self.calls.append(mode)
                raise OSError(13, "already locked")

        fake = BusyMsvcrt()
        with tempfile.TemporaryDirectory() as td:
            lock = Path(td) / "updater.lock"
            with unittest.mock.patch.object(updater.os, "name", "nt"), unittest.mock.patch.dict(
                sys.modules, {"msvcrt": fake}
            ):
                with self.assertRaises(updater.UpdaterError):
                    with updater._acquire_single_instance_lock(lock):
                        pass

        self.assertEqual(fake.calls, [fake.LK_NBLCK])

    def test_redo_default_excludes_protect_runtime_data(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            source = root / "source"
            target = root / "target"
            (source / "data").mkdir(parents=True)
            target.mkdir(parents=True)
            (source / "index.js").write_text("console.log('new')", encoding="utf-8")
            (source / "data" / "economy.json").write_text('{"users":{}}', encoding="utf-8")
            (target / "data").mkdir()
            (target / "data" / "economy.json").write_text(
                '{"users":{"live":1}}', encoding="utf-8"
            )

            changed = updater._sync_directory(
                source_dir=source,
                target_dir=target,
                exclude_patterns=list(updater.REDO_DEFAULT_EXCLUDES),
            )

            self.assertTrue(changed)
            self.assertTrue((target / "index.js").exists())
            self.assertEqual(
                (target / "data" / "economy.json").read_text(encoding="utf-8"),
                '{"users":{"live":1}}',
            )

    def test_redo_dry_run_skips_extraction(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            with unittest.mock.patch.object(updater, "DRY_RUN", True):
                with unittest.mock.patch.object(
                    updater, "download_repo_source_archive"
                ) as download:
                    changed = updater.redo_fixed_repo(Path(td))
            self.assertTrue(changed)
            download.assert_called_once()

    # ── download resilience ──────────────────────────────────────────────────
    def test_summarize_error_body_strips_html_and_caps_length(self) -> None:
        page = (
            b"<!DOCTYPE html><html><head><style>body{}</style></head><body>"
            b"<h1>Unicorn!</h1><p>GitHub is temporarily unavailable.</p>"
            + b"<p>filler</p>" * 500
            + b"</body></html>"
        )

        summary = updater._summarize_error_body(page)

        self.assertNotIn("<", summary)
        self.assertIn("Unicorn!", summary)
        self.assertLessEqual(len(summary), updater.ERROR_BODY_PREVIEW_CHARS + 1)

    def test_is_html_payload(self) -> None:
        self.assertTrue(updater._is_html_payload(b"<!DOCTYPE html><html></html>"))
        self.assertTrue(updater._is_html_payload(b"  <html><body>oops</body></html>"))
        self.assertFalse(updater._is_html_payload(updater.ZIP_MAGIC + b"rest"))

    def test_source_archive_urls_include_codeload_fallback(self) -> None:
        urls = updater._source_archive_urls("owner", "repo", "main")

        self.assertGreaterEqual(len(urls), 2)
        self.assertIn("/zipball/main", urls[0])
        self.assertTrue(any("codeload.github.com" in url for url in urls))
        self.assertTrue(any(url.endswith(".zip") for url in urls))

    def test_download_retries_transient_500_and_returns_zip(self) -> None:
        zip_bytes = self._make_zip_bytes()

        with self._serve([(504, b"<html>upstream timeout</html>"), (200, zip_bytes)]) as base_url:
            output = Path(tempfile.mkdtemp()) / "archive.zip"

            with self._no_retry_sleep():
                result = updater._download_to_file(
                    f"{base_url}/archive.zip", output, expect_zip=True
                )

            self.assertEqual(result, output)
            self.assertEqual(output.read_bytes(), zip_bytes)

    def test_download_rejects_html_error_page_after_retries(self) -> None:
        page = b"<!DOCTYPE html><html><body><h1>Unicorn!</h1></body></html>"

        with self._serve([(200, page), (200, page), (200, page)]) as base_url:
            output = Path(tempfile.mkdtemp()) / "archive.zip"

            with self._no_retry_sleep():
                with self.assertRaises(updater.UpdaterError) as ctx:
                    updater._download_to_file(f"{base_url}/archive.zip", output, expect_zip=True)

            message = str(ctx.exception)
            self.assertIn("HTML error page", message)
            self.assertLess(len(message), 300)
            self.assertFalse(output.exists(), "no partial archive left behind")

    def test_download_falls_back_to_next_mirror(self) -> None:
        calls: list[str] = []
        zip_bytes = self._make_zip_bytes()

        def fake_download(url: str, output: Path, token=None, *, expect_zip: bool = False) -> Path:
            calls.append(url)
            if len(calls) == 1:
                raise updater.UpdaterError("Download failed (HTTP 504): Unicorn!")
            output.write_bytes(zip_bytes)
            return output

        output = Path(tempfile.mkdtemp()) / "archive.zip"

        with unittest.mock.patch.object(updater, "_download_to_file", side_effect=fake_download):
            result = updater.download_repo_source_archive(updater.FIXED_REPO, output, ref="main")

        self.assertEqual(result, output)
        self.assertEqual(len(calls), 2, "second mirror used after the first failed")
        self.assertIn("api.github.com", calls[0])
        self.assertIn("codeload.github.com", calls[1])

    def test_download_reports_all_mirrors_failing(self) -> None:
        def always_fail(url: str, output: Path, token=None, *, expect_zip: bool = False) -> Path:
            raise updater.UpdaterError("Download failed (HTTP 503): down")

        output = Path(tempfile.mkdtemp()) / "archive.zip"

        with unittest.mock.patch.object(updater, "_download_to_file", side_effect=always_fail):
            with self.assertRaises(updater.UpdaterError) as ctx:
                updater.download_repo_source_archive(updater.FIXED_REPO, output, ref="main")

        self.assertIn("every mirror", str(ctx.exception))

    # ── helpers ──────────────────────────────────────────────────────────────
    @staticmethod
    def _make_zip_bytes() -> bytes:
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w") as zf:
            zf.writestr("file.txt", "ok")
        return buffer.getvalue()

    @staticmethod
    def _no_retry_sleep():
        return unittest.mock.patch.multiple(
            updater,
            NETWORK_RETRY_BASE_DELAY_SECONDS=0,
            time=unittest.mock.MagicMock(sleep=lambda *_: None),
        )

    @staticmethod
    @contextlib.contextmanager
    def _serve(responses):
        pending = list(responses)

        class Handler(SimpleHTTPRequestHandler):
            def do_GET(self):
                status, body = pending.pop(0) if pending else (500, b"no response")
                self.send_response(status)
                self.send_header("Content-Type", "application/zip")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        server = HTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()

        try:
            yield f"http://127.0.0.1:{server.server_address[1]}"
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=5)


    def test_snapshot_skips_live_and_generated_files(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            target = Path(td) / "bot"
            target.mkdir()
            (target / "index.js").write_text("old", encoding="utf-8")
            for rel in ("data", "logs", "node_modules/pkg", "backups", "coverage", ".git"):
                directory = target / rel
                directory.mkdir(parents=True)
                (directory / "x.txt").write_text("x", encoding="utf-8")
            (target / "bot.log").write_text("log", encoding="utf-8")
            (target / "bot.pid").write_text("1", encoding="utf-8")

            snapshot = updater._snapshot_target(target)
            self.assertIsNotNone(snapshot)
            assert snapshot is not None
            try:
                self.assertTrue((snapshot / "index.js").exists())
                self.assertFalse((snapshot / "data").exists())
                self.assertFalse((snapshot / "logs").exists())
                self.assertFalse((snapshot / "node_modules").exists())
                self.assertFalse((snapshot / "backups").exists())
                self.assertFalse((snapshot / "coverage").exists())
                self.assertFalse((snapshot / ".git").exists())
                self.assertFalse((snapshot / "bot.log").exists())
                self.assertFalse((snapshot / "bot.pid").exists())
            finally:
                shutil.rmtree(snapshot.parent, ignore_errors=True)

    def test_restore_snapshot_merges_and_keeps_live_data(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            target = Path(td) / "bot"
            target.mkdir()
            (target / "index.js").write_text("old", encoding="utf-8")
            data_dir = target / "data"
            data_dir.mkdir()
            (data_dir / "live.json").write_text("live", encoding="utf-8")

            snapshot = updater._snapshot_target(target)
            self.assertIsNotNone(snapshot)
            assert snapshot is not None
            try:
                (target / "index.js").write_text("new", encoding="utf-8")
                (data_dir / "live.json").write_text("changed", encoding="utf-8")

                updater._restore_snapshot(target, snapshot)

                self.assertEqual((target / "index.js").read_text(encoding="utf-8"), "old")
                self.assertEqual(
                    (data_dir / "live.json").read_text(encoding="utf-8"),
                    "changed",
                )
            finally:
                shutil.rmtree(snapshot.parent, ignore_errors=True)

    def test_snapshot_failure_does_not_abort_the_update(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            target = Path(td) / "bot"
            target.mkdir()
            (target / "index.js").write_text("x", encoding="utf-8")

            with unittest.mock.patch.object(
                updater.shutil, "copytree", side_effect=PermissionError("locked")
            ):
                self.assertIsNone(updater._snapshot_target(target))

    def test_run_update_with_snapshot_cleans_up_after_success(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            target = Path(td) / "bot"
            target.mkdir()
            snapshot_dir = Path(tempfile.mkdtemp(prefix="updater-snapshot-test-"))
            snapshot = snapshot_dir / "bot"
            snapshot.mkdir()

            try:
                with unittest.mock.patch.object(
                    updater, "_snapshot_target", return_value=snapshot
                ):
                    changed = updater._run_update_with_snapshot(target, lambda: False)
                self.assertFalse(changed)
                self.assertFalse(snapshot_dir.exists())
            finally:
                shutil.rmtree(snapshot_dir, ignore_errors=True)


    def test_run_update_with_snapshot_rolls_back_on_failure(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            target = Path(td) / "bot"
            target.mkdir()
            (target / "index.js").write_text("old", encoding="utf-8")
            snapshot_dir = Path(tempfile.mkdtemp(prefix="updater-snapshot-test-"))
            snapshot = snapshot_dir / "bot"
            snapshot.mkdir()
            (snapshot / "index.js").write_text("old", encoding="utf-8")

            def failing_update() -> bool:
                (target / "index.js").write_text("broken", encoding="utf-8")
                raise RuntimeError("download failed")

            try:
                with unittest.mock.patch.object(
                    updater, "_snapshot_target", return_value=snapshot
                ):
                    with self.assertRaises(RuntimeError):
                        updater._run_update_with_snapshot(target, failing_update)
                self.assertEqual((target / "index.js").read_text(encoding="utf-8"), "old")
                self.assertFalse(snapshot_dir.exists())
            finally:
                shutil.rmtree(snapshot_dir, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
