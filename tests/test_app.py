"""API and classification tests for QuakeGuard Pro."""

import sys
from pathlib import Path
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import server  # noqa: E402


class QuakeGuardTests(unittest.TestCase):
    def setUp(self):
        server.state.reset()
        server.state.events.clear()
        server.state.last_hardware_ts = 0.0
        self.client = server.app.test_client()

    def test_index_and_pwa_assets(self):
        res = self.client.get("/")
        self.assertEqual(res.status_code, 200)
        html = res.data.decode("utf-8")
        self.assertIn("QuakeGuard Pro", html)
        # Ensure app UI has zero Hindi/Devanagari characters as requested.
        self.assertFalse(any("\u0900" <= ch <= "\u097F" for ch in html))

        for asset in ("/manifest.json", "/sw.js", "/app.js", "/style.css"):
            r = self.client.get(asset)
            self.assertEqual(r.status_code, 200, asset)
        manifest = self.client.get("/manifest.json")
        self.assertIn("QuakeGuard", manifest.get_json()["short_name"])

    def test_reading_classification_and_safety(self):
        # Calm state -> SAFE
        r_calm = self.client.post("/api/reading", json={"delta_g": 0.02, "device_id": "wall-1"})
        self.assertEqual(r_calm.status_code, 200)
        self.assertTrue(r_calm.get_json()["is_safe"])
        self.assertEqual(r_calm.get_json()["status"], "SAFE")

        # Moderate quake -> ALERT / UNSAFE
        r_alert = self.client.post("/api/reading", json={"delta_g": 0.35, "device_id": "wall-1"})
        self.assertEqual(r_alert.status_code, 200)
        self.assertFalse(r_alert.get_json()["is_safe"])
        self.assertEqual(r_alert.get_json()["status"], "ALERT")

        # Severe quake -> DANGER / UNSAFE and event logged
        r_danger = self.client.post("/api/reading", json={"delta_g": 0.78, "device_id": "wall-1"})
        self.assertEqual(r_danger.status_code, 200)
        self.assertFalse(r_danger.get_json()["is_safe"])
        self.assertEqual(r_danger.get_json()["status"], "DANGER")

        # Slight tilt / displacement without strong shake -> ALERT / UNSAFE
        r_tilt = self.client.post(
            "/api/reading",
            json={"delta_g": 0.02, "tilt_deg": 3.2, "gyro_dps": 8.5, "device_id": "wall-1"},
        )
        self.assertEqual(r_tilt.status_code, 200)
        self.assertFalse(r_tilt.get_json()["is_safe"])
        self.assertEqual(r_tilt.get_json()["status"], "ALERT")

        status = self.client.get("/api/status").get_json()
        self.assertTrue(status["hardware_online"])
        self.assertGreaterEqual(status["peak_g"], 0.78)
        self.assertGreaterEqual(len(status["events"]), 2)

    def test_simulate_and_settings_and_reset(self):
        res = self.client.post("/api/simulate", json={"level": "severe", "immediate": True})
        self.assertEqual(res.status_code, 200)
        snap = res.get_json()["snapshot"]
        self.assertEqual(snap["latest"]["status"], "DANGER")
        self.assertFalse(snap["latest"]["is_safe"])

        upd = self.client.post("/api/settings", json={"caution_g": 0.1, "alert_g": 0.3, "danger_g": 0.6})
        self.assertEqual(upd.status_code, 200)
        self.assertEqual(upd.get_json()["thresholds"]["alert_g"], 0.3)

        rst = self.client.post("/api/reset", json={})
        self.assertEqual(rst.status_code, 200)
        self.assertEqual(rst.get_json()["snapshot"]["latest"]["status"], "SAFE")


if __name__ == "__main__":
    unittest.main(verbosity=2)
