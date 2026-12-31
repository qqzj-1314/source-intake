"""Run relay, Windows DPAPI, real Tk controls and Orca loopback tests.

Use python -X utf8 -B check_windows.py from integrations/remote-source.
All fixtures are local. Pass unittest module or method names to run a subset.
"""
import gc
import subprocess
import sys
import unittest
from pathlib import Path

SUITES = ("test_v2", "test_v21", "test_v22", "test_simple_link", "test_simple_window", "test_simple_service")


def cases(suite):
    for obj in suite:
        if isinstance(obj, unittest.TestSuite):
            yield from cases(obj)
        else:
            yield obj


def uses_tk(test):
    method = getattr(test, test._testMethodName)
    return (test.__class__.__module__ in ("test_simple_window", "test_simple_service") or
            "Tk" in getattr(getattr(method, "__code__", None), "co_names", ()))


def run(names):
    suite = unittest.defaultTestLoader.loadTestsFromNames(names)
    if sys.argv[1:2] == ["--isolated"]:
        # One Tcl owner thread per process, including during finalization.
        gc.disable()
        result = unittest.TextTestRunner(verbosity=2).run(suite)
        gc.collect()
        return result.wasSuccessful()

    ordinary = unittest.TestSuite()
    windows = []
    for test in cases(suite):
        if uses_tk(test):
            windows.append(test.id())
        else:
            ordinary.addTest(test)
    result = unittest.TextTestRunner(verbosity=2).run(ordinary)
    failures = []
    skipped = len(result.skipped)
    for name in windows:
        proc = subprocess.run([sys.executable, "-B", "-X", "utf8", str(Path(__file__).resolve()),
                               "--isolated", name], capture_output=True, encoding="utf-8", timeout=120)
        sys.stdout.write(proc.stdout)
        sys.stderr.write(proc.stderr)
        if (proc.returncode or "Ran 1 test" not in proc.stderr or
                "Exception ignored in:" in proc.stderr or "Traceback" in proc.stderr):
            failures.append(name)
        if "skipped=" in proc.stderr:
            skipped += 1
    success = result.wasSuccessful() and not failures
    print(f"Ran {result.testsRun + len(windows)} tests including {len(windows)} isolated window tests. "
          f"Skipped {skipped}. {'OK' if success else 'FAILED'}")
    if failures:
        print("Failed window tests", *failures, sep="\n")
    return success


if __name__ == "__main__":
    args = sys.argv[2:] if sys.argv[1:2] == ["--isolated"] else sys.argv[1:]
    raise SystemExit(0 if run(args or list(SUITES)) else 1)
