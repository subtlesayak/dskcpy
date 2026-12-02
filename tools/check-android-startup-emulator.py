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
import xml.etree.ElementTree as ET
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
AUDIO_LOG = re.compile(
    r"Phone audio (received non-silent PCM|playback started, generation [1-9][0-9]*|"
    r"decoder/output unavailable; video continues)"
)
AUDIO_PACKET_US = 10_000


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
        self.audio_messages = deque(maxlen=12)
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
            elif match := AUDIO_LOG.fullmatch(message):
                with self.lock:
                    self.audio_messages.append(match[1])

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
            self.audio_messages.clear()

    def phases(self):
        with self.lock:
            return list(self.messages)

    def audio(self):
        with self.lock:
            return list(self.audio_messages)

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


def generated_audio():
    result = subprocess.run(
        ["ffmpeg", "-v", "error", "-nostdin", "-f", "lavfi", "-i",
         "sine=frequency=440:sample_rate=48000", "-ac", "2", "-t", "0.7",
         "-c:a", "libopus", "-application", "lowdelay", "-frame_duration", "10",
         "-f", "opus", "pipe:1"],
        capture_output=True, timeout=15, check=True,
    )
    ogg = result.stdout
    packets = []
    packet = bytearray()
    offset = 0
    while offset < len(ogg):
        if len(ogg) - offset < 27 or ogg[offset:offset + 4] != b"OggS":
            raise RuntimeError("Generated Opus has an invalid Ogg page")
        table = offset + 27
        data = table + ogg[offset + 26]
        if data > len(ogg):
            raise RuntimeError("Generated Opus has a truncated segment table")
        for size in ogg[table:data]:
            if data + size > len(ogg):
                raise RuntimeError("Generated Opus has a truncated segment")
            packet.extend(ogg[data:data + size])
            data += size
            if size < 255:
                packets.append(bytes(packet))
                packet.clear()
        offset = data
    if (packet or len(packets) < 62 or len(packets[0]) != 19
            or not packets[0].startswith(b"OpusHead\x01\x02")
            or not packets[1].startswith(b"OpusTags")):
        raise RuntimeError("Expected stereo Opus config and at least 60 audio packets")
    return packets[0], packets[2:62]


def send_audio(video, control, packets, first_pts):
    starts_at = time.monotonic()
    for index, packet in enumerate(packets):
        time.sleep(max(0, starts_at + index * AUDIO_PACKET_US / 1_000_000 - time.monotonic()))
        send_packet(video, 8, first_pts + index * AUDIO_PACKET_US, packet)
    last_pts = first_pts + (len(packets) - 1) * AUDIO_PACKET_US
    expect_control(control, 6, lambda payload: int.from_bytes(payload, "big") == last_pts)


def check_audio(video, control, trace, packets, previous_generation, first_pts):
    send_audio(video, control, packets, first_pts)
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        messages = trace.audio()
        if "decoder/output unavailable; video continues" in messages:
            raise RuntimeError("Android audio decoder or output failed")
        generations = [int(message.rsplit(" ", 1)[1]) for message in messages if message.startswith("playback started,")]
        if "received non-silent PCM" in messages and generations and generations[-1] > previous_generation:
            return generations[-1]
        time.sleep(0.1)
    raise RuntimeError("Android did not report a new audio output generation")


def control_center(hierarchy, label):
    buttons = [
        node for node in ET.fromstring(hierarchy).iter("node")
        if node.get("package") == PACKAGE and node.get("content-desc") == label
        and node.get("enabled") == "true" and node.get("clickable") == "true"
    ]
    if len(buttons) != 1:
        raise RuntimeError(f"Expected one actionable Android control: {label}")
    bounds = re.fullmatch(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", buttons[0].get("bounds", ""))
    if not bounds:
        raise RuntimeError("Android control bounds were unavailable")
    left, top, right, bottom = map(int, bounds.groups())
    if left >= right or top >= bottom:
        raise RuntimeError("Android control was outside the visible viewport")
    return str((left + right) // 2), str((top + bottom) // 2)


def tap_control(label):
    dump = "/data/local/tmp/dskcpy-fixture.xml"
    for attempt in range(3):
        try:
            adb("shell", "uiautomator", "dump", dump, timeout=20)
            position = control_center(adb("shell", "cat", dump), label)
        except (RuntimeError, ET.ParseError, subprocess.TimeoutExpired) as error:
            if attempt == 2:
                raise RuntimeError(f"Android control unavailable: {label}") from error
        else:
            adb("shell", "input", "tap", *position)
            return position
        finally:
            adb("shell", "rm", "-f", dump)
        time.sleep(0.25)


def check_mute(video, control, trace, audio_packets, generation):
    audio_position = tap_control("Mute phone audio")
    print(json.dumps({"audioStage": "tapped mute"}), flush=True)
    expect_system_actions(control, 11)
    print(json.dumps({"audioStage": "mute action acknowledged"}), flush=True)
    audio_before = trace.audio()
    send_audio(video, control, audio_packets, 2_000_000)
    if trace.audio() != audio_before:
        raise RuntimeError("Android audio output restarted while muted")
    # Use the same discovered toolbar control. The system's hierarchy snapshot
    # can lag its content description after the mute toast changes the window.
    adb("shell", "input", "tap", *audio_position)
    print(json.dumps({"audioStage": "tapped unmute"}), flush=True)
    expect_system_actions(control, 10)
    return check_audio(video, control, trace, audio_packets, generation, 3_000_000)


def screenshot():
    return subprocess.run(
        adb_args("exec-out", "screencap", "-p"), capture_output=True, timeout=5, check=True,
    ).stdout


def color_visible(channel):
    rgb = subprocess.run(
        ["ffmpeg", "-v", "error", "-f", "png_pipe", "-i", "pipe:0", "-vf", "scale=32:32",
         "-frames:v", "1", "-threads", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"],
        input=screenshot(), capture_output=True, timeout=5, check=True,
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


def read_exact(control, size):
    buffer = bytearray()
    while len(buffer) < size:
        chunk = control.recv(size - len(buffer))
        if not chunk:
            raise RuntimeError("Emulator control socket closed")
        buffer.extend(chunk)
    return bytes(buffer)


def expect_control(control, kind, match):
    payload_sizes = {3: 31, 4: 8, 5: 1, 6: 8}
    deadline = time.monotonic() + 8
    while (remaining := deadline - time.monotonic()) > 0:
        control.settimeout(remaining)
        packet_kind = read_exact(control, 1)[0]
        if packet_kind not in payload_sizes:
            raise RuntimeError("Unexpected emulator control message type")
        payload = read_exact(control, payload_sizes[packet_kind])
        if packet_kind == kind and match(payload):
            return payload
    raise RuntimeError("Expected emulator control message did not arrive")


def expect_system_actions(control, *actions):
    pending = set(actions)

    def both_arrived(payload):
        pending.discard(payload[0])
        return not pending

    # The sender can prioritize video lifecycle messages ahead of audio toggles.
    expect_control(control, 5, both_arrived)


def expect_closed(connection):
    deadline = time.monotonic() + 5
    while (remaining := deadline - time.monotonic()) > 0:
        connection.settimeout(remaining)
        try:
            if not connection.recv(4096):
                return
        except ConnectionResetError:
            return
    raise RuntimeError("Android transport did not close after Stop")


def check_touch(control, gesture, expected_actions, *coordinates):
    adb("shell", "input", gesture, *(str(value) for value in coordinates))
    touches = [
        expect_control(control, 3, lambda payload: payload[0] == action)
        for action in expected_actions
    ]
    fields = [struct.unpack(">BQIIHHHII", payload) for payload in touches]
    if len({row[1] for row in fields}) != 1:
        raise RuntimeError("Pointer changed during emulator gesture")
    for _, _, x, y, width, height, *_ in fields:
        if not (0 <= x < width and 0 <= y < height):
            raise RuntimeError("Touch coordinates fell outside the video surface")
    if len(fields) == 3 and not fields[0][2] < fields[-1][2]:
        raise RuntimeError("Drag did not move across the surface")


def check_playback(video, control, trace, fixtures, *, test_mute, test_stop):
    video.settimeout(3)
    video.sendall(struct.pack(">IIII", 0x53524431, 1, 320, 180))
    red, green, (audio_head, audio_packets) = fixtures
    expect_control(control, 5, lambda payload: payload == b"\x0a")
    pts = wait_for_color(video, *red, 0, 0)
    expect_control(control, 4, lambda payload: 0 < int.from_bytes(payload, "big") <= pts)
    png = screenshot()
    if png[:8] != b"\x89PNG\r\n\x1a\n":
        raise RuntimeError("Expected disposable emulator PNG")
    screen_width, screen_height = struct.unpack(">II", png[16:24])
    x, y = screen_width // 2, screen_height // 2
    move = screen_width // 12
    check_touch(control, "tap", (0, 1), x, y)
    check_touch(control, "swipe", (0, 2, 1), x - move, y, x + move, y, 350)
    first_audio_pts = 1_000_000
    send_packet(video, 4, first_audio_pts, audio_head)
    generation = check_audio(video, control, trace, audio_packets, 0, first_audio_pts)
    print(json.dumps({"audioStage": "decoded PCM written before Home"}), flush=True)
    if test_mute:
        generation = check_mute(video, control, trace, audio_packets, generation)
        print(json.dumps({"audioStage": "toolbar mute and unmute verified"}), flush=True)
    adb("shell", "input", "keyevent", "KEYCODE_HOME")
    expect_system_actions(control, 7, 11)
    adb("shell", "am", "start", "-W", "-n", f"{PACKAGE}/.reverse.ReverseDisplayActivity")
    expect_system_actions(control, 8, 10)
    after = wait_for_color(video, *green, 1, pts)
    expect_control(control, 4, lambda payload: pts < int.from_bytes(payload, "big") <= after)
    check_audio(video, control, trace, audio_packets, generation, 4_000_000)
    if test_stop:
        tap_control("Stop session")
        print(json.dumps({"sessionStage": "tapped Stop"}), flush=True)
        expect_system_actions(control, 9)
        expect_closed(video)
    else:
        video.close()
    expect_closed(control)
    print(json.dumps({"sessionStage": "Stop closed both sockets" if test_stop else
                      "Video peer disconnect closed the control socket"}), flush=True)
    return {"generatedSource": "H.264 320x180", "visibleBeforeHome": True, "visibleAfterReturn": True,
            "sameVideoSocket": True, "tapReleased": True, "dragReleased": True,
            "pauseAndResume": True, "frameAcksBeforeAndAfterHome": True,
            "opus48kStereo": True, "audioTrackWritesBeforeAndAfterHome": True,
            "audioDisableAndEnable": True, "resumeWithoutNewOpusConfig": True,
            "toolbarMuteAndUnmuteExercised": test_mute,
            "disconnectMode": "toolbar Stop" if test_stop else "video peer disconnect",
            "controlSocketClosed": True}


def check_attempt(trace, fixtures, *, cold, test_mute, test_stop):
    if cold:
        adb("shell", "am", "force-stop", PACKAGE)
        prior_process = None
    else:
        prior_process = adb("shell", "pidof", PACKAGE)
        if not prior_process:
            raise RuntimeError("Android receiver process did not survive teardown")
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
            with socket.create_connection(("127.0.0.1", port), timeout=5) as control:
                deadline = time.monotonic() + 10
                while time.monotonic() < deadline:
                    observed = trace.phases()
                    if "receiver-started" in observed:
                        break
                    time.sleep(0.25)
                if "receiver-started" in observed and fixtures is not None:
                    playback = check_playback(video, control, trace, fixtures, test_mute=test_mute, test_stop=test_stop)
        if [p for p in observed if p in REQUIRED] != REQUIRED:
            raise RuntimeError("Unexpected phone startup phase order")
        if "foreground-failed" in observed or "transport-failed" in observed:
            raise RuntimeError("Phone reported a startup failure")
        if prior_process is not None and adb("shell", "pidof", PACKAGE) != prior_process:
            raise RuntimeError("New stream did not use the same Android app process")
        return observed, playback
    except (RuntimeError, TimeoutError, OSError, subprocess.SubprocessError, ET.ParseError) as error:
        detail = str(error) if type(error) is RuntimeError else type(error).__name__
        print(json.dumps({"outcome": "failed", "observedPhases": trace.phases(),
                          "audioEvents": trace.audio(), "reason": detail}), flush=True)
        raise
    finally:
        adb("forward", "--remove", f"tcp:{port}")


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
        fixtures = (generated_clip("red"), generated_clip("lime"), generated_audio())
    except (OSError, subprocess.SubprocessError, RuntimeError):
        print(json.dumps({"fixture": "generated H.264 and Opus", "prepared": False}), flush=True)
        raise
    print(json.dumps({"fixture": "generated H.264 and Opus", "prepared": True}), flush=True)
    trace = PhaseStream()
    try:
        trace.wait_ready()
        for attempt in range(1, 4):
            cold = attempt != 2
            observed, playback = check_attempt(
                trace, fixtures if attempt == 1 else None, cold=cold,
                test_mute="--test-mute" in sys.argv[2:], test_stop="--test-stop" in sys.argv[2:],
            )
            print(json.dumps({"attempt": attempt, "cold": cold, "phases": observed}), flush=True)
            if playback is not None:
                print(json.dumps({"playback": playback}), flush=True)
    finally:
        trace.close()
        adb("shell", "am", "force-stop", PACKAGE)
    print(json.dumps({"outcome": "passed", "coldAppLaunches": 2, "sameProcessLaunchesAfterDisconnect": 1,
                      "physicalDevice": False}), flush=True)


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, TimeoutError, OSError, subprocess.SubprocessError, ET.ParseError):
        sys.exit("Startup probe failed. See the sanitized phase output.")
