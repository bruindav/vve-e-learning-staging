// fix 59
// Gedeelde Firebase Authentication + Firestore helpers.
// Patroon: registratie met e-mail/wachtwoord -> pending-status -> admin keurt goed en
// wijst modules toe -> bevestigingsmail bij registratie én bij goedkeuring (via EmailJS).

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.13.0/firebase-app.js";
import {
  getAuth,
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  sendPasswordResetEmail,
  signInWithPopup,
  GoogleAuthProvider,
  onAuthStateChanged,
  signOut,
} from "https://www.gstatic.com/firebasejs/10.13.0/firebase-auth.js";
import {
  getFirestore,
  doc,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  collection,
  getDocs,
  query,
  where,
  writeBatch,
  serverTimestamp,
  Timestamp,
} from "https://www.gstatic.com/firebasejs/10.13.0/firebase-firestore.js";
import {
  firebaseConfig,
  EMAILJS_SERVICE_ID,
  EMAILJS_PUBLIC_KEY,
  EMAILJS_TEMPLATE_ID,
  ALL_MODULES,
  ADMIN_EMAIL,
  DOC_SERVICE_PRICE,
  DOC_MAX_BYTES,
  PAYMENT_IBAN,
  PAYMENT_TNV,
} from "./firebase-config.js?v59";

const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const db = getFirestore(app);

// ======================= Registratie / login (VvE) =======================

export async function registerVve(email, password, naam) {
  const cleanEmail = email.trim().toLowerCase();
  if (!cleanEmail || !cleanEmail.includes("@")) {
    throw new Error("Vul een geldig e-mailadres in.");
  }
  const cred = await createUserWithEmailAndPassword(auth, cleanEmail, password);
  const ref = doc(db, "vves", cred.user.uid);
  await setDoc(ref, {
    email: cleanEmail,
    naam: naam || "",
    status: "pending",
    createdAt: serverTimestamp(),
  });
  await sendRegistrationEmail(cleanEmail, naam);
  await sendAdminNewRegistrationNotice(cleanEmail, naam);
  return cred.user;
}

export async function loginVve(email, password) {
  return signInWithEmailAndPassword(auth, email.trim().toLowerCase(), password);
}

export async function resetPasswordVve(email) {
  return sendPasswordResetEmail(auth, email.trim().toLowerCase());
}

export function watchAuth(callback) {
  return onAuthStateChanged(auth, callback);
}

export async function getVveDocForCurrentUser() {
  const user = auth.currentUser;
  if (!user) return null;
  const ref = doc(db, "vves", user.uid);
  const snap = await getDoc(ref);
  return snap.exists() ? { id: snap.id, ...snap.data() } : null;
}

export async function getGroupForCurrentUser() {
  const vve = await getVveDocForCurrentUser();
  if (!vve || !vve.groupId) return null;
  const ref = doc(db, "vveGroups", vve.groupId);
  const snap = await getDoc(ref);
  return snap.exists() ? { id: snap.id, ...snap.data() } : null;
}

export async function hasModuleAccess(slug) {
  const vve = await getVveDocForCurrentUser();
  if (!vve || vve.status !== "approved" || !vve.groupId) return false;
  const groupRef = doc(db, "vveGroups", vve.groupId);
  const groupSnap = await getDoc(groupRef);
  if (!groupSnap.exists()) return false;
  const group = groupSnap.data();
  return !!(group.moduleAccess && group.moduleAccess[slug] === true);
}

export function logout() {
  return signOut(auth);
}

// ======================= Beheerder =======================

export async function adminSignInWithGoogle() {
  const provider = new GoogleAuthProvider();
  return signInWithPopup(auth, provider);
}

export async function getAllVves() {
  const snap = await getDocs(collection(db, "vves"));
  const out = [];
  snap.forEach((d) => out.push({ id: d.id, ...d.data() }));
  // Pending eerst, dan op naam/e-mail
  out.sort((a, b) => {
    if (a.status !== b.status) return a.status === "pending" ? -1 : 1;
    return (a.naam || a.email).localeCompare(b.naam || b.email);
  });
  return out;
}

export async function getAllGroups() {
  const snap = await getDocs(collection(db, "vveGroups"));
  const out = [];
  snap.forEach((d) => out.push({ id: d.id, ...d.data() }));
  out.sort((a, b) => (a.naam || "").localeCompare(b.naam || ""));
  return out;
}

export function suggestGroupCode(naam) {
  const base = (naam || "VVE")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 10) || "VVE";
  const suffix = Math.random().toString(36).slice(2, 5).toUpperCase();
  return base + "-" + suffix;
}

/**
 * Keurt een NIEUWE registratie goed door er een NIEUWE VvE-groep voor aan te maken,
 * met de gekozen modules. Verstuurt de goedkeuringsmail.
 */
export async function approveVveNewGroup(vveDocId, email, naam, groupNaam, groupCode, moduleAccess) {
  const groupRef = doc(collection(db, "vveGroups"));
  await setDoc(groupRef, {
    naam: groupNaam || naam || "",
    code: groupCode || suggestGroupCode(groupNaam || naam),
    moduleAccess: moduleAccess || {},
    createdAt: serverTimestamp(),
  });
  const vveRef = doc(db, "vves", vveDocId);
  await updateDoc(vveRef, {
    status: "approved",
    groupId: groupRef.id,
    approvedAt: serverTimestamp(),
  });
  await sendApprovalEmail(email, naam, moduleAccess || {});
  return groupRef.id;
}

/**
 * Keurt een NIEUWE registratie goed door deze te koppelen aan een BESTAANDE VvE-groep.
 * De moduletoegang van die groep geldt automatisch mee. Verstuurt de goedkeuringsmail.
 */
export async function approveVveLinkGroup(vveDocId, email, naam, groupId) {
  const groupSnap = await getDoc(doc(db, "vveGroups", groupId));
  const moduleAccess = groupSnap.exists() ? groupSnap.data().moduleAccess || {} : {};
  const vveRef = doc(db, "vves", vveDocId);
  await updateDoc(vveRef, {
    status: "approved",
    groupId: groupId,
    approvedAt: serverTimestamp(),
  });
  await sendApprovalEmail(email, naam, moduleAccess);
  return groupId;
}

/**
 * Zet moduletoegang voor een hele VvE-groep tegelijk (geldt voor alle gekoppelde
 * accounts). Verstuurt de update-mail naar elk gekoppeld, goedgekeurd lid.
 */
export async function setGroupModuleAccess(groupId, slug, enabled, previousModuleAccess, groupNaam, members) {
  const ref = doc(db, "vveGroups", groupId);
  await updateDoc(ref, { [`moduleAccess.${slug}`]: enabled });
  const newModuleAccess = Object.assign({}, previousModuleAccess, { [slug]: enabled });
  for (const member of members || []) {
    await sendModulesUpdatedEmail(member.email, member.naam || groupNaam, newModuleAccess, previousModuleAccess);
  }
  return newModuleAccess;
}

/**
 * Bevestigt een hele set moduletoegang-wijzigingen in één keer (i.p.v. direct per
 * checkbox), en verstuurt daarna één update-mail per gekoppeld lid met het overzicht
 * van wat er is gewijzigd. Bedoeld voor een expliciete 'bevestig wijzigingen'-knop,
 * zodat een los aan/uit-klikje nooit direct iets opslaat of verstuurt.
 */
export async function confirmGroupModuleAccess(groupId, newModuleAccess, previousModuleAccess, groupNaam, members) {
  const ref = doc(db, "vveGroups", groupId);
  await updateDoc(ref, { moduleAccess: newModuleAccess });
  for (const member of members || []) {
    await sendModulesUpdatedEmail(member.email, member.naam || groupNaam, newModuleAccess, previousModuleAccess);
  }
  return newModuleAccess;
}

/**
 * Ontkoppelt een account van zijn huidige VvE-groep, door voor dat account een
 * NIEUWE, losse groep aan te maken (met dezelfde naam/modules als startpunt, zodat
 * niemand per ongeluk zonder toegang komt te zitten). De oude groep blijft
 * ongewijzigd voor de overige gekoppelde leden.
 */
export async function unlinkVveFromGroup(vveDocId, currentGroup) {
  const newGroupRef = doc(collection(db, "vveGroups"));
  await setDoc(newGroupRef, {
    naam: (currentGroup && currentGroup.naam) || "",
    code: suggestGroupCode((currentGroup && currentGroup.naam) || "VVE"),
    moduleAccess: (currentGroup && currentGroup.moduleAccess) || {},
    createdAt: serverTimestamp(),
  });
  const vveRef = doc(db, "vves", vveDocId);
  await updateDoc(vveRef, { groupId: newGroupRef.id });
  return newGroupRef.id;
}

// ======================= Gebruiksstatistiek (gestart / afgerond) =======================
// Alleen de eigen VvE mag dit bijwerken (zie firestore.rules), en alleen het 'progress'-veld —
// nooit status of moduleAccess. Fouten hier mogen de rest van de pagina nooit blokkeren,
// vandaar de stille try/catch.

export async function markModuleStarted(slug) {
  const user = auth.currentUser;
  if (!user) return;
  try {
    const ref = doc(db, "vves", user.uid);
    await updateDoc(ref, { [`progress.${slug}.started`]: true });
  } catch (e) {
    console.warn("[vve-auth] markModuleStarted mislukt:", e);
  }
}

export async function markModuleCompleted(slug) {
  const user = auth.currentUser;
  if (!user) return;
  try {
    const ref = doc(db, "vves", user.uid);
    await updateDoc(ref, { [`progress.${slug}.completed`]: true });
  } catch (e) {
    console.warn("[vve-auth] markModuleCompleted mislukt:", e);
  }
}

export async function deleteVve(vveDocId) {
  await deleteDoc(doc(db, "vves", vveDocId));
}

// ======================= Tikkie-configuratie =======================

export async function getTikkieConfig() {
  const ref = doc(db, "config", "tikkie");
  const snap = await getDoc(ref);
  return snap.exists() ? snap.data() : null; // { link, expiresAt } — expiresAt als 'YYYY-MM-DD'
}

export async function setTikkieConfig(link, expiresAt) {
  const ref = doc(db, "config", "tikkie");
  await setDoc(ref, { link: link || "", expiresAt: expiresAt || "" });
}

export function isTikkieValid(cfg) {
  if (!cfg || !cfg.link || !cfg.expiresAt) return false;
  const today = new Date().toISOString().slice(0, 10);
  return cfg.expiresAt >= today;
}

// ======================= Documentdienst (statuten/reglement in simpele taal) =======================
// Opslag zonder Firebase Storage: het bestand wordt als base64 in stukjes (chunks) van max. 720.000
// tekens in de subcollectie docRequests/{id}/chunks bewaard (Firestore-limiet is 1 MiB per document).
// Wie wat mag lezen is geregeld in firestore.rules — de volledige uitkomst is pas leesbaar nadat de
// beheerder 'paid' op true heeft gezet; een voorbeeld (deels geblurde preview) eerder.

const DOC_CHUNK_CHARS = 720000; // deelbaar door 4
const DOC_MAX_CHUNKS = 10;
export const DOC_MAX_RESULT_FILES = 10; // per aanvraag, elk max 5 MB
const DOC_ALLOWED_EXT = ["pdf", "doc", "docx"];
// Een (deels geblurde) preview mag ook een afbeelding zijn (screenshot/export als PNG of JPG).
const PREVIEW_EXTRA_EXT = ["png", "jpg", "jpeg"];
const DOC_ALLOWED_MIME = [
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
];
const PREVIEW_EXTRA_MIME = ["image/png", "image/jpeg"];

export const DOC_STATUS_LABELS = {
  aangevraagd: "Aangevraagd",
  geaccepteerd: "Geaccepteerd \u2014 in behandeling",
  geweigerd: "Niet geaccepteerd",
  opgeleverd: "Voorbeeld klaar \u2014 betaling open",
  betaald: "Betaald \u2014 volledig document beschikbaar",
};

function _fileExt(name) {
  const m = /\.([a-z0-9]+)$/i.exec(name || "");
  return m ? m[1].toLowerCase() : "";
}

export function validateDocFile(file, allowImage) {
  if (!file) throw new Error("Kies eerst een bestand.");
  if (file.size <= 0) throw new Error("Het bestand is leeg.");
  if (file.size > DOC_MAX_BYTES) throw new Error("Het bestand '" + file.name + "' is te groot (" + (file.size / 1048576).toFixed(1).replace(".", ",") + " MB, maximaal 5 MB).");
  const ext = _fileExt(file.name);
  const okExt = DOC_ALLOWED_EXT.concat(allowImage ? PREVIEW_EXTRA_EXT : []);
  if (!okExt.includes(ext)) throw new Error("Bestand '" + file.name + "': alleen " + okExt.map((e) => "." + e).join(", ") + " is toegestaan.");
  const okMime = DOC_ALLOWED_MIME.concat(allowImage ? PREVIEW_EXTRA_MIME : []);
  if (file.type && !okMime.includes(file.type)) throw new Error("Bestand '" + file.name + "': dit bestandstype (" + file.type + ") wordt niet ondersteund.");
}

function _safeFileName(name) {
  // Alleen letters, cijfers, spaties en . _ - ; alles anders vervalt. Max 120 tekens.
  const cleaned = String(name || "document").replace(/[^\p{L}\p{N} ._-]/gu, "").trim();
  return (cleaned || "document").slice(0, 120);
}

function _readAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Het bestand kon niet worden gelezen."));
    reader.onload = () => {
      const result = String(reader.result || "");
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.readAsDataURL(file);
  });
}

async function _fileToChunks(file) {
  const b64 = await _readAsBase64(file);
  const chunks = [];
  for (let i = 0; i < b64.length; i += DOC_CHUNK_CHARS) chunks.push(b64.slice(i, i + DOC_CHUNK_CHARS));
  if (chunks.length > DOC_MAX_CHUNKS) throw new Error("Het bestand is te groot (maximaal 5 MB).");
  return chunks;
}

async function _readChunks(requestId, kind, count) {
  const parts = [];
  for (let i = 0; i < count; i++) {
    const snap = await getDoc(doc(db, "docRequests", requestId, "chunks", kind + "-" + i));
    if (!snap.exists()) throw new Error("Het bestand is niet compleet of is al verwijderd.");
    parts.push(snap.data().data);
  }
  return parts.join("");
}

function _triggerDownload(b64, fileName, mime) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const url = URL.createObjectURL(new Blob([bytes], { type: mime || "application/octet-stream" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function _mimeForName(name) {
  const ext = _fileExt(name);
  if (ext === "pdf") return "application/pdf";
  if (ext === "doc") return "application/msword";
  if (ext === "docx") return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  if (ext === "png") return "image/png";
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
  return "application/octet-stream";
}

/** Download een bestand (kind: 'source' | 'preview' | 'result') van een aanvraag. */
export async function downloadDocFile(requestId, kind, count, fileName) {
  const b64 = await _readChunks(requestId, kind, count);
  _triggerDownload(b64, _safeFileName(fileName), _mimeForName(fileName));
}

/** Chunk-id's: bestand 0 houdt de oude naam 'result-{i}' (compatibel met eerdere oplevering); bestand n>0 is 'result{n}-{i}'. */
function _resultKind(f) {
  return f === 0 ? "result" : "result" + f;
}

/** Download resultaatbestand nummer 'index' (0-based) van een aanvraag. */
export async function downloadResultFile(requestId, index, count, fileName) {
  const b64 = await _readChunks(requestId, _resultKind(index), count);
  _triggerDownload(b64, _safeFileName(fileName), _mimeForName(fileName));
}

/** Lijst resultaatbestanden van een aanvraag; kent ook oudere aanvragen met één resultaat. */
export function getResultFiles(req) {
  if (Array.isArray(req.resultFiles) && req.resultFiles.length) return req.resultFiles;
  if (req.resultChunks) return [{ name: req.resultName || "resultaat.pdf", chunks: req.resultChunks }];
  return [];
}

export async function getDocServiceConfig() {
  const snap = await getDoc(doc(db, "config", "docService"));
  const d = snap.exists() ? snap.data() : {};
  return {
    retentionDays: Number.isFinite(d.retentionDays) ? d.retentionDays : 30,
    tikkieLink: d.tikkieLink || "",
    tikkieExpiresAt: d.tikkieExpiresAt || "",
  };
}

export async function setDocServiceConfig(cfg) {
  const days = Math.max(1, Math.min(365, parseInt(cfg.retentionDays, 10) || 30));
  await setDoc(doc(db, "config", "docService"), {
    retentionDays: days,
    tikkieLink: cfg.tikkieLink || "",
    tikkieExpiresAt: cfg.tikkieExpiresAt || "",
  });
  return days;
}

/** Alleen echte Tikkie-links tonen (voorkomt bv. een javascript:-link in een href). */
export function safeTikkieUrl(link) {
  try {
    const u = new URL(link);
    return u.protocol === "https:" && /(^|\.)tikkie\.me$/i.test(u.hostname) ? u.href : "";
  } catch (e) {
    return "";
  }
}

/** Een goedgekeurde VvE dient een aanvraag in (document + gewenst resultaat). */
export async function createDocRequest(file, wens, aiConsent) {
  const user = auth.currentUser;
  if (!user) throw new Error("Je bent niet ingelogd.");
  if (aiConsent !== true) throw new Error("Je moet akkoord gaan met de verwerking door AI.");
  validateDocFile(file);
  // Aanvullende wensen zijn optioneel; zonder wensen vragen we de standaardversie (de rules eisen een niet-lege tekst).
  const wensClean = String(wens || "").trim() || "Geen aanvullende wensen: een simpele, leesbare versie in begrijpelijke taal van het hele document.";
  if (wensClean.length > 1000) throw new Error("De aanvullende wensen zijn te lang (maximaal 1000 tekens).");

  const vve = await getVveDocForCurrentUser();
  if (!vve || vve.status !== "approved" || !vve.groupId) throw new Error("Alleen goedgekeurde accounts kunnen een aanvraag doen.");
  const group = await getGroupForCurrentUser();

  const chunks = await _fileToChunks(file);
  const reqRef = doc(collection(db, "docRequests"));
  const batch = writeBatch(db);
  batch.set(reqRef, {
    requesterUid: user.uid,
    requesterEmail: user.email,
    vveNaam: (group && group.naam) || vve.naam || "",
    groupId: vve.groupId,
    wens: wensClean,
    fileName: _safeFileName(file.name),
    fileSize: file.size,
    chunkCount: chunks.length,
    aiConsent: true,
    status: "aangevraagd",
    paid: false,
    createdAt: serverTimestamp(),
  });
  chunks.forEach((data, i) => {
    batch.set(doc(db, "docRequests", reqRef.id, "chunks", "source-" + i), { kind: "source", i: i, data: data });
  });
  await batch.commit();

  await sendDocRequestEmails(user.email, vve.naam, (group && group.naam) || vve.naam, _safeFileName(file.name), wensClean);
  return reqRef.id;
}

export async function listMyDocRequests() {
  const user = auth.currentUser;
  if (!user) return [];
  const snap = await getDocs(query(collection(db, "docRequests"), where("requesterUid", "==", user.uid)));
  const out = [];
  snap.forEach((d) => out.push({ id: d.id, ...d.data() }));
  out.sort((a, b) => (b.createdAt ? b.createdAt.toMillis() : 0) - (a.createdAt ? a.createdAt.toMillis() : 0));
  return out;
}

// ---- beheerder ----

export async function getAllDocRequests() {
  const snap = await getDocs(collection(db, "docRequests"));
  const out = [];
  snap.forEach((d) => out.push({ id: d.id, ...d.data() }));
  out.sort((a, b) => (b.createdAt ? b.createdAt.toMillis() : 0) - (a.createdAt ? a.createdAt.toMillis() : 0));
  return out;
}

export async function decideDocRequest(req, accepted, reason) {
  await updateDoc(doc(db, "docRequests", req.id), accepted
    ? { status: "geaccepteerd" }
    : { status: "geweigerd", rejectReason: String(reason || "").slice(0, 500) });
  return await sendDocDecisionEmail(req.requesterEmail, req.vveNaam, req.fileName, accepted, reason);
}

async function _replaceChunks(requestId, kind, file) {
  const chunks = await _fileToChunks(file);
  const batch = writeBatch(db);
  chunks.forEach((data, i) => {
    batch.set(doc(db, "docRequests", requestId, "chunks", kind + "-" + i), { kind: kind, i: i, data: data });
  });
  // Resten van een eerdere, grotere upload opruimen
  for (let i = chunks.length; i < DOC_MAX_CHUNKS; i++) {
    batch.delete(doc(db, "docRequests", requestId, "chunks", kind + "-" + i));
  }
  await batch.commit();
  return chunks.length;
}

/**
 * Beheerder levert op. Standaard: deels geblurde preview + volledig resultaat, de VvE betaalt daarna.
 * Met alreadyPaid=true (betaling al afgehandeld, bv. buiten de app): alleen het volledige resultaat is
 * verplicht, de preview is optioneel, en het volledige document is direct te downloaden.
 * De uitkomst van de mail wordt teruggegeven (true/false), zodat het beheerscherm kan waarschuwen.
 */
async function _writeResultFiles(requestId, files) {
  const meta = [];
  const keep = new Set();
  const usedNames = new Set();
  for (let f = 0; f < files.length; f++) {
    const file = files[f];
    const chunks = await _fileToChunks(file);
    const kind = _resultKind(f);
    const batch = writeBatch(db);
    chunks.forEach((data, i) => {
      batch.set(doc(db, "docRequests", requestId, "chunks", kind + "-" + i), { kind: "result", i: i, data: data });
      keep.add(kind + "-" + i);
    });
    await batch.commit();
    // Unieke bestandsnaam, anders overschrijven downloads elkaar bij de VvE
    let name = _safeFileName(file.name);
    if (usedNames.has(name.toLowerCase())) {
      const dot = name.lastIndexOf(".");
      name = (dot > 0 ? name.slice(0, dot) : name) + " (" + (f + 1) + ")" + (dot > 0 ? name.slice(dot) : "");
    }
    usedNames.add(name.toLowerCase());
    meta.push({ name: name, chunks: chunks.length, size: file.size });
  }
  // Resten van een eerdere oplevering (andere bestanden of meer stukken) opruimen
  const old = await getDocs(query(collection(db, "docRequests", requestId, "chunks"), where("kind", "==", "result")));
  let batch = writeBatch(db);
  let n = 0;
  for (const d of old.docs) {
    if (keep.has(d.id)) continue;
    batch.delete(d.ref);
    if (++n % 400 === 0) { await batch.commit(); batch = writeBatch(db); }
  }
  await batch.commit();
  return meta;
}

/** Levert het resultaat op: 1 of meer bestanden (resultFiles), optioneel een preview. */
export async function deliverDocRequest(req, previewFile, resultFiles, alreadyPaid) {
  const files = Array.isArray(resultFiles) ? resultFiles.filter(Boolean) : (resultFiles ? [resultFiles] : []);
  if (!alreadyPaid || previewFile) validateDocFile(previewFile, true);
  if (!files.length) throw new Error("Kies het volledige resultaat.");
  if (files.length > DOC_MAX_RESULT_FILES) throw new Error("Maximaal " + DOC_MAX_RESULT_FILES + " bestanden per aanvraag.");
  files.forEach((f) => validateDocFile(f, false));
  const cfg = await getDocServiceConfig();
  let previewChunks = 0, resultMeta;
  if (previewFile) {
    try { previewChunks = await _replaceChunks(req.id, "preview", previewFile); }
    catch (e) { throw new Error("Preview uploaden mislukt: " + (e && e.message ? e.message : e)); }
  }
  try { resultMeta = await _writeResultFiles(req.id, files); }
  catch (e) { throw new Error("Volledig resultaat uploaden mislukt: " + (e && e.message ? e.message : e)); }
  const expiresAt = Timestamp.fromMillis(Date.now() + cfg.retentionDays * 86400000);
  const data = {
    status: alreadyPaid ? "betaald" : "opgeleverd",
    resultFiles: resultMeta,
    // Oude velden blijven gevuld met het eerste bestand (compatibel met oudere pagina's)
    resultChunks: resultMeta[0].chunks,
    resultName: resultMeta[0].name,
    deliveredAt: serverTimestamp(),
    expiresAt: expiresAt,
  };
  if (previewFile) {
    data.previewChunks = previewChunks;
    data.previewName = _safeFileName(previewFile.name);
  }
  if (alreadyPaid) {
    data.paid = true;
    data.paidAt = serverTimestamp();
  }
  await updateDoc(doc(db, "docRequests", req.id), data);
  // Mailfouten laten de oplevering niet mislukken (de VvE ziet de status ook op de pagina).
  if (alreadyPaid) return await sendDocPaidEmail(req.requesterEmail, req.vveNaam, req.fileName, cfg.retentionDays);
  return await sendDocDeliveredEmail(req.requesterEmail, req.vveNaam, req.fileName, cfg.retentionDays);
}

/**
 * Beheerder registreert zelf een aanvraag voor een goedgekeurd VvE-account, bijvoorbeeld wanneer de VvE de
 * dienst per mail heeft aangevraagd. Het bronbestand (wat de VvE heeft gemaild) is optioneel.
 * De aanvraag staat direct op 'geaccepteerd'; daarna lever je op zoals gewoonlijk.
 */
export async function createManualDocRequest(account, groupNaam, wens, sourceFile, aiConsentByMail) {
  if (!account || account.status !== "approved" || !account.groupId) throw new Error("Kies een goedgekeurd VvE-account.");
  if (aiConsentByMail !== true) throw new Error("Bevestig dat de VvE akkoord is met verwerking door AI.");
  if (sourceFile) validateDocFile(sourceFile, false);
  const wensClean = String(wens || "").trim().slice(0, 1000) || "Aangevraagd per e-mail: een simpele, leesbare versie in begrijpelijke taal.";
  const chunks = sourceFile ? await _fileToChunks(sourceFile) : [];
  const reqRef = doc(collection(db, "docRequests"));
  const batch = writeBatch(db);
  batch.set(reqRef, {
    requesterUid: account.id,
    requesterEmail: account.email,
    vveNaam: String(groupNaam || account.naam || "").slice(0, 120),
    groupId: account.groupId,
    wens: wensClean,
    fileName: sourceFile ? _safeFileName(sourceFile.name) : "Per e-mail aangeleverd",
    fileSize: sourceFile ? sourceFile.size : 0,
    chunkCount: chunks.length,
    aiConsent: true,
    aiConsentVia: "email",
    manual: true,
    status: "geaccepteerd",
    paid: false,
    createdAt: serverTimestamp(),
  });
  chunks.forEach((data, i) => {
    batch.set(doc(db, "docRequests", reqRef.id, "chunks", "source-" + i), { kind: "source", i: i, data: data });
  });
  await batch.commit();
  return reqRef.id;
}

export async function markDocRequestPaid(req) {
  const cfg = await getDocServiceConfig();
  await updateDoc(doc(db, "docRequests", req.id), {
    paid: true,
    status: "betaald",
    paidAt: serverTimestamp(),
    // Na betaling opnieuw de volledige bewaartermijn om te downloaden
    expiresAt: Timestamp.fromMillis(Date.now() + cfg.retentionDays * 86400000),
  });
  return await sendDocPaidEmail(req.requesterEmail, req.vveNaam, req.fileName, cfg.retentionDays);
}

export async function deleteDocRequest(requestId) {
  const chunkSnap = await getDocs(collection(db, "docRequests", requestId, "chunks"));
  let batch = writeBatch(db);
  let n = 0;
  for (const d of chunkSnap.docs) {
    batch.delete(d.ref);
    if (++n % 400 === 0) { await batch.commit(); batch = writeBatch(db); }
  }
  await batch.commit();
  await deleteDoc(doc(db, "docRequests", requestId));
}

/** Verwijdert alle aanvragen (+ bestanden) waarvan de bewaartermijn is verstreken. */
export async function sweepExpiredDocRequests() {
  const cfg = await getDocServiceConfig();
  const all = await getAllDocRequests();
  const now = Date.now();
  let removed = 0;
  for (const r of all) {
    const exp = r.expiresAt
      ? r.expiresAt.toMillis()
      : (r.createdAt ? r.createdAt.toMillis() + cfg.retentionDays * 86400000 : null);
    if (exp !== null && exp < now) {
      await deleteDocRequest(r.id);
      removed++;
    }
  }
  return removed;
}

function _docPageLink() {
  return window.location.origin + window.location.pathname.replace(/[^/]*$/, "") + "index.html#diensten";
}

async function _sendDocMail(to, toName, subject, body, label) {
  if (EMAILJS_SERVICE_ID === "VUL_IN" || !to) return false;
  try {
    await _loadEmailJs();
    await window.emailjs.send(EMAILJS_SERVICE_ID, EMAILJS_TEMPLATE_ID, {
      email: to,
      to_name: toName || to,
      email_subject: subject,
      email_body: body,
    });
    return true;
  } catch (e) {
    console.error("[vve-auth] " + label + " mislukt:", e);
    return false;
  }
}

export async function sendDocRequestEmails(email, naam, vveNaam, fileName, wens) {
  await _sendDocMail(ADMIN_EMAIL, "Dave", "Nieuwe aanvraag documentdienst \u2014 VvE e-learning",
    "Er is een aanvraag binnengekomen voor 'Statuten en reglement in simpele taal':\n\n" +
    "VvE: " + (vveNaam || "(niet ingevuld)") + "\n" +
    "E-mail: " + email + "\n" +
    "Bestand: " + fileName + "\n\n" +
    "Aanvullende wensen:\n" + wens + "\n\n" +
    "Beoordeel de aanvraag in het beheerscherm:\n" + _adminLink(), "beheer-notificatie documentaanvraag");
  await _sendDocMail(email, naam, "Aanvraag ontvangen \u2014 statuten en reglement in simpele taal",
    "Bedankt voor je aanvraag! We hebben je document '" + fileName + "' ontvangen.\n\n" +
    "Zodra we de aanvraag hebben beoordeeld, krijg je bericht. Het document wordt verwerkt met behulp van AI, zoals je bij de aanvraag hebt aangegeven. " +
    "Je betaalt (" + DOC_SERVICE_PRICE + ") pas nadat je een voorbeeld hebt gezien.\n\n" +
    "Je volgt de status hier:\n" + _docPageLink(), "bevestiging documentaanvraag");
}

export async function sendDocDecisionEmail(email, naam, fileName, accepted, reason) {
  if (accepted) {
    return await _sendDocMail(email, naam, "Je aanvraag is geaccepteerd \u2014 VvE e-learning",
      "Goed nieuws: we gaan aan de slag met je document '" + fileName + "'.\n\n" +
      "Je ontvangt een bericht zodra het voorbeeld klaarstaat.\n\n" + _docPageLink(), "acceptatiemail");
  } else {
    return await _sendDocMail(email, naam, "Over je aanvraag \u2014 VvE e-learning",
      "Helaas kunnen we je aanvraag voor '" + fileName + "' niet in behandeling nemen." +
      (reason ? "\n\nToelichting:\n" + reason : "") +
      "\n\nHeb je vragen? Reageer gerust op deze mail.", "weigeringsmail");
  }
}

export async function sendDocDeliveredEmail(email, naam, fileName, retentionDays) {
  return await _sendDocMail(email, naam, "Je voorbeeld staat klaar \u2014 VvE e-learning",
    "Het voorbeeld van je document '" + fileName + "' staat klaar. Een deel van het voorbeeld is bewust onleesbaar (geblurd) gemaakt, zodat je kunt zien hoe de simpele versie eruitziet.\n\n" +
    "Bevalt het? Maak " + DOC_SERVICE_PRICE + " over naar " + PAYMENT_IBAN + " t.n.v. " + PAYMENT_TNV +
    ", of betaal via de Tikkie-link op de pagina. Zodra de betaling binnen is, schakelen we het volledige document voor je vrij.\n\n" +
    (retentionDays ? "Let op: je bestanden worden " + retentionDays + " dagen bewaard en daarna verwijderd.\n\n" : "") +
    _docPageLink(), "opleveringsmail");
}

export async function sendDocPaidEmail(email, naam, fileName, retentionDays) {
  return await _sendDocMail(email, naam, "Je document is beschikbaar \u2014 VvE e-learning",
    "Bedankt voor je betaling! Je volledige document staat klaar om te downloaden.\n\n" +
    "Download het binnen " + retentionDays + " dagen \u2014 daarna wordt het uit veiligheids- en privacyoverwegingen verwijderd.\n\n" +
    "Let op: de samenvatting is een hulpmiddel en vervangt de officiële stukken niet. Voor rechten en plichten blijven de statuten en het reglement zelf leidend.\n\n" +
    _docPageLink(), "betaalbevestiging documentdienst");
}

// ======================= EmailJS bevestigingsmails =======================

function _loginLink() {
  return window.location.origin + window.location.pathname.replace(/[^/]*$/, "") + "register.html";
}

function _adminLink() {
  return window.location.origin + window.location.pathname.replace(/[^/]*$/, "") + "admin.html";
}

function _loadEmailJs() {
  if (window.emailjs) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    // Zelf gehost (vaste versie 4.4.1) i.p.v. via een CDN: geen externe afhankelijkheid, geen SRI-risico.
    script.src = new URL("./vendor/emailjs-browser-4.4.1.min.js", import.meta.url).href;
    script.onload = () => {
      window.emailjs.init(EMAILJS_PUBLIC_KEY);
      resolve();
    };
    script.onerror = reject;
    document.head.appendChild(script);
  });
}

export async function sendRegistrationEmail(email, naam) {
  if (EMAILJS_SERVICE_ID === "VUL_IN") return; // EmailJS nog niet geconfigureerd
  if (!email) { console.warn("[vve-auth] registratiemail overgeslagen: geen e-mailadres"); return; }
  try {
    await _loadEmailJs();
    await window.emailjs.send(EMAILJS_SERVICE_ID, EMAILJS_TEMPLATE_ID, {
      email: email,
      to_name: naam || email,
      email_subject: "Aanmelding ontvangen — VvE e-learning",
      email_body:
        "Bedankt voor je aanmelding bij de VvE e-learning!\n\n" +
        "Je aanvraag wordt nu bekeken. Zodra deze is goedgekeurd, ontvang je een bevestiging " +
        "met de modules die voor jullie VvE zijn vrijgegeven.\n\n" +
        "Goed om te weten: ieder bestuurslid kan zich met het eigen e-mailadres apart aanmelden " +
        "\u2014 je hoeft dit account dus niet te delen.\n\n" +
        "We wensen je veel succes met het bestuurswerk!\n\n" +
        "Inloggen kan hier zodra je bent goedgekeurd:\n" +
        _loginLink(),
    });
  } catch (e) {
    console.error("[vve-auth] registratiemail mislukt:", e);
  }
}

export async function sendModulesUpdatedEmail(email, naam, moduleAccess, previousModuleAccess) {
  if (EMAILJS_SERVICE_ID === "VUL_IN") return; // EmailJS nog niet geconfigureerd
  if (!email) { console.warn("[vve-auth] update-mail overgeslagen: geen e-mailadres"); return; }
  try {
    await _loadEmailJs();
    const modulesText = ALL_MODULES
      .filter((mod) => moduleAccess && moduleAccess[mod.slug] === true)
      .map((mod) => "- " + mod.title)
      .join("\n") || "(op dit moment geen modules)";

    const added = ALL_MODULES.filter(
      (mod) =>
        moduleAccess && moduleAccess[mod.slug] === true &&
        !(previousModuleAccess && previousModuleAccess[mod.slug] === true)
    );
    const removed = ALL_MODULES.filter(
      (mod) =>
        previousModuleAccess && previousModuleAccess[mod.slug] === true &&
        !(moduleAccess && moduleAccess[mod.slug] === true)
    );
    let changeText = "";
    if (added.length) {
      changeText += "Nieuw toegevoegd:\n" + added.map((mod) => "- " + mod.title).join("\n") + "\n\n";
    }
    if (removed.length) {
      changeText += "Niet langer beschikbaar:\n" + removed.map((mod) => "- " + mod.title).join("\n") + "\n\n";
    }

    await window.emailjs.send(EMAILJS_SERVICE_ID, EMAILJS_TEMPLATE_ID, {
      email: email,
      to_name: naam || email,
      email_subject: "Je moduletoegang is bijgewerkt \u2014 VvE e-learning",
      email_body:
        "Je toegang tot de VvE e-learning is zojuist aangepast.\n\n" +
        changeText +
        "Je hebt nu in totaal toegang tot de volgende modules:\n\n" +
        modulesText +
        "\n\nInloggen kan hier:\n" +
        _loginLink(),
    });
  } catch (e) {
    console.error("[vve-auth] update-mail mislukt:", e);
  }
}

export async function sendAdminNewRegistrationNotice(email, naam) {
  if (EMAILJS_SERVICE_ID === "VUL_IN") return; // EmailJS nog niet geconfigureerd
  try {
    await _loadEmailJs();
    await window.emailjs.send(EMAILJS_SERVICE_ID, EMAILJS_TEMPLATE_ID, {
      email: ADMIN_EMAIL,
      to_name: "Dave",
      email_subject: "Nieuwe registratie \u2014 VvE e-learning",
      email_body:
        "Er heeft zich een nieuwe VvE aangemeld voor de e-learning:\n\n" +
        "Naam: " + (naam || "(niet ingevuld)") + "\n" +
        "E-mail: " + email + "\n\n" +
        "Beoordeel de aanvraag in het beheerscherm:\n" +
        _adminLink(),
    });
  } catch (e) {
    console.error("[vve-auth] beheer-notificatie mislukt:", e);
  }
}

export async function sendModuleRequestEmail(email, naam, moduleTitle) {
  if (EMAILJS_SERVICE_ID === "VUL_IN") return; // EmailJS nog niet geconfigureerd
  try {
    await _loadEmailJs();
    await window.emailjs.send(EMAILJS_SERVICE_ID, EMAILJS_TEMPLATE_ID, {
      email: ADMIN_EMAIL,
      to_name: "Dave",
      email_subject: "Aanvraag voor module \u2014 VvE e-learning",
      email_body:
        "Een VvE vraagt toegang aan tot een module:\n\n" +
        "VvE: " + (naam || "(niet ingevuld)") + "\n" +
        "E-mail: " + email + "\n" +
        "Gevraagde module: " + moduleTitle + "\n\n" +
        "Beoordeel dit in het beheerscherm:\n" +
        _adminLink(),
    });
  } catch (e) {
    console.error("[vve-auth] aanvraagmail mislukt:", e);
  }
}

export async function sendApprovalEmail(email, naam, moduleAccess) {
  if (EMAILJS_SERVICE_ID === "VUL_IN") return; // EmailJS nog niet geconfigureerd
  if (!email) { console.warn("[vve-auth] goedkeuringsmail overgeslagen: geen e-mailadres"); return; }
  try {
    await _loadEmailJs();
    const modulesText = ALL_MODULES
      .filter((mod) => moduleAccess && moduleAccess[mod.slug] === true)
      .map((mod) => "- " + mod.title)
      .join("\n") || "(nog geen modules toegekend)";
    await window.emailjs.send(EMAILJS_SERVICE_ID, EMAILJS_TEMPLATE_ID, {
      email: email,
      to_name: naam || email,
      email_subject: "Je hebt toegang tot de VvE e-learning!",
      email_body:
        "Goed nieuws \u2014 je aanmelding voor de VvE e-learning is goedgekeurd. Je hebt nu toegang tot de volgende modules:\n\n" +
        modulesText +
        "\n\nWe wensen je veel succes en plezier met het bestuurswerk!\n\n" +
        "Inloggen kan hier:\n" +
        _loginLink(),
    });
  } catch (e) {
    console.error("[vve-auth] goedkeuringsmail mislukt:", e);
  }
}
