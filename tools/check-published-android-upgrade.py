"""Check a published APK and a signed preview candidate on a fresh hosted Android emulator."""

import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import xml.etree.ElementTree as ET

PACKAGE = "com.genymobile.scrcpy"
ACTIVITY = f"{PACKAGE}/.reverse.ReverseDisplayActivity"
DUMP = "/data/local/tmp/dskcpy-upgrade-test.xml"
SETTINGS_ID = f"{PACKAGE}:id/connection_settings"
PREFERENCES = ("Play desktop audio on phone", "Allow touch input to desktop")


def adb(*args, timeout=20, expected_failure=None):
    binary = Path(os.environ["ANDROID_HOME"]) / "platform-tools" / "adb"
    result = subprocess.run(
        [str(binary), "-s", "emulator-5554", *map(str, args)],
        capture_output=True, text=True, timeout=timeout,
    )
    if expected_failure:
        if result.returncode == 0 or expected_failure not in result.stdout + result.stderr:
            raise RuntimeError("Android did not reject the version downgrade as expected")
    elif result.returncode:
        raise RuntimeError(f"ADB {args[0]} failed in the upgrade fixture")
    return result.stdout.strip()


def wait_for_boot():
    adb("wait-for-device", timeout=120)
    if adb("shell", "getprop", "ro.kernel.qemu") != "1":
        raise RuntimeError("The selected target is not a disposable emulator")
    deadline = time.monotonic() + 100
    while adb("shell", "getprop", "sys.boot_completed") != "1":
        if time.monotonic() >= deadline:
            raise RuntimeError("The disposable emulator did not finish booting")
        time.sleep(2)
    adb("shell", "input", "keyevent", "KEYCODE_WAKEUP")
    adb("shell", "wm", "dismiss-keyguard")


def package_version():
    details = adb("shell", "dumpsys", "package", PACKAGE)
    versions = set(re.findall(r"^\s*versionCode=(\d+)\b", details, flags=re.MULTILINE))
    if len(versions) > 1:
        raise RuntimeError("The installed package version was ambiguous")
    return int(versions.pop()) if versions else None


def control_node(hierarchy, *, resource_id=None, label=None, checked=None):
    matches = []
    for node in ET.fromstring(hierarchy).iter("node"):
        if node.get("package") != PACKAGE or node.get("enabled") != "true" or node.get("clickable") != "true":
            continue
        if resource_id is not None and node.get("resource-id") != resource_id:
            continue
        if label is not None and label not in (node.get("text"), node.get("content-desc")):
            continue
        if checked is not None and (node.get("checkable") != "true" or node.get("checked") != checked):
            continue
        match = re.fullmatch(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", node.get("bounds", ""))
        if match:
            left, top, right, bottom = map(int, match.groups())
            if left < right and top < bottom:
                matches.append(((left + right) // 2, (top + bottom) // 2))
    if len(matches) == 1:
        return matches[0]


def wait_for_control(*, resource_id=None, label=None, checked=None):
    for _ in range(4):
        try:
            adb("shell", "uiautomator", "dump", DUMP, timeout=20)
            position = control_node(adb("shell", "cat", DUMP), resource_id=resource_id, label=label, checked=checked)
            if position is not None:
                return position
        except (RuntimeError, ET.ParseError, subprocess.TimeoutExpired):
            pass
        finally:
            adb("shell", "rm", "-f", DUMP)
        time.sleep(0.3)
    raise RuntimeError(f"Android control unavailable: {label or 'Settings'} ({checked or 'visible'})")


def tap(position):
    adb("shell", "input", "tap", *position)


def open_settings():
    adb("shell", "am", "start", "-W", "-n", ACTIVITY, timeout=30)
    tap(wait_for_control(resource_id=SETTINGS_ID))


def assert_disabled():
    for label in PREFERENCES:
        wait_for_control(label=label, checked="false")


def main():
    if os.environ.get("GITHUB_ACTIONS") != "true" or os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted":
        raise RuntimeError("This fixture runs only on a fresh GitHub-hosted emulator")
    previous, current = map(Path, sys.argv[1:])
    wait_for_boot()
    if package_version() is not None:
        raise RuntimeError("The fixture requires a fresh emulator with no receiver installed")
    adb("install", previous, timeout=90)
    if package_version() != 50004:
        raise RuntimeError("The fresh install did not report Android version code 50004")
    print(json.dumps({"stage": "fresh published baseline install", "versionCode": 50004}), flush=True)
    open_settings()
    for label in PREFERENCES:
        tap(wait_for_control(label=label, checked="true"))
        wait_for_control(label=label, checked="false")
    adb("shell", "am", "force-stop", PACKAGE)
    open_settings()
    assert_disabled()
    print(json.dumps({"stage": "both preferences saved and survived relaunch"}), flush=True)

    adb("install", "-r", current, timeout=90)
    if package_version() != 50005:
        raise RuntimeError("The in-place update did not report Android version code 50005")
    open_settings()
    assert_disabled()
    print(json.dumps({"stage": "in-place upgrade retained both preferences", "versionCode": 50005}), flush=True)

    adb("install", "-r", previous, timeout=90, expected_failure="INSTALL_FAILED_VERSION_DOWNGRADE")
    if package_version() != 50005:
        raise RuntimeError("Package version changed after rejected downgrade")
    print(json.dumps({"stage": "Android rejected the downgrade", "versionCode": 50005}), flush=True)
    # Re-enter Settings from a fresh Activity. Its already-selected navigation
    # item may no longer be reported as clickable after the failed install.
    adb("shell", "am", "force-stop", PACKAGE)
    open_settings()
    assert_disabled()
    print(json.dumps({"outcome": "passed", "freshInstall": 50004, "inPlaceUpdate": 50005,
                      "audioAndTouchDefaultsRetained": True, "downgradeRejected": True,
                      "physicalDevice": False}), flush=True)


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, OSError, subprocess.SubprocessError, ValueError) as error:
        detail = str(error) if type(error) is RuntimeError else type(error).__name__
        sys.exit(detail)
