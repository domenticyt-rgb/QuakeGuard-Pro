(() => {
  const STORAGE_KEY = "quakeguard_config_v1";
  const DEFAULT_CONFIG = {
    mode: "mdns",
    cloudUrl: "",
    thresholds: { caution_g: 0.08, alert_g: 0.25, danger_g: 0.55 },
  };

  let config = loadConfig();
  let useLocalBackend = false;
  let alertsUnlocked = false;
  let audioCtx = null;
  let lastNotifiedAt = 0;
  let sirenTimer = null;
  let simTimer = null;
  let pollTimer = null;
  let peakG = 0.0;
  let samples = [];
  let events = [];
  let lastEventTs = 0;

  const els = {
    hwDot: document.getElementById("hw-dot"),
    hwText: document.getElementById("hw-text"),
    notifyBtn: document.getElementById("notify-btn"),
    banner: document.getElementById("safety-banner"),
    badge: document.getElementById("safety-badge"),
    title: document.getElementById("safety-title"),
    sub: document.getElementById("safety-sub"),
    deltaG: document.getElementById("delta-g-val"),
    scale: document.getElementById("scale-val"),
    peakG: document.getElementById("peak-g-val"),
    meterFill: document.getElementById("meter-fill"),
    canvas: document.getElementById("quake-canvas"),
    connMode: document.getElementById("conn-mode"),
    cloudUrlWrap: document.getElementById("cloud-url-wrap"),
    cloudUrl: document.getElementById("cloud-url"),
    thCaution: document.getElementById("th-caution"),
    thAlert: document.getElementById("th-alert"),
    thDanger: document.getElementById("th-danger"),
    saveThBtn: document.getElementById("save-th-btn"),
    resetBtn: document.getElementById("reset-btn"),
    eventsList: document.getElementById("events-list"),
    streamPill: document.getElementById("stream-pill"),
  };

  function loadConfig() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
      return {
        mode: saved.mode || DEFAULT_CONFIG.mode,
        cloudUrl: saved.cloudUrl || "",
        thresholds: { ...DEFAULT_CONFIG.thresholds, ...(saved.thresholds || {}) },
      };
    } catch (_) {
      return JSON.parse(JSON.stringify(DEFAULT_CONFIG));
    }
  }

  function saveConfig() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
    } catch (_) {}
  }

  function classifyReading(deltaG, tiltDeg = 0, gyroDps = 0) {
    const g = Math.max(0, Number(deltaG) || 0);
    const tilt = Math.max(0, Number(tiltDeg) || 0);
    const gyro = Math.max(0, Number(gyroDps) || 0);
    const th = config.thresholds;

    let effectiveG = g;
    if (tilt >= 2.5 || gyro >= 6.0) {
      effectiveG = Math.max(effectiveG, th.alert_g);
    } else if (tilt >= 1.0 || gyro >= 2.5) {
      effectiveG = Math.max(effectiveG, th.caution_g);
    }

    const intensityScale =
      effectiveG < 0.02 ? 1.0 : Math.min(9.9, Number((1.0 + Math.log10(1.0 + effectiveG * 28.0) * 5.2).toFixed(1)));

    if (effectiveG < th.caution_g) {
      return { status: "SAFE", is_safe: true, label_en: "Safe (No Tremor)", intensity_scale: intensityScale, roman: "I" };
    }
    if (effectiveG < th.alert_g) {
      return { status: "CAUTION", is_safe: true, label_en: "Minor Vibration / Shift — Stay Alert", intensity_scale: intensityScale, roman: "II-III" };
    }
    if (effectiveG < th.danger_g) {
      return { status: "ALERT", is_safe: false, label_en: "Alert! Quake / Shift — Take Cover", intensity_scale: intensityScale, roman: "IV-V" };
    }
    return { status: "DANGER", is_safe: false, label_en: "DANGER! Severe Quake — Evacuate Safely!", intensity_scale: intensityScale, roman: "VI+" };
  }

  function unlockAudioAndNotifications() {
    alertsUnlocked = true;
    const AudioContextCls = window.AudioContext || window.webkitAudioContext;
    if (AudioContextCls && !audioCtx) {
      audioCtx = new AudioContextCls();
    }
    if (audioCtx && audioCtx.state === "suspended") {
      audioCtx.resume().catch(() => {});
    }
    const capLocal = window.Capacitor?.Plugins?.LocalNotifications;
    if (capLocal && typeof capLocal.requestPermissions === "function") {
      capLocal.requestPermissions().catch(() => {});
    } else if ("Notification" in window && Notification.permission === "default") {
      Notification.requestPermission().catch(() => {});
    }
    els.notifyBtn.textContent = "Alerts Active";
  }

  function beepSiren(severe) {
    if (!alertsUnlocked || !audioCtx) return;
    try {
      const now = audioCtx.currentTime;
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = "sawtooth";
      osc.frequency.setValueAtTime(severe ? 880 : 660, now);
      osc.frequency.exponentialRampToValueAtTime(severe ? 540 : 440, now + 0.25);
      gain.gain.setValueAtTime(0.08, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.28);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(now);
      osc.stop(now + 0.3);
    } catch (_) {}
  }

  function triggerPhoneAlert(latest) {
    const now = Date.now();
    if (now - lastNotifiedAt < 5000) return;
    lastNotifiedAt = now;

    if ("vibrate" in navigator) {
      navigator.vibrate([300, 120, 300, 120, 450]);
    }
    const title = `Earthquake Alert! Level ${latest.intensity_scale} (${latest.delta_g.toFixed(2)}g)`;
    const capLocal = window.Capacitor?.Plugins?.LocalNotifications;
    if (capLocal && typeof capLocal.schedule === "function") {
      capLocal
        .schedule({
          notifications: [
            {
              id: Math.floor((now / 1000) % 100000),
              title,
              body: latest.label_en,
            },
          ],
        })
        .catch(() => {});
      return;
    }
    if ("Notification" in window && Notification.permission === "granted") {
      new Notification(title, { body: latest.label_en, icon: "icon.svg", tag: "quakeguard-alert" });
    }
  }

  function manageSiren(status) {
    if (status === "ALERT" || status === "DANGER") {
      if (!sirenTimer) {
        beepSiren(status === "DANGER");
        sirenTimer = setInterval(() => beepSiren(status === "DANGER"), 700);
      }
    } else if (sirenTimer) {
      clearInterval(sirenTimer);
      sirenTimer = null;
    }
  }

  function drawSeismograph(sampleList, thresholds) {
    const canvas = els.canvas;
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(260, Math.floor(rect.width));
    const h = Math.max(160, Math.floor(rect.height));

    if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
      canvas.width = w * dpr;
      canvas.height = h * dpr;
    }
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    ctx.strokeStyle = "rgba(148, 163, 184, 0.12)";
    ctx.lineWidth = 1;
    for (let y = 0; y <= h; y += 36) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }

    const maxG = Math.max(1.0, thresholds.danger_g * 1.4);
    const alertY = h - (thresholds.alert_g / maxG) * (h - 24) - 12;
    ctx.strokeStyle = "rgba(239, 68, 68, 0.45)";
    ctx.setLineDash([5, 5]);
    ctx.beginPath();
    ctx.moveTo(0, alertY);
    ctx.lineTo(w, alertY);
    ctx.stroke();
    ctx.setLineDash([]);

    const pts = sampleList.length ? sampleList : [{ g: 0 }, { g: 0 }];
    const count = Math.max(60, pts.length);
    const stepX = w / (count - 1);
    const offset = count - pts.length;

    ctx.beginPath();
    for (let i = 0; i < count; i++) {
      const sample = i < offset ? { g: 0 } : pts[i - offset];
      const norm = Math.min(1, sample.g / maxG);
      const x = i * stepX;
      const y = h - 12 - norm * (h - 24);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }

    const lastStatus = pts[pts.length - 1]?.status || "SAFE";
    ctx.strokeStyle =
      lastStatus === "DANGER"
        ? "#ef4444"
        : lastStatus === "ALERT"
        ? "#f97316"
        : lastStatus === "CAUTION"
        ? "#f59e0b"
        : "#22c55e";
    ctx.lineWidth = 2.5;
    ctx.stroke();
  }

  function renderEvents(list) {
    if (!list || !list.length) {
      els.eventsList.innerHTML = '<p class="empty-note">No significant tremors or shifts recorded yet.</p>';
      return;
    }
    els.eventsList.innerHTML = list
      .slice(0, 12)
      .map((ev) => {
        const dt = new Date(ev.timestamp * 1000).toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
        });
        const badgeColor = ev.status === "DANGER" ? "#ef4444" : ev.status === "ALERT" ? "#f97316" : "#f59e0b";
        return `
          <div class="event-item">
            <div>
              <div style="font-weight:700;color:${badgeColor}">${ev.label_en}</div>
              <div style="font-size:0.75rem;color:#94a3b8">${dt} • ${ev.device_id}</div>
            </div>
            <div style="text-align:right;font-weight:700;font-variant-numeric:tabular-nums">
              <div>${ev.delta_g.toFixed(2)}g</div>
              <div style="font-size:0.75rem;color:#94a3b8">Lvl ${ev.intensity_scale}</div>
            </div>
          </div>`;
      })
      .join("");
  }

  function renderSnapshot(snap) {
    const latest = snap.latest;
    els.hwDot.className = `dot ${snap.hardware_online ? "online" : "offline"}`;
    els.hwText.textContent = snap.hardware_online ? "Wall Sensor Online" : "Standalone / Test Mode";

    els.banner.className = `safety-banner state-${latest.status.toLowerCase()}`;
    els.badge.textContent = latest.is_safe ? `${latest.status} • SAFE` : `${latest.status} • UNSAFE`;
    els.title.textContent = latest.label_en;
    els.sub.textContent =
      latest.status === "SAFE"
        ? "All normal — continuously monitoring wall sensor."
        : latest.status === "CAUTION"
        ? "Minor vibration or slight shift detected. Monitor surroundings."
        : "UNSAFE! Take cover under a sturdy desk or evacuate safely.";

    els.deltaG.textContent = `${Number(latest.delta_g).toFixed(2)}g`;
    els.scale.textContent = `${latest.intensity_scale} (${latest.roman})`;
    const tiltVal = Number(latest.tilt_deg || 0);
    els.peakG.textContent =
      tiltVal >= 0.5 ? `${Number(snap.peak_g || 0).toFixed(2)}g / ${tiltVal.toFixed(1)}°` : `${Number(snap.peak_g || 0).toFixed(2)}g`;

    const pct = Math.min(100, Math.max(3, (latest.delta_g / Math.max(0.8, snap.thresholds.danger_g * 1.3)) * 100));
    els.meterFill.style.width = `${pct}%`;
    els.meterFill.style.background =
      latest.status === "DANGER"
        ? "var(--danger)"
        : latest.status === "ALERT"
        ? "var(--alert)"
        : latest.status === "CAUTION"
        ? "var(--caution)"
        : "var(--safe)";

    drawSeismograph(snap.samples || [], snap.thresholds);
    renderEvents(snap.events || []);

    manageSiren(latest.status);
    if (!latest.is_safe) {
      triggerPhoneAlert(latest);
    }
  }

  function pushLocalReading(deltaG, tiltDeg = 0, gyroDps = 0, deviceId = "wall-unit-1", online = false) {
    const now = Date.now() / 1000;
    const g = Number(deltaG) || 0;
    if (g > peakG) peakG = g;
    const cls = classifyReading(g, tiltDeg, gyroDps);

    samples.push({ t: now, g, status: cls.status });
    if (samples.length > 120) samples.shift();

    if (cls.status !== "SAFE" && (now - lastEventTs >= 2.5 || events[0]?.status !== cls.status)) {
      lastEventTs = now;
      events.unshift({ timestamp: now, delta_g: g, device_id: deviceId, ...cls });
      if (events.length > 30) events.pop();
    }

    renderSnapshot({
      latest: { delta_g: g, tilt_deg: tiltDeg, gyro_dps: gyroDps, device_id: deviceId, ...cls },
      peak_g: peakG,
      hardware_online: online,
      thresholds: config.thresholds,
      samples,
      events,
    });
  }

  function runLocalSimulation(level) {
    if (simTimer) clearInterval(simTimer);
    const peakMap = { low: 0.14, moderate: 0.38, severe: 0.82 };
    const targetPeak = peakMap[level] || 0.38;
    let step = 0;
    const total = 10;
    simTimer = setInterval(() => {
      step += 1;
      if (step > total) {
        clearInterval(simTimer);
        simTimer = null;
        pushLocalReading(0.01, 0, 0, "simulator", false);
        return;
      }
      const env = Math.sin((step / (total + 1)) * Math.PI);
      const jitter = 0.85 + 0.3 * ((step % 3) / 2);
      pushLocalReading(targetPeak * env * jitter, level === "severe" ? 3.2 : 0.4, 0, "simulator", false);
    }, 120);
  }

  async function pollExternalSensor() {
    if (useLocalBackend || config.mode === "demo") return;
    const targetUrl = config.mode === "mdns" ? "http://quakeguard.local/status" : config.cloudUrl.trim();
    if (!targetUrl) {
      els.streamPill.textContent = "Cloud URL Empty";
      return;
    }
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1800);
      const res = await fetch(targetUrl, { signal: controller.signal });
      clearTimeout(timer);
      if (!res.ok) throw new Error("HTTP " + res.status);
      const data = await res.json();
      if (data && typeof data.delta_g !== "undefined") {
        els.streamPill.textContent = config.mode === "mdns" ? "Wi-Fi Live" : "Cloud Live";
        pushLocalReading(data.delta_g, data.tilt_deg || 0, data.gyro_dps || 0, data.device_id || "wall-unit-1", true);
      }
    } catch (_) {
      els.streamPill.textContent = config.mode === "mdns" ? "Searching quakeguard.local" : "Cloud Standby";
    }
  }

  function syncSettingsUI() {
    els.connMode.value = config.mode;
    els.cloudUrl.value = config.cloudUrl;
    els.cloudUrlWrap.style.display = config.mode === "cloud" ? "block" : "none";
    els.thCaution.value = config.thresholds.caution_g;
    els.thAlert.value = config.thresholds.alert_g;
    els.thDanger.value = config.thresholds.danger_g;
  }

  els.connMode.addEventListener("change", () => {
    els.cloudUrlWrap.style.display = els.connMode.value === "cloud" ? "block" : "none";
  });

  els.notifyBtn.addEventListener("click", unlockAudioAndNotifications);

  els.resetBtn.addEventListener("click", async () => {
    manageSiren("SAFE");
    if (useLocalBackend) {
      const res = await fetch("/api/reset", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      const data = await res.json();
      if (data.snapshot) renderSnapshot(data.snapshot);
    } else {
      peakG = 0.0;
      pushLocalReading(0.0, 0.0, 0.0, "reset", false);
    }
  });

  document.querySelectorAll("[data-sim]").forEach((btn) => {
    btn.addEventListener("click", () => {
      unlockAudioAndNotifications();
      if (useLocalBackend) {
        fetch("/api/simulate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ level: btn.dataset.sim }),
        });
      } else {
        runLocalSimulation(btn.dataset.sim);
      }
    });
  });

  els.saveThBtn.addEventListener("click", async () => {
    config.mode = els.connMode.value;
    config.cloudUrl = els.cloudUrl.value.trim();
    config.thresholds = {
      caution_g: Number(els.thCaution.value) || 0.08,
      alert_g: Number(els.thAlert.value) || 0.25,
      danger_g: Number(els.thDanger.value) || 0.55,
    };
    saveConfig();
    if (useLocalBackend) {
      await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(config.thresholds),
      });
    }
    els.saveThBtn.textContent = "Saved ✓";
    setTimeout(() => {
      els.saveThBtn.textContent = "Save Connection & Sensitivity";
    }, 1400);
  });

  window.addEventListener("resize", () => {
    drawSeismograph(samples, config.thresholds);
  });

  async function init() {
    syncSettingsUI();
    if (window.location.protocol.startsWith("http")) {
      try {
        const res = await fetch("/api/status");
        if (res.ok) {
          const snap = await res.json();
          if (snap && snap.latest) {
            useLocalBackend = true;
            if ("serviceWorker" in navigator) {
              navigator.serviceWorker.register("/sw.js").catch(() => {});
            }
            renderSnapshot(snap);
            const es = new EventSource("/api/stream");
            es.onopen = () => { els.streamPill.textContent = "SSE Live"; };
            es.onmessage = (ev) => {
              try { renderSnapshot(JSON.parse(ev.data)); } catch (_) {}
            };
            return;
          }
        }
      } catch (_) {}
    }

    // Standalone APK / Electron mode
    els.streamPill.textContent = config.mode === "demo" ? "Standalone Ready" : "Auto-Discovering";
    pushLocalReading(0.0, 0.0, 0.0, "standby", false);
    pollTimer = setInterval(pollExternalSensor, 900);
  }

  init();
})();
