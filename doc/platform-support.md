# Platform support and physical testing

Updated 3 December 2026. Start with the [Mac host guide](macos-host.md),
[Windows host guide](windows-host.md) or [browser receiver guide](browser-receiver.md).
USB and LAN need no dskcpy account. Network browser sessions use trusted HTTPS
and a private route to the host.

## Identify the build

| Build | Evidence |
| --- | --- |
| [2 December preview](https://github.com/subtlesayak/dskcpy/releases/tag/v0.1.0-preview.20261202), tag source `31f751ac`, Android `50004` | Eight hosted jobs passed on the release tree. Apple silicon, Intel Mac, Windows x64 and the Android APK have published checksums and build receipts. The desktop apps lack production signing, and the Mac apps are unnotarized. |
| 3 December preview candidate, desktop source `c76c4fde`, Android `50005` | [Eight hosted jobs](https://github.com/subtlesayak/dskcpy/actions/runs/47107547637) passed. The desktop rebuild uses `ws` 8.23.1 and keeps the signed companion built from `fa9e07d`. The candidate remains unpublished. |
| [2 December merged source](https://github.com/subtlesayak/dskcpy/commit/6014a6b4006a02061420ee16ee09dbb17496a682), `6014a6b4` | Adds Host quality presets and live receiver frame-rate and bitrate controls after the preview. See the [test run for this revision](https://github.com/subtlesayak/dskcpy/actions/runs/46892322349). |
| [3 December hover verification](https://github.com/subtlesayak/dskcpy/actions/runs/47062382763/attempts/2), merged source `032fc258` | Eight hosted jobs passed. The receiver keeps just the newest pending hover when its browser socket is backed up. |
| [3 December verification](https://github.com/subtlesayak/dskcpy/actions/runs/47045633556), master `34c151a7` | All eight hosted jobs passed. Covers post-preview pairing recovery and fullscreen fixture changes. |
| [2 December local Mac input test](testing/mac/README.md#2-december-laptop-input), base `d3ba64c3` with two receiver files updated | On a physical laptop, direct typing and two-finger scrolling worked after reconnecting to the test Mac. |
| [Development installer checks](https://github.com/subtlesayak/dskcpy/actions/runs/46837580535/attempts/2), CI source `bc9aa72e`, merged in [PR #73](https://github.com/subtlesayak/dskcpy/pull/73) | Native CI compiled the unsigned Windows x64 installer and verified the Intel and Apple-silicon disk images. Physical installation, upgrade, rollback and permission retention remain open. |
| [21 November preview](https://github.com/subtlesayak/dskcpy/releases/tag/v0.1.0-preview.20261121), source `ed8d33ef`, Android `50003` | Eight hosted jobs passed. Published as a development preview. |

Check the [project status](project-status.md) for exact source and verification
details. Each physical result below applies to its recorded build and device.

A Chromium fixture on `032fc258`'s tested tree simulated one second of
browser WebSocket backlog. The earlier receiver sent 60 hover packets during
that interval. The updated receiver held them and sent one position when the
backlog cleared. The fixture measures browser queuing. The
[physical Edge comparison](https://github.com/subtlesayak/dskcpy/issues/81)
still needs matched host and receiver tests.

On merged source `6014a6b4`, headless Chromium received generated 3840×2160
H.264 targeting 60 FPS. It decoded 168 WebRTC frames and 165 WebCodecs frames
in separate three-second loopback samples. Both routes also passed Unicode
input, mute, reload and Stop with a simulated native host. This records
browser decode and session behavior. Physical capture, network performance and
sustained 60 FPS on a 4K display still need testing.

## 3 December preview candidate

The desktop candidate uses source `c76c4fde38edc31ad8433667b6906ab65faec282`.
It retains the signed 50005 companion from
`fa9e07d2733f21c69f427a6ace8c6fb53b9e13e0` and the byte-identical
standalone server. All 11 draft assets matched the locally verified files.
The [downloads guide](downloads.md) points to the published 2 December preview.

| Area | Verified evidence | Remaining checks |
| --- | --- | --- |
| Windows x64 | The [hosted upgrade and rollback test](https://github.com/subtlesayak/dskcpy/actions/runs/47109323625) rebuilt unsigned installers from the published 2 December bundle and the patched candidate. Clean per-user install, upgrade, reinstall, uninstall and rollback passed. The installed payload matched each source, and the synthetic profile survived. The portable ZIP also passed a temporary-folder rollback rehearsal with synthetic pairing data. | Physical install, upgrade and rollback, app launch, capture and input, and production signing. |
| Apple silicon and Intel Mac | Both hosted builds passed native, sanitizer, hidden Electron and installer-image checks. The ZIPs passed archive verification. Temporary-folder upgrade and rollback rehearsals on both archives preserved synthetic pairing data and revocation. | Finder installation, normal launch, permission retention on upgrade and physical capture, media and input. Production signing and notarization are still pending. |
| Android companion | The rebuilt companion passed 118 tests. Its unsigned payload comparison with the retained build found one difference, the embedded revision. The signed 50005 APK passed an offline package and signer comparison with published 50004. The earlier 50003 to 50004 emulator upgrade is recorded below. | Install 50005 over 50004 and check data retention. Verify display startup, media and recovery over USB and wireless ADB on a physical device. |
| Browser receiver | Hosted Chromium and WebKit passed checks with generated media on the candidate source. | Verify actual screen capture, desktop audio and remote input on the candidate, including direct LAN, private VPN, Android USB and real iPhone/iPad Safari. |

## Post-preview candidate, 3 December

[Hosted verification](https://github.com/subtlesayak/dskcpy/actions/runs/47045633556)
ran on master `34c151a7fc5f34778a52304e3130691e1aab95aa`. The local
Apple-silicon bundle came from `cd0c73a7311208a5ae6116a2893c8bc451eb8f52`.
Only two browser test files changed between these revisions. The unsigned local
development image has SHA-256
`1b41468110cc6d2806345aa919937875c27e5d1a3cbe99b9b7503a2c0d90d9ba`.

| Area | Verified evidence | Remaining checks |
| --- | --- | --- |
| Hosted Mac and Windows packages | Both Apple silicon and Intel passed native tests, address and undefined-behavior sanitizers, unsigned app assembly, hidden Electron startup, ZIP readback and development image verification. Windows passed native and GUI checks, portable package inspection and development installer compilation. | Verify physical installation, permissions, media and control on each exact package. |
| Apple-silicon development image | The staged app matched 5,775 inventory entries. All 16 binary deployment declarations fit the macOS 13.0 target. The compressed image expanded byte-for-byte to the original HFS+ image. A temporary bundle rollback preserved synthetic pairing data, including a revoked pairing. | Inspect the image in Finder, then test install, repeat launch, upgrade with existing permissions and rollback on real hardware. |
| Browser receiver | Hosted Chromium and WebKit passed generated H.264 and Opus, media fallback, input, presentation, pairing and recovery fixtures. Linux Firefox passed generated media using WebCodecs. The local packaged receiver also decoded generated video and audio in every sampled interval across separate three-minute WebRTC and WebCodecs runs. | Test desktop audio and capture, actual touch and keyboard input, Safari on iPhone and iPad, and USB, direct LAN and private VPN separately. |
| Android companion | The exact-source job passed 118 tests in 19 suites and produced the aligned, unsigned `50004` APK and matching standalone server. The packaged APK declares target SDK 36. | Before distributing a new companion, raise the version above the published `50004`, sign with the compatible lineage and test the upgrade and USB and wireless startup on a physical device. |

## Local combined candidate, 2 December

Candidate `980c2d346bc935efa92946a6426e62f956a3ee47` is an unpublished
integration build. Its unsigned Apple-silicon development image has SHA-256
`1c908520138f82931b4f922f93f5513bf3b3535c641cd8ca0b2ba320c4dfb9fd`.
The published downloads above have their own source and test results.

| Area | What passed on this candidate | What still needs verification |
| --- | --- | --- |
| Apple-silicon packaging and startup | Native sanitizer suite, unsigned app and image checks, hidden Electron startup and IPC, and a rollback rehearsal with a synthetic pairing registry. Two images made from the same staged app had identical application inventories. Their container hashes differed because of HFS+ metadata. | Finder install and repeat launch, upgrade and rollback with real user data, permission retention, and a clean minimum-OS install. |
| Browser pairing and recovery | Chromium and WebKit fixtures exercised fresh host approval, two-host pairing, restart and reconnect. WebKit also passed revocation, active approval expiry and recovery after a lost authentication reply. | Physical Chrome, Edge and Safari receiving with trusted certificates, direct LAN and private VPN recovery, and iPhone/iPad audio and input. |
| Browser media | Five-minute Chromium loopback on WebRTC and WebCodecs with generated H.264 and Opus. Both routes showed continuous decode progress during sampled intervals. A same-session timing fixture detected a known audio delay on both routes. | Audible continuity and physical audio/video alignment, capture and control over USB, LAN and VPN, and high-resolution playback on actual receivers. |
| Generated 4K playback | A generated 3840×2160 H.264 source targeting 60 FPS decoded 167 WebRTC frames and 164 WebCodecs frames in separate three-second Chromium loopback samples. | Sustained 60 FPS, readable real capture under load, and actual 4K receiver display and control. |
| Android companion | The local candidate predates the final camera cleanup and startup diagnostics. The later [Android cleanup PR run](https://github.com/subtlesayak/dskcpy/actions/runs/46889979236) passed debug and release packaging and 118 unit tests. | Build and sign a new companion with a version code above 50004 before distribution. Verify preserved data and physical display-socket startup on USB and wireless ADB. |
| Intel Mac and Windows | The published preview has its own hosted and physical results in the platform tables below. | Exact combined packages, installation, consented input and media, and route-loss recovery. |

## Host platforms

| Host | Recorded evidence | Remaining checks |
| --- | --- | --- |
| Apple silicon Mac | The December preview passed native, package and hidden Electron checks. A separate installed Mac variant passed laptop input. | Clean-machine install, permission retention on upgrade, and video, audio and input on the published archive. |
| Intel Mac | The December Intel runner passed native, sanitizer and package checks. | Physical screen capture, audio, input and minimum-OS installation. |
| Windows x64 | The December runner passed native and portable package checks, plus the hosted development installer upgrade and rollback described above. Earlier hardware checks exercised Android USB, private VPN and localhost browser capture with NVENC. | Physical browser and Android routes, encoder changes and install or upgrade on the exact candidate. |
| Linux | The inherited scrcpy mode can view and control an Android device. A Linux browser can receive from a supported host. | Linux desktop hosting is on the [roadmap](roadmap.md). |

## Receiver routes

| Receiver and route | Recorded evidence | Remaining checks |
| --- | --- | --- |
| Android browser over USB | An earlier Mac build (`4ec8e7fc` with receiver `1d303ab5`) passed touch, typing, five minutes of audible playback, mute, and Home/return. | Repeat on the exact candidate with Chrome or Edge, a data cable and authorized debugging. |
| Android companion over USB or wireless ADB | Historical physical tests exercised streaming on Mac and Windows. An [Android 16 emulator](https://github.com/subtlesayak/dskcpy/actions/runs/46881638707) retained audio and touch defaults after updating from published 50003 to 50004 and rejected a downgrade. The 50004 APK matches the 50003 signer. | Reproduce the physical startup stall, exercise USB and wireless ADB separately, and verify data retention on a physical device. See [upgrade checks](artifact-upgrades.md). |
| Browser over local Wi-Fi or Ethernet | Trusted-HTTPS LAN pairing and network setup without ADB are in current source. | Test direct LAN media, input and network recovery. A private VPN connection over Wi-Fi is a separate route. |
| Android Edge over a private VPN | Earlier Mac tests exercised video and touch across networks on mobile data. A later approved paired join on phone Wi-Fi resumed after Home/return. | Repeat each transport with audio, input, route loss and same-session recovery on the exact candidate. |
| Desktop browser and installable web receiver | December Chromium and WebKit fixtures cover media, pairing, fresh host approval and same-session recovery. The offline directory fixture covers incomplete updates, complete updates and reopening the saved list after a browser restart while the host is offline. Live streams require a reachable host. | Verify physical installation, browser media and OS keyboard behavior across devices. |
| Firefox on Linux | The [2 December generated-media run](https://github.com/subtlesayak/dskcpy/actions/runs/46886866203) passed H.264, Opus, input, reload and Stop. Firefox 159 chose WebCodecs on its first connection. The H.264 selection and Firefox coverage merged in [PR #76](https://github.com/subtlesayak/dskcpy/pull/76) and [PR #72](https://github.com/subtlesayak/dskcpy/pull/72). | Test a physical Firefox receiver, audible playback and private network recovery on the final candidate. |
| Safari on iPhone and iPad | WebKit engine fixtures passed. | Verify Safari, audio gestures, typing, Home/return and installation on both devices. The USB browser tunnel is Android-only. |
| External display with phone controller | Generated browser scenarios passed separate presentation, controller rotation and held-input release. | Verify real playback, background recovery and display privacy. Test a separate presentation browser and hardware casting independently. |
| Gaming | Generated checks exercise relative mouse and held-input cleanup. | Measure physical input-to-display median and p95 on the same workload, starting locally and over USB or wired LAN. |

## Record a hardware result

Use a disposable test window and record the host source, package hash, OS and
architecture, receiver OS and app or browser version, and transport. Start by
checking launch, permissions and one consented stream. Check video, touch or
mouse, drag, two-finger scroll, keyboard and held-input release. Then record
audible playback duration, mute, output-device changes and the recovery events
actually exercised. For Android upgrade tests, record whether the app data and
settings survive the update.

Use the [physical regression procedures](reverse-display-validation.md#physical-device-checks--manual-not-covered-by-unit-tests)
and [Mac hardware history](testing/mac/README.md). Mark unavailable hardware
as pending. Keep invitations, credentials, network identifiers and private
desktop content out of the results.
