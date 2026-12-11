"""QuakeGuard Pro - Real-time Earthquake Detector Server for PC, Phone (PWA), and ESP32."""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field
import json
import math
import queue
import socket
import threading
import time
from typing import Any

from flask import Flask, Response, jsonify, request, send_from_directory

app = Flask(__name__, static_folder="www", static_url_path="")

DEFAULT_PORT = 5055
DEVICE_TIMEOUT_SEC = 10.0


def get_local_ip() -> str:
    """Best-effort detection of this computer's LAN IP so phones and ESP32 can connect."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.connect(("8.8.8.8", 80))
        return sock.getsockname()[0]
    except OSError:
        return "127.0.0.1"
    finally:
        sock.close()


def classify_vibration(
    delta_g: float,
    thresholds: dict[str, float],
    tilt_deg: float = 0.0,
    gyro_dps: float = 0.0,
) -> dict[str, Any]:
    """Map acceleration change (delta_g) plus tilt/gyro motion to safety status."""
    g = max(0.0, float(delta_g))
    tilt = max(0.0, float(tilt_deg))
    gyro = max(0.0, float(gyro_dps))

    # Fold slight displacement/tilt into effective vibration severity so nudges trigger alerts.
    effective_g = g
    if tilt >= 2.5 or gyro >= 6.0:
        effective_g = max(effective_g, thresholds["alert_g"])
    elif tilt >= 1.0 or gyro >= 2.5:
        effective_g = max(effective_g, thresholds["caution_g"])

    caution_g = thresholds["caution_g"]
    alert_g = thresholds["alert_g"]
    danger_g = thresholds["danger_g"]

    # Approximate local shaking level (0-10 scale; not official epicenter Richter magnitude).
    if effective_g < 0.02:
        intensity_num = 1.0
    else:
        intensity_num = min(9.9, round(1.0 + math.log10(1.0 + effective_g * 28.0) * 5.2, 1))

    if effective_g < caution_g:
        return {
            "status": "SAFE",
            "is_safe": True,
            "severity": "none",
            "label_hi": "सुरक्षित (कोई झटका नहीं)",
            "label_en": "Safe (No Tremor)",
            "intensity_scale": intensity_num,
            "roman": "I",
        }
    if effective_g < alert_g:
        return {
            "status": "CAUTION",
            "is_safe": True,
            "severity": "low",
            "label_hi": "हल्का कंपन / हलचल — सावधान रहें",
            "label_en": "Minor Vibration / Shift — Stay Alert",
            "intensity_scale": intensity_num,
            "roman": "II–III",
        }
    if effective_g < danger_g:
        return {
            "status": "ALERT",
            "is_safe": False,
            "severity": "moderate",
            "label_hi": "खतरा! भूकंप / झुकाव — सुरक्षित जगह जाएं",
            "label_en": "Alert! Quake / Shift — Take Cover",
            "intensity_scale": intensity_num,
            "roman": "IV–V",
        }
    return {
        "status": "DANGER",
        "is_safe": False,
        "severity": "severe",
        "label_hi": "गंभीर खतरा! तेज़ भूकंप — तुरंत बाहर निकलें!",
        "label_en": "DANGER! Severe Quake — Evacuate Safely!",
        "intensity_scale": intensity_num,
        "roman": "VI+",
    }


@dataclass
class MonitorState:
    """Thread-safe container for live sensor telemetry, event history, and SSE listeners."""

    lock: threading.Lock = field(default_factory=threading.Lock)
    thresholds: dict[str, float] = field(
        default_factory=lambda: {"caution_g": 0.08, "alert_g": 0.25, "danger_g": 0.55}
    )
    latest: dict[str, Any] = field(
        default_factory=lambda: {
            "delta_g": 0.0,
            "ax": 0.0,
            "ay": 0.0,
            "az": 1.0,
            "device_id": "waiting-for-sensor",
            "source": "idle",
            "battery": None,
            "timestamp": 0.0,
            "status": "SAFE",
            "is_safe": True,
            "severity": "none",
            "label_hi": "सुरक्षित (कोई झटका नहीं)",
            "label_en": "Safe (No Tremor)",
            "intensity_scale": 1.0,
            "roman": "I",
        }
    )
    peak_g: float = 0.0
    last_hardware_ts: float = 0.0
    last_event_ts: float = 0.0
    samples: deque[dict[str, Any]] = field(default_factory=lambda: deque(maxlen=120))
    events: deque[dict[str, Any]] = field(default_factory=lambda: deque(maxlen=30))
    listeners: list[queue.Queue[dict[str, Any]]] = field(default_factory=list)

    def subscribe(self) -> queue.Queue[dict[str, Any]]:
        q: queue.Queue[dict[str, Any]] = queue.Queue(maxsize=32)
        with self.lock:
            self.listeners.append(q)
        return q

    def unsubscribe(self, q: queue.Queue[dict[str, Any]]) -> None:
        with self.lock:
            if q in self.listeners:
                self.listeners.remove(q)

    def _broadcast(self, payload: dict[str, Any]) -> None:
        stale: list[queue.Queue[dict[str, Any]]] = []
        for q in self.listeners:
            try:
                q.put_nowait(payload)
            except queue.Full:
                stale.append(q)
        for q in stale:
            self.listeners.remove(q)

    def record_reading(
        self,
        delta_g: float,
        ax: float = 0.0,
        ay: float = 0.0,
        az: float = 1.0,
        tilt_deg: float = 0.0,
        gyro_dps: float = 0.0,
        device_id: str = "wall-unit-1",
        source: str = "hardware",
        battery: float | None = None,
    ) -> dict[str, Any]:
        now = time.time()
        delta_g = round(max(0.0, float(delta_g)), 4)
        tilt_deg = round(max(0.0, float(tilt_deg)), 2)
        gyro_dps = round(max(0.0, float(gyro_dps)), 2)

        with self.lock:
            classification = classify_vibration(delta_g, self.thresholds, tilt_deg=tilt_deg, gyro_dps=gyro_dps)
            if delta_g > self.peak_g:
                self.peak_g = delta_g

            if source == "hardware":
                self.last_hardware_ts = now

            reading = {
                "delta_g": delta_g,
                "ax": round(float(ax), 4),
                "ay": round(float(ay), 4),
                "az": round(float(az), 4),
                "tilt_deg": tilt_deg,
                "gyro_dps": gyro_dps,
                "device_id": device_id,
                "source": source,
                "battery": battery,
                "timestamp": now,
                "peak_g": self.peak_g,
                **classification,
            }
            self.latest = reading
            self.samples.append({"t": now, "g": delta_g, "status": classification["status"]})

            # Log significant tremor bursts with a short cooldown so events aren't spammed.
            if classification["status"] in ("CAUTION", "ALERT", "DANGER"):
                should_log = (
                    not self.events
                    or (now - self.last_event_ts) >= 2.5
                    or self.events[0]["status"] != classification["status"]
                )
                if should_log:
                    self.last_event_ts = now
                    self.events.appendleft(
                        {
                            "timestamp": now,
                            "delta_g": delta_g,
                            "status": classification["status"],
                            "is_safe": classification["is_safe"],
                            "intensity_scale": classification["intensity_scale"],
                            "roman": classification["roman"],
                            "label_hi": classification["label_hi"],
                            "label_en": classification["label_en"],
                            "source": source,
                            "device_id": device_id,
                        }
                    )

            snapshot = self._snapshot_unlocked(now)
            self._broadcast(snapshot)
            return snapshot

    def _snapshot_unlocked(self, now: float) -> dict[str, Any]:
        hw_online = (now - self.last_hardware_ts) <= DEVICE_TIMEOUT_SEC and self.last_hardware_ts > 0
        lan_ip = get_local_ip()
        return {
            "latest": self.latest,
            "peak_g": self.peak_g,
            "hardware_online": hw_online,
            "thresholds": dict(self.thresholds),
            "samples": list(self.samples),
            "events": list(self.events),
            "server": {
                "lan_ip": lan_ip,
                "port": DEFAULT_PORT,
                "phone_url": f"http://{lan_ip}:{DEFAULT_PORT}",
                "ingest_url": f"http://{lan_ip}:{DEFAULT_PORT}/api/reading",
            },
        }

    def snapshot(self) -> dict[str, Any]:
        with self.lock:
            return self._snapshot_unlocked(time.time())

    def reset(self) -> dict[str, Any]:
        now = time.time()
        with self.lock:
            self.peak_g = 0.0
            safe_info = classify_vibration(0.0, self.thresholds)
            self.latest = {
                **self.latest,
                "delta_g": 0.0,
                "peak_g": 0.0,
                "timestamp": now,
                "source": "reset",
                **safe_info,
            }
            self.samples.append({"t": now, "g": 0.0, "status": "SAFE"})
            snap = self._snapshot_unlocked(now)
            self._broadcast(snap)
            return snap

    def update_thresholds(self, payload: dict[str, Any]) -> dict[str, Any]:
        with self.lock:
            caution = float(payload.get("caution_g", self.thresholds["caution_g"]))
            alert = float(payload.get("alert_g", self.thresholds["alert_g"]))
            danger = float(payload.get("danger_g", self.thresholds["danger_g"]))
            # Enforce ascending threshold order.
            caution = max(0.02, min(caution, 1.0))
            alert = max(caution + 0.02, min(alert, 2.0))
            danger = max(alert + 0.05, min(danger, 4.0))
            self.thresholds = {
                "caution_g": round(caution, 3),
                "alert_g": round(alert, 3),
                "danger_g": round(danger, 3),
            }
            snap = self._snapshot_unlocked(time.time())
            self._broadcast(snap)
            return snap


state = MonitorState()


def _run_quake_burst(peak_g: float, steps: int = 10, interval_sec: float = 0.12) -> None:
    """Emit a realistic decaying seismic wave burst in a background thread."""
    for i in range(steps):
        envelope = math.sin((i + 1) / (steps + 1) * math.pi)
        jitter = 0.85 + 0.3 * ((i % 3) / 2.0)
        g = round(peak_g * envelope * jitter, 4)
        state.record_reading(
            delta_g=g,
            ax=round(g * 0.65, 4),
            ay=round(g * 0.45, 4),
            az=round(1.0 + g * 0.25, 4),
            device_id="simulator-wall-unit",
            source="simulation",
        )
        time.sleep(interval_sec)
    state.record_reading(
        delta_g=0.01,
        ax=0.0,
        ay=0.0,
        az=1.0,
        device_id="simulator-wall-unit",
        source="simulation",
    )


@app.get("/")
def index() -> Response:
    return send_from_directory("www", "index.html")


@app.get("/manifest.json")
def manifest() -> Response:
    return send_from_directory("www", "manifest.json", mimetype="application/manifest+json")


@app.get("/sw.js")
def service_worker() -> Response:
    resp = send_from_directory("www", "sw.js", mimetype="application/javascript")
    resp.headers["Service-Worker-Allowed"] = "/"
    return resp


@app.get("/api/status")
def api_status() -> Response:
    return jsonify(state.snapshot())


@app.post("/api/reading")
def api_reading() -> tuple[Response, int]:
    data = request.get_json(silent=True) or {}
    if "delta_g" not in data and not all(k in data for k in ("ax", "ay", "az")):
        return jsonify({"error": "Provide delta_g or ax/ay/az"}), 400

    ax = float(data.get("ax", 0.0))
    ay = float(data.get("ay", 0.0))
    az = float(data.get("az", 1.0))
    if "delta_g" in data:
        delta_g = float(data["delta_g"])
    else:
        mag = math.sqrt(ax * ax + ay * ay + az * az)
        delta_g = abs(mag - 1.0)

    snap = state.record_reading(
        delta_g=delta_g,
        ax=ax,
        ay=ay,
        az=az,
        tilt_deg=float(data.get("tilt_deg", 0.0)),
        gyro_dps=float(data.get("gyro_dps", 0.0)),
        device_id=str(data.get("device_id", "esp32-wall-1")),
        source=str(data.get("source", "hardware")),
        battery=data.get("battery"),
    )
    return jsonify({"ok": True, "status": snap["latest"]["status"], "is_safe": snap["latest"]["is_safe"]}), 200


@app.post("/api/simulate")
def api_simulate() -> tuple[Response, int]:
    data = request.get_json(silent=True) or {}
    preset = str(data.get("level", "moderate")).lower()
    preset_map = {"safe": 0.01, "low": 0.14, "moderate": 0.38, "severe": 0.82}
    peak_g = float(data.get("delta_g", preset_map.get(preset, 0.38)))
    peak_g = max(0.0, min(peak_g, 4.0))

    if data.get("immediate", False):
        snap = state.record_reading(
            delta_g=peak_g,
            ax=peak_g * 0.6,
            ay=peak_g * 0.4,
            az=1.0,
            device_id="simulator-wall-unit",
            source="simulation",
        )
        return jsonify({"ok": True, "snapshot": snap}), 200

    threading.Thread(target=_run_quake_burst, args=(peak_g,), daemon=True).start()
    return jsonify({"ok": True, "simulating_peak_g": peak_g}), 202


@app.post("/api/settings")
def api_settings() -> Response:
    data = request.get_json(silent=True) or {}
    snap = state.update_thresholds(data)
    return jsonify({"ok": True, "thresholds": snap["thresholds"]})


@app.post("/api/reset")
def api_reset() -> Response:
    snap = state.reset()
    return jsonify({"ok": True, "snapshot": snap})


@app.get("/api/stream")
def api_stream() -> Response:
    def event_stream():
        q = state.subscribe()
        try:
            # Send initial state immediately.
            yield f"data: {json.dumps(state.snapshot())}\n\n"
            while True:
                try:
                    payload = q.get(timeout=5.0)
                    yield f"data: {json.dumps(payload)}\n\n"
                except queue.Empty:
                    yield f": keepalive\n\n"
        finally:
            state.unsubscribe(q)

    return Response(event_stream(), mimetype="text/event-stream", headers={"Cache-Control": "no-cache"})


if __name__ == "__main__":
    lan_ip = get_local_ip()
    print("=" * 56)
    print("QuakeGuard Pro running!")
    print(f"  Computer App : http://localhost:{DEFAULT_PORT}")
    print(f"  Phone App    : http://{lan_ip}:{DEFAULT_PORT}")
    print(f"  ESP32 API    : http://{lan_ip}:{DEFAULT_PORT}/api/reading")
    print("=" * 56)
    app.run(host="0.0.0.0", port=DEFAULT_PORT, threaded=True)
