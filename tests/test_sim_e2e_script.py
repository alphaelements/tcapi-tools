#!/usr/bin/env python3
"""Tests for how scripts/sim-e2e.sh finds the firmware simulator source (`--where`).

Run: python3 -m unittest tests/test_sim_e2e_script.py

Each test builds a throw-away layout of the umbrella workspace (a parent repository with
`.gitmodules`, this repository as its `tcapi-tools` module, a linked worktree of it) and
runs a copy of the script in it, so nothing outside the temp directory is read.
"""

import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SCRIPT_DIR = REPO_ROOT / "scripts"
GIT = ["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false"]


def clean_env() -> dict:
    """The environment without TCAPI_* and GIT_* (a git hook exports GIT_DIR, GIT_INDEX_FILE, ...
    which would redirect every git call, in the tests and in the script, to the hooked repo)."""
    return {k: v for k, v in os.environ.items() if not k.startswith(("TCAPI_", "GIT_"))}


def git(cwd: Path, *args: str) -> None:
    subprocess.run([*GIT, *args], cwd=cwd, check=True, capture_output=True, env=clean_env())


def install_script(repo: Path) -> Path:
    """A copy of scripts/sim-e2e.sh at <repo>/scripts, where the script expects to live."""
    (repo / "scripts").mkdir(parents=True, exist_ok=True)
    target = repo / "scripts" / "sim-e2e.sh"
    shutil.copy(SCRIPT_DIR / "sim-e2e.sh", target)
    return target


def make_dio(parent: Path) -> Path:
    sim = parent / "tcapi-dio" / "sim"
    sim.mkdir(parents=True)
    (sim / "Cargo.toml").write_text("[package]\nname = \"tcapi-dio-sim\"\n")
    return sim


def run_where(script: Path, **env: str) -> subprocess.CompletedProcess:
    clean = clean_env()
    clean.update(env)
    return subprocess.run(
        ["bash", str(script), "--where"], capture_output=True, text=True, env=clean, check=False
    )


class FindDioSimTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.tmp = Path(self._tmp.name).resolve()

    def umbrella(self) -> tuple[Path, Path]:
        """A parent repository whose module `tcapi-tools` is a checkout with a linked worktree.

        Returns (module checkout, linked worktree). The parent's `.git/modules/tcapi-tools` holds
        the module's git directory, as with a real submodule.
        """
        parent = self.tmp / "tcapi"
        parent.mkdir()
        git(parent, "init", "-q", "-b", "main")
        (parent / ".gitmodules").write_text('[submodule "tcapi-dio"]\n\tpath = tcapi-dio\n')
        module = parent / "tcapi-tools"
        module.mkdir()
        git_dir = parent / ".git" / "modules" / "tcapi-tools"
        git_dir.parent.mkdir(parents=True)
        git(module, "init", "-q", "-b", "main", f"--separate-git-dir={git_dir}")
        (module / "README").write_text("x")
        git(module, "add", "README")
        git(module, "commit", "-q", "-m", "init")
        worktree = self.tmp / "tools-wt"
        git(module, "worktree", "add", "-q", "-b", "feature", str(worktree))
        return module, worktree

    def test_a_submodule_checkout_finds_the_sibling_module(self) -> None:
        module, _ = self.umbrella()
        sim = make_dio(module.parent)
        out = run_where(install_script(module))
        self.assertEqual(out.returncode, 0, out.stderr)
        self.assertEqual(Path(out.stdout.strip()), sim)

    def test_a_worktree_finds_the_development_module_of_the_parent_repository(self) -> None:
        module, worktree = self.umbrella()
        sim = make_dio(module.parent)
        # A reference clone next to the worktree must not be taken for the development module.
        reference = self.tmp / "tcapi-dio" / "sim"
        reference.mkdir(parents=True)
        (reference / "Cargo.toml").write_text("[package]\n")
        out = run_where(install_script(worktree))
        self.assertEqual(out.returncode, 0, out.stderr)
        self.assertEqual(Path(out.stdout.strip()), sim)

    def test_no_module_fails_and_says_how_to_build_for_the_linux_target(self) -> None:
        module, worktree = self.umbrella()
        out = run_where(install_script(worktree))
        self.assertNotEqual(out.returncode, 0)
        self.assertIn("x86_64-unknown-linux-gnu", out.stderr)
        self.assertIn("TCAPI_DIO_SIM", out.stderr)
        self.assertEqual(out.stdout, "")

    def test_the_binary_override_wins_without_looking_for_a_checkout(self) -> None:
        _, worktree = self.umbrella()
        binary = self.tmp / "tcapi-dio-sim"
        binary.write_text("")
        out = run_where(install_script(worktree), TCAPI_DIO_SIM=str(binary))
        self.assertEqual(out.returncode, 0, out.stderr)
        self.assertEqual(Path(out.stdout.strip()), binary)

    def test_a_missing_binary_override_is_an_error(self) -> None:
        _, worktree = self.umbrella()
        out = run_where(install_script(worktree), TCAPI_DIO_SIM=str(self.tmp / "nope"))
        self.assertNotEqual(out.returncode, 0)
        self.assertIn("TCAPI_DIO_SIM", out.stderr)

    def test_the_directory_override_wins_over_the_search(self) -> None:
        module, worktree = self.umbrella()
        make_dio(module.parent)
        other = self.tmp / "other"
        (other / "sim").mkdir(parents=True)
        (other / "sim" / "Cargo.toml").write_text("[package]\n")
        out = run_where(install_script(worktree), TCAPI_DIO_DIR=str(other))
        self.assertEqual(out.returncode, 0, out.stderr)
        self.assertEqual(Path(out.stdout.strip()), other / "sim")

    def test_a_standalone_clone_finds_the_checkout_next_to_it(self) -> None:
        repo = self.tmp / "work" / "tcapi-tools"
        repo.mkdir(parents=True)
        git(repo, "init", "-q", "-b", "main")
        sim = make_dio(repo.parent)
        out = run_where(install_script(repo))
        self.assertEqual(out.returncode, 0, out.stderr)
        self.assertEqual(Path(out.stdout.strip()), sim)

    def test_a_run_without_a_simulator_fails_and_does_not_report_success(self) -> None:
        _, worktree = self.umbrella()
        clean = clean_env()
        out = subprocess.run(
            ["bash", str(install_script(worktree)), "rust"],
            capture_output=True, text=True, env=clean, check=False,
        )
        self.assertNotEqual(out.returncode, 0)
        self.assertIn("x86_64-unknown-linux-gnu", out.stderr)

    def test_skip_is_loud_and_not_a_failure(self) -> None:
        _, worktree = self.umbrella()
        out = run_where(install_script(worktree), TCAPI_SKIP_SIM="1")
        self.assertEqual(out.returncode, 0)
        self.assertIn("SKIPPED", out.stderr)


if __name__ == "__main__":
    unittest.main()
