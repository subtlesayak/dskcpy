"""Exercise a CI-owned Android emulator. Print fixed phases and counters only."""
from collections import deque
import json
import os
import re
import secrets
import socket
import struct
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


def generated_clip(color):
    result = subprocess.run(
        ["ffmpeg", "-v", "error", "-nostdin", "-f", "lavfi", "-i",
         f"color=c={color}:s=320x180:r=10", "-frames:v", "3", "-c:v", "libx264",
         "-threads", "1", "-profile:v", "baseline", "-preset", "ultrafast",
         "-tune", "zerolatency", "-x264-params", "aud=1:repeat-headers=1:keyint=1",
         "-f", "h264", "pipe:1"],
        capture_output=True, timeout=15, check=True,
    )
    start_codes = list(re.finditer(rb"\x00\x00(?:\x00)?\x01", result.stdout))
    groups = []
    for index, start in enumerate(start_codes):
        end = start_codes[index + 1].start() if index + 1 < len(start_codes) else len(result.stdout)
        nal_type = result.stdout[start.end()] & 31
        payload = result.stdout[start.start():end]
        if nal_type == 9:
            groups.append([])
        if not groups:
            raise RuntimeError("Generated clip missing frame delimiters")
        groups[-1].append((nal_type, payload))
    if len(groups) != 3 or any(not any(kind == 5 for kind, _ in frame) for frame in groups):
        raise RuntimeError("Expected three generated H.264 keyframes")
    config = b"".join(data for kind, data in groups[0] if kind in (7, 8))
    if not config:
        raise RuntimeError("Generated clip missing codec configuration")
    frames = [b"".join(data for kind, data in frame if kind not in (7, 8)) for frame in groups]
    return config, frames


def send_packet(video, flags, pts, payload):
    video.sendall(struct.pack(">IQI", len(payload), pts, flags) + payload)


def color_visible(channel):
    png = subprocess.run(
        adb_args("exec-out", "screencap", "-p"), capture_output=True, timeout=5, check=True,
    ).stdout
    rgb = subprocess.run(
        ["ffmpeg", "-v", "error", "-f", "png_pipe", "-i", "pipe:0", "-vf", "scale=32:32",
         "-frames:v", "1", "-threads", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"],
        input=png, capture_output=True, timeout=5, check=True,
    ).stdout
    if len(rgb) != 32 * 32 * 3:
        raise RuntimeError("Unexpected emulator screen sample dimensions")
    sample = [rgb[(32 * y + x) * 3:(32 * y + x) * 3 + 3] for y in (13, 16, 19) for x in (13, 16, 19)]
    return sum(pixel[channel] > 160 and all(pixel[i] < 90 for i in range(3) if i != channel) for pixel in sample) >= 8


def wait_for_color(video, config, frames, channel, pts):
    send_packet(video, 1, pts, config)
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        for frame in frames:
            pts += 100000
            send_packet(video, 2, pts, frame)
            time.sleep(0.1)
        if color_visible(channel):
            return pts
    raise RuntimeError("Generated video color was not rendered")


def check_playback(video, clips):
    video.settimeout(3)
    video.sendall(struct.pack(">IIII", 0x53524431, 1, 320, 180))
    red, green = clips
    pts = wait_for_color(video, *red, 0, 0)
    adb("shell", "input", "keyevent", "KEYCODE_HOME")
    time.sleep(2)
    adb("shell", "am", "start", "-W", "-n", f"{PACKAGE}/.reverse.ReverseDisplayActivity")
    wait_for_color(video, *green, 1, pts)
    return {"generatedSource": "H.264 320x180", "visibleBeforeHome": True, "visibleAfterReturn": True, "sameVideoSocket": True}


def check_attempt(trace, clips):

    adb("shell", "am", "force-stop", PACKAGE)
    trace.reset()
    fixture_id = secrets.token_hex(4)
    port = int(adb("forward", "tcp:0", f"localabstract:scrcpy_{fixture_id}"))
    observed = []
    playback = None
    try:
        adb(
            "shell", "am", "start", "-W", "-f", "0x10008000",
            "-n", f"{PACKAGE}/.reverse.ReverseDisplayActivity", "--es", "scid", fixture_id,
        )
        with read_metadata(port) as video:
            with socket.create_connection(("127.0.0.1", port), timeout=5):
                deadline = time.monotonic() + 10
                while time.monotonic() < deadline:
                    observed = trace.phases()
                    if "receiver-started" in observed:
                        break
                    time.sleep(0.25)
                if "receiver-started" in observed and clips is not None:
                    playback = check_playback(video, clips)
        if [p for p in observed if p in REQUIRED] != REQUIRED:
            raise RuntimeError("Unexpected phone startup phase order")
        if "foreground-failed" in observed or "transport-failed" in observed:
            raise RuntimeError("Phone reported a startup failure")
        return observed, playback
    except (RuntimeError, TimeoutError, OSError, subprocess.SubprocessError):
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
    try:
        clips = (generated_clip("red"), generated_clip("lime"))
    except (OSError, subprocess.SubprocessError, RuntimeError):
        print(json.dumps({"fixture": "generated H.264", "prepared": False}), flush=True)
        raise
    print(json.dumps({"fixture": "generated H.264", "prepared": True}), flush=True)
    trace = PhaseStream()
    try:
        trace.wait_ready()
        for attempt in range(1, 4):
            observed, playback = check_attempt(trace, clips if attempt == 1 else None)
            print(json.dumps({"attempt": attempt, "phases": observed}), flush=True)
            if playback is not None:
                print(json.dumps({"playback": playback}), flush=True)
    finally:
        trace.close()
    print(json.dumps({"outcome": "passed", "coldAppLaunches": 3, "physicalDevice": False}), flush=True)


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, TimeoutError, OSError, subprocess.SubprocessError):
        sys.exit("Startup probe failed. See the sanitized phase output.")
