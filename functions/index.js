const crypto = require('crypto');
const { setGlobalOptions } = require('firebase-functions/v2');
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { defineString, defineInt, defineList } = require('firebase-functions/params');
const admin = require('firebase-admin');

admin.initializeApp();

// Company, admin, and runtime settings come from functions/.env, generated from
// config.env by scripts/sync-config.js.
const APP_ID_PARAM = defineString('APP_ID');
const COMPANY_DOMAIN_PARAM = defineString('COMPANY_DOMAIN');
const ADMIN_EMAILS_PARAM = defineList('ADMIN_EMAILS');
const MAX_TICKETS_PER_PERSON_PARAM = defineInt('MAX_TICKETS_PER_PERSON', { default: 25 });
const FUNCTIONS_REGION_PARAM = defineString('FUNCTIONS_REGION', { default: 'us-central1' });

setGlobalOptions({ region: FUNCTIONS_REGION_PARAM });

const BATCH_CHUNK_SIZE = 450; // stay under Firestore's 500-write limit per batch/transaction

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function resolveAppId(appId) {
  const configuredAppId = APP_ID_PARAM.value();
  if (!appId || appId === configuredAppId) {
    return configuredAppId;
  }
  throw new HttpsError('permission-denied', 'Invalid application ID.');
}

function getBaseCollectionRefs(db, appId) {
  const base = `artifacts/${appId}/public/data`;
  return {
    configRef: db.doc(`${base}/raffle_settings/config`),
    prizesCol: db.collection(`${base}/raffle_prizes`),
    participantsCol: db.collection(`${base}/raffle_participants`),
    ticketsCol: db.collection(`${base}/raffle_tickets`),
    auditLogCol: db.collection(`${base}/raffle_audit_log`),
  };
}

/**
 * Verifies the caller is signed in with a verified Google Workspace account
 * belonging to the company domain (COMPANY_DOMAIN in config.env).
 */
function requireWorkspaceUser(request) {
  if (!request.auth || !request.auth.token) {
    throw new HttpsError('unauthenticated', 'You must be signed in.');
  }

  const token = request.auth.token;
  const provider = token.firebase && token.firebase.sign_in_provider;
  if (provider !== 'google.com') {
    throw new HttpsError('permission-denied', 'Google Sign-In is required.');
  }

  if (token.email_verified !== true || !token.email) {
    throw new HttpsError('permission-denied', 'A verified email address is required.');
  }

  const email = normalizeEmail(token.email);
  const parts = email.split('@');
  const companyDomain = COMPANY_DOMAIN_PARAM.value();
  if (parts.length !== 2 || parts[1] !== companyDomain) {
    throw new HttpsError(
      'permission-denied',
      `Access is restricted to @${companyDomain} accounts.`
    );
  }

  return email;
}

/**
 * Verifies the caller is an authorized workspace admin.
 */
async function requireAdmin(request, db, appId) {
  const email = requireWorkspaceUser(request);
  if (ADMIN_EMAILS_PARAM.value().map(normalizeEmail).includes(email)) {
    return email;
  }

  const { configRef } = getBaseCollectionRefs(db, appId);
  const configSnap = await configRef.get();
  if (configSnap.exists) {
    const adminEmails = configSnap.data().adminEmails;
    if (
      Array.isArray(adminEmails) &&
      adminEmails.map(normalizeEmail).includes(email)
    ) {
      return email;
    }
  }

  throw new HttpsError('permission-denied', 'Admin privileges are required.');
}

function isRaffleClosed(config) {
  if (!config) return true;
  if (config.isManuallyClosed === true) return true;
  if (config.closeTime) {
    const closeMs =
      typeof config.closeTime.toMillis === 'function'
        ? config.closeTime.toMillis()
        : new Date(config.closeTime).getTime();
    if (!Number.isNaN(closeMs) && Date.now() >= closeMs) {
      return true;
    }
  }
  return false;
}

/**
 * Clamps a per-person ticket allowance to the 1..MAX_TICKETS_PER_PERSON range.
 */
function clampTicketCount(value) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return 5;
  return Math.min(MAX_TICKETS_PER_PERSON_PARAM.value(), Math.max(1, n));
}

/**
 * Generates a cryptographically random 9-digit ticket number ("100000000"–"999999999").
 */
function generateTicketNumber() {
  return String(crypto.randomInt(100000000, 1000000000));
}

/**
 * Returns `count` distinct 9-digit ticket numbers that do not already exist.
 * Collisions are re-rolled until every number is free. Must be called inside a
 * transaction before any writes.
 */
async function allocateFreeTicketNumbers(tx, ticketsCol, count) {
  const chosen = [];
  const seen = new Set();

  while (chosen.length < count) {
    const needed = count - chosen.length;
    const candidates = [];
    while (candidates.length < needed) {
      const candidate = generateTicketNumber();
      if (!seen.has(candidate)) {
        seen.add(candidate);
        candidates.push(candidate);
      }
    }

    const snaps = await Promise.all(
      candidates.map((num) => tx.get(ticketsCol.doc(num)))
    );
    snaps.forEach((snap, i) => {
      if (!snap.exists) chosen.push(candidates[i]);
    });
  }

  return chosen;
}

/**
 * Applies a batch operation to many refs, in chunks under the Firestore write limit.
 */
async function writeInBatches(db, refs, applyFn) {
  for (let i = 0; i < refs.length; i += BATCH_CHUNK_SIZE) {
    const batch = db.batch();
    for (const ref of refs.slice(i, i + BATCH_CHUNK_SIZE)) {
      applyFn(batch, ref);
    }
    await batch.commit();
  }
}

/**
 * Normalizes a participant's embedded tickets array, sorted by 9-digit ticketNumber.
 */
function normalizeTicketList(rawTickets) {
  if (!Array.isArray(rawTickets)) return [];
  return rawTickets
    .filter((t) => t && t.ticketNumber)
    .map((t) => ({
      ticketNumber: String(t.ticketNumber),
      prizeId: t.prizeId || null,
    }))
    .sort((a, b) => (a.ticketNumber < b.ticketNumber ? -1 : a.ticketNumber > b.ticketNumber ? 1 : 0));
}

/**
 * Creates the caller's participant record and embeds their pre-assigned
 * 9-digit ticket array directly inside `raffle_participants/{email}` (1 doc per user).
 * Each 9-digit number is also reserved once in `raffle_tickets/{ticketNumber}` to
 * guarantee strict global uniqueness across all participants.
 *
 * Idempotent & backward-compatible:
 * - If the participant already has their full embedded `tickets` array, returns in 2 reads.
 * - If a legacy participant doc exists without an embedded `tickets` array, migrates
 *   their existing `raffle_tickets` docs into the participant doc automatically.
 */
exports.registerParticipant = onCall(async (request) => {
  const email = requireWorkspaceUser(request);
  const { appId: rawAppId, displayName: rawDisplayName } = request.data || {};
  const appId = resolveAppId(rawAppId);
  const displayName = typeof rawDisplayName === 'string' && rawDisplayName.trim()
    ? rawDisplayName.trim().slice(0, 100)
    : null;

  const db = admin.firestore();
  const { configRef, participantsCol, ticketsCol } = getBaseCollectionRefs(db, appId);
  const participantRef = participantsCol.doc(email);

  return db.runTransaction(async (tx) => {
    const [configSnap, participantSnap] = await Promise.all([
      tx.get(configRef),
      tx.get(participantRef),
    ]);

    if (!configSnap.exists) {
      throw new HttpsError('failed-precondition', 'Raffle configuration not found.');
    }

    const totalTickets = participantSnap.exists
      ? clampTicketCount(participantSnap.data().totalTickets)
      : clampTicketCount(configSnap.data().defaultTickets);

    const existingData = participantSnap.exists ? participantSnap.data() : null;
    const hasEmbeddedTickets = Boolean(existingData && Array.isArray(existingData.tickets));
    let tickets = hasEmbeddedTickets ? normalizeTicketList(existingData.tickets) : [];

    // Fast path: already registered with full embedded tickets (only 2 reads total).
    if (hasEmbeddedTickets && tickets.length >= totalTickets) {
      if (existingData.displayName !== displayName) {
        tx.update(participantRef, { displayName });
      }
      return {
        totalTickets,
        created: false,
        ticketsIssued: 0,
        tickets: tickets.map((t) => ({ ticketNumber: t.ticketNumber, email, prizeId: t.prizeId })),
      };
    }

    // Legacy migration: if participant doc existed without embedded tickets array,
    // pull their existing ticket docs once and embed them.
    if (participantSnap.exists && !hasEmbeddedTickets) {
      const legacySnap = await tx.get(ticketsCol.where('email', '==', email));
      tickets = normalizeTicketList(
        legacySnap.docs.map((d) => ({
          ticketNumber: String(d.data().ticketNumber || d.id),
          prizeId: d.data().prizeId || null,
        }))
      );
    }

    const missing = Math.max(0, totalTickets - tickets.length);
    const newNumbers = await allocateFreeTicketNumbers(tx, ticketsCol, missing);

    const updatedTickets = normalizeTicketList([
      ...tickets,
      ...newNumbers.map((num) => ({ ticketNumber: num, prizeId: null })),
    ]);

    // All reads are done above; writes below.
    tx.set(participantRef, {
      email,
      displayName,
      totalTickets,
      tickets: updatedTickets,
    });

    for (const num of newNumbers) {
      tx.set(ticketsCol.doc(num), {
        ticketNumber: num,
        email,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    }

    return {
      totalTickets,
      created: !participantSnap.exists,
      ticketsIssued: newNumbers.length,
      tickets: updatedTickets.map((t) => ({ ticketNumber: t.ticketNumber, email, prizeId: t.prizeId })),
    };
  });
});

/**
 * Places (delta > 0) or returns (delta < 0) the caller's pre-assigned tickets
 * to/from a prize inside their single `raffle_participants/{email}` document.
 * Costs only 3 Firestore reads per call (config + target prize + caller participant).
 */
exports.adjustTickets = onCall(async (request) => {
  const email = requireWorkspaceUser(request);
  const { appId: rawAppId, prizeId, delta } = request.data || {};
  const appId = resolveAppId(rawAppId);

  if (typeof prizeId !== 'string' || !prizeId.trim() || prizeId.includes('/')) {
    throw new HttpsError('invalid-argument', 'A valid prizeId is required.');
  }

  if (typeof delta !== 'number' || !Number.isInteger(delta) || delta === 0) {
    throw new HttpsError('invalid-argument', 'delta must be a non-zero integer.');
  }

  const maxTickets = MAX_TICKETS_PER_PERSON_PARAM.value();
  if (Math.abs(delta) > maxTickets) {
    throw new HttpsError(
      'invalid-argument',
      `Cannot adjust more than ${maxTickets} tickets at once.`
    );
  }

  const db = admin.firestore();
  const { configRef, prizesCol, participantsCol } = getBaseCollectionRefs(db, appId);
  const prizeRef = prizesCol.doc(prizeId);
  const participantRef = participantsCol.doc(email);

  return db.runTransaction(async (tx) => {
    const [configSnap, prizeSnap, participantSnap] = await Promise.all([
      tx.get(configRef),
      tx.get(prizeRef),
      tx.get(participantRef),
    ]);

    if (!configSnap.exists) {
      throw new HttpsError('failed-precondition', 'Raffle configuration not found.');
    }

    if (isRaffleClosed(configSnap.data())) {
      throw new HttpsError(
        'failed-precondition',
        'The raffle is closed. Entries can no longer be modified.'
      );
    }

    if (!prizeSnap.exists) {
      throw new HttpsError('not-found', 'Prize does not exist.');
    }

    if (!participantSnap.exists || !Array.isArray(participantSnap.data().tickets)) {
      throw new HttpsError('failed-precondition', 'Participant tickets not initialized. Please refresh.');
    }

    const tickets = normalizeTicketList(participantSnap.data().tickets);
    const free = tickets.filter((t) => t.prizeId === null);
    const onThisPrize = tickets.filter((t) => t.prizeId === prizeId);

    if (delta > 0) {
      if (free.length < delta) {
        throw new HttpsError('failed-precondition', 'Not enough remaining tickets.');
      }
      for (const t of free.slice(0, delta)) {
        t.prizeId = prizeId;
      }
    } else {
      const toReturn = -delta;
      if (onThisPrize.length < toReturn) {
        throw new HttpsError('failed-precondition', 'Cannot remove more tickets than entered.');
      }
      for (const t of onThisPrize.slice(0, toReturn)) {
        t.prizeId = null;
      }
    }

    tx.update(participantRef, { tickets });

    const remaining = free.length - delta;
    return {
      prizeId,
      entryCount: onThisPrize.length + delta,
      usedTickets: tickets.length - remaining,
      remainingTickets: remaining,
      totalTickets: tickets.length,
      tickets: tickets.map((t) => ({
        ticketNumber: t.ticketNumber,
        email,
        prizeId: t.prizeId,
      })),
    };
  });
});

/**
 * Cryptographically secure server-side winner draw (single prize or all prizes).
 * Reads `raffle_participants` (1 doc per user) instead of individual ticket docs,
 * flattens all tickets placed on each prize, sorts by 9-digit ticketNumber ascending,
 * and picks a random slot via crypto.randomInt().
 * Writes an immutable audit log entry for every draw.
 */
exports.drawWinners = onCall(async (request) => {
  const db = admin.firestore();
  const { appId: rawAppId, prizeId } = request.data || {};
  const appId = resolveAppId(rawAppId);
  const adminEmail = await requireAdmin(request, db, appId);

  if (prizeId !== undefined && prizeId !== null) {
    if (typeof prizeId !== 'string' || !prizeId.trim() || prizeId.includes('/')) {
      throw new HttpsError('invalid-argument', 'Invalid prizeId.');
    }
  }

  const { configRef, prizesCol, participantsCol, auditLogCol } =
    getBaseCollectionRefs(db, appId);

  const outcome = await db.runTransaction(async (tx) => {
    const [configSnap, prizesSnap, participantsSnap] = await Promise.all([
      tx.get(configRef),
      tx.get(prizesCol),
      tx.get(participantsCol),
    ]);

    if (!configSnap.exists) {
      throw new HttpsError('failed-precondition', 'Raffle configuration not found.');
    }

    const config = configSnap.data();
    if (!isRaffleClosed(config)) {
      throw new HttpsError(
        'failed-precondition',
        'Close the raffle before drawing winners.'
      );
    }

    const allowMultipleWins = Boolean(config.allowMultipleWins);
    const allPrizes = prizesSnap.docs
      .map((d) => ({ id: d.id, ref: d.ref, ...d.data() }))
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));

    const allTickets = [];
    for (const d of participantsSnap.docs) {
      const data = d.data();
      const email = normalizeEmail(data.email || d.id);
      for (const t of normalizeTicketList(data.tickets)) {
        allTickets.push({
          ticketNumber: t.ticketNumber,
          email,
          displayName: data.displayName || null,
          prizeId: t.prizeId,
        });
      }
    }

    let targetPrizes = prizeId
      ? allPrizes.filter((p) => p.id === prizeId)
      : [...allPrizes];

    if (prizeId && targetPrizes.length === 0) {
      throw new HttpsError('not-found', 'Prize not found.');
    }

    // When drawing all prizes without multiple wins, shuffle prize draw order
    // with a CSPRNG Fisher-Yates shuffle so no prize is systematically favored.
    if (!prizeId && !allowMultipleWins && targetPrizes.length > 1) {
      for (let i = targetPrizes.length - 1; i > 0; i--) {
        const j = crypto.randomInt(0, i + 1);
        [targetPrizes[i], targetPrizes[j]] = [targetPrizes[j], targetPrizes[i]];
      }
    }

    const excluded = new Set();
    if (!allowMultipleWins && prizeId) {
      for (const p of allPrizes) {
        if (p.id !== prizeId && p.winner) {
          excluded.add(normalizeEmail(p.winner));
        }
      }
    }

    const results = [];
    let drawnCount = 0;

    for (const prize of targetPrizes) {
      const eligibleTickets = allTickets
        .filter((t) => t.prizeId === prize.id && (allowMultipleWins || !excluded.has(t.email)))
        .sort((a, b) => (a.ticketNumber < b.ticketNumber ? -1 : a.ticketNumber > b.ticketNumber ? 1 : 0));

      let winner = null;
      let winnerName = null;
      let winningTicketNumber = null;
      let winningIndex = null;

      if (eligibleTickets.length > 0) {
        winningIndex = crypto.randomInt(0, eligibleTickets.length);
        const winningTicket = eligibleTickets[winningIndex];
        winner = winningTicket.email;
        winnerName = winningTicket.displayName || null;
        winningTicketNumber = winningTicket.ticketNumber;
        if (!allowMultipleWins) excluded.add(winner);
        drawnCount++;
      }

      tx.update(prize.ref, { winner, winnerName, winningTicketNumber });
      results.push({
        prizeId: prize.id,
        prizeTitle: prize.title || prize.id,
        previousWinner: prize.winner || null,
        winner,
        winnerName,
        winningTicketNumber,
        winningIndex,
        totalTicketsInPool: eligibleTickets.length,
      });
    }

    // Write immutable audit record
    tx.set(auditLogCol.doc(), {
      action: prizeId ? 'draw_single' : 'draw_all',
      drawnBy: adminEmail,
      drawnAt: admin.firestore.FieldValue.serverTimestamp(),
      allowMultipleWins,
      results,
    });

    return { drawnCount, results };
  });

  return outcome;
});

/**
 * Clears all drawn winners and records the action in the immutable audit log.
 */
exports.clearWinners = onCall(async (request) => {
  const db = admin.firestore();
  const { appId: rawAppId } = request.data || {};
  const appId = resolveAppId(rawAppId);
  const adminEmail = await requireAdmin(request, db, appId);

  const { prizesCol, auditLogCol } = getBaseCollectionRefs(db, appId);

  await db.runTransaction(async (tx) => {
    const prizesSnap = await tx.get(prizesCol);
    const cleared = [];

    for (const docSnap of prizesSnap.docs) {
      const data = docSnap.data();
      if (data.winner || data.winningTicketNumber) {
        tx.update(docSnap.ref, { winner: null, winnerName: null, winningTicketNumber: null });
        cleared.push({
          prizeId: docSnap.id,
          previousWinner: data.winner || null,
          previousTicketNumber: data.winningTicketNumber || null,
        });
      }
    }

    if (cleared.length > 0) {
      tx.set(auditLogCol.doc(), {
        action: 'clear_winners',
        drawnBy: adminEmail,
        drawnAt: admin.firestore.FieldValue.serverTimestamp(),
        cleared,
      });
    }
  });

  return { ok: true };
});

/**
 * Deletes a prize and returns any tickets placed on it back to their owners'
 * free pools inside `raffle_participants`.
 */
exports.deletePrize = onCall(async (request) => {
  const db = admin.firestore();
  const { appId: rawAppId, prizeId } = request.data || {};
  const appId = resolveAppId(rawAppId);
  await requireAdmin(request, db, appId);

  if (typeof prizeId !== 'string' || !prizeId.trim() || prizeId.includes('/')) {
    throw new HttpsError('invalid-argument', 'A valid prizeId is required.');
  }

  const { prizesCol, participantsCol } = getBaseCollectionRefs(db, appId);

  await prizesCol.doc(prizeId).delete();

  // Best-effort cleanup of optional prize photo in Firebase Storage.
  try {
    await admin.storage().bucket().file(`artifacts/${appId}/prizes/${prizeId}`).delete({ ignoreNotFound: true });
  } catch (err) {
    console.warn(`Storage cleanup skipped for prize ${prizeId}:`, err?.message || err);
  }

  const participantsSnap = await participantsCol.get();
  const updates = [];
  let releasedTickets = 0;

  for (const docSnap of participantsSnap.docs) {
    const data = docSnap.data();
    const tickets = normalizeTicketList(data.tickets);
    let changed = false;
    for (const t of tickets) {
      if (t.prizeId === prizeId) {
        t.prizeId = null;
        changed = true;
        releasedTickets++;
      }
    }
    if (changed) {
      updates.push({ ref: docSnap.ref, tickets });
    }
  }

  for (let i = 0; i < updates.length; i += BATCH_CHUNK_SIZE) {
    const batch = db.batch();
    for (const item of updates.slice(i, i + BATCH_CHUNK_SIZE)) {
      batch.update(item.ref, { tickets: item.tickets });
    }
    await batch.commit();
  }

  return { ok: true, releasedTickets };
});

/**
 * Removes a participant and their ticket uniqueness reservations.
 */
exports.deleteParticipant = onCall(async (request) => {
  const db = admin.firestore();
  const { appId: rawAppId, email: rawEmail } = request.data || {};
  const appId = resolveAppId(rawAppId);
  await requireAdmin(request, db, appId);

  const email = normalizeEmail(rawEmail);
  if (!email || email.includes('/')) {
    throw new HttpsError('invalid-argument', 'A valid participant email is required.');
  }

  const { participantsCol, ticketsCol } = getBaseCollectionRefs(db, appId);
  const participantRef = participantsCol.doc(email);
  const participantSnap = await participantRef.get();

  let ticketRefsToDelete = [];
  if (participantSnap.exists && Array.isArray(participantSnap.data().tickets)) {
    ticketRefsToDelete = normalizeTicketList(participantSnap.data().tickets).map((t) =>
      ticketsCol.doc(t.ticketNumber)
    );
  } else {
    const legacySnap = await ticketsCol.where('email', '==', email).get();
    ticketRefsToDelete = legacySnap.docs.map((d) => d.ref);
  }

  await writeInBatches(db, ticketRefsToDelete, (batch, ref) => {
    batch.delete(ref);
  });
  await participantRef.delete();

  return { ok: true, deletedTickets: ticketRefsToDelete.length };
});
