// EcoTrack ESP32-S3 IR control and battery monitoring. No hardcoded Wi-Fi credentials.
// Standalone EcoTrack firmware for Device 2. Both IR modules are enabled.
// Arduino ESP32 core 3.3.12, ArduinoJson 7, IRremoteESP8266 2.9.0.
// Board: Heltec Wireless Stick Lite(V3), ESP32 core 3.3.12.
// Receiver DAT=GPIO4; GPIO5 -> 1k -> 2N2222 base, 10k base-to-GND.
// Heltec 3V3 -> 220 ohm -> bare IR LED anode; cathode -> collector; emitter -> GND.
// Receiver VCC also uses Heltec 3V3. Its supply and DAT must be 3.3V compatible.
// Battery: raw 1S VBAT+ -> 100k -> GPIO2 -> 100k -> GND. No TP4056 status input.
// GPIO6 blue shows awake power and turns OFF at a published estimate of 20% or lower.
// GPIO7 red turns ON at a published estimate of 20% or lower while the board is awake.
// A switch-on boot enables IR processing in setup; the saved window
// resumes after one bounded manual session so the switch always starts the device.
// The percentage is latched from a smoothed pack voltage, is only published after
// several agreeing readings, and survives a power cycle in NVS.
// Both indicators are off during scheduled sleep. App percentage is smoothed separately.
// Ve/Vext is UNUSED and GPIO36 stays HIGH (off). Modules use the fixed 3V3 rail.
// Deep sleep holds IR TX LOW and LEDs off; the receiver remains powered on 3V3.
// Keep the shield's switched 5V supply ON for the ESP32 RTC to wake on schedule.
// Measured temperature is excluded; GPIO47 and GPIO48 are not used by this sketch.
// IR transmission does not prove measured AC power.
// Bluetooth: encrypted Just Works pairing and bonding, with no six-digit PIN.
#include <WiFi.h>
#include <math.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <Preferences.h>
#include <BLEDevice.h>
#include <BLEServer.h>
#include <BLEUtils.h>
#include <BLESecurity.h>
#include <ArduinoJson.h>
#include <IRrecv.h>
#include <IRsend.h>
#include <IRutils.h>
#include <IRac.h>
#include <ir_Tcl.h>
#include <ir_Fujitsu.h>
#include <freertos/queue.h>
#include <freertos/semphr.h>
#include <freertos/task.h>
#include <esp_sleep.h>
#include <driver/gpio.h>
#include <initializer_list>
#include <mbedtls/base64.h>
#include <time.h>
#include <sys/time.h>
// Persistent measurement queue is embedded below: this is a single-file sketch.
#include <Arduino.h>
#include <ArduinoJson.h>
#include <LittleFS.h>
#include <esp_partition.h>
#include <vector>
#include <algorithm>

// Each fully flushed file is one immutable, CRC-checked reading. Atomic rename
// commits append; only an explicit cloud acknowledgement may remove a reading.
class TelemetryOutbox {
 public:
  static constexpr size_t CAPACITY = 1024;
  struct Identity { uint32_t boot, sequence; };
  bool ready = false, recovering = false;
  String error;
  std::vector<Identity> entries;

  bool begin() {
    if (!LittleFS.begin(false)) {
      // Initialize only a provably erased partition. Never format existing data
      // after a mount/corruption failure.
      const esp_partition_t *part = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_SPIFFS, "spiffs");
      bool erased = part != nullptr; uint8_t bytes[256];
      for (size_t at = 0; erased && at < part->size; at += sizeof(bytes)) {
        size_t amount = (part->size - at < sizeof(bytes) ? part->size - at : sizeof(bytes));
        if (esp_partition_read(part, at, bytes, amount) != ESP_OK) { erased = false; break; }
        for (size_t i = 0; i < amount; i++) if (bytes[i] != 0xff) { erased = false; break; }
      }
      if (!erased || !LittleFS.format() || !LittleFS.begin(false)) {
        error = "Measurement storage unavailable; existing flash was preserved."; return false;
      }
    }
    if (!LittleFS.exists("/telemetry") && !LittleFS.mkdir("/telemetry")) {
      error = "Measurement queue folder unavailable."; return false;
    }
    recoveryFolder = LittleFS.open("/telemetry");
    if (!recoveryFolder || !recoveryFolder.isDirectory()) { error = "Measurement queue unavailable."; return false; }
    recovering = true; return true;
  }

  // Recover one directory entry or interrupted write per loop. Networking and
  // battery sampling continue between steps, even with hundreds of saved files.
  void recoverStep() {
    if (!recovering) return;
    if (recoveryFolder) {
      File file = recoveryFolder.openNextFile();
      if (file) {
        String name = file.name(); name = name.substring(name.lastIndexOf('/') + 1);
        if (name.endsWith(".tmp")) recoveryFiles.push_back(String("/telemetry/") + name);
        else { Identity item; if (identity(name, item)) entries.push_back(item); }
        file.close(); return;
      }
      recoveryFolder.close();
    }
    if (recoveryIndex < recoveryFiles.size()) {
      const String &temporary = recoveryFiles[recoveryIndex++];
      JsonDocument envelope; File file = LittleFS.open(temporary, "r");
      bool valid = readEnvelope(file, envelope);
      if (file) file.close();
      String final = temporary.substring(0, temporary.length() - 4) + ".json";
      Identity item;
      if (valid && !LittleFS.exists(final) && identity(final.substring(final.lastIndexOf('/') + 1), item) && LittleFS.rename(temporary, final)) entries.push_back(item);
      return;
    }
    std::sort(entries.begin(), entries.end(), [](const Identity &a, const Identity &b) { return a.boot == b.boot ? a.sequence < b.sequence : a.boot < b.boot; });
    recoveryFiles.clear(); recovering = false; ready = true;
  }

  size_t pending() const { return entries.size(); }
  bool append(JsonDocument &reading, uint32_t boot, uint32_t sequence) {
    if (!ready) return false;
    if (storageFull || entries.size() >= CAPACITY || LittleFS.totalBytes() < LittleFS.usedBytes() + 32768) {
      storageFull = true;
      error = "Measurement queue full; unconfirmed readings retained."; return false;
    }
    Identity item{boot, sequence}; String final = filename(item), temporary = final.substring(0, final.length() - 5) + ".tmp";
    if (LittleFS.exists(final)) { error = "Measurement identity already queued."; return false; }
    JsonDocument envelope; envelope["reading"].set(reading.as<JsonVariantConst>());
    String payload; serializeJson(envelope["reading"], payload); envelope["crc"] = checksum(payload);
    File file = LittleFS.open(temporary, "w");
    if (!file) { error = "Unable to persist measurement."; return false; }
    const size_t expected = measureJson(envelope), written = serializeJson(envelope, file);
    file.flush(); file.close();
    if (written != expected || !LittleFS.rename(temporary, final)) { error = "Measurement write was not confirmed."; return false; }
    entries.push_back(item); error = ""; return true;
  }

  size_t batch(JsonArray readings, size_t limit = 20) {
    if (!ready) return 0;
    for (size_t i = readings.size(); i < entries.size() && i < limit; i++) {
      JsonDocument envelope; File file = LittleFS.open(filename(entries[i]), "r");
      bool valid = readEnvelope(file, envelope);
      if (file) file.close();
      if (!valid || envelope["reading"]["sequence"].as<uint32_t>() != entries[i].sequence) {
        error = "Stored measurement needs attention; unconfirmed files retained."; break;
      }
      readings.add(envelope["reading"]);
    }
    return readings.size();
  }

  bool acknowledge(JsonArrayConst sent, JsonArrayConst acknowledged) {
    // A malformed or partial response never erases a queued reading.
    if (sent.size() != acknowledged.size()) { error = "Measurement acknowledgement incomplete."; return false; }
    for (size_t i = 0; i < sent.size(); i++) {
      if (!acknowledged[i].is<const char *>() || sent[i]["report_id"].as<String>() != acknowledged[i].as<String>()) {
        error = "Measurement acknowledgement did not match."; return false;
      }
    }
    for (size_t i = 0; i < acknowledged.size(); i++) {
      if (entries.empty() || !LittleFS.remove(filename(entries.front()))) {
        error = "Delivered measurement could not be removed locally; retry is safe."; return false;
      }
      entries.erase(entries.begin()); storageFull = false;
    }
    error = ""; return true;
  }
 private:
  File recoveryFolder;
  std::vector<String> recoveryFiles;
  size_t recoveryIndex = 0;
  bool storageFull = false;
  static String filename(const Identity &item) {
    char name[48]; snprintf(name, sizeof(name), "/telemetry/%010lu-%010lu.json", (unsigned long)item.boot, (unsigned long)item.sequence); return String(name);
  }
  static bool identity(const String &name, Identity &result) {
    unsigned long boot, sequence; char extra;
    if (name.length() != 26 || sscanf(name.c_str(), "%10lu-%10lu.json%c", &boot, &sequence, &extra) != 2) return false;
    result = {uint32_t(boot), uint32_t(sequence)}; return true;
  }
  static uint32_t checksumBytes(const char *value, size_t length) {
    uint32_t crc = 0xffffffff;
    for (size_t i = 0; i < length; i++) { crc ^= uint8_t(value[i]); for (int bit = 0; bit < 8; bit++) crc = (crc >> 1) ^ (0xedb88320UL & (0UL - (crc & 1))); }
    return ~crc;
  }
  static uint32_t checksum(const String &value) {
    return checksumBytes(value.c_str(), value.length());
  }
  static bool check(JsonDocument &envelope, const String &encoded) {
    if (!envelope["reading"].is<JsonObject>() || !envelope["crc"].is<uint32_t>() || envelope.size() != 2) return false;
    // Hash the exact immutable bytes written by append(). Re-serializing a
    // parsed float/double can change its decimal spelling and falsely fail CRC.
    const char prefix[] = "{\"reading\":";
    const size_t first = sizeof(prefix) - 1;
    const int last = encoded.lastIndexOf(",\"crc\":");
    if (!encoded.startsWith(prefix) || last < (int)first) return false;
    return checksumBytes(encoded.c_str() + first, last - first) == envelope["crc"].as<uint32_t>();
  }
  bool readEnvelope(File &file, JsonDocument &envelope) {
    if (!file) return false;
    const size_t expected = file.size();
    String encoded;
    if (!encoded.reserve(expected)) return false;
    char buffer[128];
    while (encoded.length() < expected) {
      const size_t wanted = min(sizeof(buffer), expected - encoded.length());
      const int amount = file.read((uint8_t *)buffer, wanted);
      if (amount <= 0 || !encoded.concat(buffer, amount)) return false;
    }
    return !deserializeJson(envelope, encoded) && check(envelope, encoded);
  }
};




static bool peripheralsAwake = false;
// Declared here because the battery latch persists its smoothing seed in NVS.
Preferences prefs;

// BEGIN REAL BATTERY SOURCE
// External 100k/100k divider on GPIO2 / ADC1_CH1: VBAT = VADC * 2.
// GPIO37 only holds the UNUSED on-board battery divider off; BAT stays unplugged.
// Capacity below is a configuration estimate: adjust to the actual parallel cells.
constexpr uint8_t POWER_BLUE_LED_PIN = 6;
constexpr uint8_t BATTERY_RED_LED_PIN = 7;
constexpr uint8_t BATTERY_ADC_PIN = 2;
constexpr uint8_t ONBOARD_BATTERY_ADC_CONTROL_PIN = 37;

// Set a verified free GPIO only after connecting a 3.3 V-compatible charger
// status interface. Leave -1 when unwired. This is separate from the VBAT ADC.
constexpr int CHARGER_STATUS_PIN = -1;
constexpr int CHARGER_STATUS_ACTIVE_LEVEL = LOW;
constexpr uint32_t CHARGER_STATUS_DEBOUNCE_MS = 500UL;
int chargerStatusLevel = -1;
uint32_t chargerStatusChangedAtMs = 0;

void sampleChargerStatus(uint32_t now) {
  if (CHARGER_STATUS_PIN < 0) return;
  const int level = digitalRead(CHARGER_STATUS_PIN);
  if (level != chargerStatusLevel) {
    chargerStatusLevel = level;
    chargerStatusChangedAtMs = now;
  }
}
constexpr uint16_t BATTERY_CAPACITY_MAH = 5200;
constexpr float BATTERY_DIVIDER_RATIO = 2.0f;
// Compare the reported pack voltage with a multimeter at the pack terminals.
// Single point: gain = meter volts / uncalibrated reported volts, offset = 0.
// For a two-point fit, apply gain and offset after the nominal divider ratio.
constexpr float BATTERY_VOLTAGE_CALIBRATION_GAIN = 1.0f;
constexpr float BATTERY_VOLTAGE_CALIBRATION_OFFSET_V = 0.0f;
constexpr uint32_t BATTERY_SAMPLE_PERIOD_MS = 2000UL;
// Allow the high-impedance divider/filter to settle before the sample window.
constexpr uint32_t BATTERY_ADC_SETTLE_MS = 250UL;
constexpr uint32_t BATTERY_SAMPLE_SPACING_MS = 5UL;
constexpr uint8_t BATTERY_SAMPLE_COUNT = 16;
constexpr uint32_t BATTERY_SNAPSHOT_MAX_AGE_MS = 6000UL;
constexpr int BATTERY_LOW_LED_PERCENT = 20;
// A published percentage needs eight consecutive agreeing snapshots (about 16 s)
// after the pack voltage is smoothed, so load spikes cannot move it. The value is
// then latched in NVS, so a switch-off/switch-on does not re-derive a different
// number from one sagged reading taken while Wi-Fi and Bluetooth start up.
constexpr uint8_t BATTERY_CONFIRM_SAMPLES = 8;
constexpr float BATTERY_FILTER_ALPHA = 0.20f;
// A seed that differs from the live pack by more than this is stale (pack changed
// or cell replaced) and is discarded instead of dragging the estimate.
constexpr float BATTERY_SEED_MAX_DELTA_V = 0.60f;
static_assert(BATTERY_VOLTAGE_CALIBRATION_GAIN > 0.0f, "Battery calibration gain must be positive.");
static_assert(BATTERY_SAMPLE_COUNT > 2, "Trimmed battery average needs at least three samples.");

// Approximate ordinary 1S Li-ion rest-voltage curve, not a fuel gauge.
// Unknown cell chemistry, temperature, load and recent charging affect accuracy.
constexpr float BATTERY_CURVE_VOLTS[] = {3.00f, 3.30f, 3.50f, 3.60f, 3.70f, 3.80f, 3.90f, 4.00f, 4.10f, 4.20f};
constexpr int BATTERY_CURVE_PERCENT[] = {0, 5, 10, 20, 40, 60, 75, 85, 95, 100};
static float measuredBatteryVoltage = NAN;
static int measuredBatteryPercent = -1;
static uint32_t batterySnapshotMs = 0;
static int reportedBatteryPercent = -1;
static int batteryCandidatePercent = -1;
static uint8_t batteryCandidateCount = 0;
static bool batterySuspended = true;
static bool batteryCollecting = false;
static uint32_t batteryCycleStartedMs = 0;
static uint32_t batteryLastSampleMs = 0;
static uint8_t batterySampleCount = 0;
static uint32_t batterySampleSumMv = 0;
static uint32_t batterySampleMinMv = 0;
static uint32_t batterySampleMaxMv = 0;
// Smoothed pack voltage, seeded from NVS so a power cycle does not jump.
static float filteredBatteryVoltage = NAN;
static bool batteryVoltageSeeded = false;
static uint32_t lastBatteryDiagnosticMs = 0;

int estimateBatteryPercent(float volts) {
  if (!isfinite(volts)) return -1;
  if (volts <= BATTERY_CURVE_VOLTS[0]) return 0;
  for (size_t i = 1; i < 10; i++) {
    if (volts <= BATTERY_CURVE_VOLTS[i]) {
      const float fraction = (volts - BATTERY_CURVE_VOLTS[i - 1]) / (BATTERY_CURVE_VOLTS[i] - BATTERY_CURVE_VOLTS[i - 1]);
      return int(lroundf(BATTERY_CURVE_PERCENT[i - 1] + fraction * (BATTERY_CURVE_PERCENT[i] - BATTERY_CURVE_PERCENT[i - 1])));
    }
  }
  return 100;
}

float batteryVoltage() {
  if (!peripheralsAwake || batterySuspended || !isfinite(measuredBatteryVoltage) ||
      uint32_t(millis() - batterySnapshotMs) > BATTERY_SNAPSHOT_MAX_AGE_MS) return NAN;
  return measuredBatteryVoltage;
}

void saveBatteryLatch() {
  // Two NVS writes per published change, never one per sample.
  if (isfinite(filteredBatteryVoltage)) prefs.putFloat("bat2volt", filteredBatteryVoltage);
  if (reportedBatteryPercent >= 0) prefs.putInt("bat2pct", reportedBatteryPercent);
}

void restoreBatteryLatch() {
  // Called before the first LED write so a switch-on shows the last estimate.
  // Separate keys prevent reuse of estimates from the old GPIO1 / x4.9 wiring.
  const int stored = prefs.getInt("bat2pct", -1);
  reportedBatteryPercent = (stored >= 0 && stored <= 100) ? stored : -1;
  const float seed = prefs.getFloat("bat2volt", NAN);
  batteryVoltageSeeded = isfinite(seed) && seed >= 2.50f && seed <= 4.35f;
  filteredBatteryVoltage = batteryVoltageSeeded ? seed : NAN;
  batteryCandidateCount = 0;
  batteryCandidatePercent = -1;
}

void updateReportedBatteryPercent(int percent) {
  if (percent < 0) {
    batteryCandidateCount = 0;
    batteryCandidatePercent = -1;
    return;
  }
  // Require a stable window, allowing two percentage points of ADC noise on
  // the first estimate. Later changes still require sustained direction.
  if (reportedBatteryPercent < 0) {
    if (batteryCandidateCount && abs(percent - batteryCandidatePercent) <= 2) batteryCandidateCount++;
    else { batteryCandidatePercent = percent; batteryCandidateCount = 1; }
    if (batteryCandidateCount >= BATTERY_CONFIRM_SAMPLES) {
      reportedBatteryPercent = batteryCandidatePercent;
      batteryCandidateCount = 0;
      saveBatteryLatch();
    }
    return;
  }
  if (percent == reportedBatteryPercent) {
    batteryCandidateCount = 0;
    return;
  }
  // Confirm several readings in the same direction. Keep the closest of
  // those readings to avoid making one voltage spike look like a charge jump.
  const bool rising = percent > reportedBatteryPercent;
  if (!batteryCandidateCount || rising != (batteryCandidatePercent > reportedBatteryPercent)) {
    batteryCandidatePercent = percent;
    batteryCandidateCount = 1;
  } else {
    batteryCandidatePercent = rising ? min(batteryCandidatePercent, percent) : max(batteryCandidatePercent, percent);
    batteryCandidateCount++;
  }
  if (batteryCandidateCount >= BATTERY_CONFIRM_SAMPLES) {
    reportedBatteryPercent = batteryCandidatePercent;
    batteryCandidateCount = 0;
    saveBatteryLatch();
  }
}

void updateBatteryLeds() {
  // Blue = awake above the low threshold, red = awake at or below it. A latched
  // percentage is known before the first ADC snapshot, so the indicators do not
  // wait for a measurement after switch-on.
  const bool low = reportedBatteryPercent >= 0 && reportedBatteryPercent <= BATTERY_LOW_LED_PERCENT;
  const bool awake = peripheralsAwake;
  digitalWrite(POWER_BLUE_LED_PIN, (awake && !low) ? HIGH : LOW);
  digitalWrite(BATTERY_RED_LED_PIN, (awake && low) ? HIGH : LOW);
}

void startBatteryMeasurement(uint32_t now) {
  batteryCycleStartedMs = now;
  batteryLastSampleMs = now;
  batterySampleCount = 0;
  batterySampleSumMv = 0;
  batterySampleMinMv = 0;
  batterySampleMaxMv = 0;
  batteryCollecting = true;
}

void finishBatteryMeasurement(float volts, uint32_t now) {
  batteryCollecting = false;
  // Preserve historical telemetry's volts contract; invalid is unknown, not 0V.
  if (isfinite(volts) && volts >= 2.50f && volts <= 4.35f) {
    // Smooth measured snapshots only; a rejected read still publishes unknown.
    const bool usableSeed = batteryVoltageSeeded && isfinite(filteredBatteryVoltage) &&
      fabsf(volts - filteredBatteryVoltage) <= BATTERY_SEED_MAX_DELTA_V;
    filteredBatteryVoltage = usableSeed
      ? filteredBatteryVoltage + BATTERY_FILTER_ALPHA * (volts - filteredBatteryVoltage)
      : volts;
    batteryVoltageSeeded = true;
    measuredBatteryVoltage = filteredBatteryVoltage;
    measuredBatteryPercent = estimateBatteryPercent(measuredBatteryVoltage);
    batterySnapshotMs = now;
    updateReportedBatteryPercent(measuredBatteryPercent);
  } else {
    measuredBatteryVoltage = NAN;
    measuredBatteryPercent = -1;
    batterySnapshotMs = now;
  }
  updateBatteryLeds();
}

void beginBatteryStatus() {
  // Set safe active configuration before releasing a hold left by deep sleep.
  pinMode(POWER_BLUE_LED_PIN, OUTPUT);
  pinMode(BATTERY_RED_LED_PIN, OUTPUT);
  digitalWrite(ONBOARD_BATTERY_ADC_CONTROL_PIN, HIGH);
  pinMode(ONBOARD_BATTERY_ADC_CONTROL_PIN, OUTPUT);
  digitalWrite(POWER_BLUE_LED_PIN, peripheralsAwake ? HIGH : LOW);
  digitalWrite(BATTERY_RED_LED_PIN, LOW);
  gpio_deep_sleep_hold_dis();
  gpio_hold_dis((gpio_num_t)POWER_BLUE_LED_PIN);
  gpio_hold_dis((gpio_num_t)BATTERY_RED_LED_PIN);
  gpio_hold_dis((gpio_num_t)ONBOARD_BATTERY_ADC_CONTROL_PIN);
  pinMode(BATTERY_ADC_PIN, INPUT);
  if (CHARGER_STATUS_PIN >= 0) {
    pinMode(CHARGER_STATUS_PIN, CHARGER_STATUS_ACTIVE_LEVEL == LOW ? INPUT_PULLUP : INPUT_PULLDOWN);
    chargerStatusLevel = -1;
  }
  analogReadResolution(12);
  // A 3.0..4.2V 1S pack puts 1500..2100mV on GPIO2. 0 dB would saturate.
  // Core 3.3.12 ignores per-pin attenuation before first ADC attachment; its
  // millivolt calibrator also uses the global default. Battery is our only ADC.
  analogSetAttenuation(ADC_11db);
  measuredBatteryVoltage = NAN;
  measuredBatteryPercent = -1;
  batterySuspended = false;
  batteryCollecting = false;
  batteryCandidateCount = 0;  // The published percentage survives a rail cycle.
  batteryCandidatePercent = -1;
  batteryCycleStartedMs = millis();
  updateBatteryLeds();
  if (peripheralsAwake) startBatteryMeasurement(batteryCycleStartedMs);
}

void updateBatteryStatus() {
  const uint32_t now = millis();
  if (!peripheralsAwake || batterySuspended) {
    if (batteryCollecting) finishBatteryMeasurement(NAN, now);
    updateBatteryLeds();
    return;
  }
  sampleChargerStatus(now);
  updateBatteryLeds();
  if (!batteryCollecting) {
    if (uint32_t(now - batteryCycleStartedMs) >= BATTERY_SAMPLE_PERIOD_MS) startBatteryMeasurement(now);
    return;
  }
  // A network/main-loop stall must not turn an old partial sample set into a
  // fresh snapshot. Discard it and wait one normal period before trying again.
  if (uint32_t(now - batteryCycleStartedMs) > BATTERY_SNAPSHOT_MAX_AGE_MS) {
    finishBatteryMeasurement(NAN, now);
    batteryCycleStartedMs = now;
    return;
  }
  if (uint32_t(now - batteryCycleStartedMs) < BATTERY_ADC_SETTLE_MS) return;
  if (batterySampleCount > 0 && uint32_t(now - batteryLastSampleMs) < BATTERY_SAMPLE_SPACING_MS) return;
  batteryLastSampleMs = now;
  // Raw reading is only a rail check. Voltage comes from the calibrated API.
  const uint16_t raw = analogRead(BATTERY_ADC_PIN);
  const uint32_t pinMv = analogReadMilliVolts(BATTERY_ADC_PIN);
  const float sampleVolts = (float(pinMv) * BATTERY_DIVIDER_RATIO / 1000.0f) * BATTERY_VOLTAGE_CALIBRATION_GAIN + BATTERY_VOLTAGE_CALIBRATION_OFFSET_V;
  // Reject the whole cycle on any dropout/saturation/out-of-range sample. Do not
  // average failed reads into a believable percentage or keep an old value.
  if (raw == 0 || raw >= 4095 || pinMv == 0 || pinMv >= 3100 ||
      !isfinite(sampleVolts) || sampleVolts < 2.50f || sampleVolts > 4.35f) {
    if (uint32_t(now - lastBatteryDiagnosticMs) >= 10000UL) {
      lastBatteryDiagnosticMs = now;
      Serial.printf("Battery ADC rejected: raw %u, pin %lu mV, pack %.3f V\n", raw, (unsigned long)pinMv, sampleVolts);
    }
    finishBatteryMeasurement(NAN, now);
    return;
  }
  batterySampleSumMv += pinMv;
  if (batterySampleCount == 0 || pinMv < batterySampleMinMv) batterySampleMinMv = pinMv;
  if (batterySampleCount == 0 || pinMv > batterySampleMaxMv) batterySampleMaxMv = pinMv;
  batterySampleCount++;
  if (batterySampleCount < BATTERY_SAMPLE_COUNT) return;
  // Remove one smallest and one largest valid reading, then publish one snapshot.
  const float averagePinMv = float(batterySampleSumMv - batterySampleMinMv - batterySampleMaxMv) / float(BATTERY_SAMPLE_COUNT - 2);
  const float volts = (averagePinMv * BATTERY_DIVIDER_RATIO / 1000.0f) * BATTERY_VOLTAGE_CALIBRATION_GAIN + BATTERY_VOLTAGE_CALIBRATION_OFFSET_V;
  finishBatteryMeasurement(volts, now);
}

// Finish a short real ADC window before a blocking HTTPS heartbeat can starve
// its 16 spaced samples. This waits at most about 350 ms, never for networking.
void prepareBatterySnapshot() {
  if (!peripheralsAwake || batterySuspended) return;
  updateBatteryStatus();
  if (!batteryCollecting && !isfinite(batteryVoltage())) startBatteryMeasurement(millis());
  const uint32_t started = millis();
  const uint32_t budget = BATTERY_ADC_SETTLE_MS + BATTERY_SAMPLE_COUNT * BATTERY_SAMPLE_SPACING_MS + 20UL;
  while (batteryCollecting && uint32_t(millis() - started) < budget) {
    updateBatteryStatus();
    if (batteryCollecting) delay(BATTERY_SAMPLE_SPACING_MS);
  }
}

void writeBatteryStatus(JsonObject config) {
  const float volts = batteryVoltage();
  if (isfinite(volts)) {
    config["battery_voltage"] = volts;
    if (reportedBatteryPercent >= 0) config["battery_percent_estimate"] = reportedBatteryPercent;
    else config["battery_percent_estimate"] = nullptr;
  } else {
    config["battery_voltage"] = nullptr;
    config["battery_percent_estimate"] = nullptr;
  }
  config["battery_charging"] = nullptr;
  config["battery_charge_state"] = nullptr;
  if (CHARGER_STATUS_PIN >= 0 && peripheralsAwake && !batterySuspended && isfinite(volts)) {
    const uint32_t now = millis();
    sampleChargerStatus(now);
    if (uint32_t(now - chargerStatusChangedAtMs) >= CHARGER_STATUS_DEBOUNCE_MS) {
      const bool charging = chargerStatusLevel == CHARGER_STATUS_ACTIVE_LEVEL;
      config["battery_charging"] = charging;
      // A single inactive CHRG output cannot distinguish full from unplugged.
      if (charging) config["battery_charge_state"] = "charging";
    }
  }
  config["battery_source"] = "adc";
  config["battery_capacity_mah"] = BATTERY_CAPACITY_MAH;
}

void holdBatteryLeds() {
  // Sleep indicators are always off, including a sleep transition from 100%.
  digitalWrite(POWER_BLUE_LED_PIN, LOW);
  digitalWrite(BATTERY_RED_LED_PIN, LOW);
  gpio_hold_en((gpio_num_t)POWER_BLUE_LED_PIN);
  gpio_hold_en((gpio_num_t)BATTERY_RED_LED_PIN);
  gpio_deep_sleep_hold_en();
}

void suspendBatteryStatus() {
  batterySuspended = true;
  batteryCollecting = false;
  batteryCandidateCount = 0;  // The published percentage survives a sleep/rail cycle.
  batteryCandidatePercent = -1;
  measuredBatteryVoltage = NAN;
  measuredBatteryPercent = -1;
  digitalWrite(ONBOARD_BATTERY_ADC_CONTROL_PIN, HIGH);
  pinMode(BATTERY_ADC_PIN, INPUT);
  // External sensing is passive and remains connected during sleep.
  // Only the UNUSED on-board divider is disabled by GPIO37.
  gpio_hold_en((gpio_num_t)ONBOARD_BATTERY_ADC_CONTROL_PIN);
  holdBatteryLeds();
}
// END REAL BATTERY SOURCE

constexpr uint16_t IR_RX_PIN = 4;  // Receiver OUT.
constexpr uint16_t IR_TX_PIN = 5;  // 1k series resistor to the 2N2222 base.
constexpr uint8_t VEXT_CONTROL_PIN = 36;  // UNUSED Ve rail; keep HIGH/off.
constexpr uint32_t PERIPHERAL_SETTLE_MS = 100;  // Receiver startup after power-on.
constexpr bool IR_TX_ENABLED = true;  // Set false while no transmitter is wired.
constexpr bool IR_TX_INVERTED = false;  // 2N2222 low-side driver: HIGH = LED on.
constexpr int16_t IR_AC_MODEL = -1;  // Protocol-specific model; detected model takes priority.
static_assert(!IR_TX_ENABLED || IR_TX_PIN != IR_RX_PIN, "Receiver and transmitter need separate GPIOs.");
static_assert(CHARGER_STATUS_PIN == -1 || GPIO_IS_VALID_GPIO(CHARGER_STATUS_PIN),
              "Charger status must be -1 or a valid ESP32-S3 GPIO.");
static_assert(CHARGER_STATUS_PIN != IR_RX_PIN && CHARGER_STATUS_PIN != IR_TX_PIN &&
              CHARGER_STATUS_PIN != VEXT_CONTROL_PIN && CHARGER_STATUS_PIN != BATTERY_ADC_PIN &&
              CHARGER_STATUS_PIN != ONBOARD_BATTERY_ADC_CONTROL_PIN && CHARGER_STATUS_PIN != POWER_BLUE_LED_PIN &&
              CHARGER_STATUS_PIN != BATTERY_RED_LED_PIN, "Charger status needs its own GPIO.");
constexpr long UTC_OFFSET_SECONDS = 8 * 3600;
constexpr uint32_t CLOUD_POLL_MS = 2000;
constexpr uint32_t RECHECK_SLEEP_SECONDS = 900;
constexpr uint32_t CLOCK_SAVE_PERIOD_MS = 120000UL;  // Persist the wall clock for the next switch-on.
constexpr uint32_t SWITCH_ON_OVERRIDE_MAX_SECONDS = 3600UL;  // One bounded manual session.
constexpr char SERVICE_UUID[] = "4fafc201-1fb5-459e-8fcc-c5c9c331914b";
constexpr char INFO_UUID[] = "beb5483e-36e1-4688-b7f5-ea07361b26a8";
constexpr char WIFI_UUID[] = "1c95d5e3-d8f7-413a-bf3d-7a2e5d7be87e";
constexpr char VERSION[] = "cloud-ir-device-2.26-wifi";
constexpr char SKETCH_LABEL[] = "Device 2";
constexpr char CAPTURE_UUID[] = "b80301f3-639c-4eaf-bcc0-537759229321";

constexpr uint16_t IR_CAPTURE_BUFFER = 2048;
constexpr uint8_t IR_LEADING_PAIR_SKIP = 2;
constexpr uint8_t IR_RECOVERY_PAIR_SKIP = 8;
constexpr uint8_t IR_RECOVERY_TOLERANCE = 30;
constexpr uint16_t IR_RECOVERY_NOISE_US = 50;
constexpr uint32_t IR_TX_ECHO_GUARD_MS = 100;
constexpr uint16_t IR_LEARN_UNKNOWN_MIN_TIMINGS = 24;
constexpr uint32_t IR_LEARNING_WINDOW_MS = 6000UL;
constexpr bool IR_DEBUG_RAW = true;  // Print original timings for signals that remain undecoded.
IRrecv receiver(IR_RX_PIN, IR_CAPTURE_BUFFER, 50, false);
IRac transmitter(IR_TX_PIN, IR_TX_INVERTED);
stdAc::state_t lastAcState;
bool haveLastAcState = false;
decode_results decoded;
struct IrCapturedFrame {
  decode_results packet;
  uint16_t ticks[IR_CAPTURE_BUFFER];
  uint32_t sequence, capturedMs;
  uint64_t epochMs;
};
SemaphoreHandle_t irCaptureMutex = nullptr;
QueueHandle_t irFullQueue = nullptr, irLatestQueue = nullptr;
TaskHandle_t irCaptureTaskHandle = nullptr;
uint32_t publishedCaptureSequence = 0;
void processIrFrame(const IrCapturedFrame &capture);
void captureCompletedIr();
void rememberRawDiagnosticCapture(const decode_results &packet, uint32_t capturedMs);
void takeQueuedIrFrames();
void processQueuedIrFrames();
bool isLearnableIrFrame(bool recognized, uint16_t timings);
BLECharacteristic *infoCharacteristic = nullptr;
// One heap-allocated setup document; the Bluetooth callback must not place a
// two-kilobyte buffer on its own stack.
QueueHandle_t provisionQueue;
portMUX_TYPE infoMutex = portMUX_INITIALIZER_UNLOCKED;
char infoCache[512] = "{}";
// The desktop parses this document as JSON, so a truncated value is a failed
// setup. Keep it below the cache with room for the terminator.
constexpr size_t BLE_INFO_MAX_BYTES = 480;
char captureCache[512] = "{\"sequence\":0}";
volatile bool bluetoothConnected = false;
volatile bool advertiseAgain = false;
String deviceId, hardwareMac, registryId, ssid, password, projectUrl, publicKey, deviceToken;
String requestId, wifiStatus = "unconfigured", cloudStatus = "unconfigured", lastError;
String provisionFailureFor, provisionFailureMessage;
String latestCapture, latestRecognizedCapture, latestDecodedCapture, pendingAck, completedCommand, learningId;
bool learningProtocolOnly = false;
String wakeTime, sleepTime;
bool captureDirty = false, saveCloudAfterVerify = false;
uint32_t wifiStarted = 0, lastReconnect = 0, lastCloudPoll = 0, learningDeadline = 0;
uint32_t learningStartedMs = 0;
uint64_t learningRequestedAtEpochMs = 0;
uint32_t bootCount = 0, reportSequence = 1, lastReportMs = 0, lastSleepCheckMs = 0;
uint32_t intervalMs = 5000, lastStatusPrint = 0, captureSequence = 0;
uint32_t lastClockSaveMs = 0;
TelemetryOutbox telemetryOutbox;
String telemetryUploadError, lastMeasurementAt;
uint32_t missedMeasurements = 0;
bool cloudHeartbeatConfirmed = false, telemetryStorageStarted = false;
uint32_t lastTelemetryAttemptMs = 0, telemetryRetryMs = 0, telemetryLastPollMs = 0;
JsonDocument telemetryDeliveryRequest;
String telemetryBatchRegistry;
constexpr size_t TELEMETRY_UPLOAD_BATCH = 4;
void updatePeripheralSchedule();

bool clockReady() { return time(nullptr) > 1700000000; }

void saveClockEstimate() {
  // One small NVS write every few minutes: a switch-on boot can then estimate
  // the time well enough for TLS and the cloud session, and SNTP corrects it.
  lastClockSaveMs = millis();
  const time_t now = time(nullptr);
  if (!clockReady()) return;
  const uint32_t stamp = (uint32_t)now;
  if (prefs.getUInt("clock", 0) == stamp) return;
  prefs.putUInt("clock", stamp);
}

void restoreClockEstimate() {
  const uint32_t stored = prefs.getUInt("clock", 0);
  if (stored <= 1700000000UL) return;
  timeval restored;
  restored.tv_sec = (time_t)stored;
  restored.tv_usec = 0;
  settimeofday(&restored, nullptr);
}

void setIrPinsInactive() {
  // The 3V3 supply remains on. Drive the transistor OFF instead of floating TX.
  // Preload the inactive level before releasing a previous deep-sleep pad hold.
  digitalWrite(IR_TX_PIN, IR_TX_INVERTED ? HIGH : LOW);
  pinMode(IR_TX_PIN, OUTPUT);
  gpio_hold_dis((gpio_num_t)IR_TX_PIN);
  gpio_hold_dis((gpio_num_t)IR_RX_PIN);
  pinMode(IR_RX_PIN, INPUT);
  gpio_pullup_dis((gpio_num_t)IR_RX_PIN); gpio_pulldown_dis((gpio_num_t)IR_RX_PIN);
  gpio_pullup_dis((gpio_num_t)IR_TX_PIN); gpio_pulldown_dis((gpio_num_t)IR_TX_PIN);
}
void beginPeripheralPowerOff() {
  // First setup action: LED driver OFF, including intermediate timer wakes.
  // Ve is unused; holding GPIO36 HIGH never switches the fixed 3V3 supply.
  gpio_set_level((gpio_num_t)VEXT_CONTROL_PIN, HIGH);
  pinMode(VEXT_CONTROL_PIN, OUTPUT);
  gpio_hold_dis((gpio_num_t)VEXT_CONTROL_PIN);
  gpio_deep_sleep_hold_dis();
  digitalWrite(VEXT_CONTROL_PIN, HIGH);
  setIrPinsInactive();
}
bool setPeripheralsAwake(bool awake) {
  if (peripheralsAwake == awake) return true;
  if (!irCaptureMutex || xSemaphoreTake(irCaptureMutex, pdMS_TO_TICKS(1000)) != pdTRUE) return false;
  // Both transitions own the same mutex as receive/decode/transmit. The capture
  // task can never be suspended while it owns that mutex.
  if (awake) {
    delay(PERIPHERAL_SETTLE_MS);
    if (IR_TX_ENABLED) {
      digitalWrite(IR_TX_PIN, IR_TX_INVERTED ? HIGH : LOW);
      pinMode(IR_TX_PIN, OUTPUT);
    }
    receiver.enableIRIn();
    peripheralsAwake = true;
    lastReportMs = millis();  // Start a fresh reporting cadence.
    beginBatteryStatus();  // Release ADC/LED holds after a live schedule change.
    updateBatteryStatus(); updateBatteryLeds();
    if (irCaptureTaskHandle) vTaskResume(irCaptureTaskHandle);
  } else {
    peripheralsAwake = false;
    if (irCaptureTaskHandle) vTaskSuspend(irCaptureTaskHandle);
    receiver.disableIRIn();
    setIrPinsInactive();
    suspendBatteryStatus();
    digitalWrite(VEXT_CONTROL_PIN, HIGH);
    updateBatteryStatus(); updateBatteryLeds();
  }
  xSemaphoreGive(irCaptureMutex);
  return true;
}


WiFiClientSecure cloudTls;
HTTPClient cloudHttp;
String cloudTransportProject;
uint32_t cloudTransportFailures = 0, lastNetworkRecoveryMs = 0;
int8_t immediateObservationSupport = 0;  // Probe once; old cloud installations use the original RPC.
uint32_t observationAttemptMs = 0, observationRetryMs = 0, observationProbeMs = 0;

void closeCloudTransport() {
  cloudHttp.setReuse(false); cloudHttp.end(); cloudTls.stop(); cloudTransportProject = "";
}
// Default arguments in a sketch definition are declared twice by the Arduino
// prototype pass, so these overloads spell each form out instead.
int postCloudRpc(const char *rpc, JsonDocument &request, JsonDocument &response, uint16_t timeoutMs);
int postCloudRpc(const char *rpc, JsonDocument &request, JsonDocument &response) {
  return postCloudRpc(rpc, request, response, 3000);
}
int postCloudRpc(const char *rpc, JsonDocument &request, JsonDocument &response, uint16_t timeoutMs) {
  if (WiFi.status() != WL_CONNECTED || !clockReady() || projectUrl.isEmpty() || !validToken(deviceToken)) return -1;
  const String uri = String("/rest/v1/rpc/") + rpc;
  if (cloudTransportProject != projectUrl) {
    closeCloudTransport();
    cloudTls.useBuiltinCACertBundle(); cloudTls.setHandshakeTimeout(5);
    cloudTransportProject = projectUrl;
  }
  // Rebind the external client after an HTTP/socket close before starting a new RPC.
  if (!cloudHttp.begin(cloudTls, projectUrl + uri)) {
    closeCloudTransport();
    return -1;
  }
  cloudTls.setHandshakeTimeout(timeoutMs < 3000 ? 1 : 5);
  cloudHttp.setReuse(true); cloudHttp.setConnectTimeout(timeoutMs); cloudHttp.setTimeout(timeoutMs);
  cloudHttp.addHeader("Content-Type", "application/json"); cloudHttp.addHeader("apikey", publicKey);
  if (publicKey.startsWith("eyJ")) cloudHttp.addHeader("Authorization", "Bearer " + publicKey);
  String body; serializeJson(request, body);
  int code = cloudHttp.POST(body);
  String result = code > 0 ? cloudHttp.getString() : "";
  bool parsed = !deserializeJson(response, result);
  if (code <= 0) {
    char tlsMessage[160] = {};
    const int tlsCode = cloudTls.lastError(tlsMessage, sizeof(tlsMessage));
    Serial.printf("Cloud transport failed: HTTP %d (%s), TLS %d (%s), heap %u, largest %u, IP %s, UTC %lld\n",
      code, HTTPClient::errorToString(code).c_str(), tlsCode, tlsMessage,
      (unsigned)ESP.getFreeHeap(), (unsigned)ESP.getMaxAllocHeap(),
      WiFi.localIP().toString().c_str(), (long long)time(nullptr));
    closeCloudTransport();
    cloudTransportFailures++;
    if (cloudTransportFailures >= 3 && !ssid.isEmpty() &&
        millis() - lastNetworkRecoveryMs >= 30000UL) {
      lastNetworkRecoveryMs = millis();
      cloudTransportFailures = 0;
      Serial.println("Cloud transport stalled; reconnecting the saved Wi-Fi network.");
      WiFi.disconnect(false, false, 1000);
      WiFi.begin(ssid.c_str(), password.c_str());
      wifiStatus = "connecting";
      wifiStarted = lastReconnect = millis();
    }
    return code;
  }
  cloudTransportFailures = 0;
  if (!parsed) { closeCloudTransport(); return -1; }
  return code; // Keep the drained HTTPS connection available for the next request.
}
// A valid full state is sent immediately, independently of the heartbeat/report interval.
bool uploadRemoteObservation() {
  if (!captureDirty || latestDecodedCapture.isEmpty() || immediateObservationSupport < 0 ||
      WiFi.status() != WL_CONNECTED || !clockReady() || projectUrl.isEmpty() || !validToken(deviceToken) ||
      millis() - observationAttemptMs < observationRetryMs) return false;
  observationAttemptMs = millis();
  JsonDocument observation;
  if (deserializeJson(observation, latestDecodedCapture)) return false;
  JsonDocument request, response;
  request["p_device_id"] = deviceId; request["p_token"] = deviceToken;
  request["p_observation"].set(observation.as<JsonVariantConst>());
  int code = postCloudRpc("ecotrack_device_observe", request, response);
  if (code == 404 && String(response["code"] | "") == "PGRST202") {
    immediateObservationSupport = -1; observationProbeMs = millis();
    Serial.println("Install supabase_ir_realtime_migration.sql for compact IR uploads; using the existing cloud exchange.");
    return false;
  }
  if (code != 200 || response["success"] != true) {
    observationRetryMs = min(max(observationRetryMs * 2, 500UL), 30000UL);
    cloudStatus = "error";
    lastError = code == 401 || code == 403 ? "Cloud authentication failed. Reprovision this device." :
      String("IR observation upload failed (HTTP ") + code + ").";
    Serial.println(lastError); return false;
  }
  immediateObservationSupport = 1; observationRetryMs = 0;
  captureDirty = false;
  cloudStatus = "verified"; lastError = ""; registryId = response["node_id"] | "";
  Serial.printf("Remote state uploaded | capture-to-ack %lu ms\n",
    (unsigned long)(millis() - (observation["captured_at_ms"] | millis())));
  return true;
}

bool validToken(const String &value) {
  if (value.length() != 64) return false;
  for (char c : value) if (!(c >= '0' && c <= '9') && !(c >= 'a' && c <= 'f')) return false;
  return true;
}
bool validPublicKey(const String &key) {
  if (key.startsWith("sb_publishable_")) return key.length() < 512;
  int first = key.indexOf('.'), second = key.indexOf('.', first + 1);
  if (first < 0 || second < 0) return false;
  String body = key.substring(first + 1, second);
  body.replace('-', '+'); body.replace('_', '/');
  while (body.length() % 4) body += '=';
  unsigned char buffer[768]; size_t length = 0;
  if (mbedtls_base64_decode(buffer, sizeof(buffer) - 1, &length, (const unsigned char *)body.c_str(), body.length()) != 0) return false;
  buffer[length] = 0;
  JsonDocument document;
  return !deserializeJson(document, buffer) && String(document["role"] | "") == "anon";
}
int clockMinutes(const String &value) {
  if (value.length() != 5 || value[2] != ':' || !isDigit(value[0]) || !isDigit(value[1]) || !isDigit(value[3]) || !isDigit(value[4])) return -1;
  int hour = value.substring(0, 2).toInt(), minute = value.substring(3).toInt();
  return hour < 24 && minute < 60 ? hour * 60 + minute : -1;
}
void updateBleInfo() {
  // Rebuilding this document on every pass churns the heap and the Bluetooth
  // cache; half a second still answers every provisioning poll.
  static uint32_t lastBuiltMs = 0;
  const uint32_t now = millis();
  if (lastBuiltMs && uint32_t(now - lastBuiltMs) < 500UL) return;
  lastBuiltMs = now;
  JsonDocument document;
  document["device_id"] = deviceId; document["cloud_protocol"] = 1;
  document["mac_address"] = hardwareMac;
  if (registryId.length()) document["node_id"] = registryId;
  document["firmware_version"] = VERSION;
  // A rejected setup transfer is surfaced through the two status fields the
  // desktop reads, without pretending the device lost Wi-Fi or its cloud link.
  const bool setupRejected = requestId.length() && requestId == provisionFailureFor;
  document["wifi_status"] = setupRejected ? "error" : wifiStatus;
  document["cloud_status"] = setupRejected ? "error" : cloudStatus;
  document["request_id"] = requestId;
  document["error"] = setupRejected ? provisionFailureMessage : lastError.substring(0, 64);
  document["capabilities"]["ir_receiver"] = true;
  document["capabilities"]["ir_transmitter"] = IR_TX_ENABLED;
  document["capabilities"]["ble_ir_monitor"] = true;
  if (WiFi.status() == WL_CONNECTED) {
    document["ip_address"] = WiFi.localIP().toString();
    document["wifi_ssid"] = WiFi.SSID(); document["rssi"] = WiFi.RSSI();
  }
  String json; serializeJson(document, json);
  // Optional radio detail goes first; the provisioning fields are kept.
  for (const char *optional : {"rssi", "ip_address", "wifi_ssid", "mac_address", "node_id"}) {
    if (json.length() <= BLE_INFO_MAX_BYTES) break;
    document.remove(optional); json = ""; serializeJson(document, json);
  }
  if (json.length() > BLE_INFO_MAX_BYTES) {
    document["error"] = (setupRejected ? provisionFailureMessage : lastError).substring(0, 32);
    document.remove("firmware_version");
    json = ""; serializeJson(document, json);
  }
  // A truncated document would break the desktop's JSON parse, so keep the last
  // complete snapshot instead of publishing an incomplete one.
  if (json.length() > BLE_INFO_MAX_BYTES) return;
  portENTER_CRITICAL(&infoMutex);
  snprintf(infoCache, sizeof(infoCache), "%s", json.c_str());
  portEXIT_CRITICAL(&infoMutex);
}
class InfoCallbacks : public BLECharacteristicCallbacks {
  void onRead(BLECharacteristic *characteristic) override {
    char local[512];
    portENTER_CRITICAL(&infoMutex); memcpy(local, infoCache, sizeof(local)); portEXIT_CRITICAL(&infoMutex);
    characteristic->setValue(String(local));
  }
};
class CaptureCallbacks : public BLECharacteristicCallbacks {
  void onRead(BLECharacteristic *characteristic) override {
    char local[512];
    portENTER_CRITICAL(&infoMutex); memcpy(local, captureCache, sizeof(local)); portEXIT_CRITICAL(&infoMutex);
    characteristic->setValue(String(local));
  }
};
// A setup transfer that never completes makes the wizard wait for a minute
// with no explanation. Attribute the failure to its request instead.
void reportProvisioningError(const String &id, const String &message) {
  if (id.isEmpty()) return;
  requestId = id;
  provisionFailureFor = id;
  provisionFailureMessage = message;
  Serial.println("Provisioning rejected: " + message);
}
class ProvisionCallbacks : public BLECharacteristicCallbacks {
  String id, assembled;
  int nextPart = 0, totalParts = 0;
  uint32_t lastPartMs = 0;
  void onWrite(BLECharacteristic *characteristic) override {
    const uint32_t now = millis();
    // A stalled transfer must not merge with a retry that reuses its prefix.
    if (lastPartMs && uint32_t(now - lastPartMs) > 15000UL) { id = ""; assembled = ""; nextPart = 0; totalParts = 0; }
    lastPartMs = now;
    String packet = characteristic->getValue();
    int one = packet.indexOf(':'), two = packet.indexOf(':', one + 1), three = packet.indexOf(':', two + 1);
    if (one != 36 || two < 0 || three < 0 || packet.length() > 220) return;
    String incomingId = packet.substring(0, one);
    int index = packet.substring(one + 1, two).toInt(), count = packet.substring(two + 1, three).toInt();
    if (count < 1 || count > 13 || index < 0 || index >= count) return;
    if (index == 0) { id = incomingId; assembled = ""; nextPart = 0; totalParts = count; }
    if (id != incomingId || index != nextPart || count != totalParts) {
      reportProvisioningError(incomingId, "Setup packets were lost or arrived out of order. Retry the device check.");
      return;
    }
    assembled += packet.substring(three + 1); nextPart++;
    if (assembled.length() > 2048) { assembled = ""; reportProvisioningError(id, "Setup settings were too large. Retry the device check."); return; }
    if (nextPart < totalParts) return;
    JsonDocument check;
    const bool valid = !deserializeJson(check, assembled) && String(check["request_id"] | "") == id;
    if (!valid) { assembled = ""; reportProvisioningError(id, "Setup settings were incomplete. Retry the device check."); return; }
    char *copy = (char *)malloc(assembled.length() + 1);
    if (!copy) { assembled = ""; reportProvisioningError(id, "Device memory is unavailable. Restart the device and retry."); return; }
    memcpy(copy, assembled.c_str(), assembled.length() + 1);
    char *stale = nullptr;
    if (xQueueReceive(provisionQueue, &stale, 0) == pdTRUE) free(stale);
    if (xQueueSend(provisionQueue, &copy, 0) != pdTRUE) free(copy);
    assembled = "";
  }
};
class ServerCallbacks : public BLEServerCallbacks {
  void onConnect(BLEServer *) override { bluetoothConnected = true; }
  void onDisconnect(BLEServer *) override { bluetoothConnected = false; advertiseAgain = true; }
};
class SecurityCallbacks : public BLESecurityCallbacks {
  bool onSecurityRequest() override { return true; }
  bool onConfirmPIN(uint32_t) override { return false; }
#if defined(CONFIG_BLUEDROID_ENABLED)
  void onAuthenticationComplete(esp_ble_auth_cmpl_t result) override {
    Serial.println(result.success ? "Bluetooth encrypted pairing completed (no PIN)." : "Bluetooth pairing failed.");
  }
#else
  void onAuthenticationComplete(ble_gap_conn_desc *, int status) override {
    Serial.println(status == 0 ? "Bluetooth encrypted pairing completed (no PIN)." : "Bluetooth pairing failed.");
  }
#endif
};
void beginBluetooth() {
  BLEDevice::init("EcoTrack-" + deviceId); BLEDevice::setMTU(247);
  BLEDevice::setSecurityCallbacks(new SecurityCallbacks());
  // Bonding + LE Secure Connections, without PIN/MITM authentication.
  BLESecurity::setAuthenticationMode(true, false, true);
  BLESecurity::setCapability(ESP_IO_CAP_NONE);
  BLEServer *server = BLEDevice::createServer(); server->setCallbacks(new ServerCallbacks());
  BLEService *service = server->createService(SERVICE_UUID);
  infoCharacteristic = service->createCharacteristic(INFO_UUID, BLECharacteristic::PROPERTY_READ);
  infoCharacteristic->setCallbacks(new InfoCallbacks());
  #if defined(CONFIG_BLUEDROID_ENABLED)
  BLECharacteristic *writer = service->createCharacteristic(WIFI_UUID, BLECharacteristic::PROPERTY_WRITE);
  writer->setAccessPermissions(ESP_GATT_PERM_WRITE_ENC);
#else
  BLECharacteristic *writer = service->createCharacteristic(WIFI_UUID, BLECharacteristic::PROPERTY_WRITE | BLECharacteristic::PROPERTY_WRITE_ENC);
#endif
  writer->setCallbacks(new ProvisionCallbacks());
  #if defined(CONFIG_BLUEDROID_ENABLED)
  BLECharacteristic *capture = service->createCharacteristic(CAPTURE_UUID, BLECharacteristic::PROPERTY_READ);
  capture->setAccessPermissions(ESP_GATT_PERM_READ_ENC);
#else
  BLECharacteristic *capture = service->createCharacteristic(CAPTURE_UUID, BLECharacteristic::PROPERTY_READ | BLECharacteristic::PROPERTY_READ_ENC);
#endif
  capture->setCallbacks(new CaptureCallbacks());
  service->start();
  BLEAdvertising *advertising = BLEDevice::getAdvertising();
  advertising->addServiceUUID(SERVICE_UUID); advertising->setScanResponse(true); advertising->start();
}
void applyConfig(JsonVariantConst config) {
  if (config["interval_seconds"].is<unsigned long>()) {
    unsigned long seconds = config["interval_seconds"];
    if (seconds >= 1 && seconds <= 86400) {
      intervalMs = seconds * 1000UL;
      if (prefs.getULong("interval", 5000) != intervalMs) prefs.putULong("interval", intervalMs);
    }
  }
  String wake = config["wake_time"] | "", sleep = config["sleep_time"] | "";
  if ((wake.isEmpty() && sleep.isEmpty()) || (clockMinutes(wake) >= 0 && clockMinutes(sleep) >= 0)) {
    wakeTime = wake; sleepTime = sleep;
    if (prefs.getString("wake") != wake) prefs.putString("wake", wake);
    if (prefs.getString("sleep") != sleep) prefs.putString("sleep", sleep);
  }
  updatePeripheralSchedule();  // Apply a cloud schedule before processing commands.
}
void setAck(const String &id, bool success, JsonVariantConst data, const String &error) {
  JsonDocument ack;
  if (!data.isNull()) ack.set(data);
  ack["command_id"] = id; ack["success"] = success;
  if (error.length()) ack["error"] = error;
  pendingAck = ""; serializeJson(ack, pendingAck);
  prefs.putString("ack", pendingAck); completedCommand = id;
  prefs.putString("completed", id);
}
void setAck(const String &id, bool success, JsonVariantConst data) { setAck(id, success, data, ""); }
String commonMode(stdAc::opmode_t mode) {
  switch (mode) {
    case stdAc::opmode_t::kCool: return "cool";
    case stdAc::opmode_t::kHeat: return "heat";
    case stdAc::opmode_t::kDry: return "dry";
    case stdAc::opmode_t::kFan: return "fan";
    case stdAc::opmode_t::kAuto: return "auto";
    default: return "";
  }
}
String commonFan(stdAc::fanspeed_t fan) {
  switch (fan) {
    case stdAc::fanspeed_t::kAuto: return "auto";
    case stdAc::fanspeed_t::kMin: return "quiet";
    case stdAc::fanspeed_t::kLow: return "low";
    case stdAc::fanspeed_t::kMedium: return "medium";
    case stdAc::fanspeed_t::kMediumHigh: return "high";
    case stdAc::fanspeed_t::kHigh: return "high";
    case stdAc::fanspeed_t::kMax: return "high"; // Turbo is a separate decoded flag.
    default: return "";
  }
}
decode_type_t transmitterProtocol(String protocol) {
  protocol.trim();
  decode_type_t exact = strToDecodeType(protocol.c_str());
  if (exact != UNKNOWN && IRac::isProtocolSupported(exact)) return exact;
  protocol.toLowerCase();
  if (protocol == "midea_ir" || protocol == "midea") return MIDEA;
  if (protocol == "carrier") return CARRIER_AC64;
  if (protocol == "panasonic") return PANASONIC_AC;
  if (protocol == "mitsubishi") return MITSUBISHI_AC;
  if (protocol == "samsung") return SAMSUNG_AC;
  if (protocol == "haier") return HAIER_AC;
  if (protocol == "hitachi") return HITACHI_AC;
  if (protocol == "fujitsu") return FUJITSU_AC;
  if (protocol == "toshiba") return TOSHIBA_AC;
  if (protocol == "sharp") return SHARP_AC;
  if (protocol == "whirlpool") return WHIRLPOOL_AC;
  // Do not guess an encoder for generic_ac, koppel_ir or other unknown families.
  return exact;
}
bool switchValue(JsonVariantConst value, bool &result) {
  if (value.is<bool>()) { result = value.as<bool>(); return true; }
  String text = value.is<const char *>() ? value.as<String>() : "";
  if (text == "on") { result = true; return true; }
  if (text == "off") { result = false; return true; }
  return false;
}
// BEGIN GENERATED AC CAPABILITIES
const char AC_CAPABILITY_JSON[] PROGMEM = R"ACREG({"aliases":{"MIDEA_IR":"MIDEA","MITSUBISHI":"MITSUBISHI_AC","PANASONIC":"PANASONIC_AC","SAMSUNG":"SAMSUNG_AC","CARRIER":"CARRIER_AC64","HAIER":"HAIER_AC","HITACHI":"HITACHI_AC","FUJITSU":"FUJITSU_AC","TOSHIBA":"TOSHIBA_AC","SHARP":"SHARP_AC","WHIRLPOOL":"WHIRLPOOL_AC"},"protocols":{"TCL112AC":{"protocol":"TCL112AC","source":"IRremoteESP8266 2.9.0","confidence":"library","features":{"power":true,"temperature":true,"turbo":true,"quiet":true,"eco":true,"swing_vertical":true,"swing_horizontal":true,"sleep":false,"display":true,"filter":true,"clean":false,"beep":false,"timer":false,"i_feel":false},"temperature":{"min":16,"max":31,"step":0.5,"unit":"C","modes":["auto","cool","heat","dry"]},"modes":["auto","cool","heat","dry","fan"],"fan_map":{"auto":0,"low":2,"medium":3,"high":4,"quiet":1},"fan_decode_aliases":{"1":"quiet","5":"high"},"mode_rules":{"fan":{"temperature_control":false}},"models":{"1":"TAC09CHSD","2":"GZ055BE1"},"model_rules":{},"decode_fields":["power","temp","mode","fan","turbo","eco","display","filter","swing_vertical","swing_horizontal"]},"DAIKIN":{"protocol":"DAIKIN","source":"IRremoteESP8266 2.9.0","confidence":"library","features":{"power":true,"temperature":true,"turbo":true,"quiet":true,"eco":true,"swing_vertical":true,"swing_horizontal":true,"sleep":false,"display":false,"filter":false,"clean":true,"beep":false,"timer":false,"i_feel":false},"temperature":{"min":10,"max":32,"step":0.5,"unit":"C","modes":["auto","cool","heat","dry"]},"modes":["auto","cool","heat","dry","fan"],"fan_map":{"auto":0,"low":2,"medium":3,"high":4,"quiet":1,"max":5},"fan_decode_aliases":{"1":"quiet","5":"max"},"mode_rules":{"fan":{"temperature_control":false}},"models":{},"model_rules":{},"decode_fields":["power","temp","mode","fan","turbo","quiet","eco","clean","swing_vertical","swing_horizontal"]},"DAIKIN2":{"protocol":"DAIKIN2","source":"IRremoteESP8266 2.9.0","confidence":"library","features":{"power":true,"temperature":true,"turbo":true,"quiet":true,"eco":true,"swing_vertical":true,"swing_horizontal":true,"sleep":false,"display":true,"filter":true,"clean":true,"beep":true,"timer":false,"i_feel":false},"temperature":{"min":10,"max":32,"step":1,"unit":"C","modes":["auto","cool","heat","dry"]},"modes":["auto","cool","heat","dry","fan"],"fan_map":{"auto":0,"low":2,"medium":3,"high":4,"quiet":1,"max":5},"fan_decode_aliases":{"1":"quiet","5":"max"},"mode_rules":{"fan":{"temperature_control":false},"cool":{"min":18}},"models":{},"model_rules":{},"decode_fields":["power","temp","mode","fan","turbo","quiet","eco","display","filter","clean","beep","sleep","swing_vertical","swing_horizontal"]},"DAIKIN64":{"protocol":"DAIKIN64","source":"IRremoteESP8266 2.9.0","confidence":"library","features":{"power":true,"temperature":true,"turbo":true,"quiet":true,"eco":false,"swing_vertical":true,"swing_horizontal":false,"sleep":true,"display":false,"filter":false,"clean":false,"beep":false,"timer":false,"i_feel":false},"temperature":{"min":16,"max":30,"step":1,"unit":"C","modes":["cool","heat","dry"]},"modes":["cool","heat","dry","fan"],"fan_map":{"auto":0,"low":2,"medium":3,"high":4,"quiet":1,"max":5},"fan_decode_aliases":{"1":"quiet","5":"max"},"mode_rules":{"fan":{"temperature_control":false}},"models":{},"model_rules":{},"power_toggle":true,"decode_fields":["temp","mode","fan","turbo","quiet","sleep","swing_vertical"]},"DAIKIN216":{"protocol":"DAIKIN216","source":"IRremoteESP8266 2.9.0","confidence":"library","features":{"power":true,"temperature":true,"turbo":true,"quiet":true,"eco":false,"swing_vertical":true,"swing_horizontal":true,"sleep":false,"display":false,"filter":false,"clean":false,"beep":false,"timer":false,"i_feel":false},"temperature":{"min":10,"max":32,"step":1,"unit":"C","modes":["auto","cool","heat","dry"]},"modes":["auto","cool","heat","dry","fan"],"fan_map":{"auto":0,"low":2,"medium":3,"high":4,"quiet":1,"max":5},"fan_decode_aliases":{"1":"quiet","5":"max"},"mode_rules":{"fan":{"temperature_control":false}},"models":{},"model_rules":{},"decode_fields":["power","temp","mode","fan","turbo","quiet","swing_vertical","swing_horizontal"]},"GREE":{"protocol":"GREE","source":"IRremoteESP8266 2.9.0","confidence":"library","features":{"power":true,"temperature":true,"turbo":true,"quiet":false,"eco":true,"swing_vertical":true,"swing_horizontal":true,"sleep":true,"display":true,"filter":false,"clean":true,"beep":false,"timer":false,"i_feel":true},"temperature":{"min":16,"max":30,"step":1,"unit":"C","modes":["auto","cool","heat","dry"]},"modes":["auto","cool","heat","dry","fan"],"fan_map":{"auto":0,"low":1,"medium":3,"high":4},"fan_decode_aliases":{"1":"low","2":"medium","5":"high"},"mode_rules":{"fan":{"temperature_control":false},"auto":{"temperature_control":false,"fixed_temp":25},"dry":{"fixed_fan":"low"}},"models":{"1":"YAW1F","2":"YBOFB","3":"YX1FSF"},"model_rules":{},"decode_fields":["power","temp","mode","fan","turbo","eco","display","clean","sleep","swing_vertical","swing_horizontal","i_feel"]},"MIDEA":{"protocol":"MIDEA","source":"IRremoteESP8266 2.9.0","confidence":"library","features":{"power":true,"temperature":true,"turbo":true,"quiet":true,"eco":true,"swing_vertical":true,"swing_horizontal":false,"sleep":true,"display":true,"filter":false,"clean":true,"beep":false,"timer":false,"i_feel":true},"temperature":{"min":17,"max":30,"step":1,"unit":"C","modes":["auto","cool","heat","dry"]},"modes":["auto","cool","heat","dry","fan"],"fan_map":{"auto":0,"low":2,"medium":3,"high":4},"fan_decode_aliases":{"1":"low","5":"high"},"mode_rules":{"fan":{"temperature_control":false}},"models":{},"model_rules":{},"decode_fields":["power","temp","mode","fan","eco","sleep","swing_vertical"]},"PANASONIC_AC":{"protocol":"PANASONIC_AC","source":"IRremoteESP8266 2.9.0","confidence":"library","features":{"power":true,"temperature":true,"turbo":true,"quiet":true,"eco":false,"swing_vertical":true,"swing_horizontal":true,"sleep":false,"display":false,"filter":true,"clean":false,"beep":false,"timer":false,"i_feel":false},"temperature":{"min":16,"max":30,"step":1,"unit":"C","modes":["auto","cool","heat","dry"]},"modes":["auto","cool","heat","dry","fan"],"fan_map":{"auto":0,"low":2,"medium":3,"high":4,"quiet":1,"max":5},"fan_decode_aliases":{"1":"quiet","5":"max"},"mode_rules":{"fan":{"temperature_control":false}},"models":{"1":"kPanasonicLke","2":"kPanasonicNke","3":"kPanasonicDke","4":"kPanasonicJke","5":"kPanasonicCkp","6":"kPanasonicRkr"},"model_rules":{},"decode_fields":["power","temp","mode","fan","turbo","quiet","filter","swing_vertical","swing_horizontal"]},"SAMSUNG_AC":{"protocol":"SAMSUNG_AC","source":"IRremoteESP8266 2.9.0","confidence":"library","features":{"power":true,"temperature":true,"turbo":true,"quiet":true,"eco":true,"swing_vertical":true,"swing_horizontal":true,"sleep":false,"display":true,"filter":true,"clean":true,"beep":true,"timer":false,"i_feel":false},"temperature":{"min":16,"max":30,"step":1,"unit":"C","modes":["auto","cool","heat","dry"]},"modes":["auto","cool","heat","dry","fan"],"fan_map":{"auto":0,"low":2,"medium":3,"high":4,"max":5},"fan_decode_aliases":{"1":"low","5":"max"},"mode_rules":{"fan":{"temperature_control":false},"auto":{"fixed_fan":"auto"}},"models":{},"model_rules":{},"notes":["Sleep requires a duration; boolean sleep is not encoded by this profile."],"decode_fields":["power","temp","mode","fan","turbo","quiet","eco","display","filter","clean","beep","sleep","swing_vertical","swing_horizontal"]},"MITSUBISHI_AC":{"protocol":"MITSUBISHI_AC","source":"IRremoteESP8266 2.9.0","confidence":"library","features":{"power":true,"temperature":true,"turbo":false,"quiet":true,"eco":false,"swing_vertical":true,"swing_horizontal":true,"sleep":false,"display":false,"filter":false,"clean":false,"beep":false,"timer":false,"i_feel":false},"temperature":{"min":16,"max":31,"step":0.5,"unit":"C","modes":["auto","cool","heat","dry"]},"modes":["auto","cool","heat","dry","fan"],"fan_map":{"auto":0,"low":2,"medium":3,"high":4,"quiet":1,"max":5},"fan_decode_aliases":{"1":"quiet","5":"max"},"mode_rules":{"fan":{"temperature_control":false}},"models":{},"model_rules":{},"decode_fields":["power","temp","mode","fan","quiet","swing_vertical","swing_horizontal"]},"CARRIER_AC64":{"protocol":"CARRIER_AC64","source":"IRremoteESP8266 2.9.0","confidence":"library","features":{"power":true,"temperature":true,"turbo":false,"quiet":false,"eco":false,"swing_vertical":true,"swing_horizontal":false,"sleep":true,"display":false,"filter":false,"clean":false,"beep":false,"timer":false,"i_feel":false},"temperature":{"min":16,"max":30,"step":1,"unit":"C","modes":["cool","heat"]},"modes":["cool","heat","fan"],"fan_map":{"auto":0,"low":2,"medium":3,"high":4},"fan_decode_aliases":{"1":"low","5":"high"},"mode_rules":{"fan":{"temperature_control":false}},"models":{},"model_rules":{},"decode_fields":["power","temp","mode","fan","sleep","swing_vertical"]},"FUJITSU_AC":{"protocol":"FUJITSU_AC","source":"IRremoteESP8266 2.9.0","confidence":"library","features":{"power":true,"temperature":true,"turbo":false,"quiet":true,"eco":false,"swing_vertical":true,"swing_horizontal":false,"sleep":false,"display":false,"filter":false,"clean":false,"beep":false,"timer":false,"i_feel":false},"temperature":{"min":16,"max":30,"step":1,"unit":"C","modes":["auto","cool","heat","dry"]},"modes":["auto","cool","heat","dry","fan"],"fan_map":{"auto":0,"low":2,"medium":3,"high":4,"quiet":1},"fan_decode_aliases":{"1":"quiet","5":"high"},"mode_rules":{"fan":{"temperature_control":false}},"models":{"1":"ARRAH2E","2":"ARDB1","3":"ARREB1E","4":"ARJW2","5":"ARRY4","6":"ARREW4E"},"model_rules":{"1":{"temperature":{"step":0.25},"features":{"turbo":false,"eco":false,"swing_horizontal":true},"full_state_min_bits":128},"2":{"temperature":{"step":0.25},"features":{"turbo":false,"eco":false,"swing_horizontal":false},"full_state_min_bits":120},"3":{"temperature":{"step":0.25},"features":{"turbo":true,"eco":true,"swing_horizontal":false},"full_state_min_bits":128},"4":{"temperature":{"step":0.25},"features":{"turbo":false,"eco":false,"swing_horizontal":true},"full_state_min_bits":120},"5":{"temperature":{"step":0.25},"features":{"turbo":false,"eco":false,"swing_horizontal":true},"full_state_min_bits":128},"6":{"temperature":{"step":0.5},"features":{"turbo":false,"eco":false,"swing_horizontal":true},"full_state_min_bits":128}},"requires_model":true,"full_state_min_bits":128,"decode_fields":["power","temp","mode","fan","turbo","quiet","eco","filter","clean","swing_vertical","swing_horizontal"]},"HAIER_AC":{"protocol":"HAIER_AC","source":"IRremoteESP8266 2.9.0","confidence":"library","features":{"power":true,"temperature":true,"turbo":false,"quiet":false,"eco":false,"swing_vertical":true,"swing_horizontal":false,"sleep":true,"display":false,"filter":true,"clean":false,"beep":false,"timer":false,"i_feel":false},"temperature":{"min":16,"max":30,"step":1,"unit":"C","modes":["auto","cool","heat","dry"]},"modes":["auto","cool","heat","dry","fan"],"fan_map":{"auto":0,"low":2,"medium":3,"high":4},"fan_decode_aliases":{"1":"low","5":"high"},"mode_rules":{"fan":{"temperature_control":false}},"models":{},"model_rules":{},"decode_fields":["temp","mode","fan","filter","sleep","swing_vertical"]},"TOSHIBA_AC":{"protocol":"TOSHIBA_AC","source":"IRremoteESP8266 2.9.0","confidence":"library","features":{"power":true,"temperature":true,"turbo":true,"quiet":false,"eco":true,"swing_vertical":true,"swing_horizontal":false,"sleep":false,"display":false,"filter":true,"clean":false,"beep":false,"timer":false,"i_feel":false},"temperature":{"min":17,"max":30,"step":1,"unit":"C","modes":["auto","cool","heat","dry"]},"modes":["auto","cool","heat","dry","fan"],"fan_map":{"auto":0,"low":2,"medium":3,"high":4,"max":5},"fan_decode_aliases":{"1":"low","5":"max"},"mode_rules":{"fan":{"temperature_control":false}},"models":{"1":"kToshibaGenericRemote_B"},"model_rules":{},"decode_fields":["power","temp","mode","fan","turbo","eco","filter"]},"SHARP_AC":{"protocol":"SHARP_AC","source":"IRremoteESP8266 2.9.0","confidence":"library","features":{"power":true,"temperature":true,"turbo":true,"quiet":false,"eco":false,"swing_vertical":true,"swing_horizontal":false,"sleep":false,"display":true,"filter":true,"clean":true,"beep":false,"timer":false,"i_feel":false},"temperature":{"min":15,"max":30,"step":1,"unit":"C","modes":["cool","heat"]},"modes":["auto","cool","heat","dry"],"fan_map":{"auto":0,"low":2,"medium":3,"high":4,"max":5},"fan_decode_aliases":{"1":"low","5":"max"},"mode_rules":{"fan":{"temperature_control":false},"auto":{"temperature_control":false},"dry":{"temperature_control":false}},"models":{"1":"A907","2":"A705","3":"A903"},"model_rules":{},"decode_fields":["power","temp","mode","fan","turbo","eco","display","filter","clean","swing_vertical"]},"HITACHI_AC":{"protocol":"HITACHI_AC","source":"IRremoteESP8266 2.9.0","confidence":"library","features":{"power":true,"temperature":true,"turbo":false,"quiet":false,"eco":false,"swing_vertical":true,"swing_horizontal":true,"sleep":false,"display":false,"filter":false,"clean":false,"beep":false,"timer":false,"i_feel":false},"temperature":{"min":16,"max":32,"step":1,"unit":"C","modes":["auto","cool","heat","dry"]},"modes":["auto","cool","heat","dry","fan"],"fan_map":{"auto":0,"low":2,"medium":3,"high":4,"max":5},"fan_decode_aliases":{"1":"low","5":"max"},"mode_rules":{"fan":{"temperature_control":false}},"models":{},"model_rules":{},"decode_fields":["power","temp","mode","fan","swing_vertical","swing_horizontal"]},"WHIRLPOOL_AC":{"protocol":"WHIRLPOOL_AC","source":"IRremoteESP8266 2.9.0","confidence":"library","features":{"power":true,"temperature":true,"turbo":true,"quiet":false,"eco":false,"swing_vertical":true,"swing_horizontal":false,"sleep":true,"display":true,"filter":false,"clean":false,"beep":false,"timer":false,"i_feel":false},"temperature":{"min":18,"max":30,"step":1,"unit":"C","modes":["auto","cool","heat","dry"]},"modes":["auto","cool","heat","dry","fan"],"fan_map":{"auto":0,"low":2,"medium":3,"high":4},"fan_decode_aliases":{"1":"low","5":"high"},"mode_rules":{"fan":{"temperature_control":false},"auto":{"temperature_control":false,"fixed_fan":"auto"}},"models":{"1":"DG11J13A","2":"DG11J191"},"model_rules":{"1":{"temperature":{"min":18,"max":32}},"2":{"temperature":{"min":16,"max":30}}},"power_toggle":true,"decode_fields":["power","temp","mode","fan","turbo","display","sleep","swing_vertical"]},"TEKNOPOINT":{"protocol":"TEKNOPOINT","source":"IRremoteESP8266 2.9.0","confidence":"library","features":{"power":true,"temperature":true,"turbo":true,"quiet":true,"eco":true,"swing_vertical":true,"swing_horizontal":true,"sleep":false,"display":true,"filter":true,"clean":false,"beep":false,"timer":false,"i_feel":false},"temperature":{"min":16,"max":31,"step":0.5,"unit":"C","modes":["auto","cool","heat","dry"]},"modes":["auto","cool","heat","dry","fan"],"fan_map":{"auto":0,"low":2,"medium":3,"high":4,"quiet":1},"fan_decode_aliases":{"1":"quiet","5":"high"},"mode_rules":{"fan":{"temperature_control":false}},"models":{"1":"TAC09CHSD","2":"GZ055BE1"},"model_rules":{},"decode_fields":["power","temp","mode","fan","turbo","eco","display","filter","swing_vertical","swing_horizontal"]}}})ACREG";
void mergeAcCaps(JsonObject target,JsonObjectConst change) {
  for(JsonPairConst item:change){
    if(item.value().is<JsonObjectConst>() && target[item.key()].is<JsonObject>())mergeAcCaps(target[item.key()].as<JsonObject>(),item.value().as<JsonObjectConst>());
    else target[item.key()].set(item.value());
  }
}
void resolveAcProfile(const String &protocol,int16_t model,JsonDocument &profile) {
  // Keep the catalog in flash. Parsing every protocol into a permanent document
  // consumes the contiguous RAM required to reconnect a verified TLS session.
  JsonDocument filter, selected;
  filter["protocols"][protocol] = true;
  const auto error = deserializeJson(selected, AC_CAPABILITY_JSON, DeserializationOption::Filter(filter));
  profile.clear();
  if (error) return;
  profile.set(selected["protocols"][protocol].as<JsonVariantConst>());
  JsonObjectConst change=profile["model_rules"][String(model)].as<JsonObjectConst>();
  if(!change.isNull()){
    JsonDocument copy;copy.set(change);mergeAcCaps(profile.as<JsonObject>(),copy.as<JsonObjectConst>());
  }
}
bool acProfileReady(JsonVariantConst profile,int16_t model) {
  return !profile.isNull() && (!(profile["requires_model"]|false) || !profile["models"][String(model)].isNull());
}
String profileFan(const stdAc::state_t &state) {
  JsonDocument profile;resolveAcProfile(typeToString(state.protocol),state.model,profile);
  String code=String((int)state.fanspeed);
  if(profile["fan_decode_aliases"][code].is<const char *>())return profile["fan_decode_aliases"][code].as<String>();
  for(JsonPairConst item:profile["fan_map"].as<JsonObjectConst>())if(item.value().as<int>()==(int)state.fanspeed)return String(item.key().c_str());
  return ""; // A native value without an audited mapping is not fabricated.
}
bool validateAcProfile(JsonVariantConst payload,decode_type_t type,int16_t model,String &error) {
  JsonDocument profile;resolveAcProfile(typeToString(type),model,profile);
  if(!acProfileReady(profile.as<JsonVariantConst>(),model)){error="Choose an audited exact AC protocol and remote model.";return false;}
  JsonVariantConst state=payload["state"];String mode=state["mode"]|"",fan=state["fan"]|"";
  bool allowed=false;for(JsonVariantConst item:profile["modes"].as<JsonArrayConst>())if(item.as<String>()==mode)allowed=true;
  if(!allowed || profile["fan_map"][fan].isNull()){error="Operating mode or fan is unavailable for this model.";return false;}
  JsonVariantConst rule=profile["mode_rules"][mode],range=profile["temperature"];
  float lo=range["min"]|NAN,hi=range["max"]|NAN,step=range["step"]|NAN,temp=state["temp"].as<float>();
  if(!rule["min"].isNull())lo=fmaxf(lo,rule["min"].as<float>());
  if(!rule["max"].isNull())hi=fminf(hi,rule["max"].as<float>());
  if(!rule["fixed_temp"].isNull())lo=hi=rule["fixed_temp"].as<float>();
  if(!(profile["features"]["temperature"]|false) || !isfinite(temp) || !isfinite(lo) || !isfinite(hi) || !isfinite(step) || step<=0 ||
     temp<lo || temp>hi || fabsf((temp-lo)/step-roundf((temp-lo)/step))>0.001f){error="Temperature is outside this protocol/model range or step.";return false;}
  if(!rule["fixed_fan"].isNull() && fan!=rule["fixed_fan"].as<String>()){error="This mode requires its protocol-specific fan speed.";return false;}
  JsonVariantConst limits=payload["capability_constraints"];
  if(!limits.isNull()){
    if(String(limits["protocol"]|"")!=typeToString(type) || (!limits["model"].isNull() && limits["model"].as<int>()!=model) ||
       !limits["min"].is<float>() || !limits["max"].is<float>() || !limits["step"].is<float>()){
      error="Invalid cloud capability constraints.";return false;
    }
    float a=limits["min"],b=limits["max"],d=limits["step"];
    if(a<lo || b>hi || d<step || temp<a || temp>b || d<=0 || fabsf((temp-a)/d-roundf((temp-a)/d))>0.001f){
      error="Temperature does not match the admin-verified range and steps.";return false;
    }
  }
  for(JsonPairConst item:state.as<JsonObjectConst>()){
    String key=item.key().c_str();if(key=="power"||key=="mode"||key=="temp"||key=="fan")continue;
    String feature=key=="swing"?"swing_vertical":key;
    bool value;if(profile["features"][feature].isNull() || !switchValue(item.value(),value) || (value && !(profile["features"][feature]|false))){
      error="Unsupported AC feature: "+key;return false;
    }
  }
  return true;
}
// END GENERATED AC CAPABILITIES

bool prepareAcState(JsonVariantConst payload, stdAc::state_t &desired, String &error) {
  if (!payload.is<JsonObjectConst>() || !payload["state"].is<JsonObjectConst>()) { error="Full AC state is required.";return false; }
  decode_type_t type=transmitterProtocol(payload["protocol"]|"");
  if(type==UNKNOWN || !IRac::isProtocolSupported(type)){error="Unsupported AC protocol; raw learning remains available.";return false;}
  JsonVariantConst state=payload["state"];bool power;String mode=state["mode"]|"",fan=state["fan"]|"";
  if(!switchValue(state["power"],power)||state["temp"].is<bool>()||(!state["temp"].is<double>()&&!state["temp"].is<long>())){error="Invalid AC power or temperature.";return false;}
  int16_t model=haveLastAcState&&lastAcState.protocol==type?lastAcState.model:IR_AC_MODEL;
  JsonVariantConst selected=payload["resolved_model"].isNull()?payload["model"]:payload["resolved_model"];
  if(!selected.isNull()){
    if(!selected.is<int>()||selected.as<int>() < -1||selected.as<int>()>32767){error="Invalid AC remote model.";return false;}model=selected.as<int>();
  }
  if(!validateAcProfile(payload,type,model,error))return false;
  JsonDocument profile;resolveAcProfile(typeToString(type),model,profile);
  IRac::initState(&desired);if(haveLastAcState&&lastAcState.protocol==type&&lastAcState.model==model)desired=lastAcState;
  desired.protocol=type;desired.model=model;desired.power=power;desired.celsius=true;desired.degrees=state["temp"].as<float>();
  desired.mode=IRac::strToOpmode(mode.c_str());desired.fanspeed=(stdAc::fanspeed_t)profile["fan_map"][fan].as<int>();
  desired.quiet=fan=="quiet";
  for(const char *field:{"swing","swing_vertical","swing_horizontal","turbo","quiet","eco","sleep","display","filter","clean","beep","i_feel"}){
    String feature=String(field)=="swing"?"swing_vertical":field;bool enabled=false;
    if(!state[field].isNull())switchValue(state[field],enabled);
    else if(profile["features"][feature]|false)continue;
    if(!strcmp(field,"swing")||!strcmp(field,"swing_vertical"))desired.swingv=enabled?stdAc::swingv_t::kAuto:stdAc::swingv_t::kOff;
    else if(!strcmp(field,"swing_horizontal"))desired.swingh=enabled?stdAc::swingh_t::kAuto:stdAc::swingh_t::kOff;
    else if(!strcmp(field,"turbo"))desired.turbo=enabled;
    else if(!strcmp(field,"quiet"))desired.quiet=enabled;
    else if(!strcmp(field,"eco"))desired.econo=enabled;
    else if(!strcmp(field,"sleep"))desired.sleep=enabled?0:-1;
    else if(!strcmp(field,"display"))desired.light=enabled;
    else if(!strcmp(field,"filter"))desired.filter=enabled;
    else if(!strcmp(field,"clean"))desired.clean=enabled;
    else if(!strcmp(field,"beep"))desired.beep=enabled;
    else if(!strcmp(field,"i_feel"))desired.iFeel=enabled;
  }
  if((type==TCL112AC||type==TEKNOPOINT)&&desired.turbo){
    // Preserve the TCL encoder's independent Turbo bit, High fan and vertical swing behavior.
    desired.fanspeed=stdAc::fanspeed_t::kMax;desired.swingv=stdAc::swingv_t::kAuto;
  }
  return true;
}
void rememberAcState(const stdAc::state_t &state) {
  lastAcState = state; haveLastAcState = true;
  JsonDocument saved;
  saved["protocol"] = typeToString(state.protocol); saved["model"] = state.model;
  saved["state"]["power"] = state.power ? "on" : "off";
  saved["state"]["temp"] = state.celsius ? state.degrees : (state.degrees - 32.0f) * 5.0f / 9.0f;
  saved["state"]["mode"] = commonMode(state.mode).length() ? commonMode(state.mode) : "auto";
  saved["state"]["fan"] = profileFan(state);
  saved["state"]["swing"] = state.swingv != stdAc::swingv_t::kOff ? "on" : "off";
  saved["state"]["turbo"] = state.turbo ? "on" : "off";
  saved["state"]["eco"] = state.econo ? "on" : "off";
  saved["state"]["sleep"] = state.sleep >= 0 ? "on" : "off";
  String json; serializeJson(saved,json);
  if (prefs.getString("ir-state") != json) prefs.putString("ir-state",json);
}
void finishIrTransmission(bool transmitted) {
  digitalWrite(IR_TX_PIN, IR_TX_INVERTED ? HIGH : LOW);
  // Use the existing echo guard for a visible send indication, with no extra
  // delay. A low-battery LED briefly goes dark so the activity is still visible.
  // This indicates a completed send routine, not verified optical/AC response.
  if (transmitted && peripheralsAwake) {
    const bool low = reportedBatteryPercent >= 0 && reportedBatteryPercent <= BATTERY_LOW_LED_PERCENT;
    digitalWrite(BATTERY_RED_LED_PIN, low ? LOW : HIGH);
  }
  delay(IR_TX_ECHO_GUARD_MS);
  updateBatteryLeds();
}

void transmitAcIntent(const String &id, JsonVariantConst payload) {
  if (!peripheralsAwake) { setAck(id,false,JsonVariantConst(),"IR peripherals are hibernating outside the operating schedule."); return; }
  if (!IR_TX_ENABLED) { setAck(id,false,JsonVariantConst(),"IR transmitter is disabled in this sketch."); return; }
  if (String(payload["aircon_id"] | "").isEmpty()) { setAck(id,false,JsonVariantConst(),"AC profile ID is required."); return; }
  if (!irCaptureMutex || xSemaphoreTake(irCaptureMutex, pdMS_TO_TICKS(2000)) != pdTRUE) {
    setAck(id,false,JsonVariantConst(),"IR receiver is busy; retry the command."); return;
  }
  // Pause clears the hardware buffer, so save a completed frame first.
  captureCompletedIr();
  receiver.pause();
  takeQueuedIrFrames();
  processQueuedIrFrames();

  stdAc::state_t desired;
  String error;
  const bool prepared = prepareAcState(payload, desired, error);
  bool sent = false;
  if (prepared) {
    const stdAc::state_t *previous = haveLastAcState && lastAcState.protocol == desired.protocol &&
      lastAcState.model == desired.model ? &lastAcState : nullptr;
    sent = transmitter.sendAc(desired, previous);
    finishIrTransmission(sent);
  }
  receiver.resume();
  xSemaphoreGive(irCaptureMutex);
  if (!prepared) { setAck(id,false,JsonVariantConst(),error); return; }
  if (!sent) { setAck(id,false,JsonVariantConst(),"This IR protocol could not be transmitted."); return; }
  rememberAcState(desired);
  JsonDocument result;
  result["delivery_status"] = "transmitted";
  result["aircon_id"] = payload["aircon_id"];
  result["protocol"] = typeToString(desired.protocol);
  result["state"].set(payload["state"]);
  // This receipt confirms an IR send attempt, not physical AC operation.
  setAck(id,true,result.as<JsonVariantConst>());
  Serial.printf("IR transmitted: %s | model: %d | power: %s | %.1f C | mode: %s | fan: %s | GPIO: %u\n",
    typeToString(desired.protocol).c_str(),desired.model,desired.power ? "on" : "off",desired.degrees,
    commonMode(desired.mode).c_str(),commonFan(desired.fanspeed).c_str(),IR_TX_PIN);
}

void publishCaptureMetadata(JsonVariantConst frame) {
  const String protocol = frame["protocol"] | "";
  if (protocol.isEmpty() || protocol == "UNKNOWN") return;
  JsonDocument metadata;
  metadata["sequence"] = frame["sequence"];
  metadata["protocol"] = frame["protocol"];
  metadata["raw_type"] = frame["raw_type"];
  metadata["hex"] = frame["hex"];
  metadata["raw_count"] = frame["raw_count"];
  metadata["captured_at_epoch_ms"] = frame["captured_at_epoch_ms"];
  metadata["frame_kind"] = frame["frame_kind"];
  if (!frame["state"].isNull()) metadata["state"] = frame["state"];
  String value; serializeJson(metadata, value);
  if (value.length() >= sizeof(captureCache)) return;
  portENTER_CRITICAL(&infoMutex);
  const uint32_t sequence = frame["sequence"] | 0U;
  if ((int32_t)(sequence - publishedCaptureSequence) >= 0) {
    snprintf(captureCache, sizeof(captureCache), "%s", value.c_str());
    publishedCaptureSequence = sequence;
  }
  portEXIT_CRITICAL(&infoMutex);
}

bool tclFrame(const decode_results &packet) {
  return packet.decode_type == decode_type_t::TCL112AC || packet.decode_type == decode_type_t::TEKNOPOINT;
}
bool hasFreshPower(const decode_results &packet) {
  // TCL Type 2 changes Quiet only; toCommon(prev) otherwise copies old power/mode/temp.
  return !tclFrame(packet) || (packet.bits == kTcl112AcBits && (packet.state[3] & 0x03) == kTcl112AcNormal);
}
void queueIrFrame(const decode_results &packet, const uint16_t offset, const uint16_t count) {
  static IrCapturedFrame item;
  item.packet = packet; item.packet.rawbuf = nullptr;
  item.packet.rawlen = min((uint16_t)(count + 1), IR_CAPTURE_BUFFER);
  item.ticks[0] = packet.rawbuf[offset - 1];
  for (uint16_t i = 1; i < item.packet.rawlen; i++) item.ticks[i] = packet.rawbuf[offset + i - 1];
  item.sequence = ++captureSequence; item.capturedMs = millis(); item.epochMs = 0;
  if (clockReady()) {
    timeval now; gettimeofday(&now, nullptr);
    item.epochMs = (uint64_t)now.tv_sec * 1000ULL + now.tv_usec / 1000;
  }
  // Keep the latest full AC frame separately so trailing noise cannot evict OFF.
  if (hasACState(packet.decode_type) && hasFreshPower(packet)) xQueueOverwrite(irFullQueue, &item);
  xQueueOverwrite(irLatestQueue, &item);
  // Bluetooth discovery stays responsive while the main task waits for HTTPS.
  JsonDocument metadata;
  metadata["sequence"] = item.sequence; metadata["protocol"] = typeToString(packet.decode_type);
  metadata["raw_type"] = metadata["protocol"]; metadata["hex"] = resultToHexidecimal(&packet);
  metadata["raw_count"] = item.packet.rawlen - 1; metadata["captured_at_epoch_ms"] = item.epochMs;
  metadata["frame_kind"] = tclFrame(packet) && !hasFreshPower(packet) ? "settings_only" : "captured";
  publishCaptureMetadata(metadata.as<JsonVariantConst>());
}
// Keep the completed capture paused until recovery finishes. Copy its original
// timings before the library's optional noise filter, then rearm before queuing.
bool decodeIrCapture(decode_results &packet) {
  if (!receiver.decode(&packet, nullptr, IR_LEADING_PAIR_SKIP)) return false;
  if (packet.overflow || packet.rawlen > IR_CAPTURE_BUFFER) {
    receiver.resume();
    Serial.println("IR capture overflowed. Release the remote button and press it once.");
    return false;
  }
  if (packet.repeat || packet.rawlen <= kStartOffset) {
    receiver.resume();
    return false;
  }

  static uint16_t originalTimings[IR_CAPTURE_BUFFER];
  const uint16_t originalLength = packet.rawlen;
  for (uint16_t i = 0; i < originalLength; i++) originalTimings[i] = packet.rawbuf[i];
  bool needsResume = true;
  if (packet.decode_type == decode_type_t::UNKNOWN &&
      originalLength - kStartOffset >= IR_LEARN_UNKNOWN_MIN_TIMINGS) {
    const uint8_t previousTolerance = receiver.getTolerance();
    receiver.setTolerance(max(previousTolerance, IR_RECOVERY_TOLERANCE));
    decode_results retry{};
    // The same library dispatcher tries every enabled protocol, including its
    // normal message-length and integrity checks. Only sub-50 us spikes are filtered.
    const bool matched = receiver.decode(&retry, nullptr, IR_RECOVERY_PAIR_SKIP, IR_RECOVERY_NOISE_US);
    receiver.setTolerance(previousTolerance);
    needsResume = matched;  // decode() rearms itself when no decoder/hash matches.
    if (matched && retry.decode_type != decode_type_t::UNKNOWN && !retry.repeat && !retry.overflow) {
      packet = retry;
    }
  }

  packet.rawbuf = originalTimings;
  packet.rawlen = originalLength;
  if (needsResume) receiver.resume();
  return true;
}
// Called with irCaptureMutex held. The copied timings remain valid while frames are queued.
void captureCompletedIr() {
  decode_results packet{};
  if (!decodeIrCapture(packet)) return;
  // Every protocol uses the same path. Keep the complete original envelope.
  rememberRawDiagnosticCapture(packet, millis());

  // The library dispatcher owns protocol detection; do not reinterpret a
  // failed match as a selected brand or split it with a brand-only parser.
  const uint16_t timings = packet.rawlen - kStartOffset;
  if (isLearnableIrFrame(packet.decode_type != decode_type_t::UNKNOWN, timings)) {
    queueIrFrame(packet, kStartOffset, timings);
  }
}

void irCaptureTask(void *) {
  for (;;) {
    if (xSemaphoreTake(irCaptureMutex, pdMS_TO_TICKS(5)) == pdTRUE) {
      if (peripheralsAwake) captureCompletedIr();
      // decodeIrCapture() rearms before captureCompletedIr() queues copied frames.
      xSemaphoreGive(irCaptureMutex);
    }
    vTaskDelay(pdMS_TO_TICKS(5) ? pdMS_TO_TICKS(5) : 1);
  }
}
// Advertise controls implemented by the detected decoder/encoder, independently of the UI brand.
void addReceiverAcCapabilities(JsonDocument &frame, const stdAc::state_t &state) {
  JsonDocument profile;resolveAcProfile(typeToString(state.protocol),state.model,profile);
  if(profile.isNull())return;
  JsonObject caps=frame["ac_capabilities"].to<JsonObject>();
  for(JsonPairConst feature:profile["features"].as<JsonObjectConst>())caps[feature.key()]=feature.value();
  caps["swing"]=profile["features"]["swing_vertical"];
  caps["min_temp"]=profile["temperature"]["min"];caps["max_temp"]=profile["temperature"]["max"];caps["temperature_step"]=profile["temperature"]["step"];
  caps["source"]="IRremoteESP8266 2.9.0";caps["confidence"]="library_unverified";
  JsonArray modes=caps["modes"].to<JsonArray>();for(JsonVariantConst mode:profile["modes"].as<JsonArrayConst>())modes.add(mode);
  JsonArray fans=caps["fans"].to<JsonArray>();for(JsonPairConst fan:profile["fan_map"].as<JsonObjectConst>())fans.add(fan.key().c_str());
}
void addDecodedAcState(JsonDocument &frame,const stdAc::state_t &state,const stdAc::state_t *previous) {
  JsonDocument profile;resolveAcProfile(typeToString(state.protocol),state.model,profile);
  if(profile.isNull())return; // Recognized but unaudited decoders retain raw learning only.
  if(state.protocol==TOSHIBA_AC && decoded.bits==56)return; // Swing-only short packet does not contain absolute full settings.
  const auto decodedField=[&profile](const char *key){for(JsonVariantConst field:profile["decode_fields"].as<JsonArrayConst>())if(field.as<String>()==key)return true;return false;};
  JsonObject out=frame["state"].to<JsonObject>();
  if(state.model>0)frame["remote_model"]=state.model;
  const bool shortFujitsu=state.protocol==FUJITSU_AC && decoded.bits<(profile["full_state_min_bits"]|128);
  if(shortFujitsu){
    IRFujitsuAC remote(IR_RX_PIN);remote.setRaw(decoded.state,decoded.bits/8);
    uint8_t command=remote.getCmd();
    if(command==kFujitsuAcCmdTurnOff)out["power"]=false;
    else if(command==kFujitsuAcCmdEcono)out["eco"]=true;
    else if(command==kFujitsuAcCmdPowerful)out["turbo"]=true;
    // Swing toggles and settings copied from a previous short packet are not absolute measurements.
  }else{
    if(decodedField("power") && (!(profile["power_toggle"]|false)||previous))out["power"]=state.power;
    if(decodedField("temp"))out["temp"]=state.celsius?state.degrees:(state.degrees-32.0f)*5.0f/9.0f;
    String mode=commonMode(state.mode),fan=profileFan(state);
    if(mode.length()&&decodedField("mode"))out["mode"]=mode;if(fan.length()&&decodedField("fan"))out["fan"]=fan;
    const auto features=profile["features"];
    if((features["turbo"]|false)&&decodedField("turbo"))out["turbo"]=state.turbo;
    if((features["quiet"]|false)&&decodedField("quiet"))out["quiet"]=state.quiet;
    if((features["swing_vertical"]|false)&&decodedField("swing_vertical")){out["swing"]=state.swingv!=stdAc::swingv_t::kOff;out["swing_vertical"]=out["swing"];}
    if((features["swing_horizontal"]|false)&&decodedField("swing_horizontal"))out["swing_horizontal"]=state.swingh!=stdAc::swingh_t::kOff;
    if((features["eco"]|false)&&decodedField("eco"))out["eco"]=state.econo;
    if((features["sleep"]|false)&&decodedField("sleep"))out["sleep"]=state.sleep>=0;
    if((features["display"]|false)&&decodedField("display"))out["display"]=state.light;
    if((features["filter"]|false)&&decodedField("filter"))out["filter"]=state.filter;
    if((features["clean"]|false)&&decodedField("clean"))out["clean"]=state.clean;
    if((features["beep"]|false)&&decodedField("beep"))out["beep"]=state.beep;
    if((features["i_feel"]|false)&&decodedField("i_feel"))out["i_feel"]=state.iFeel;
  }
  if(!out.size()){frame.remove("state");return;}
  out["source"]="ir_receiver";
  frame["frame_kind"]=!out["power"].isNull()&&!out["temp"].isNull()&&!out["mode"].isNull()&&!out["fan"].isNull()?"full_state":"partial_state";
  if(String(frame["frame_kind"]|"")=="full_state")rememberAcState(state);
  addReceiverAcCapabilities(frame,state);
}
bool isLearnableIrFrame(bool recognized, uint16_t timings) {
  // Preserve recognized codes and substantial raw captures for learning.
  return recognized || timings >= IR_LEARN_UNKNOWN_MIN_TIMINGS;
}
bool isPendingIrCaptureFresh(uint32_t capturedMs, uint64_t capturedEpochMs) {
  if (int32_t(capturedMs - learningDeadline) >= 0) return false;
  if (learningRequestedAtEpochMs && capturedEpochMs)
    return capturedEpochMs >= learningRequestedAtEpochMs;
  return int32_t(capturedMs - learningStartedMs) >= 0;
}
// BEGIN LOCAL IR DIAGNOSTICS
// Explicit Serial commands only. No emission at boot and no cloud/raw fallback.
IRsend diagnosticTransmitter(IR_TX_PIN, IR_TX_INVERTED);
// Access only while irCaptureMutex is held, including from the capture task.
constexpr uint32_t RAW_DIAGNOSTIC_LEARN_MS = 15000UL;
constexpr uint32_t RAW_DIAGNOSTIC_REPLAY_MS = 120000UL;
constexpr uint32_t RAW_DIAGNOSTIC_MAX_TOTAL_US = 1500000UL;
constexpr uint32_t RAW_DIAGNOSTIC_MAX_MARK_US = 60000UL;
uint16_t rawReplayTicks[IR_CAPTURE_BUFFER] = {};
uint16_t rawReplayCount = 0, rawReplayCarrierKhz = 0;
bool rawReplayArmed = false, rawReplayReady = false;
uint32_t rawReplayStartedMs = 0, rawReplayCapturedMs = 0;

void rememberRawDiagnosticCapture(const decode_results &packet, uint32_t capturedMs) {
  if (!rawReplayArmed || int32_t(capturedMs - rawReplayStartedMs) < 0 ||
      uint32_t(millis() - rawReplayStartedMs) >= RAW_DIAGNOSTIC_LEARN_MS) return;
  if (packet.overflow || packet.repeat || !packet.rawbuf ||
      packet.rawlen <= kStartOffset || packet.rawlen > IR_CAPTURE_BUFFER) return;
  const uint16_t count = packet.rawlen - kStartOffset;
  // Unknown captures can be replayed explicitly, but short noise is not a command.
  if (count < IR_LEARN_UNKNOWN_MIN_TIMINGS) return;
  uint32_t totalUs = 0;
  for (uint16_t i = 0; i < count; i++) {
    const uint32_t duration = uint32_t(packet.rawbuf[i + kStartOffset]) * kRawTick;
    if (!duration || (!(i & 1) && duration > RAW_DIAGNOSTIC_MAX_MARK_US)) return;
    totalUs += duration;
    if (totalUs > RAW_DIAGNOSTIC_MAX_TOTAL_US) return;
  }
  for (uint16_t i = 0; i < count; i++) rawReplayTicks[i] = packet.rawbuf[i + kStartOffset];
  rawReplayCount = count;
  rawReplayCapturedMs = capturedMs;
  rawReplayArmed = false;
  rawReplayReady = true;
  Serial.printf("IR learned: %s | %u timings | carrier %u kHz selected, NOT measured. Type ir-replay within two minutes.\n",
    typeToString(packet.decode_type).c_str(), count, rawReplayCarrierKhz);
}

bool beginDiagnosticIrSend() {
  if (!peripheralsAwake || !IR_TX_ENABLED) {
    Serial.println("IR diagnostic refused: IR is disabled or outside the awake schedule.");
    return false;
  }
  if (!irCaptureMutex || xSemaphoreTake(irCaptureMutex, pdMS_TO_TICKS(1000)) != pdTRUE) {
    Serial.println("IR diagnostic refused: receiver is busy.");
    return false;
  }
  captureCompletedIr();
  receiver.pause();
  takeQueuedIrFrames();
  processQueuedIrFrames();
  diagnosticTransmitter.begin();
  return true;
}

void finishDiagnosticIrSend(bool transmitted) {
  finishIrTransmission(transmitted);
  receiver.resume();
  xSemaphoreGive(irCaptureMutex);
}

void armRawDiagnostic(uint16_t carrierKhz) {
  if (carrierKhz < 30 || carrierKhz > 60) {
    Serial.println("Choose a verified carrier from 30 to 60 kHz; example: ir-learn 38. RX cannot measure it.");
    return;
  }
  if (!beginDiagnosticIrSend()) return;
  // beginDiagnosticIrSend drained completed packets and cleared the RX buffer.
  // A frame that began before arming cannot become a fresh learned command.
  rawReplayReady = false;
  rawReplayCount = 0;
  rawReplayCarrierKhz = carrierKhz;
  rawReplayStartedMs = millis();
  rawReplayArmed = true;
  finishDiagnosticIrSend(false);
  Serial.printf("For 15 seconds: press the original AC remote once toward RX. Raw replay will use %u kHz, 50%% duty.\n", carrierKhz);
}

void replayRawDiagnostic() {
  if (!beginDiagnosticIrSend()) return;
  if (!rawReplayReady ||
      uint32_t(millis() - rawReplayCapturedMs) >= RAW_DIAGNOSTIC_REPLAY_MS) {
    rawReplayReady = false;
    finishDiagnosticIrSend(false);
    Serial.println("No fresh raw capture. Use ir-learn <carrier kHz>, then press the original remote.");
    return;
  }
  diagnosticTransmitter.enableIROut(rawReplayCarrierKhz, 50);
  // Preserve the whole captured envelope, including internal gaps/auxiliary
  // frames. 32-bit spaces avoid sendRaw(uint16_t[]) truncating long gaps.
  for (uint16_t i = 0; i < rawReplayCount; i++) {
    const uint32_t duration = uint32_t(rawReplayTicks[i]) * kRawTick;
    if (i & 1) diagnosticTransmitter.space(duration);
    else diagnosticTransmitter.mark(uint16_t(duration));
  }
  rawReplayReady = false;
  finishDiagnosticIrSend(true);
  Serial.println("Original captured IR timings replayed once; AC response remains unconfirmed.");
}

void expireRawDiagnosticLearning() {
  if (!irCaptureMutex || xSemaphoreTake(irCaptureMutex, 0) != pdTRUE) return;
  if (rawReplayArmed && uint32_t(millis() - rawReplayStartedMs) >= RAW_DIAGNOSTIC_LEARN_MS) {
    rawReplayArmed = false;
    Serial.println("IR learning expired without a complete capture. Use ir-learn <carrier kHz> to retry.");
  }
  xSemaphoreGive(irCaptureMutex);
}

void handleIrDiagnosticCommand(const char *command) {
  if (!strcmp(command, "ir-help")) {
    Serial.println("IR diagnostics: ir-test | ir-learn <carrier kHz> | ir-replay. Example: ir-learn 38 (carrier is selected, not measured).");
    Serial.println("Use Newline at 115200 baud. Learning/replay accepts every captured protocol.");
  } else if (!strcmp(command, "ir-test")) {
    if (!beginDiagnosticIrSend()) return;
    diagnosticTransmitter.enableIROut(38, 50);
    // Five short carrier bursts for a camera/scope check, never a sustained HIGH.
    for (uint8_t i = 0; i < 5; i++) {
      diagnosticTransmitter.mark(10000);
      diagnosticTransmitter.space(40000);
    }
    finishDiagnosticIrSend(true);
    Serial.println("IR test: five 10 ms bursts at 38 kHz; this is NOT an AC command.");
  } else if (!strncmp(command, "ir-learn", 8)) {
    if (strlen(command) != 11 || command[8] != ' ' ||
        command[9] < '0' || command[9] > '9' || command[10] < '0' || command[10] > '9') {
      Serial.println("Use ir-learn <carrier kHz>, for example ir-learn 38. RX cannot measure carrier frequency.");
      return;
    }
    const uint16_t carrierKhz = (command[9] - '0') * 10 + (command[10] - '0');
    armRawDiagnostic(carrierKhz);
  } else if (!strcmp(command, "ir-replay")) {
    replayRawDiagnostic();
  } else {
    Serial.println("Unknown diagnostic command. Type ir-help.");
  }
}

void serviceIrDiagnostics() {
  expireRawDiagnosticLearning();
  static char command[24];
  static uint8_t length = 0;
  static bool overflow = false;
  // Bound parsing work and discard overlong lines rather than executing a prefix.
  for (uint8_t count = 0; count < 64 && Serial.available(); count++) {
    const char ch = Serial.read();
    if (ch == '\r') continue;
    if (ch == '\n') {
      if (overflow) Serial.println("Diagnostic command too long. Type ir-help.");
      else if (length) {
        command[length] = '\0';
        handleIrDiagnosticCommand(command);
      }
      length = 0;
      overflow = false;
      break;
    }
    if (overflow) continue;
    if (length + 1 >= sizeof(command)) overflow = true;
    else command[length++] = ch;
  }
}
// END LOCAL IR DIAGNOSTICS

void processIrFrame(const IrCapturedFrame &capture) {
  decoded = capture.packet; decoded.rawbuf = const_cast<uint16_t *>(capture.ticks);
  JsonDocument frame;
  frame["success"] = true; frame["protocol"] = typeToString(decoded.decode_type);
  frame["raw_type"] = frame["protocol"]; frame["hex"] = resultToHexidecimal(&decoded);
  frame["bits"] = decoded.bits; frame["sequence"] = capture.sequence;
  frame["captured_at_ms"] = capture.capturedMs; frame["boot_count"] = bootCount;
  if (capture.epochMs) frame["captured_at_epoch_ms"] = capture.epochMs;
  String raw;
  for (uint16_t i = 1; i < decoded.rawlen; i++) {
    if (i > 1) raw += ',';
    raw += String((uint32_t)decoded.rawbuf[i] * kRawTick);
  }
  frame["raw_data"] = raw; frame["raw_count"] = decoded.rawlen - 1;
  const bool freshPower = hasFreshPower(decoded);
  frame["frame_kind"] = tclFrame(decoded) && !freshPower ? "settings_only" : "undecoded";
  stdAc::state_t acState;
  IRac::initState(&acState);
  const stdAc::state_t *previous = haveLastAcState && lastAcState.protocol == decoded.decode_type ? &lastAcState : nullptr;
  if (freshPower && IRAcUtils::decodeToState(&decoded, &acState, previous)) {
    addDecodedAcState(frame,acState,previous);
    if(!frame["state"].isNull()){
      JsonDocument lastDecoded;lastDecoded.set(frame.as<JsonVariantConst>());lastDecoded.remove("raw_data");
      latestDecodedCapture="";serializeJson(lastDecoded,latestDecodedCapture);
      Serial.printf("Decoded remote state: protocol %s | model %d | power %s | frame %s\n",
        typeToString(acState.protocol).c_str(),acState.model,
        frame["state"]["power"].isNull()?"not present":frame["state"]["power"].as<bool>()?"on":"off",
        String(frame["frame_kind"]|"").c_str());
    }
  } else {
    if (tclFrame(decoded) && !freshPower)
      Serial.println("TCL auxiliary frame: no fresh power/temperature/mode; previous power is not a new reading.");
    if (latestDecodedCapture.length()) {
      JsonDocument lastDecoded;
      if (!deserializeJson(lastDecoded, latestDecodedCapture)) frame["last_decoded"].set(lastDecoded.as<JsonVariantConst>());
    }
  }
  publishCaptureMetadata(frame.as<JsonVariantConst>());
  latestCapture = ""; serializeJson(frame, latestCapture);
  const bool recognized = decoded.decode_type != decode_type_t::UNKNOWN;
  if (recognized) latestRecognizedCapture = latestCapture;
  captureDirty = captureDirty || String(frame["frame_kind"] | "") == "full_state" || String(frame["frame_kind"] | "") == "partial_state";
  Serial.printf("Captured IR: %s, %u timings | seq %lu | bits %u | state %s\n",
    typeToString(decoded.decode_type).c_str(), decoded.rawlen - 1,
    (unsigned long)capture.sequence, decoded.bits, String(frame["hex"] | "").c_str());
  if (tclFrame(decoded))
    Serial.printf("TCL frame: type %u | raw power %s | capture age %lu ms\n",
      decoded.state[3] & 0x03, freshPower ? (decoded.state[5] & 0x04 ? "on" : "off") : "not present",
      (unsigned long)(millis() - capture.capturedMs));
  if (IR_DEBUG_RAW && decoded.decode_type == decode_type_t::UNKNOWN)
    Serial.println("IR raw timings (us): " + raw);
  if (learningId.length() && isPendingIrCaptureFresh(capture.capturedMs, capture.epochMs) &&
      (!learningProtocolOnly || recognized) && isLearnableIrFrame(recognized, decoded.rawlen - 1)) {
    setAck(learningId, true, frame.as<JsonVariantConst>()); learningId = "";
  }
}
// Only the main task takes and processes a batch. The capture task writes to the queues.
struct PendingIrFrames {
  IrCapturedFrame full, latest;
  bool haveFull = false, haveLatest = false;
};
static PendingIrFrames pendingIrFrames;

void takeQueuedIrFrames() {
  pendingIrFrames.haveFull = xQueueReceive(irFullQueue, &pendingIrFrames.full, 0) == pdTRUE;
  pendingIrFrames.haveLatest = xQueueReceive(irLatestQueue, &pendingIrFrames.latest, 0) == pdTRUE;
}

void processQueuedIrFrames() {
  const auto &batch = pendingIrFrames;
  if (batch.haveFull) processIrFrame(batch.full);
  if (batch.haveLatest && (!batch.haveFull || batch.latest.sequence != batch.full.sequence)) {
    processIrFrame(batch.latest);
  }
}

void collectIR() {
  if (xSemaphoreTake(irCaptureMutex, pdMS_TO_TICKS(10)) != pdTRUE) return;
  takeQueuedIrFrames();
  xSemaphoreGive(irCaptureMutex);
  processQueuedIrFrames();
}
void handleCommand(JsonVariantConst command) {
  String id = command["id"] | "", kind = command["kind"] | "";
  if (id.isEmpty() || id == completedCommand || id == learningId) return;
  if ((kind == "learn_ir" || kind == "ac_intent") && !peripheralsAwake) {
    setAck(id, false, JsonVariantConst(), "IR peripherals are hibernating outside the operating schedule."); return;
  }
  if (kind == "learn_ir") {
    // Use a frame received after this request was created, even if it arrived during cloud delivery.
    JsonDocument recent;
    const bool protocolOnly = command["payload"]["protocol_only"] | false;
    uint64_t requestedAt = command["created_at_epoch_ms"] | 0ULL;
    const String &recentCapture = protocolOnly ? latestRecognizedCapture : latestCapture;
    if (requestedAt && !deserializeJson(recent, recentCapture) &&
        (recent["captured_at_epoch_ms"] | 0ULL) >= requestedAt) {
      const String protocol = recent["protocol"] | "";
      if (isLearnableIrFrame(protocol.length() && protocol != "UNKNOWN", recent["raw_count"] | 0U)) {
        setAck(id, true, recent.as<JsonVariantConst>());
        return;
      }
    }
    learningId = id;
    learningProtocolOnly = protocolOnly;
    learningRequestedAtEpochMs = requestedAt;
    learningStartedMs = millis();
    learningDeadline = learningStartedMs + IR_LEARNING_WINDOW_MS;
    Serial.println("Learning: press the physical remote toward the IR receiver now.");
  }
  else if (kind == "ping") {
    JsonDocument result; result["rssi"] = WiFi.RSSI(); result["ip_address"] = WiFi.localIP().toString();
    result["firmware_version"] = VERSION; setAck(id, true, result.as<JsonVariantConst>());
  } else if (kind == "configure") {
    applyConfig(command["payload"]);
    JsonDocument result; result["interval_ms"] = intervalMs; result["wake_time"] = wakeTime; result["sleep_time"] = sleepTime;
    setAck(id, true, result.as<JsonVariantConst>());
  } else if (kind == "ac_intent") {
    transmitAcIntent(id,command["payload"]);
  } else { setAck(id, false, JsonVariantConst(), "Unsupported cloud command."); }
}
String isoUtc(time_t seconds) {
  tm value; gmtime_r(&seconds, &value); char result[25]; strftime(result, sizeof(result), "%Y-%m-%dT%H:%M:%SZ", &value); return String(result);
}
void captureTelemetryReading() {
  if (!peripheralsAwake || !telemetryOutbox.ready) return;
  if (millis() - lastReportMs < intervalMs || registryId.isEmpty() || projectUrl.isEmpty()) return;
  lastReportMs = millis();
  if (!clockReady()) { telemetryUploadError = "Measurement time unavailable until the clock synchronizes."; missedMeasurements++; return; }
  JsonDocument reading;
  reading["report_id"] = deviceId + "-" + String(bootCount) + "-" + String(reportSequence);
  reading["node_id"] = registryId; reading["boot_id"] = deviceId + "-" + String(bootCount);
  reading["sequence"] = reportSequence; reading["observed_at"] = isoUtc(time(nullptr));
  reading["interval_seconds"] = intervalMs / 1000;
  const float volts = batteryVoltage();  // Historical battery remains volts, never percent.
  if (isfinite(volts)) reading["battery"] = volts; else reading["battery"] = nullptr;
  if (WiFi.status() == WL_CONNECTED) reading["rssi"] = WiFi.RSSI(); else reading["rssi"] = nullptr;
  reading["outlet_temperature_c"] = nullptr;  // Temperature sensing is excluded; preserve the nullable transport field.
  // The existing cloud upload RPC requires a quality marker for absent readings.
  reading["rotation_rpm"] = nullptr;
  reading["rotation_quality"] = "missing";
  if (telemetryOutbox.append(reading, bootCount, reportSequence)) {
    lastMeasurementAt = reading["observed_at"].as<String>(); reportSequence++; telemetryUploadError = "";
  } else missedMeasurements++;
}

void clearTelemetryBatch() {
  telemetryDeliveryRequest.clear(); telemetryBatchRegistry = "";
}
bool prepareTelemetryBatch() {
  if (telemetryBatchRegistry != registryId ||
      strcmp(telemetryDeliveryRequest["p_token"] | "", deviceToken.c_str()) != 0) {
    clearTelemetryBatch(); telemetryBatchRegistry = registryId;
    telemetryDeliveryRequest["p_device_id"] = deviceId;
    telemetryDeliveryRequest["p_token"] = deviceToken;
    telemetryDeliveryRequest["p_readings"].to<JsonArray>();
  }
  JsonArray readings = telemetryDeliveryRequest["p_readings"].as<JsonArray>();
  const size_t target = min(TELEMETRY_UPLOAD_BATCH, telemetryOutbox.pending());
  const size_t before = readings.size();
  if (before < target) telemetryOutbox.batch(readings, before + 1);  // One flash record per loop.
  if (readings.size() == before && before == 0) {
    lastTelemetryAttemptMs = millis();
    telemetryRetryMs = min(telemetryRetryMs ? telemetryRetryMs * 2 : 5000UL, 60000UL);
    return false;
  }
  return readings.size() >= target || (readings.size() == before && before > 0);
}

bool deliverTelemetryReadings() {
  if (!telemetryOutbox.pending() || !telemetryOutbox.ready || WiFi.status() != WL_CONNECTED || !clockReady()) return false;
  JsonDocument response;
  JsonDocument &request = telemetryDeliveryRequest;
  JsonArray readings = request["p_readings"].as<JsonArray>();
  if (readings.isNull() || !readings.size()) return false;
  const int code = postCloudRpc("ecotrack_upload_measurements", request, response, 1500);
  if (code != 200 || response["success"] != true || response["node_id"].as<String>() != registryId || !response["acknowledged_ids"].is<JsonArray>()) {
    String detail = response["message"] | "";
    if (deviceToken.length()) detail.replace(deviceToken, "[redacted]");
    if (publicKey.length()) detail.replace(publicKey, "[redacted]");
    detail.replace("\n", " "); detail.replace("\r", " ");
    telemetryUploadError = String("Measurement upload HTTP ") + code +
      (detail.length() ? ": " + detail.substring(0, 160) : ". Delivery not confirmed; saved readings retained.");
    Serial.println(telemetryUploadError);
    Serial.printf("Retained reading: report %s, original node %s, observed %s\n",
      readings[0]["report_id"].as<const char *>(), readings[0]["node_id"].as<const char *>(),
      readings[0]["observed_at"].as<const char *>());
    return false;
  }
  if (!telemetryOutbox.acknowledge(JsonArrayConst(readings), response["acknowledged_ids"].as<JsonArrayConst>())) return false;
  telemetryUploadError = ""; return true;
}

bool exchange(const String &sleepingUntil) {
  if (WiFi.status() != WL_CONNECTED || !clockReady() || projectUrl.isEmpty() || !validToken(deviceToken)) return false;
  if (!cloudTls.connected()) clearTelemetryBatch();  // Leave TLS handshake memory available.
  prepareBatterySnapshot();
  JsonDocument request;
  request["p_device_id"] = deviceId; request["p_token"] = deviceToken;
  JsonObject status = request["p_status"].to<JsonObject>();
  status["firmware_version"] = VERSION; status["wifi_ssid"] = WiFi.SSID();
  status["ip_address"] = WiFi.localIP().toString(); status["rssi"] = WiFi.RSSI();
  status["capabilities"]["ir_receiver"] = true; status["capabilities"]["ir_transmitter"] = IR_TX_ENABLED;
  status["applied_config"]["interval_seconds"] = intervalMs / 1000;
  status["applied_config"]["wake_time"] = wakeTime; status["applied_config"]["sleep_time"] = sleepTime;
  status["applied_config"]["telemetry_pending"] = telemetryOutbox.pending();
  status["applied_config"]["telemetry_recovering"] = !telemetryStorageStarted || telemetryOutbox.recovering;
  status["applied_config"]["telemetry_delivery_error"] = telemetryUploadError;
  status["applied_config"]["free_heap_bytes"] = ESP.getFreeHeap();
  status["applied_config"]["largest_heap_block_bytes"] = ESP.getMaxAllocHeap();
  status["applied_config"]["telemetry_capacity"] = TelemetryOutbox::CAPACITY;
  status["applied_config"]["telemetry_error"] = telemetryOutbox.error.length() ? telemetryOutbox.error : telemetryUploadError;
  status["applied_config"]["measurement_clock_ready"] = clockReady();
  status["applied_config"]["last_measurement_at"] = lastMeasurementAt;
  status["applied_config"]["missed_measurements"] = missedMeasurements;
  writeBatteryStatus(status["applied_config"].as<JsonObject>());
  if (sleepingUntil.length()) status["sleeping_until"] = sleepingUntil;
  JsonDocument capture, ack;
  if (captureDirty && immediateObservationSupport < 0) {
    if (deserializeJson(capture, latestCapture) || capture["state"].isNull()) {
      deserializeJson(capture, latestDecodedCapture);
    }
    if (capture["state"].is<JsonObjectConst>()) status["latest_ir"].set(capture.as<JsonVariantConst>());
  }
  if (pendingAck.length() && !deserializeJson(ack, pendingAck)) request["p_ack"].set(ack.as<JsonVariantConst>());
  JsonDocument response;
  int code = postCloudRpc("ecotrack_device_exchange", request, response);
  if (code != 200 || response["success"] != true) {
    cloudStatus = "error";
    lastError = code == 401 || code == 403 ? "Cloud authentication failed. Reprovision this device." : String("Supabase request failed (HTTP ") + code + ").";
    Serial.println(lastError); return false;
  }
  cloudHeartbeatConfirmed = true;
  cloudStatus = "verified"; lastError = ""; registryId = response["node_id"] | "";
  if (immediateObservationSupport < 0) captureDirty = false;
  // Measurement delivery is acknowledged independently of heartbeats.
  if (pendingAck.length()) { pendingAck = ""; prefs.remove("ack"); }
  applyConfig(response["config"]);
  if (saveCloudAfterVerify) {
    prefs.putString("url", projectUrl); prefs.putString("public", publicKey); prefs.putString("token", deviceToken);
    prefs.putString("node", registryId); saveCloudAfterVerify = false;
  }
  if (sleepingUntil.isEmpty() && !response["command"].isNull()) handleCommand(response["command"]);
  return true;
}
bool exchange() { return exchange(String("")); }
void processProvisioning() {
  char *json = nullptr;
  if (xQueueReceive(provisionQueue, &json, 0) != pdTRUE) return;
  JsonDocument document;
  const bool parsed = !deserializeJson(document, json);
  free(json);
  if (!parsed) return;
  requestId = document["request_id"] | ""; lastError = "";
  provisionFailureFor = ""; provisionFailureMessage = "";
  String newSSID = document["ssid"] | "", newPassword = document["pass"] | "";
  if (String(document["device_id"] | "") != deviceId || newSSID.isEmpty() || newSSID.length() > 32 || newPassword.length() < 8 || newPassword.length() > 63) {
    wifiStatus = "error"; lastError = "Invalid Wi-Fi credentials or device identity."; return;
  }
  if (!document["supabase_url"].isNull()) {
    String url = document["supabase_url"] | "", key = document["supabase_key"] | "", token = document["device_token"] | "";
    if (!url.startsWith("https://") || url.length() > 160 || !validPublicKey(key) || !validToken(token)) {
      cloudStatus = "error"; lastError = "Invalid cloud provisioning settings."; return;
    }
    while (url.endsWith("/")) url.remove(url.length() - 1);
    closeCloudTransport(); immediateObservationSupport = 0; observationRetryMs = 0;
    projectUrl = url; publicKey = key; deviceToken = token;
    cloudStatus = "connecting"; saveCloudAfterVerify = true;
    pendingAck = ""; completedCommand = ""; prefs.remove("ack"); prefs.remove("completed");
  }
  const bool reconnectWifi = (document["force_reconnect"] | false) || newPassword != password;
  ssid = newSSID; password = newPassword;
  if (!reconnectWifi && WiFi.status() == WL_CONNECTED && WiFi.SSID() == ssid) { wifiStatus = "connected"; }
  else {
    closeCloudTransport(); WiFi.disconnect(); WiFi.mode(WIFI_STA); WiFi.setSleep(false); WiFi.begin(ssid.c_str(), password.c_str());
    wifiStatus = "connecting"; wifiStarted = millis();
  }
}
const char *wifiStateReason(int status) {
  switch (status) {
    case WL_NO_SSID_AVAIL: return "network not found";
    case WL_CONNECT_FAILED: return "credentials rejected";
    case WL_CONNECTION_LOST: return "connection lost";
    case WL_DISCONNECTED: return "disconnected";
    case WL_IDLE_STATUS: return "radio idle";
    default: return "association in progress";
  }
}
void manageWifi() {
  // An association with a different network is not this device's Wi-Fi, and its
  // socket cannot serve the saved project.
  if (WiFi.status() == WL_CONNECTED && !ssid.isEmpty() && WiFi.SSID() != ssid) {
    closeCloudTransport();
    WiFi.disconnect(false, false, 1000);
    wifiStatus = "connecting";
    wifiStarted = lastReconnect = millis();
    return;
  }
  if (WiFi.status() == WL_CONNECTED) {
    if (wifiStatus != "connected") {
      wifiStatus = "connected"; lastError = "";
      lastCloudPoll = millis() - min(CLOUD_POLL_MS, intervalMs);  // Report a reconnect immediately.
      configTime(UTC_OFFSET_SECONDS, 0, "pool.ntp.org", "time.google.com");
      Serial.print("ESP32 Wi-Fi IP: "); Serial.println(WiFi.localIP());
    }
    if (prefs.getString("ssid") != ssid) prefs.putString("ssid", ssid);
    if (prefs.getString("pass") != password) prefs.putString("pass", password);
    // Keep the previous firmware's credential record until both keys have been saved.
    if (prefs.isKey("wifi-config") && WiFi.SSID() == ssid &&
        prefs.getString("ssid") == ssid && prefs.getString("pass") == password) {
      prefs.remove("wifi-config");
    }
    return;
  }
  if (ssid.isEmpty()) return;
  if (wifiStatus == "connecting" && millis() - wifiStarted >= 30000) {
    wifiStatus = "error";
    lastError = String("Wi-Fi connection failed (") + wifiStateReason(WiFi.status()) + "). Check the 2.4 GHz network/password.";
  }
  if (wifiStatus == "connected") wifiStatus = "connecting";
  if (millis() - lastReconnect >= 30000) {
    // Finish the previous association attempt before applying the saved network again.
    closeCloudTransport();
    WiFi.disconnect(false, false, 1000);
    WiFi.begin(ssid.c_str(), password.c_str());
    wifiStarted = lastReconnect = millis();
    wifiStatus = "connecting";
  }
}
uint32_t secondsUntilWake() {
  int wake = clockMinutes(wakeTime), sleep = clockMinutes(sleepTime);
  if (!clockReady() || wake < 0 || sleep < 0 || wake == sleep) return 0;
  time_t now = time(nullptr); tm local; localtime_r(&now, &local);
  int seconds = local.tm_hour * 3600 + local.tm_min * 60 + local.tm_sec;
  bool awake = wake < sleep ? seconds >= wake * 60 && seconds < sleep * 60 : seconds >= wake * 60 || seconds < sleep * 60;
  if (awake) return 0;
  return (wake * 60 - seconds + 86400) % 86400;
}
// Seconds to the next schedule edge (wake or sleep), used only to bound the
// manual session started by a physical switch-on.
uint32_t secondsUntilBoundary() {
  const int wake = clockMinutes(wakeTime), sleep = clockMinutes(sleepTime);
  if (!clockReady() || wake < 0 || sleep < 0 || wake == sleep) return 0;
  time_t now = time(nullptr); tm local; localtime_r(&now, &local);
  const int seconds = local.tm_hour * 3600 + local.tm_min * 60 + local.tm_sec;
  const bool awake = wake < sleep ? (seconds >= wake * 60 && seconds < sleep * 60) : (seconds >= wake * 60 || seconds < sleep * 60);
  const int target = awake ? sleep : wake;
  const uint32_t delta = uint32_t((target * 60 - seconds + 86400) % 86400);
  return delta ? delta : 86400;
}
// Switch-on responsiveness: energize before the clock is known, but never as a
// permanent override of the saved operating window.
static bool energizeUntilClockKnown = false;
static uint32_t energizeDeadlineMs = 0;
// A switch-on boot also keeps the rail up for one bounded manual session, so
// flipping the switch always starts the device instead of dropping it at the
// next window check.
static bool switchOnOverride = false;
static time_t switchOnOverrideUntil = 0;

bool peripheralScheduleAwake() {
  const int wake = clockMinutes(wakeTime), sleep = clockMinutes(sleepTime);
  // No schedule and equal clocks preserve continuous operation/provisioning.
  if (wake < 0 || sleep < 0 || wake == sleep) {
    energizeUntilClockKnown = false;
    switchOnOverride = false;
    return true;
  }
  // A switch-on boot keeps the rail alive until SNTP answers, then the window decides.
  if (energizeUntilClockKnown) {
    if (!clockReady() && int32_t(millis() - energizeDeadlineMs) < 0) return true;
    energizeUntilClockKnown = false;
  }
  // A saved operating window is not permission to energize before time is known.
  if (!clockReady()) return false;
  if (switchOnOverride) {
    const time_t now = time(nullptr);
    if (!switchOnOverrideUntil) switchOnOverrideUntil = now + (time_t)min(secondsUntilBoundary(), SWITCH_ON_OVERRIDE_MAX_SECONDS);
    if (switchOnOverrideUntil && now < switchOnOverrideUntil) return true;
    switchOnOverride = false;
    switchOnOverrideUntil = 0;
  }
  return secondsUntilWake() == 0;
}
void updatePeripheralSchedule() {
  setPeripheralsAwake(peripheralScheduleAwake());
}
void scheduledSleep() {
  updatePeripheralSchedule();
  if (millis() < 15000 || bluetoothConnected || learningId.length() || pendingAck.length() || saveCloudAfterVerify) return;
  uint32_t until = secondsUntilWake(); if (!until || millis() - lastSleepCheckMs < CLOUD_POLL_MS) return;
  lastSleepCheckMs = millis();
  uint32_t duration = min(until, RECHECK_SLEEP_SECONDS);
  collectIR(); uploadRemoteObservation();
  if (WiFi.status() == WL_CONNECTED && !exchange(isoUtc(time(nullptr) + duration))) return;
  collectIR();  // Drain any OFF captured while the sleep announcement waited for HTTPS.
  if (captureDirty && WiFi.status() == WL_CONNECTED) return;
  updatePeripheralSchedule();  // HTTPS may have returned a changed schedule.
  if (!secondsUntilWake() || bluetoothConnected || learningId.length() || pendingAck.length() || saveCloudAfterVerify) return;
  if (xSemaphoreTake(irCaptureMutex, pdMS_TO_TICKS(1000)) != pdTRUE) return;
  if (uxQueueMessagesWaiting(irFullQueue) || uxQueueMessagesWaiting(irLatestQueue)) {
    xSemaphoreGive(irCaptureMutex); return;
  }
  // IR processing, the LED driver and status LEDs stopped at the schedule boundary, even when BLE,
  // a pending acknowledgement or an HTTPS retry delayed actual CPU deep sleep.
  // The IR receiver is still powered by fixed 3V3 and cannot wake this timer-only firmware.
  if (peripheralsAwake) { xSemaphoreGive(irCaptureMutex); return; }
  xSemaphoreGive(irCaptureMutex);
  // HTTPS/IR drains can span the wake boundary; do not sleep the old duration.
  duration = min(secondsUntilWake(), RECHECK_SLEEP_SECONDS);
  if (!duration) { updatePeripheralSchedule(); return; }
  Serial.printf("Sleeping %lu seconds; reconnecting to check the cloud schedule on wake.\n", (unsigned long)duration);
  Serial.flush();
  saveClockEstimate();
  suspendBatteryStatus();
  holdBatteryLeds();
  gpio_hold_en((gpio_num_t)IR_RX_PIN); gpio_hold_en((gpio_num_t)IR_TX_PIN);
  digitalWrite(VEXT_CONTROL_PIN, HIGH); gpio_hold_en((gpio_num_t)VEXT_CONTROL_PIN);
  gpio_deep_sleep_hold_en();
  closeCloudTransport(); BLEDevice::deinit(true); WiFi.disconnect(true);
  esp_sleep_enable_timer_wakeup((uint64_t)duration * 1000000ULL); esp_deep_sleep_start();
}
// Storage is cooperative. Retain every unacknowledged file, but never drain
// the whole queue or immediately retry a rejected upload in the heartbeat loop.
void serviceTelemetryBacklog() {
  if (learningId.length() || pendingAck.length() || captureDirty) return;
  const uint32_t period = min(CLOUD_POLL_MS, intervalMs);
  const bool networkReady = WiFi.status() == WL_CONNECTED && clockReady() &&
    !projectUrl.isEmpty() && validToken(deviceToken);
  if (networkReady && uint32_t(millis() - lastCloudPoll) >= period - min(500UL, period / 2)) return;
  if (!telemetryStorageStarted) {
    // Let the first heartbeat beat flash recovery. Offline boards still start
    // retaining measurements after a bounded grace period.
    if (!cloudHeartbeatConfirmed && millis() < 15000UL && !ssid.isEmpty() && !projectUrl.isEmpty()) return;
    telemetryStorageStarted = true;
    telemetryOutbox.begin(); return;
  }
  if (!telemetryOutbox.ready) { telemetryOutbox.recoverStep(); return; }
  captureTelemetryReading();
  if (!networkReady || cloudStatus != "verified" || !telemetryOutbox.pending() ||
      telemetryLastPollMs == lastCloudPoll ||
      uint32_t(millis() - lastCloudPoll) >= period - min(500UL, period / 2) ||
      uint32_t(millis() - lastTelemetryAttemptMs) < telemetryRetryMs) return;
  if (!prepareTelemetryBatch()) return;
  if (uint32_t(millis() - lastCloudPoll) >= period / 2) return;  // Yield if flash work used the network slot.
  telemetryLastPollMs = lastCloudPoll;
  const bool delivered = deliverTelemetryReadings();
  clearTelemetryBatch();  // ACK can remove a prefix; rebuild from the retained head.
  lastTelemetryAttemptMs = millis();
  telemetryRetryMs = delivered ? 0 : min(telemetryRetryMs ? telemetryRetryMs * 2 : 5000UL, 60000UL);
}

void setup() {
  // Disable the IR LED first, then restore state and start Bluetooth/Wi-Fi.
  // Modules are powered directly by fixed 3V3 throughout CPU deep sleep.
  beginPeripheralPowerOff();
  Serial.begin(115200);
  prefs.begin("ecotrack-cloud", false);
  // Restore the latched percentage, smoothing seed and last known clock before
  // the slow boot work so the LEDs and the cloud session start immediately.
  restoreBatteryLatch();
  restoreClockEstimate();
  wakeTime = prefs.getString("wake"); sleepTime = prefs.getString("sleep"); intervalMs = prefs.getULong("interval", 5000);
  ssid = prefs.getString("ssid"); password = prefs.getString("pass");
  if (prefs.isKey("wifi-config")) {
    JsonDocument savedWifi;
    if (!deserializeJson(savedWifi, prefs.getString("wifi-config")) &&
        savedWifi["ssid"].is<const char *>() && savedWifi["pass"].is<const char *>()) {
      ssid = savedWifi["ssid"] | ""; password = savedWifi["pass"] | "";
    }
  }
  projectUrl = prefs.getString("url"); publicKey = prefs.getString("public"); deviceToken = prefs.getString("token"); registryId = prefs.getString("node");
  pendingAck = prefs.getString("ack"); completedCommand = prefs.getString("completed");
  uint64_t mac = ESP.getEfuseMac(); char hardware[32], macText[18];
  snprintf(hardware, sizeof(hardware), "esp32s3-%012llx", (unsigned long long)(mac & 0xFFFFFFFFFFFFULL)); deviceId = hardware;
  snprintf(macText, sizeof(macText), "%02X:%02X:%02X:%02X:%02X:%02X",
    (unsigned)((mac >> 40) & 0xFF), (unsigned)((mac >> 32) & 0xFF), (unsigned)((mac >> 24) & 0xFF),
    (unsigned)((mac >> 16) & 0xFF), (unsigned)((mac >> 8) & 0xFF), (unsigned)(mac & 0xFF));
  hardwareMac = macText;
  beginBatteryStatus();  // Blue/red reflect the latched estimate now.
  Serial.println("EcoTrack cloud IR receiver + transmitter: " + deviceId);
  Serial.printf("Firmware: %s\n", VERSION);
  Serial.printf("Sketch: %s | Charger status GPIO: %d (-1 = unwired)\n", SKETCH_LABEL, CHARGER_STATUS_PIN);
  Serial.println("Wiring: Heltec 3V3 powers RX and bare IR LED; Ve unused; TX GPIO5 -> 1k -> 2N2222.");
  Serial.printf("Battery wiring: GPIO %u | 100k/100k divider x%.1f | ADC 11 dB | BAT connector unused\n",
    BATTERY_ADC_PIN, BATTERY_DIVIDER_RATIO);
  Serial.println("IR diagnostics: ir-help (Newline, 115200 baud). No test is sent automatically.");
  provisionQueue = xQueueCreate(1, sizeof(char *));
  if (!provisionQueue) { Serial.println("Provisioning queue allocation failed."); while (true) delay(1000); }
  irCaptureMutex = xSemaphoreCreateMutex();
  irFullQueue = xQueueCreate(1, sizeof(IrCapturedFrame));
  irLatestQueue = xQueueCreate(1, sizeof(IrCapturedFrame));
  if (!irCaptureMutex || !irFullQueue || !irLatestQueue) {
    Serial.println("IR capture allocation failed."); while (true) delay(1000);
  }
  // Create/suspend under the mutex so the new task cannot own it when paused.
  xSemaphoreTake(irCaptureMutex, portMAX_DELAY);
  if (xTaskCreatePinnedToCore(irCaptureTask, "ecotrack-ir", 8192, nullptr, 2, &irCaptureTaskHandle, 1) != pdPASS) {
    xSemaphoreGive(irCaptureMutex);
    Serial.println("IR capture task could not start."); while (true) delay(1000);
  }
  vTaskSuspend(irCaptureTaskHandle); xSemaphoreGive(irCaptureMutex);
  // A switch-on boot is a physical request to run now: enable IR processing before
  // BLE/Wi-Fi and before the measurement queue is scanned, so the LEDs and IR
  // are live within about a second. Timer wakes still wait for the clock.
  if (esp_sleep_get_wakeup_cause() == ESP_SLEEP_WAKEUP_UNDEFINED) {
    energizeUntilClockKnown = true;
    energizeDeadlineMs = millis() + 60000UL;  // Grace only, not a schedule override.
    switchOnOverride = true;
    switchOnOverrideUntil = 0;
    setPeripheralsAwake(true);
  }
  bootCount = prefs.getUInt("boot", 0) + 1; prefs.putUInt("boot", bootCount);
  // Resume the last smoothed pack voltage instead of latching a cold, load-sagged reading.
  JsonDocument previous; String stateError;
  if (!deserializeJson(previous,prefs.getString("ir-state")) && prepareAcState(previous.as<JsonVariantConst>(),lastAcState,stateError)) haveLastAcState = true;
  WiFi.mode(WIFI_STA); WiFi.setSleep(false); configTime(UTC_OFFSET_SECONDS, 0, "pool.ntp.org", "time.google.com");
  updatePeripheralSchedule();  // localtime must use UTC+8 before consulting the saved schedule.
  if (ssid.length()) {
    WiFi.disconnect(false, false, 1000);
    WiFi.begin(ssid.c_str(), password.c_str());
    wifiStatus = "connecting";
    wifiStarted = lastReconnect = millis();
  }
  if (projectUrl.length()) cloudStatus = "connecting";
  beginBluetooth();  // Wi-Fi association is already running; storage recovery is deferred.
  updateBleInfo();
}
void loop() {
  updatePeripheralSchedule();
  updateBatteryStatus();
  processProvisioning(); manageWifi(); updatePeripheralSchedule(); collectIR();
  serviceIrDiagnostics();
  if (millis() - lastClockSaveMs >= CLOCK_SAVE_PERIOD_MS) saveClockEstimate();
  if (advertiseAgain) { advertiseAgain = false; BLEDevice::startAdvertising(); }
  if (learningId.length() && (int32_t)(millis() - learningDeadline) >= 0) {
    setAck(learningId, false, JsonVariantConst(), learningProtocolOnly
      ? "No decodable IR protocol received within six seconds. Try Power on the original AC remote."
      : "No new IR signal received within six seconds.");
    learningId = "";
  }
  if (immediateObservationSupport < 0 && millis() - observationProbeMs >= 60000) immediateObservationSupport = 0;
  uploadRemoteObservation();
  const bool legacyIrUpload = captureDirty && immediateObservationSupport < 0 &&
    millis() - observationAttemptMs >= observationRetryMs;
  if (legacyIrUpload || millis() - lastCloudPoll >= min(CLOUD_POLL_MS, intervalMs)) {
    lastCloudPoll = millis();
    bool sent = exchange();
    updatePeripheralSchedule();
    // A remote press can arrive while HTTPS is exchanging status. Send it
    // before starting a separate upload of older measurement records.
    collectIR();
    uploadRemoteObservation();
    if (legacyIrUpload) {
      observationAttemptMs = millis();
      observationRetryMs = sent ? 0 : min(max(observationRetryMs * 2, 500UL), 30000UL);
    }
  }
  serviceTelemetryBacklog();
  if (millis() - lastStatusPrint >= intervalMs) {
    lastStatusPrint = millis();
    Serial.printf("Wi-Fi: %s | Supabase: %s | IR RX GPIO: %u | IR TX GPIO: %u (%s)\n", wifiStatus.c_str(), cloudStatus.c_str(), IR_RX_PIN, IR_TX_PIN, IR_TX_ENABLED ? "enabled" : "disabled");
    const float packVolts = batteryVoltage();
    if (isfinite(packVolts)) Serial.printf("Battery: %.3f V | ADC GPIO%u x%.1f\n", packVolts, BATTERY_ADC_PIN, BATTERY_DIVIDER_RATIO);
    else Serial.println("Battery: unavailable");
  }
  updateBleInfo(); scheduledSleep(); delay(5);
}
