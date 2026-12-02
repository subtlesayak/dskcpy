"""Exercise a CI-owned Android emulator. Print fixed phases and counters only."""
from collections import deque
import json
import os
import re
import secrets
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path

PACKAGE = "com.genymobile.scrcpy"
PHASES = re.compile(
    r"^Reverse phone startup: (launch-retained|wait-visible|wait-service|launch-dispatched|"
    r"foreground-ready|foreground-failed|listener-ready|video-accepted|control-accepted|"
    r"receiver-started|transport-failed)$",
    re.MULTILINE,
)
REQUIRED = [
    "launch-retained", "launch-dispatched", "foreground-ready", "listener-ready",
    "video-accepted", "control-accepted", "receiver-started",
]


def adb_args(*args):
    binary = Path(os.environ["ANDROID_HOME"]) / "platform-tools/adb"
    return [str(binary), "-s", "emulator-5554", *args]


def adb(*args, timeout=15):
    result = subprocess.run(
        adb_args(*args),
        text=True, capture_output=True, timeout=timeout,
    )
    if result.returncode:
        raise RuntimeError("ADB command failed on the disposable emulator")
    return result.stdout.strip()


class PhaseStream:
    READY_MARKER = "dskcpy-emulator-trace-ready"

    def __init__(self):
        self.messages = deque(maxlen=40)
        self.lock = threading.Lock()
        self.ready = threading.Event()
        self.process = subprocess.Popen(
            adb_args("logcat", "-b", "main", "-T", "1", "-v", "raw", "scrcpy:I", "*:S"),
            text=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        )
        self.reader = threading.Thread(target=self.read, daemon=True)
        self.reader.start()

    def read(self):
        for line in self.process.stdout:
            message = line.rstrip("\r\n")
            if message == self.READY_MARKER:
                self.ready.set()
            elif match := PHASES.fullmatch(message):
                with self.lock:
                    self.messages.append(match[1])

    def wait_ready(self):
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            if self.process.poll() is not None:
                break
            adb("shell", "log", "-t", "scrcpy", self.READY_MARKER)
            if self.ready.wait(0.25):
                return
        raise RuntimeError("Android phase stream did not start")

    def reset(self):
        with self.lock:
            self.messages.clear()

    def phases(self):
        with self.lock:
            return list(self.messages)

    def close(self):
        self.process.terminate()
        try:
            self.process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait()
        self.reader.join(timeout=5)
        self.process.stdout.close()



def read_metadata(port):
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        connection = None
        try:
            connection = socket.create_connection(("127.0.0.1", port), timeout=0.75)
            data = bytearray()
            while len(data) < 65:
                chunk = connection.recv(65 - len(data))
                if not chunk:
                    break
                data.extend(chunk)
            if len(data) == 65 and data[0] == 0:
                return connection
        except OSError:
            pass
        if connection is not None:
            connection.close()
        time.sleep(0.2)
    raise RuntimeError("Display metadata did not arrive")


def check_attempt(trace):
    adb("shell", "am", "force-stop", PACKAGE)
    trace.reset()
    fixture_id = secrets.token_hex(4)
    port = int(adb("forward", "tcp:0", f"localabstract:scrcpy_{fixture_id}"))
    observed = []
    try:
        adb(
            "shell", "am", "start", "-W", "-f", "0x10008000",
            "-n", f"{PACKAGE}/.reverse.ReverseDisplayActivity", "--es", "scid", fixture_id,
        )
        with read_metadata(port):
            with socket.create_connection(("127.0.0.1", port), timeout=5):
                deadline = time.monotonic() + 10
                while time.monotonic() < deadline:
                    observed = trace.phases()
                    if "receiver-started" in observed:
                        break
                    time.sleep(0.25)
        if [p for p in observed if p in REQUIRED] != REQUIRED:
            raise RuntimeError("Unexpected phone startup phase order")
        if "foreground-failed" in observed or "transport-failed" in observed:
            raise RuntimeError("Phone reported a startup failure")
        return observed
    except (RuntimeError, TimeoutError, OSError, subprocess.TimeoutExpired):
        print(json.dumps({"outcome": "failed", "observedPhases": trace.phases()}), flush=True)
        raise
    finally:
        adb("forward", "--remove", f"tcp:{port}")
        adb("shell", "am", "force-stop", PACKAGE)


def main():
    if os.environ.get("GITHUB_ACTIONS") != "true":
        raise RuntimeError("This fixture is scoped to a GitHub-hosted disposable emulator")
    adb("wait-for-device", timeout=120)
    deadline = time.monotonic() + 100
    while adb("shell", "getprop", "sys.boot_completed") != "1":
        if time.monotonic() > deadline:
            raise RuntimeError("Emulator boot did not complete")
        time.sleep(2)
    if adb("shell", "getprop", "ro.kernel.qemu") != "1":
        raise RuntimeError("Selected target is not an emulator")
    adb("shell", "input", "keyevent", "KEYCODE_WAKEUP")
    adb("shell", "wm", "dismiss-keyguard")
    apk = Path(sys.argv[1])
    adb("install", str(apk), timeout=60)
    print(json.dumps({"apiLevel": int(adb("shell", "getprop", "ro.build.version.sdk"))}), flush=True)
    trace = PhaseStream()
    try:
        trace.wait_ready()
        for attempt in range(1, 4):
            print(json.dumps({"attempt": attempt, "phases": check_attempt(trace)}), flush=True)
    finally:
        trace.close()
    print(json.dumps({"outcome": "passed", "coldAppLaunches": 3, "physicalDevice": False}), flush=True)


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, TimeoutError, OSError, subprocess.TimeoutExpired):
        sys.exit("Startup probe failed. See the sanitized phase output.")
