/**
 * Focus Lock — background.js (Manifest V3 Service Worker)
 * ---------------------------------------------------------
 * Responsibilities:
 *  1. Initialize the 21-day lock on first install.
 *  2. Detect and close Incognito windows/tabs while blocking is enabled.
 *  3. Enforce the lock: blocking cannot be disabled until the 21 days pass.
 *  4. Detect tampering with stored lock data and restore it.
 *  5. Provide a small message API for popup.html / options.html.
 */

// ---------- Constants ----------

const LOCK_DURATION_MS = 21 * 24 * 60 * 60 * 1000; // 21 days in milliseconds

const STORAGE_KEYS = {
  LOCK_DATA: "lockData",       // { installDate, lockEndDate, blockingEnabled, version }
  LOCK_HASH: "lockDataHash",   // integrity checksum of lockData
  LOCK_BACKUP: "lockDataBackup", // last known-good copy of lockData
  TAMPER_LOG: "tamperLog",     // array of { timestamp, reason, details }
  STATS: "stats"               // { incognitoBlockedCount }
};

const MAX_TAMPER_LOG_ENTRIES = 50;

// ---------- Integrity hash (lightweight, NOT cryptographically secure) ----------
// This is a basic checksum used purely to detect accidental or casual
// tampering (e.g. someone pasting new values into chrome.storage via
// devtools). It is NOT meant to stop a determined attacker who reads
// this source file — see the "Known Limitations" section in the README.

function simpleHash(str) {
  let hash = 5381;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash * 33) ^ str.charCodeAt(i)) >>> 0;
  }
  return hash.toString(16);
}

function hashLockData(lockData) {
  // Keys listed explicitly (and in a fixed order) so the hash is
  // deterministic regardless of how the object was constructed.
  const ordered = {
    installDate: lockData.installDate,
    lockEndDate: lockData.lockEndDate,
    blockingEnabled: lockData.blockingEnabled,
    version: lockData.version
  };
  return simpleHash(JSON.stringify(ordered));
}

// ---------- Storage helpers ----------

async function getAll(keys) {
  return chrome.storage.local.get(keys);
}

async function setAll(obj) {
  return chrome.storage.local.set(obj);
}

async function logTamperAttempt(reason, details = "") {
  const { tamperLog = [] } = await getAll(STORAGE_KEYS.TAMPER_LOG);
  tamperLog.push({ timestamp: Date.now(), reason, details });

  // Keep the log from growing forever.
  while (tamperLog.length > MAX_TAMPER_LOG_ENTRIES) tamperLog.shift();

  await setAll({ [STORAGE_KEYS.TAMPER_LOG]: tamperLog });
  console.warn("[Focus Lock] Tamper attempt logged:", reason, details);

  chrome.notifications.create("focuslock-tamper-" + Date.now(), {
    type: "basic",
    iconUrl: "icons/icon128.png",
    title: "⚠️ Focus Lock — Tamper Attempt Detected",
    message:
      "Focus Lock detected an attempt to modify your protection settings " +
      "and has restored them. Reason: " + reason,
    priority: 2
  });
}

// ---------- Core lock lifecycle ----------

// Runs exactly once, on first install.
async function initializeLock() {
  const now = Date.now();
  const lockData = {
    installDate: now,
    lockEndDate: now + LOCK_DURATION_MS,
    blockingEnabled: true,
    version: 1
  };
  const hash = hashLockData(lockData);

  await setAll({
    [STORAGE_KEYS.LOCK_DATA]: lockData,
    [STORAGE_KEYS.LOCK_HASH]: hash,
    [STORAGE_KEYS.LOCK_BACKUP]: lockData,
    [STORAGE_KEYS.TAMPER_LOG]: [],
    [STORAGE_KEYS.STATS]: { incognitoBlockedCount: 0 }
  });

  console.log("[Focus Lock] Lock initialized. Ends:", new Date(lockData.lockEndDate).toString());
}

// The ONLY sanctioned way to write a new lockData value. Always
// recomputes the hash and refreshes the backup at the same time.
async function commitLockData(lockData) {
  const hash = hashLockData(lockData);
  await setAll({
    [STORAGE_KEYS.LOCK_DATA]: lockData,
    [STORAGE_KEYS.LOCK_HASH]: hash,
    [STORAGE_KEYS.LOCK_BACKUP]: lockData
  });
}

/**
 * Validates the current lock state and repairs it if anything is wrong.
 * Called on startup, after every relevant storage change, and on a
 * recurring alarm — multiple independent triggers make it harder for any
 * single tamper attempt to go unnoticed.
 */
async function validateAndEnforce() {
  const data = await getAll([
    STORAGE_KEYS.LOCK_DATA,
    STORAGE_KEYS.LOCK_HASH,
    STORAGE_KEYS.LOCK_BACKUP
  ]);

  let { lockData, lockDataHash, lockDataBackup } = data;

  // Storage was wiped entirely (e.g. "Clear browsing data" cleared
  // extension storage). Re-initialize rather than throw.
  if (!lockData || !lockDataBackup) {
    await logTamperAttempt("missing-lock-data", "lockData or backup missing — reinitializing");
    await initializeLock();
    return;
  }

  const expectedHash = hashLockData(lockData);
  const now = Date.now();
  const stillLocked = now < lockData.lockEndDate;

  let tampered = false;
  let reason = "";

  if (expectedHash !== lockDataHash) {
    tampered = true;
    reason = "hash-mismatch";
  } else if (
    lockData.installDate !== lockDataBackup.installDate ||
    lockData.lockEndDate !== lockDataBackup.lockEndDate
  ) {
    // Install/end dates must never change after first being set.
    tampered = true;
    reason = "date-altered";
  } else if (stillLocked && lockData.blockingEnabled !== true) {
    // Blocking cannot be disabled while the 21-day lock is active.
    tampered = true;
    reason = "disabled-while-locked";
  }

  if (tampered) {
    await logTamperAttempt(reason, JSON.stringify(lockData));
    const restored = { ...lockDataBackup };
    if (stillLocked) restored.blockingEnabled = true;
    await commitLockData(restored);
    return;
  }

  // No tampering. If blocking was legitimately changed AFTER the lock
  // expired, sync that into the backup so it becomes the new baseline.
  if (lockData.blockingEnabled !== lockDataBackup.blockingEnabled) {
    await commitLockData(lockData);
  }
}

// ---------- Incognito detection & blocking ----------

async function isBlockingEnabled() {
  const { lockData } = await getAll(STORAGE_KEYS.LOCK_DATA);
  return !!(lockData && lockData.blockingEnabled);
}

async function bumpIncognitoBlockedCount() {
  const { stats = { incognitoBlockedCount: 0 } } = await getAll(STORAGE_KEYS.STATS);
  stats.incognitoBlockedCount = (stats.incognitoBlockedCount || 0) + 1;
  await setAll({ [STORAGE_KEYS.STATS]: stats });
}

async function blockIncognitoWindow(windowId) {
  try {
    await chrome.windows.remove(windowId);
  } catch (err) {
    console.log("[Focus Lock] Window already closed or removal failed:", err.message);
  }

  await bumpIncognitoBlockedCount();

  chrome.notifications.create("focuslock-incognito-" + Date.now(), {
    type: "basic",
    iconUrl: "icons/icon128.png",
    title: "🔒 Incognito Mode is Locked",
    message:
      "Focus Lock closed this Incognito window. Incognito is disabled until " +
      "your focus period ends. If this keeps happening, make sure Focus Lock " +
      'is allowed to run in Incognito: chrome://extensions → Focus Lock → ' +
      'Details → "Allow in Incognito".',
    priority: 2
  });
}

// Primary detection path: a brand-new Incognito window appearing.
chrome.windows.onCreated.addListener(async (window) => {
  if (!window.incognito) return;
  if (await isBlockingEnabled()) {
    await blockIncognitoWindow(window.id);
  }
});

// Fallback detection path: catch an Incognito tab directly in case the
// window-level event is missed on a particular Chrome build/platform.
chrome.tabs.onCreated.addListener(async (tab) => {
  if (!tab.incognito) return;
  if (await isBlockingEnabled()) {
    try {
      await chrome.tabs.remove(tab.id);
    } catch (err) {
      // Likely already closed by the windows.onCreated handler — fine.
    }
  }
});

// ---------- Extension lifecycle ----------

chrome.runtime.onInstalled.addListener(async () => {
  const { lockData } = await getAll(STORAGE_KEYS.LOCK_DATA);
  if (!lockData) {
    await initializeLock();
  } else {
    // This was an update/reload, not a fresh install — never reset an
    // existing lock, just re-validate it.
    await validateAndEnforce();
  }
});

chrome.runtime.onStartup.addListener(() => {
  validateAndEnforce();
});

// Recurring integrity sweep — a safety net for tampering that happens
// while the service worker is asleep (MV3 workers are non-persistent).
chrome.alarms.create("focusLockIntegrityCheck", { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "focusLockIntegrityCheck") {
    validateAndEnforce();
  }
});

// Fires immediately whenever lockData/lockDataHash change from ANY
// context — popup, options page, or someone poking at storage manually.
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local") return;
  if (changes[STORAGE_KEYS.LOCK_DATA] || changes[STORAGE_KEYS.LOCK_HASH]) {
    validateAndEnforce();
  }
});

// ---------- Message API for popup.html / options.html ----------
// All writes to lockData go through here so the UI never has to know
// about hashing/backups, and the background script remains the single
// real enforcement point (the UI's disabled checkbox is just a courtesy).
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    if (message?.type === "FOCUSLOCK_SET_BLOCKING") {
      const { lockData } = await getAll(STORAGE_KEYS.LOCK_DATA);
      const now = Date.now();

      if (now < lockData.lockEndDate && message.value === false) {
        sendResponse({ ok: false, error: "locked" });
        return;
      }

      lockData.blockingEnabled = !!message.value;
      await commitLockData(lockData);
      sendResponse({ ok: true });
      return;
    }

    sendResponse({ ok: false, error: "unknown-message" });
  })();

  return true; // keep the message channel open for the async response
});