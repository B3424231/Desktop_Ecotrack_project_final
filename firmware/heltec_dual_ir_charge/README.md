# EcoTrack firmware for two Heltec Wireless Stick Lite V3 controllers

Open `device_1/device_1.ino` for the first controller and `device_2/device_2.ino` for the second. Both sketches use firmware `cloud-ir-device-2.26-wifi` and have distinct serial labels. Each board derives its cloud device ID from its own factory MAC. Pair each board with its own EcoTrack node.

This version matches the **battery shield + bare IR LED + 2N2222 circuit, with the orange supply wire moved from Ve/Vext to the Heltec 3V3 pin**. It does not use a TP4056 or the Heltec BAT connector. The shield's own 3.3 V output is unused; do not join two supply outputs together.

## Bluetooth and Wi-Fi setup

The device menu's **Reconfigure Wi-Fi** action opens separate network settings. Connect the selected controller over Bluetooth, choose a password-protected 2.4 GHz network (or enter its SSID), and select **Save & connect**. The app waits for the controller's matching request acknowledgement, network name and valid IP address. Wi-Fi confirmation does not by itself confirm the cloud connection; the device's next heartbeat refreshes recorded status. Device identity, cloud credentials and AC assignments are retained.

Version 2.26 reconnects when the Wi-Fi password changes or the desktop explicitly requests `force_reconnect`. This tests the supplied password even when the SSID is unchanged; previous firmware could report the existing association instead. Changing the current network's password through the new modal therefore requires 2.26 or newer. A failed connection remains an error; reopen Bluetooth settings to retry. The existing red transmit indicator and IR behavior from 2.25 are retained.

The Bluetooth information document stays below 480 bytes and is rebuilt at most twice a second. When it would grow past that, optional radio detail is dropped first and the last complete document is kept, so the desktop never receives truncated JSON. The document now also reports the factory MAC address as `mac_address`, and `wifi_status` is only `connected` when the radio is associated with the network saved on the device.

A setup transfer that loses a packet, arrives out of order, is too large, or does not match its own `request_id` is reported against that request through `wifi_status`/`cloud_status` = `error` and the `error` text, instead of leaving the wizard waiting for a one-minute timeout. The rejection is cleared when the next setup document is accepted. The write callback hands one heap-allocated document to the main loop, so the Bluetooth stack no longer holds a two-kilobyte buffer.

Saved-reading CRC validation uses the original serialized reading bytes, avoiding false rejection when a parsed numeric value serializes differently. The original CRC, sequence checks, acknowledgement checks, and saved files remain intact.

Protocol capability lookup parses only the requested protocol from the flash catalog, instead of retaining all 18 profiles in RAM. All protocol and model rules remain available. Heartbeats also report free heap and the largest allocation block for TLS recovery diagnostics.

Wi-Fi starts before storage recovery. The first cloud heartbeat gets priority; existing measurement files are indexed one at a time, and uploads prepare one flash record per loop and send up to four retained readings per heartbeat with a 5-to-60-second backoff on failure. Files are still removed only after matching cloud acknowledgement. Network latency can still extend the nominal two-second heartbeat period.

Before reporting battery status, the firmware completes a bounded real ADC sampling window (about 350 ms maximum), preserving the voltage filter and eight-snapshot confirmation. An unavailable measurement or unconfirmed initial percentage remains null. The first percentage window tolerates two points of ADC noise.

| Function | Setting in both sketches |
| --- | --- |
| IR receiver DAT/OUT | GPIO4; receiver VCC to Heltec 3V3, GND common |
| Bare IR LED driver | GPIO5 -> R3 1 kohm -> 2N2222 base; HIGH turns LED on |
| LED current path | Heltec 3V3 -> R6 220 ohm -> LED anode; cathode -> collector; emitter -> GND |
| Base pulldown | R7 10 kohm from base to GND |
| Raw battery voltage | VBAT+ -> R1 100 kohm -> GPIO2 -> R2 100 kohm -> GND |
| ADC scaling | Calibrated GPIO2 millivolts x2; 12-bit ADC, 11 dB attenuation |
| Blue / red status LEDs | GPIO6 / GPIO7, each through its own 1 kohm resistor and LED to GND |
| Ve/Vext and GPIO36 | Ve unused; GPIO36 held HIGH to disable the unused Ve output |
| On-board battery sensing | GPIO1 unused; GPIO37 held HIGH to disable the unused on-board divider |
| Charger-status input | `CHARGER_STATUS_PIN = -1`; leave unwired for this circuit |

## Power, battery sensing and LEDs

S1 switches the shield's regulated **5 V OUT** to the Heltec **5 V input**. Keep C1 (100 uF / 16 V) across switched 5 V and GND with correct polarity. All circuit grounds are common. Verify that the holder is a regulated 1S2P parallel-cell shield with the expected outputs; do not substitute an unregulated series holder.

The recovered transmitter PCB is disconnected; use only the bare LED, its series resistor and the transistor. Verify the actual transistor B/C/E pinout and LED polarity. The unknown recovered LED is not assumed to be a TSAL6100, and this firmware does not justify lowering the 220 ohm resistor. GPIO5 is active HIGH and returns LOW after sending, at startup, and during sleep.

The supplied receiver listing specified **5 V**. Operation from 3V3 remains a hardware compatibility check: use a receiver rated for 3.3 V with 3.3 V-safe DAT, or verify the exact module before connecting it. Firmware cannot turn a 5 V output into a safe ESP32 input.

Battery sensing must use a **verified raw 1S battery terminal**, not the regulated 5 V or 3.3 V output. A 3.6 V battery should give approximately 1.8 V at GPIO2 and a reported pack voltage near 3.6 V; 4.2 V should give approximately 2.1 V at GPIO2. The previous GPIO1 / x4.9 / 0 dB settings do not apply. Compare measured and reported voltage before adjusting the existing calibration gain/offset. A 100 nF capacitor from GPIO2 to GND, close to the board, can improve this high-impedance divider's ADC stability. [Espressif ADC API](https://docs.espressif.com/projects/arduino-esp32/en/latest/api/adc.html)

The battery percentage is a filtered voltage-based estimate, not a measured state of charge. The configured 5200 mAh capacity assumes two 2600 mAh cells in parallel; change it to match the installed cells. New battery cache keys (`bat2volt`, `bat2pct`) prevent estimates from the older on-board sensing circuit from being reused. Existing pairing, credentials, schedules and queued measurements are retained; a fresh percentage requires the normal confirmed sample window. With no charger-status wire, charging status remains unknown.

Blue indicates awake while the low-battery flag is clear. Red indicates awake with a confirmed estimate at or below 20%. Both LEDs are off during scheduled sleep.

**The existing red LED on GPIO7 also indicates IR transmission; no circuit change is needed.** After the normal AC sender reports success, or after a local `ir-replay`/`ir-test` emission finishes, red briefly changes state for the existing 100 ms echo guard, then returns to its battery role:

| Battery state while awake | Red LED after IR transmission |
| --- | --- |
| Above 20%, or percentage not yet known | Briefly ON, then OFF |
| Confirmed 20% or below | Briefly OFF, then back to steady ON |
| Sleeping | OFF; transmission is refused |

Receiving IR, arming learning, and rejected/failed sends do not trigger the blink. Blue keeps its existing awake/battery indication. The blink adds no extra delay beyond the existing echo guard and indicates completion of the firmware send routine, not verified IR light or AC response. The `ir-test` blink indicates the diagnostic carrier bursts, not an AC command.

## Deep sleep with modules on 3V3

Scheduled ESP32-S3 deep sleep and timer wake-up remain enabled. GPIO5 is held LOW, GPIO6/GPIO7 are held LOW, and IR capture stops. **The fixed 3V3 rail and IR receiver remain powered**, so total system sleep current includes the receiver, shield and passive battery divider. GPIO36 cannot switch the 3V3 pin. An IR remote does not wake this firmware; wake-up uses the existing timer/schedule logic.

Keep S1 ON for timer wake-up. Turning S1 OFF removes the board's main supply, but the diagram's raw-battery divider remains connected to GPIO2 and can inject current into an unpowered input. Isolate or switch the sensing feed as well if a true hardware OFF state is required; software cannot correct that wiring path.

## IR reception and transmission

The controller is intended for **multiple AC brands and models**. Normal app commands already use these 18 exact protocol profiles: `TCL112AC`, `DAIKIN`, `DAIKIN2`, `DAIKIN64`, `DAIKIN216`, `GREE`, `MIDEA`, `PANASONIC_AC`, `SAMSUNG_AC`, `MITSUBISHI_AC`, `CARRIER_AC64`, `FUJITSU_AC`, `HAIER_AC`, `TOSHIBA_AC`, `SHARP_AC`, `HITACHI_AC`, `WHIRLPOOL_AC`, and `TEKNOPOINT`. Select the actual protocol and remote model for each AC; a brand name alone does not establish compatibility with every model. Carrier timing, packet format, checksums, supported controls and necessary repeats come from that protocol's encoder.

Universal control means selecting the appropriate encoding for each AC. It does not mean sending one common command to every brand. AC remotes often send a full combination of power, mode, temperature and fan settings. A learned command reproduces that captured setting; it does not automatically provide all temperature/fan combinations for an unsupported protocol. [IRremoteESP8266 FAQ](https://github.com/crankyoldgit/IRremoteESP8266/wiki/Frequently-Asked-Questions#the-libraryexample-code-doesnt-understand-my-air-conditioner-remote-)

**Reception has one automatic path for every incoming signal:** `captureCompletedIr()` -> `decodeIrCapture()` -> `IRrecv::decode()`. There is no custom `decodeFollowingTcl()` function or TCL-only subframe scan. The library tries every enabled IR decoder with its usual timing tolerance and up to two leading mark/space pairs skipped. If the signal remains unknown, the same dispatcher retries every decoder with up to eight leading pairs skipped, a 30% base tolerance, and filtering for spikes shorter than 50 microseconds. Each decoder keeps its normal message-length and integrity checks. The 2048-entry capture buffer holds longer AC messages. This receive path is not restricted to the 18 app-control profiles listed above.

The receiver preserves the original pulse timings before filtering and resumes capture before queuing the result. Raw learning retains substantial unknown signals as UNKNOWN without assigning a guessed brand. The shared library returns one decoded result per completed capture; EcoTrack queues that result with the complete original timing envelope. It no longer separately extracts later TCL auxiliary/full frames from the same capture. When a capture contains several independently meaningful messages, only the library-selected message contributes decoded fields, while raw learning/replay retains the entire captured envelope. Partial-state field checks remain so settings-only messages cannot fabricate fresh power/temperature observations.

Before encoding an AC command, the transmitter processes any completed remote capture and passes previous state to the encoder when the protocol and remote model match. The encoder controls carrier timing and repeats. The receiver stays paused through the 100 ms echo guard. The transmit log includes the selected remote model as well as protocol, mode, temperature and GPIO.

`IR_TRANSMITTED` confirms a firmware send attempt, not LED emission or physical AC response. Receiving a named protocol and updating the app does not prove that a generated command matches a particular AC model. To diagnose compatibility, compare `Captured IR`, `Decoded remote state` (including model), and `IR transmitted` at the same settings. Use a second receiver to inspect the transmitted waveform because the sending board pauses its own receiver. Unknown families are never replaced with a guessed encoder.

Protocol detection waits for a decoded signal. Raw IR learning still accepts substantial undecoded captures. Undecoded captures print the original `IR raw timings (us)` after `Captured IR` in Serial Monitor at 115200 baud. Set `IR_DEBUG_RAW` to false when this diagnostic output is no longer needed.

After uploading the matching sketch, use the physical remote to test power and temperature capture. Then issue a command from EcoTrack and confirm the AC responds. Repeat on each controller.

## Multi-brand learning and transmitter diagnostics

Open Serial Monitor at **115200 baud**, select **Newline**, and keep the controller in its awake operating window. These commands are handled locally; no test transmits automatically at boot and no diagnostic creates a cloud acknowledgement or claims that the AC is operating.

| Command | Action |
| --- | --- |
| `ir-help` | Show the diagnostic commands |
| `ir-test` | Send five 10 ms bursts of 38 kHz carrier with 40 ms gaps, then return GPIO5 LOW. Check the LED with an IR-sensitive camera or a scope; this is not an AC command. |
| `ir-learn 38` | Arm a 15-second window for the next complete capture from any protocol, including UNKNOWN, and explicitly select 38 kHz for replay. Use the remote's verified carrier; integer values from 30 to 60 kHz are accepted. |
| `ir-replay` | Within two minutes, replay the captured mark/space timings once at the selected carrier and 50% duty. Internal gaps and subframes within that capture are retained. |

To test any AC remote: enter `ir-learn 38` if its carrier is known to be 38 kHz, point its working remote at GPIO4's receiver and press one command. Prevent the original remote's light from reaching the AC so replay can cause an observable change. Wait for `IR learned`, aim the bare LED at the AC's receiver window, then enter `ir-replay`. Observe the physical response and compare with the equivalent app command. A working replay with a failing app command points toward the selected profile or generated command and warrants comparing them. The same learning steps apply to Samsung, Daikin, Gree, Midea, TCL and other captured signals; learning is not gated on a TCL label.

The receiver captures a **demodulated envelope**, not the original carrier frequency or duty cycle. `ir-learn` therefore requires an explicit carrier choice; 38 kHz is not assumed correct for every AC. The present receiver's own frequency sensitivity also limits what it can capture. Raw replay does not validate an UNKNOWN signal's protocol/checksum or infer its meaning.

This local replay slot is temporary and used once. It is separate from the app's stored-code catalog and does not add automatic raw fallback to app commands. Normal app temperature/mode controls still require a supported exact profile. Unsupported profiles continue returning an error rather than receiving a guessed command.

Capture limits: 2048 receiver entries (up to 2047 mark/space durations), 50 ms idle timeout, at least 24 durations, at most 1.5 seconds total captured duration, and at most 60 ms per mark. Overflowed, repeat-only, stale, zero-duration and oversized captures are refused. Frames separated by more than the receiver's idle timeout are separate captures; this tool does not combine them into a complete multi-message button press. Long spaces are retained without 16-bit microsecond truncation. The RX/TX mutex, receiver pause and 100 ms echo guard protect all transmissions; commands are refused while IR is asleep or disabled. No change to the existing schedule or cloud AC confirmations is made by a diagnostic.

The old `tcl-learn` and `tcl-replay` commands have been removed. Use the same `ir-learn`/`ir-replay` pair for every brand. Protocol names still appear in the capability catalog and field-validity rules because different wire formats encode different fields; these rules do not restrict which signals the shared decoder attempts.

Software does not change the peak LED current set by 3V3, R6 and the transistor. Keep the 220 ohm LED resistor and 1 kohm base resistor installed for these tests. Successful compilation and a send log do not verify wiring, range or AC compatibility.

## Upload and compile

Use **Heltec Wireless Stick Lite(V3)** from Arduino ESP32 core **3.3.12**, ArduinoJson **7.x**, and IRremoteESP8266 **2.9.0**.

For Arduino IDE, open the matching `.ino` inside its `device_1` or `device_2` folder, select that board and its connected USB port, then Verify and Upload. Keep **Erase All Flash Before Sketch Upload disabled** to preserve saved pairing and queued records. After upload, open Serial Monitor at 115200 baud with Newline and confirm firmware `cloud-ir-device-2.26-wifi` appears. Pair through EcoTrack if this is a new board; no Wi-Fi credentials are embedded in either sketch.

For command-line compilation:

```powershell
arduino-cli compile --fqbn esp32:esp32:heltec_wireless_stick_lite_V3 firmware/heltec_dual_ir_charge/device_1
arduino-cli compile --fqbn esp32:esp32:heltec_wireless_stick_lite_V3 firmware/heltec_dual_ir_charge/device_2
```
