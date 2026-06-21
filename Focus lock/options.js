/**
 * Focus Lock — options.js
 * Renders the full settings/dashboard page and handles the protection
 * toggle. Real enforcement happens in background.js — this file only
 * mirrors that state and asks background.js to make changes.
 */

const STORAGE_KEYS = {
  LOCK_DATA: "lockData",
  TAMPER_LOG: "tamperLog"
};

const TAMPER_REASON_LABELS = {
  "hash-mismatch": "Storage data was modified directly",
  "date-altered": "Lock start/end dates were altered",
  "disabled-while-locked": "Attempted to disable protection before the lock expired",
  "missing-lock-data": "Lock data was missing or cleared (reinitialized)"
};

function formatDate(timestamp) {
  if (!timestamp) return "—";
  return new Date(timestamp).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  });
}

async function render() {
  const { lockData, tamperLog = [] } = await chrome.storage.local.get([
    STORAGE_KEYS.LOCK_DATA,
    STORAGE_KEYS.TAMPER_LOG
  ]);

  if (!lockData) return;

  const now = Date.now();
  const isActive = now < lockData.lockEndDate;
  const daysRemaining = Math.max(0, Math.ceil((lockData.lockEndDate - now) / (24 * 60 * 60 * 1000)));

  document.getElementById("lockStart").textContent = formatDate(lockData.installDate);
  document.getElementById("lockEnd").textContent = formatDate(lockData.lockEndDate);
  document.getElementById("daysRemaining").textContent = isActive ? daysRemaining : 0;

  const statusEl = document.getElementById("statusValue");
  statusEl.textContent = isActive ? "Active" : "Expired";
  statusEl.className = "dash-value " + (isActive ? "active" : "expired");

  const toggle = document.getElementById("blockingToggle");
  toggle.checked = !!lockData.blockingEnabled;
  toggle.disabled = isActive; // cannot be touched while the lock is active

  const warning = document.getElementById("toggleWarning");
  if (isActive) {
    warning.textContent = `Locked until ${formatDate(lockData.lockEndDate)}. The toggle is disabled until then.`;
    warning.classList.remove("hidden");
  } else {
    warning.classList.add("hidden");
  }

  // Tamper log table
  const tbody = document.getElementById("tamperLogBody");
  if (tamperLog.length === 0) {
    tbody.innerHTML = `<tr><td colspan="2" class="muted">No tamper attempts recorded.</td></tr>`;
  } else {
    tbody.innerHTML = tamperLog
      .slice()
      .reverse()
      .map((entry) => {
        const label = TAMPER_REASON_LABELS[entry.reason] || entry.reason;
        return `<tr><td>${formatDate(entry.timestamp)}</td><td>${label}</td></tr>`;
      })
      .join("");
  }
}

document.getElementById("blockingToggle").addEventListener("change", async (e) => {
  const desiredValue = e.target.checked;
  const warning = document.getElementById("toggleWarning");

  const response = await chrome.runtime.sendMessage({
    type: "FOCUSLOCK_SET_BLOCKING",
    value: desiredValue
  });

  if (!response?.ok) {
    // Background script rejected the change (still locked) — revert the
    // checkbox visually and explain why.
    e.target.checked = !desiredValue;
    warning.textContent = "You cannot disable protection until the 21-day lock period ends.";
    warning.classList.remove("hidden");
    return;
  }

  render();
});

render();

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local") render();
});