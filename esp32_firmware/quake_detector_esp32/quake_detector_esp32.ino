/*
 * QuakeGuard Pro - Ultra-Compact Wall-Mounted Detector
 * Supports: ESP32-C3 SuperMini, ESP32 DevKit V1, AND budget ESP8266 (Wemos D1 Mini / NodeMCU)!
 *
 * No manual IP needed!
 *   1) Advertises mDNS hostname "http://quakeguard.local/status" for Android APK & PC App
 *      on the same Wi-Fi (CORS enabled).
 *   2) Optional Cloud Sync (FREE Google Firebase RTDB): set CLOUD_FIREBASE_URL to receive
 *      live readings & alerts anywhere in the world on 4G/5G.
 *
 * Detects BOTH:
 *   - Earthquake vibration / shaking (deltaG via 3-axis Accelerometer)
 *   - Even slight tilt, shift, or side-to-side movement (Gyroscope + Tilt angle)
 */

#if defined(ESP8266)
  #include <ESP8266WiFi.h>
  #include <ESP8266mDNS.h>
  #include <ESP8266WebServer.h>
  #include <ESP8266HTTPClient.h>
  #include <WiFiClientSecure.h>
  ESP8266WebServer httpServer(80);
  #define SDA_PIN    4   // D2 on NodeMCU / Wemos D1 Mini
  #define SCL_PIN    5   // D1 on NodeMCU / Wemos D1 Mini
  #define BUZZER_PIN 12  // D6
  #define LED_PIN    13  // D7
#else
  #include <WiFi.h>
  #include <ESPmDNS.h>
  #include <WebServer.h>
  #include <HTTPClient.h>
  WebServer httpServer(80);
  #if defined(CONFIG_IDF_TARGET_ESP32C3)
    #define SDA_PIN    8
    #define SCL_PIN    9
    #define BUZZER_PIN 4
    #define LED_PIN    5
  #else
    #define SDA_PIN    21
    #define SCL_PIN    22
    #define BUZZER_PIN 26
    #define LED_PIN    27
  #endif
#endif

#include <Wire.h>
#include <math.h>

// -------- USER CONFIG (Edit Wi-Fi name & password; paste free Firebase URL for remote access) --------
const char* WIFI_SSID = "YOUR_WIFI_NAME";
const char* WIFI_PASS = "YOUR_WIFI_PASSWORD";
const char* CLOUD_FIREBASE_URL = ""; // Free Firebase RTDB URL: "https://your-db.firebaseio.com/devices/wall-unit-1.json"
const char* DEVICE_ID = "wall-unit-1";

const uint8_t MPU_ADDR = 0x68;
const float ALERT_THRESHOLD_G   = 0.25f;
const float TILT_THRESHOLD_DEG  = 2.5f;
const float GYRO_THRESHOLD_DPS  = 6.0f;
const unsigned long CLOUD_NORMAL_MS = 2500;
const unsigned long CLOUD_QUAKE_MS  = 300;

float homeAx = 0.0f, homeAy = 0.0f, homeAz = 1.0f;
float gxBias = 0.0f, gyBias = 0.0f, gzBias = 0.0f;
bool calibrated = false;
unsigned long lastCloudMs = 0;

float latestAx = 0.0f, latestAy = 0.0f, latestAz = 1.0f;
float latestDeltaG = 0.0f, latestGyroDps = 0.0f, latestTiltDeg = 0.0f;

String buildJsonPayload() {
  return "{\"device_id\":\"" + String(DEVICE_ID) +
         "\",\"ax\":" + String(latestAx, 4) +
         ",\"ay\":" + String(latestAy, 4) +
         ",\"az\":" + String(latestAz, 4) +
         ",\"delta_g\":" + String(latestDeltaG, 4) +
         ",\"gyro_dps\":" + String(latestGyroDps, 2) +
         ",\"tilt_deg\":" + String(latestTiltDeg, 2) + "}";
}

void handleStatus() {
  httpServer.sendHeader("Access-Control-Allow-Origin", "*");
  httpServer.sendHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  httpServer.send(200, "application/json", buildJsonPayload());
}

void mpuWriteReg(uint8_t reg, uint8_t val) {
  Wire.beginTransmission(MPU_ADDR);
  Wire.write(reg);
  Wire.write(val);
  Wire.endTransmission(true);
}

bool readMpu6050(float& ax, float& ay, float& az, float& gx, float& gy, float& gz) {
  Wire.beginTransmission(MPU_ADDR);
  Wire.write(0x3B);
  if (Wire.endTransmission(false) != 0) return false;
  if (Wire.requestFrom((int)MPU_ADDR, 14, (int)true) != 14) return false;

  int16_t rawAx = (Wire.read() << 8) | Wire.read();
  int16_t rawAy = (Wire.read() << 8) | Wire.read();
  int16_t rawAz = (Wire.read() << 8) | Wire.read();
  Wire.read(); Wire.read();
  int16_t rawGx = (Wire.read() << 8) | Wire.read();
  int16_t rawGy = (Wire.read() << 8) | Wire.read();
  int16_t rawGz = (Wire.read() << 8) | Wire.read();

  ax = rawAx / 16384.0f;
  ay = rawAy / 16384.0f;
  az = rawAz / 16384.0f;
  gx = rawGx / 131.0f;
  gy = rawGy / 131.0f;
  gz = rawGz / 131.0f;
  return true;
}

float calcTiltDeg(float ax, float ay, float az) {
  float m1 = sqrtf(ax * ax + ay * ay + az * az);
  float m2 = sqrtf(homeAx * homeAx + homeAy * homeAy + homeAz * homeAz);
  if (m1 < 0.05f || m2 < 0.05f) return 0.0f;
  float cosTheta = (ax * homeAx + ay * homeAy + az * homeAz) / (m1 * m2);
  cosTheta = fmaxf(-1.0f, fminf(1.0f, cosTheta));
  return acosf(cosTheta) * 57.29578f;
}

void setup() {
  Serial.begin(115200);
  pinMode(BUZZER_PIN, OUTPUT);
  pinMode(LED_PIN, OUTPUT);
  digitalWrite(BUZZER_PIN, LOW);
  digitalWrite(LED_PIN, LOW);

  Wire.begin(SDA_PIN, SCL_PIN);
  mpuWriteReg(0x6B, 0x00);
  mpuWriteReg(0x1C, 0x00);
  mpuWriteReg(0x1B, 0x00);

  float sAx = 0, sAy = 0, sAz = 0, sGx = 0, sGy = 0, sGz = 0;
  int count = 0;
  for (int i = 0; i < 60; i++) {
    float ax, ay, az, gx, gy, gz;
    if (readMpu6050(ax, ay, az, gx, gy, gz)) {
      sAx += ax; sAy += ay; sAz += az;
      sGx += gx; sGy += gy; sGz += gz;
      count++;
    }
    delay(5);
  }
  if (count > 0) {
    homeAx = sAx / count; homeAy = sAy / count; homeAz = sAz / count;
    gxBias = sGx / count; gyBias = sGy / count; gzBias = sGz / count;
    calibrated = true;
  }

  WiFi.begin(WIFI_SSID, WIFI_PASS);
  unsigned long startAttempt = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - startAttempt < 12000) {
    delay(300);
  }

  if (WiFi.status() == WL_CONNECTED) {
    MDNS.begin("quakeguard");
    httpServer.on("/status", HTTP_GET, handleStatus);
    httpServer.begin();
  }
}

void loop() {
  httpServer.handleClient();
#if defined(ESP8266)
  MDNS.update();
#endif

  float ax = 0, ay = 0, az = 1, gx = 0, gy = 0, gz = 0;
  if (!readMpu6050(ax, ay, az, gx, gy, gz)) {
    delay(30);
    return;
  }
  if (!calibrated) {
    homeAx = ax; homeAy = ay; homeAz = az;
    gxBias = gx; gyBias = gy; gzBias = gz;
    calibrated = true;
  }

  float dx = ax - homeAx;
  float dy = ay - homeAy;
  float dz = az - homeAz;
  float deltaG = sqrtf(dx * dx + dy * dy + dz * dz);

  float dGx = gx - gxBias;
  float dGy = gy - gyBias;
  float dGz = gz - gzBias;
  float gyroDps = sqrtf(dGx * dGx + dGy * dGy + dGz * dGz);
  float tiltDeg = calcTiltDeg(ax, ay, az);

  latestAx = ax; latestAy = ay; latestAz = az;
  latestDeltaG = deltaG; latestGyroDps = gyroDps; latestTiltDeg = tiltDeg;

  bool movedOrTilted = (tiltDeg >= TILT_THRESHOLD_DEG) || (gyroDps >= GYRO_THRESHOLD_DPS);
  bool quakeDetected = (deltaG >= ALERT_THRESHOLD_G) || movedOrTilted;

  digitalWrite(BUZZER_PIN, quakeDetected ? HIGH : LOW);
  digitalWrite(LED_PIN, quakeDetected ? HIGH : LOW);

  if (strlen(CLOUD_FIREBASE_URL) > 0 && WiFi.status() == WL_CONNECTED) {
    unsigned long interval = quakeDetected ? CLOUD_QUAKE_MS : CLOUD_NORMAL_MS;
    unsigned long now = millis();
    if (now - lastCloudMs >= interval) {
      lastCloudMs = now;
      HTTPClient http;
#if defined(ESP8266)
      WiFiClientSecure client;
      client.setInsecure();
      http.begin(client, CLOUD_FIREBASE_URL);
#else
      http.begin(CLOUD_FIREBASE_URL);
#endif
      http.addHeader("Content-Type", "application/json");
      http.setTimeout(1500);
      http.PUT(buildJsonPayload());
      http.end();
    }
  }

  delay(20);
}
