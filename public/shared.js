import { initializeApp } from "https://www.gstatic.com/firebasejs/11.6.1/firebase-app.js";
import {
  getAuth,
  onAuthStateChanged,
  GoogleAuthProvider,
  signInWithPopup,
  signOut
} from "https://www.gstatic.com/firebasejs/11.6.1/firebase-auth.js";
import {
  getFirestore,
  doc,
  setDoc,
  deleteDoc,
  onSnapshot,
  collection,
  getDoc,
  getDocs,
  query,
  where
} from "https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js";
import {
  getFunctions,
  httpsCallable
} from "https://www.gstatic.com/firebasejs/11.6.1/firebase-functions.js";
import {
  getStorage,
  ref as storageRef,
  uploadBytes,
  getDownloadURL,
  deleteObject
} from "https://www.gstatic.com/firebasejs/11.6.1/firebase-storage.js";

import {
  APP_ID,
  COMPANY_DOMAIN,
  ADMIN_EMAILS,
  RAFFLE_TITLE_DEFAULT,
  MAX_TICKETS_PER_PERSON,
  FUNCTIONS_REGION,
  FIREBASE_CONFIG,
  REDIRECT_FROM_HOST,
  REDIRECT_TO_HOST
} from "./config.js";

// Redirect .web.app to .firebaseapp.com (or configured host) so the app origin matches authDomain
// (fixes both iOS Safari storage partitioning and Google OAuth redirect_uri_mismatch).
if (
  REDIRECT_FROM_HOST &&
  REDIRECT_TO_HOST &&
  window.location.hostname === REDIRECT_FROM_HOST
) {
  window.location.replace(
    `https://${REDIRECT_TO_HOST}` +
    window.location.pathname +
    window.location.search +
    window.location.hash
  );
}

export { FIREBASE_CONFIG, RAFFLE_TITLE_DEFAULT, MAX_TICKETS_PER_PERSON };

export const DEFAULT_ADMIN_EMAILS = ADMIN_EMAILS;
export const DEFAULT_ALLOWED_DOMAIN = COMPANY_DOMAIN;
export const DEFAULT_RAFFLE_TITLE = RAFFLE_TITLE_DEFAULT || 'Office Raffle';
export { APP_ID };

// Fill company-specific UI text from config.js instead of hardcoding it in the HTML.
if (typeof document !== 'undefined') {
  document.querySelectorAll('[data-company-domain]').forEach((el) => {
    el.textContent = `@${COMPANY_DOMAIN}`;
  });
  document.querySelectorAll('[data-domain-placeholder]').forEach((el) => {
    el.placeholder = `${el.dataset.domainPlaceholder}@${COMPANY_DOMAIN}`;
  });
  document.querySelectorAll('[data-default-title]').forEach((el) => {
    if (el.tagName === 'INPUT') {
      el.placeholder = DEFAULT_RAFFLE_TITLE;
    } else {
      el.textContent = DEFAULT_RAFFLE_TITLE;
    }
  });
  const isAdminPage = document.title.includes('Admin');
  document.title = isAdminPage ? `${DEFAULT_RAFFLE_TITLE} — Admin` : DEFAULT_RAFFLE_TITLE;
}

export const app = initializeApp(FIREBASE_CONFIG);
export const db = getFirestore(app);
export const auth = getAuth(app);
export const functions = getFunctions(app, FUNCTIONS_REGION || 'us-central1');
export const storage = getStorage(app);

// Callable Cloud Functions
export const registerParticipantFn = httpsCallable(functions, 'registerParticipant');
export const adjustTicketsFn = httpsCallable(functions, 'adjustTickets');
export const drawWinnersFn = httpsCallable(functions, 'drawWinners');
export const clearWinnersFn = httpsCallable(functions, 'clearWinners');
export const deletePrizeFn = httpsCallable(functions, 'deletePrize');
export const deleteParticipantFn = httpsCallable(functions, 'deleteParticipant');

// Re-export Firestore & Auth primitives needed by pages
export {
  onAuthStateChanged,
  signOut,
  doc,
  setDoc,
  deleteDoc,
  onSnapshot,
  collection,
  getDoc,
  getDocs,
  query,
  where,
  storageRef,
  uploadBytes,
  getDownloadURL,
  deleteObject
};

export function prizePhotoStorageRef(prizeId) {
  return storageRef(storage, `artifacts/${APP_ID}/prizes/${prizeId}`);
}

// ==================== FIRESTORE PATH HELPERS ====================
export function settingsDocRef() {
  return doc(db, 'artifacts', APP_ID, 'public', 'data', 'raffle_settings', 'config');
}

export function prizesColRef() {
  return collection(db, 'artifacts', APP_ID, 'public', 'data', 'raffle_prizes');
}

export function prizeDocRef(prizeId) {
  return doc(db, 'artifacts', APP_ID, 'public', 'data', 'raffle_prizes', prizeId);
}

export function participantsColRef() {
  return collection(db, 'artifacts', APP_ID, 'public', 'data', 'raffle_participants');
}

export function participantDocRef(email) {
  return doc(db, 'artifacts', APP_ID, 'public', 'data', 'raffle_participants', email.toLowerCase());
}

export function ticketsColRef() {
  return collection(db, 'artifacts', APP_ID, 'public', 'data', 'raffle_tickets');
}

// ==================== SHARED HELPERS ====================
export function getDefaultCloseTimeISO() {
  return new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
}

export function normalizeEmail(email) {
  return (email || '').trim().toLowerCase();
}

export function isUserAdmin(email, adminEmails) {
  const normalized = normalizeEmail(email);
  if (!normalized) return false;
  const list = Array.isArray(adminEmails) && adminEmails.length > 0
    ? adminEmails
    : DEFAULT_ADMIN_EMAILS;
  return list.includes(normalized) || DEFAULT_ADMIN_EMAILS.includes(normalized);
}

export function isRaffleClosed(settings) {
  if (settings.isManuallyClosed) return true;
  if (settings.closeTime) {
    const closeMs = new Date(settings.closeTime).getTime();
    if (!Number.isNaN(closeMs) && Date.now() >= closeMs) {
      return true;
    }
  }
  return false;
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function toDateTimeLocalValue(isoString) {
  if (!isoString) return '';
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatCountdown(targetIso) {
  const diff = new Date(targetIso).getTime() - Date.now();
  if (Number.isNaN(diff) || diff <= 0) return '0s';
  const totalSeconds = Math.floor(diff / 1000);
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (days > 0) return `${days}d ${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

export function showToast(message, type = 'info') {
  const container = document.getElementById('toast-container');
  if (!container) return;

  const styles = {
    success: 'bg-emerald-600 text-white',
    error: 'bg-rose-600 text-white',
    warning: 'bg-amber-500 text-white',
    info: 'bg-slate-900 text-white'
  };

  const toast = document.createElement('div');
  toast.className = `pointer-events-auto px-4 py-3 rounded-xl shadow-lg text-sm font-medium flex items-center justify-between gap-3 transition-all duration-300 opacity-0 translate-y-2 ${styles[type] || styles.info}`;
  toast.innerHTML = `<span>${escapeHtml(message)}</span>`;
  container.appendChild(toast);

  requestAnimationFrame(() => {
    toast.classList.remove('opacity-0', 'translate-y-2');
  });

  setTimeout(() => {
    toast.classList.add('opacity-0', 'translate-y-2');
    setTimeout(() => toast.remove(), 300);
  }, 3500);
}

export function showAuthNotice(message) {
  const notice = document.getElementById('google-auth-notice');
  if (!notice) return;
  if (!message) {
    notice.classList.add('hidden');
    notice.textContent = '';
  } else {
    notice.textContent = message;
    notice.classList.remove('hidden');
  }
}

export function renderHeaderStatus(settings, prizes, titleSuffix = '') {
  const titleEl = document.getElementById('header-raffle-title');
  const raffleTitle = (settings.raffleTitle || DEFAULT_RAFFLE_TITLE).trim();
  if (titleEl) titleEl.textContent = raffleTitle;
  document.title = titleSuffix ? `${raffleTitle} — ${titleSuffix}` : raffleTitle;

  const container = document.getElementById('header-status-container');
  if (!container) return;

  const closed = isRaffleClosed(settings);
  const anyWinner = prizes.some((p) => Boolean(p.winner));

  if (closed && anyWinner) {
    container.className = 'flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-semibold border bg-emerald-50 border-emerald-200 text-emerald-700';
    container.innerHTML = `<span class="w-2 h-2 rounded-full bg-emerald-500"></span><span>Winners Drawn</span>`;
  } else if (closed) {
    container.className = 'flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-semibold border bg-rose-50 border-rose-200 text-rose-700';
    container.innerHTML = `<span class="w-2 h-2 rounded-full bg-rose-500"></span><span>Raffle Closed</span>`;
  } else {
    const countdown = settings.closeTime ? ` · Closes in ${formatCountdown(settings.closeTime)}` : '';
    container.className = 'flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-semibold border bg-indigo-50 border-indigo-200 text-indigo-700';
    container.innerHTML = `<span class="w-2 h-2 rounded-full bg-indigo-500 animate-pulse"></span><span>Open${escapeHtml(countdown)}</span>`;
  }
}

export async function signInWithGoogleWorkspace() {
  showAuthNotice('');
  const btn = document.getElementById('btn-google-signin');
  if (btn) btn.disabled = true;

  try {
    const provider = new GoogleAuthProvider();
    provider.setCustomParameters({
      hd: DEFAULT_ALLOWED_DOMAIN,
      prompt: 'select_account'
    });

    const result = await signInWithPopup(auth, provider);
    const user = result.user;
    const email = normalizeEmail(user?.email);

    if (!email) {
      await signOut(auth);
      showAuthNotice('Your Google account did not return an email address.');
      return null;
    }

    if (!email.endsWith(`@${DEFAULT_ALLOWED_DOMAIN}`)) {
      await signOut(auth);
      showAuthNotice(`Access is restricted to @${DEFAULT_ALLOWED_DOMAIN} accounts. You tried signing in with ${email}.`);
      showToast(`Please use your @${DEFAULT_ALLOWED_DOMAIN} Google account.`, 'error');
      return null;
    }

    return user;
  } catch (err) {
    console.error('Google Sign-In Error:', err);
    const code = err?.code || '';
    if (code === 'auth/popup-closed-by-user') {
      showAuthNotice('Sign-in popup was closed before completing.');
    } else if (code === 'auth/popup-blocked') {
      showAuthNotice('Your browser blocked the Google Sign-In popup. Please allow popups for this site and try again.');
    } else if (code === 'auth/unauthorized-domain') {
      showAuthNotice(`This domain (${window.location.hostname}) is not authorized in Firebase Console -> Authentication -> Settings -> Authorized domains.`);
    } else if (code === 'auth/operation-not-allowed') {
      showAuthNotice('Google Sign-In is not enabled yet. Enable it in Firebase Console -> Authentication -> Sign-in method -> Google.');
    } else {
      showAuthNotice(`Google Sign-In failed: ${err?.message || 'Unknown error'}`);
    }
    return null;
  } finally {
    if (btn) btn.disabled = false;
  }
}
