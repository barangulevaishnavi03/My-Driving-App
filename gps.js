/* Optional GPS endpoint capture. No continuous tracking or reverse geocoding. */
(function (root) {
  "use strict";
  const form = document.getElementById("trip-form");
  const dialog = document.getElementById("trip-dialog");
  const prefixes = ["start", "destination"];
  const suffixes = ["Latitude", "Longitude", "Accuracy", "CapturedAt"];
  const draftKey = "my-driving-gps-draft-v1";
  const element = id => document.getElementById(id);
  const field = (prefix, suffix) => form.elements.namedItem(prefix + suffix);
  let isNew = false, session = 0, sequence = 0, pending = new Map();
  const validUtc = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
  function clean(value) {
    if (!value || typeof value !== "object") return null;
    const {Latitude, Longitude, Accuracy, CapturedAt} = value;
    if (![Latitude, Longitude, Accuracy].every(Number.isFinite) ||
      Latitude < -90 || Latitude > 90 || Longitude < -180 || Longitude > 180 ||
      Accuracy < 0 || Accuracy > 20000000 || !validUtc(CapturedAt)) return null;
    return {Latitude, Longitude, Accuracy, CapturedAt};
  }
  function read(prefix) {
    const raw = Object.fromEntries(suffixes.map(s => [s, field(prefix, s).value]));
    if (suffixes.some(s => raw[s] === "")) return null;
    return clean({Latitude: Number(raw.Latitude), Longitude: Number(raw.Longitude),
      Accuracy: Number(raw.Accuracy), CapturedAt: raw.CapturedAt});
  }
  function write(prefix, point) {
    for (const suffix of suffixes) field(prefix, suffix).value = point?.[suffix] ?? "";
    render(prefix);
  }
  function render(prefix, message) {
    const point = read(prefix), status = element("gps-" + prefix + "-status");
    element("gps-" + prefix + "-capture").disabled = pending.has(prefix);
    element("gps-" + prefix + "-clear").disabled = !point && !pending.has(prefix);
    status.textContent = (message ? message + (point ? " · " : "") : "") +
      (point ? point.Latitude.toFixed(6) + ", " + point.Longitude.toFixed(6) +
        " · ±" + Math.round(point.Accuracy) + " m · " + new Date(point.CapturedAt).toLocaleString() :
        (message ? "" : "Not captured"));
  }
  function saveDraft() {
    if (!isNew) return;
    const points = Object.fromEntries(prefixes.map(p => [p, read(p)]));
    try {
      if (prefixes.some(p => points[p])) localStorage.setItem(draftKey, JSON.stringify(points));
      else localStorage.removeItem(draftKey);
      element("gps-draft-status").textContent = "Unfinished GPS points are retained in this browser until saved or cleared.";
    } catch (_) {
      element("gps-draft-status").textContent = "The browser could not save your GPS draft. Keep this form open until you save the trip.";
    }
  }
  function setDeparture(point) {
    if (!isNew || !point) return;
    const date = new Date(point.CapturedAt);
    form.elements.date.value = root.DriveAnalytics.localDate(date);
    form.elements.time.value = String(date.getHours()).padStart(2,"0") + ":" + String(date.getMinutes()).padStart(2,"0");
  }
  function open(trip) {
    session++; pending.clear(); isNew = !trip;
    let draft = {};
    if (isNew) {
      try { draft = JSON.parse(localStorage.getItem(draftKey) || "{}") || {}; }
      catch (_) { draft = {}; }
    }
    for (const p of prefixes) {
      const saved = trip ? clean(Object.fromEntries(suffixes.map(s => [s, trip[p+s]]))) : clean(draft[p]);
      write(p, saved);
    }
    if (isNew) setDeparture(read("start"));
    element("gps-draft-status").textContent = isNew ?
      "Unfinished GPS points are retained in this browser until saved or cleared." :
      "Editing a saved trip. Changes to its GPS points are saved only when you save this trip.";
  }
  function afterSave() {
    if (isNew) {
      try { localStorage.removeItem(draftKey); }
      catch (_) { element("gps-draft-status").textContent = "Could not clear the GPS draft; clear it before your next trip."; }
    }
    session++; pending.clear(); isNew = false;
  }
  function capture(prefix) {
    if (!dialog.open || pending.has(prefix)) return;
    if (!root.isSecureContext || !navigator.geolocation) {
      render(prefix, "Location is unavailable. Use localhost or HTTPS and enable device location.");
      return;
    }
    const currentSession = session, request = ++sequence;
    pending.set(prefix, request);
    render(prefix, "Finding device location…");
    const stillCurrent = () => dialog.open && session === currentSession && pending.get(prefix) === request;
    navigator.geolocation.getCurrentPosition(position => {
      if (!stillCurrent()) return;
      pending.delete(prefix);
      let point;
      try {
        point = clean({Latitude: position.coords.latitude, Longitude: position.coords.longitude,
          Accuracy: position.coords.accuracy, CapturedAt: new Date(position.timestamp).toISOString()});
      } catch (_) { point = null; }
      if (!point) { render(prefix, "Device returned invalid location."); return; }
      write(prefix, point);
      if (prefix === "start") setDeparture(point);
      saveDraft();
      if (point.Accuracy > 100) render(prefix, "Low accuracy; recapture if needed.");
    }, error => {
      if (!stillCurrent()) return;
      pending.delete(prefix);
      const messages = {1:"Location permission denied. Allow location in browser settings.",2:"Location unavailable. Check device location settings.",3:"Location timed out. Try again while parked."};
      render(prefix, messages[error.code] || "Could not capture location.");
    }, {enableHighAccuracy: true, timeout: 20000, maximumAge: 0});
  }
  for (const p of prefixes) {
    element("gps-" + p + "-capture").addEventListener("click", () => capture(p));
    element("gps-" + p + "-clear").addEventListener("click", () => {
      pending.delete(p); write(p, null); saveDraft();
    });
  }
  // Hold saving while the position request is in progress; the user can clear/cancel it.
  form.addEventListener("submit", event => {
    if (pending.size) {
      event.preventDefault(); event.stopImmediatePropagation();
      element("gps-draft-status").textContent = "Wait for location capture to finish, or clear the pending capture before saving.";
    }
  }, true);
  dialog.addEventListener("close", () => {
    if (!dialog.open) { session++; pending.clear(); }
  });
  root.DriveGPS = {open, afterSave};
})(window);
