const DEFAULTS = {
  enabled: true,
  style: "glass",
  heightPct: 50,
  gain: 1.0,
  aberration: 4.5,
};

const $ = (id) => document.getElementById(id);

function syncLabels(s) {
  $("enabled").checked = Boolean(s.enabled);
  $("style").value = s.style;
  $("heightPct").value = s.heightPct;
  $("heightVal").textContent = `${s.heightPct}%`;
  $("gain").value = s.gain;
  $("gainVal").textContent = `${Number(s.gain).toFixed(1)}x`;
  $("aberration").value = s.aberration;
  $("aberVal").textContent = `${Number(s.aberration).toFixed(1)}px`;
}

chrome.storage.sync.get(DEFAULTS, (res) => {
  syncLabels({ ...DEFAULTS, ...res });
});

$("enabled").addEventListener("change", (e) => {
  chrome.storage.sync.set({ enabled: e.target.checked });
});

$("style").addEventListener("change", (e) => {
  chrome.storage.sync.set({ style: e.target.value });
});

$("heightPct").addEventListener("input", (e) => {
  const v = Number(e.target.value);
  $("heightVal").textContent = `${v}%`;
  chrome.storage.sync.set({ heightPct: v });
});

$("gain").addEventListener("input", (e) => {
  const v = Number(e.target.value);
  $("gainVal").textContent = `${v.toFixed(1)}x`;
  chrome.storage.sync.set({ gain: v });
});

$("aberration").addEventListener("input", (e) => {
  const v = Number(e.target.value);
  $("aberVal").textContent = `${v.toFixed(1)}px`;
  chrome.storage.sync.set({ aberration: v });
});
