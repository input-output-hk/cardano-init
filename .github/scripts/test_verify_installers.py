"""Tests for the installer-recipe check: the retry rule and what it reports.

Run with `python3 -m unittest discover -s .github/scripts -p "test_*.py"`.
"""

from __future__ import annotations

import importlib.util
import pathlib
import sys
import unittest
from unittest import mock

SCRIPT = pathlib.Path(__file__).with_name("verify_installers.py")


def load():
    """Import verify_installers.py by path; it is a script, not a package module."""
    spec = importlib.util.spec_from_file_location("verify_installers", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    # Dataclasses resolve their own annotations through sys.modules, so the
    # module has to be registered before it executes.
    sys.modules["verify_installers"] = module
    spec.loader.exec_module(module)
    return module


vi = load()


def a_method(command: str = "install thing") -> "vi.Method":
    return vi.Method(
        dep_id="dep",
        installer="apt",
        command=command,
        binaries=("thing",),
        target="",
        pin="",
        version_args=(),
        npm_package="",
    )


class IsTransientTest(unittest.TestCase):
    def test_network_failures_are_transient(self):
        for output in (
            "curl: (28) Connection timed out after 30001 milliseconds",
            "E: Temporary failure resolving 'archive.ubuntu.com'",
            "error: 503 Service Unavailable",
            "npm ERR! network request failed, reason: read ECONNRESET",
            "Could not resolve host: github.com",
            "429 Too Many Requests",
            "gpg: keyserver receive failed: Connection reset by peer",
            (
                "API rate limit exceeded for 128.203.197.218. (But here's the "
                "good news: Authenticated requests get a higher rate limit.)"
            ),
        ):
            with self.subTest(output=output):
                self.assertTrue(vi.is_transient(1, output))

    def test_recipe_failures_are_not_transient(self):
        for output in (
            "E: Unable to locate package cardano-node",
            'Error: No available formula with the name "foo".',
            "winget: No package found matching input criteria.",
            "error: could not find `cardano-cli` in registry",
            "bash: line 1: sh: command not found",
        ):
            with self.subTest(output=output):
                self.assertFalse(vi.is_transient(1, output))

    def test_a_successful_command_is_never_transient(self):
        self.assertFalse(vi.is_transient(0, "503 Service Unavailable"))


class InstallTest(unittest.TestCase):
    def setUp(self):
        self.ran: dict[str, tuple[int, str, int]] = {}
        for patcher in (
            mock.patch.object(vi, "ATTEMPTS", 3),
            mock.patch.object(vi, "BACKOFF_SECONDS", 0),
            mock.patch.object(vi.time, "sleep"),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_retries_a_transient_failure_and_reports_both_attempts(self):
        with mock.patch.object(
            vi, "run", side_effect=[(28, "curl: (28) Connection timed out"), (0, "installed")]
        ) as run:
            code, output, attempts = vi.install(a_method(), "install thing", self.ran)
        self.assertEqual((code, attempts), (0, 2))
        self.assertEqual(output, "installed")
        self.assertEqual(run.call_count, 2)

    def test_does_not_retry_a_missing_package(self):
        with mock.patch.object(
            vi, "run", return_value=(100, "E: Unable to locate package thing")
        ) as run:
            code, _, attempts = vi.install(a_method(), "install thing", self.ran)
        self.assertEqual((code, attempts), (100, 1))
        self.assertEqual(run.call_count, 1)

    def test_gives_up_after_the_configured_attempts(self):
        with mock.patch.object(vi, "run", return_value=(1, "503 Service Unavailable")) as run:
            code, _, attempts = vi.install(a_method(), "install thing", self.ran)
        self.assertEqual((code, attempts), (1, vi.ATTEMPTS))
        self.assertEqual(run.call_count, vi.ATTEMPTS)

    def test_runs_a_shared_command_once(self):
        with mock.patch.object(vi, "run", return_value=(0, "ok")) as run:
            vi.install(a_method(), "install thing", self.ran)
            vi.install(a_method(), "install thing", self.ran)
        self.assertEqual(run.call_count, 1)


class VerifyOneTest(unittest.TestCase):
    def setUp(self):
        for patcher in (
            mock.patch.object(vi, "ATTEMPTS", 3),
            mock.patch.object(vi, "BACKOFF_SECONDS", 0),
            mock.patch.object(vi.time, "sleep"),
            mock.patch.object(vi, "lookup_path", return_value=""),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_a_recipe_that_only_saw_network_failures_says_how_many_attempts(self):
        with (
            mock.patch.object(vi, "run", return_value=(28, "curl: (28) Connection timed out")),
            mock.patch.object(vi, "missing_binaries", return_value="thing"),
        ):
            result = vi.verify_one(a_method(), {}, set())
        self.assertEqual(result.status, "failed")
        self.assertEqual(result.attempts, 3)
        self.assertIn("after 3 attempts", result.detail)

    def test_a_recipe_that_succeeded_on_retry_is_installed(self):
        with (
            mock.patch.object(
                vi,
                "run",
                side_effect=[(28, "curl: (28) Connection timed out"), (0, "installed")],
            ),
            mock.patch.object(vi, "missing_binaries", return_value=""),
        ):
            result = vi.verify_one(a_method(), {}, set())
        self.assertEqual(result.status, "installed")
        self.assertEqual(result.attempts, 2)


if __name__ == "__main__":
    unittest.main()
