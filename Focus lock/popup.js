/**
 * Focus Lock — popup.js
 * Renders the dashboard inside the toolbar popup.
 */

const STORAGE_KEYS = {
  LOCK_DATA: "lockData",
  TAMPER_LOG: "tamperLog",
  STATS: "stats"
};

function formatDate(timestamp) {
  if (!timestamp) return "—";
  return new Date(timestamp).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric"
  });
}

function formatRemaining(msRemaining) {
  if (msRemaining <= 0) return "Lock period complete";
  const totalMinutes = Math.floor(msRemaining / 60000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  return `${days}d ${hours}h ${minutes}m remaining`;
}

async function render() {
  const { lockData, tamperLog = [], stats = {} } = await chrome.storage.local.get([
    STORAGE_KEYS.LOCK_DATA,
    STORAGE_KEYS.TAMPER_LOG,
    STORAGE_KEYS.STATS
  ]);

  if (!lockData) return; // background.js hasn't initialized yet

  const now = Date.now();
  const msRemaining = lockData.lockEndDate - now;
  const isActive = msRemaining > 0;
  const daysRemaining = Math.max(0, Math.ceil(msRemaining / (24 * 60 * 60 * 1000)));

  // Status badge
  const badge = document.getElementById("statusBadge");
  badge.textContent = isActive ? "Active" : "Expired";
  badge.className = "badge " + (isActive ? "badge-active" : "badge-expired");

  // Countdown
  document.getElementById("countdownText").textContent = formatRemaining(msRemaining);

  // Stats grid
  document.getElementById("lockStart").textContent = formatDate(lockData.installDate);
  document.getElementById("lockEnd").textContent = formatDate(lockData.lockEndDate);
  document.getElementById("daysRemaining").textContent = isActive ? daysRemaining : "0";
  document.getElementById("blockedCount").textContent = stats.incognitoBlockedCount || 0;

  // Tamper banner
  const banner = document.getElementById("tamperBanner");
  if (tamperLog.length > 0) {
    document.getElementById("tamperBannerText").textContent =
      `${tamperLog.length} tamper attempt(s) detected and reverted.`;
    banner.classList.remove("hidden");
  } else {
    banner.classList.add("hidden");
  }
}

document.getElementById("openOptionsBtn").addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
});

document.getElementById("viewLogLink").addEventListener("click", (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
});

// Initial render + light polling while the popup is open (popups are
// short-lived, so a simple interval is sufficient — no need for alarms).
render();
const refreshInterval = setInterval(render, 30000);
window.addEventListener("unload", () => clearInterval(refreshInterval));

// Also refresh instantly if storage changes while popup is open.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local") render();
});