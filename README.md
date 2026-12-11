# QuakeGuard Pro — Standalone Android APK & PC Earthquake Monitor

100% English cross-platform app (`www/`) compiled into:
- **Android APK** (`QuakeGuard-Pro-Android.apk`) via Capacitor + GitHub Actions Cloud Build
- **Windows Desktop App** (`QuakeGuard Pro.exe`) via Electron + electron-builder (or run immediately via `start_app.bat`)
- **ESP32 + MPU6050 Wall Sensor** (`esp32_firmware/quake_detector_esp32/quake_detector_esp32.ino`)

## 1. How to Get Your Installable Android APK & Windows `.exe` (Cloud Build)
Because Android SDK / Java JDK are not installed locally on this PC, GitHub Actions builds both installers automatically in the cloud:
1. Create a new GitHub repository and push the `QuakeGuard_Pro` folder (`git init && git add . && git commit -m "Initial QuakeGuard Pro" && git push`).
2. Open the **Actions** tab on GitHub -> **Build QuakeGuard Pro APK & PC App**.
3. Download **`QuakeGuard-Pro-Android-APK`** (`QuakeGuard-Pro-Android.apk`) for your phone and **`QuakeGuard-Pro-Windows-EXE`** for your PC.

## 2. Run on This PC Right Now (Zero Setup)
Double-click `start_app.bat` to open QuakeGuard Pro in a standalone Windows desktop window.

## 3. Connect Sensor Without Typing IP Addresses
- **Same Wi-Fi (Zero Setup):** The ESP32 advertises `http://quakeguard.local/status` via mDNS. Select **Local Wi-Fi Auto (quakeguard.local)** in the app.
- **Anywhere on 4G/5G (Cloud Sync):** Paste your free Firebase Realtime DB `.json` URL into `CLOUD_FIREBASE_URL` in the ESP32 sketch and into **Cloud Sync** in the app.
