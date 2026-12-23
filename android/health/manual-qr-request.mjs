// Shared on-disk protocol between Android's explicit QR click and the container driver.
// Immutable receipts are created *before* a side effect. On uncertain outcomes do not replay.
import fs from 'node:fs';
import path from 'node:path';

export const MANUAL_QR_HANDOFF_EXIT = 43;
export const CLEAN_REINIT_EXIT = 44;
export const MANUAL_QR_WINDOW_MS = 115_000; // Same upper bound as the Android QR interaction; not a server TTL claim.
const RECEIPT_TTL_MS = 24 * 3_600_000;
const requestId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

function pruneExpiredReceipts(dir, nowMs) {
  try {
    const entries = fs.readdirSync(dir);
    for (const name of entries) {
      const full = path.join(dir, name);
      try {
        const st = fs.statSync(full);
        if (st.isFile() && nowMs - st.mtimeMs > RECEIPT_TTL_MS) {
          fs.unlinkSync(full);
        }
      } catch {}
    }
  } catch {}
}

export function validManualQrRequest(value, now = Date.now()) {
  return Boolean(value && typeof value.id === 'string' && requestId.test(value.id)
    && Number.isSafeInteger(value.at) && value.at > 0 && now >= value.at
    && now - value.at <= MANUAL_QR_WINDOW_MS && typeof value.force === 'boolean');
}

export function openManualQrRequests(stateDir, clock = Date.now, kind = 'qr', desktop = null) {
  if (kind !== 'qr' && kind !== 'quick') throw new TypeError('Unsupported manual login intent');
  const receipts = path.join(stateDir, `manual-${kind}-receipts`);
  const receipt = (value, phase) => path.join(receipts, `${value.id}.${phase}`);
  function current() {
    try {
      const file = path.join(stateDir, `manual-${kind}.json`);
      if (fs.statSync(file).size > 1024) return null;
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!validManualQrRequest(value, clock())) return null;
      return { id: value.id, at: value.at, force: value.force,
        ...(value.generation ? { generation: value.generation } : {}) };
    } catch { return null; }
  }
  return {
    isCurrent(value) {
      const latest = current();
      if (!latest || !value || latest.id !== value.id || latest.at !== value.at || latest.force !== value.force) return false;
      // A hot command belongs to the worker alive at click time. Only an explicit boot ID
      // (including a clean exit-43 handoff) may carry that click across generations.
      return !desktop || latest.id === desktop.bootId || (latest.generation || '') === desktop.generation;
    },
    pending() {
      const value = current();
      // Desktop hot delivery goes through /cmd OR cmd.json. Polling the same file before
      // the command is accepted would let a rejected/busy click run in the background.
      if (desktop && value?.id !== desktop.bootId) return null;
      return value && !fs.existsSync(receipt(value, 'submitted')) ? value : null;
    },
    hasReceipt(value, phase) {
      return validManualQrRequest(value, clock()) && ['handoff', 'submitted'].includes(phase)
        && fs.existsSync(receipt(value, phase));
    },
    claim(value, phase) {
      if (!validManualQrRequest(value, clock()) || !['handoff', 'submitted'].includes(phase)) return false;
      try {
        fs.mkdirSync(receipts, { recursive: true, mode: 0o700 });
        pruneExpiredReceipts(receipts, clock());
        fs.writeFileSync(receipt(value, phase), '', { mode: 0o600, flag: 'wx' });
        return true;
      } catch { return false; }
    }
  };
}
