// fix 60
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
} from "./firebase-config.js?v60";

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

// ---- soorten aanvragen (generiek: een nieuwe soort is één regel erbij) ----
export const DOC_MAX_SOURCE_FILES = 5;
export const DOC_KINDS = [
  { key: "statuten", label: "Vereenvoudiging statuten", price: 65 },
  { key: "reglement", label: "Vereenvoudiging huishoudelijk reglement", price: 65 },
  { key: "polis", label: "Vereenvoudiging verzekeringspolis", price: null },
  { key: "anders", label: "Anders\u2026", price: null },
];

export function docKind(key) {
  return DOC_KINDS.find((k) => k.key === key) || null;
}

export function fmtPrice(n) {
  return "\u20AC" + (Math.round(Number(n) * 100) / 100).toString().replace(".", ",");
}

/** Indicatieve prijs van een soort als tekst, bijvoorbeeld "\u20AC65 (indicatief)" of "prijs in overleg". */
export function kindPriceLabel(key) {
  const k = docKind(key);
  return k && k.price !== null ? fmtPrice(k.price) + " (indicatief)" : "prijs in overleg";
}

/** Titel van een aanvraag: de soort (bij 'anders' met omschrijving); oudere aanvragen tonen de bestandsnaam. */
export function docTitle(req) {
  const k = docKind(req.soort);
  if (!k) return req.fileName || "(aanvraag)";
  return k.key === "anders" && req.soortOmschrijving ? "Anders: " + req.soortOmschrijving : k.label;
}

/** Bestanden die de VvE meestuurde; kent ook oudere aanvragen met één bestand. */
export function getSourceFiles(req) {
  if (Array.isArray(req.sourceFiles) && req.sourceFiles.length) return req.sourceFiles;
  if (req.chunkCount > 0) return [{ name: req.fileName || "document.pdf", chunks: req.chunkCount, size: req.fileSize || 0 }];
  return [];
}

/** Voorbeeldbestanden (deels geblurd). */
export function getPreviewFiles(req) {
  if (Array.isArray(req.previewFiles) && req.previewFiles.length) return req.previewFiles;
  if (req.previewChunks) return [{ name: req.previewName || "voorbeeld.pdf", chunks: req.previewChunks }];
  return [];
}

/** Definitieve versies: [{ n, files: [{name, chunks, size}] }], oplopend; oudere aanvragen tellen als versie 1. */
export function getVersions(req) {
  if (Array.isArray(req.versions) && req.versions.length) return req.versions.slice().sort((a, b) => a.n - b.n);
  if (Array.isArray(req.resultFiles) && req.resultFiles.length) return [{ n: 1, files: req.resultFiles }];
  if (req.resultChunks) return [{ n: 1, files: [{ name: req.resultName || "resultaat.pdf", chunks: req.resultChunks }] }];
  return [];
}

/** Statustekst, rekening houdend met wat er al is opgeleverd. */
export function docStatusLabel(req) {
  if (req.status === "betaald") return getVersions(req).length ? "Betaald \u2014 volledig document beschikbaar" : "Betaald \u2014 definitieve versie volgt";
  if (req.status === "opgeleverd") return getPreviewFiles(req).length ? DOC_STATUS_LABELS.opgeleverd : "Definitieve versie klaar \u2014 betaling open";
  return DOC_STATUS_LABELS[req.status] || req.status;
}

// Chunk-id's per bestandsset. Bestand 0 van bron, voorbeeld en versie 1 houdt de oude naam (source-i, preview-i,
// result-i), zodat eerdere aanvragen blijven werken. De 'kind' in elk chunk-document blijft source/preview/result:
// daarop leunen de Firestore-regels.
const _srcPrefix = (f) => (f === 0 ? "source" : "source" + f);
const _prevPrefix = (f) => (f === 0 ? "preview" : "preview" + f);
const _verPrefix = (n, f) => (n === 1 ? (f === 0 ? "result" : "result" + f) : "rv" + n + "f" + f);

async function _downloadByPrefix(requestId, prefix, count, fileName) {
  const b64 = await _readChunks(requestId, prefix, count);
  _triggerDownload(b64, _safeFileName(fileName), _mimeForName(fileName));
}
export const downloadSourceFile = (requestId, f, count, name) => _downloadByPrefix(requestId, _srcPrefix(f), count, name);
export const downloadPreviewFile = (requestId, f, count, name) => _downloadByPrefix(requestId, _prevPrefix(f), count, name);
export const downloadVersionFile = (requestId, n, f, count, name) => _downloadByPrefix(requestId, _verPrefix(n, f), count, name);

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

function _cleanSoort(soort, omschrijving) {
  const k = docKind(soort);
  if (!k) throw new Error("Kies wat je wilt laten vereenvoudigen.");
  let om = "";
  if (k.key === "anders") {
    om = String(omschrijving || "").trim().slice(0, 100);
    if (!om) throw new Error("Omschrijf kort welk document het is (bij 'Anders').");
  }
  return { soort: k.key, soortOmschrijving: om };
}

function _checkSourceFiles(files) {
  const list = Array.prototype.slice.call(files || []);
  if (!list.length) throw new Error("Kies minimaal \u00e9\u00e9n document.");
  if (list.length > DOC_MAX_SOURCE_FILES) throw new Error("Maximaal " + DOC_MAX_SOURCE_FILES + " documenten per aanvraag.");
  list.forEach((f) => validateDocFile(f, false));
  return list;
}

/**
 * Schrijft de bronbestanden als chunks. Het eerste bestand gaat mee in de batch van de aanvraag zelf; elk volgend
 * bestand krijgt een eigen batch (een commit mag niet te groot worden). De regels laten dit toe zolang de aanvraag
 * op 'aangevraagd' staat.
 */
async function _writeSourceSet(reqRef, requestFields, files) {
  const meta = [];
  for (let f = 0; f < files.length; f++) {
    const chunks = await _fileToChunks(files[f]);
    const batch = writeBatch(db);
    if (f === 0) batch.set(reqRef, requestFields);
    chunks.forEach((data, i) => {
      batch.set(doc(db, "docRequests", reqRef.id, "chunks", _srcPrefix(f) + "-" + i), { kind: "source", i: i, data: data });
    });
    await batch.commit();
    meta.push({ name: _safeFileName(files[f].name), chunks: chunks.length, size: files[f].size });
  }
  return meta;
}

/** Een goedgekeurde VvE dient een aanvraag in: soort, 1 tot 5 documenten en een optionele toelichting. */
export async function createDocRequest(files, wens, aiConsent, soort, omschrijving) {
  const user = auth.currentUser;
  if (!user) throw new Error("Je bent niet ingelogd.");
  if (aiConsent !== true) throw new Error("Je moet akkoord gaan met de verwerking door AI.");
  const sk = _cleanSoort(soort, omschrijving);
  const list = _checkSourceFiles(files);
  const wensClean = String(wens || "").trim() || "Geen aanvullende toelichting: een simpele, leesbare versie in begrijpelijke taal van het hele document.";
  if (wensClean.length > 1000) throw new Error("De toelichting is te lang (maximaal 1000 tekens).");

  const vve = await getVveDocForCurrentUser();
  if (!vve || vve.status !== "approved" || !vve.groupId) throw new Error("Alleen goedgekeurde accounts kunnen een aanvraag doen.");
  const group = await getGroupForCurrentUser();

  // Aantal stukken vooraf bepalen voor de velden op de aanvraag zelf
  const sizes = await Promise.all(list.map(async (f) => (await _fileToChunks(f)).length));
  const reqRef = doc(collection(db, "docRequests"));
  const fields = {
    requesterUid: user.uid,
    requesterEmail: user.email,
    vveNaam: (group && group.naam) || vve.naam || "",
    groupId: vve.groupId,
    soort: sk.soort,
    wens: wensClean,
    fileName: _safeFileName(list[0].name),
    fileSize: list.reduce((t, f) => t + f.size, 0),
    chunkCount: sizes.reduce((t, n) => t + n, 0),
    sourceFiles: list.map((f, i) => ({ name: _safeFileName(f.name), chunks: sizes[i], size: f.size })),
    aiConsent: true,
    status: "aangevraagd",
    paid: false,
    createdAt: serverTimestamp(),
  };
  if (sk.soort === "anders") fields.soortOmschrijving = sk.soortOmschrijving;
  await _writeSourceSet(reqRef, fields, list);

  const title = docTitle(fields);
  await sendDocRequestEmails(user.email, vve.naam, (group && group.naam) || vve.naam, title, list.map((f) => _safeFileName(f.name)), wensClean);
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
  return await sendDocDecisionEmail(req.requesterEmail, req.vveNaam, docTitle(req), accepted, reason);
}

async function _writeSet(requestId, dataKind, prefixOf, files) {
  const meta = [];
  const used = new Set();
  for (let f = 0; f < files.length; f++) {
    const chunks = await _fileToChunks(files[f]);
    const batch = writeBatch(db);
    chunks.forEach((data, i) => {
      batch.set(doc(db, "docRequests", requestId, "chunks", prefixOf(f) + "-" + i), { kind: dataKind, i: i, data: data });
    });
    await batch.commit();
    // Unieke bestandsnaam binnen de set, anders overschrijven downloads elkaar bij de VvE
    let name = _safeFileName(files[f].name);
    if (used.has(name.toLowerCase())) {
      const dot = name.lastIndexOf(".");
      name = (dot > 0 ? name.slice(0, dot) : name) + " (" + (f + 1) + ")" + (dot > 0 ? name.slice(dot) : "");
    }
    used.add(name.toLowerCase());
    meta.push({ name: name, chunks: chunks.length, size: files[f].size });
  }
  return meta;
}

/** Ruimt chunks van een soort op die niet meer bij de huidige set horen (alleen voor het voorbeeld). */
async function _pruneChunks(requestId, dataKind, keepIds) {
  const old = await getDocs(query(collection(db, "docRequests", requestId, "chunks"), where("kind", "==", dataKind)));
  let batch = writeBatch(db);
  let n = 0;
  for (const d of old.docs) {
    if (keepIds.has(d.id)) continue;
    batch.delete(d.ref);
    if (++n % 400 === 0) { await batch.commit(); batch = writeBatch(db); }
  }
  await batch.commit();
}

function _checkOpleverFiles(files, allowImage) {
  const list = Array.prototype.slice.call(files || []).filter(Boolean);
  if (!list.length) throw new Error("Kies minimaal \u00e9\u00e9n bestand.");
  if (list.length > DOC_MAX_RESULT_FILES) throw new Error("Maximaal " + DOC_MAX_RESULT_FILES + " bestanden per keer.");
  list.forEach((f) => validateDocFile(f, allowImage));
  return list;
}

function _checkPrice(p) {
  const n = Number(String(p).replace(",", "."));
  if (!Number.isFinite(n) || n <= 0 || n > 5000) throw new Error("Vul een geldige definitieve prijs in (bijvoorbeeld 65).");
  return Math.round(n * 100) / 100;
}

/**
 * Beheerder stuurt een proefversie (deels geblurd, 1 of meer bestanden) en de definitieve prijs.
 * De VvE kan die downloaden en daarna betalen. Eerdere proefbestanden worden vervangen.
 * De uitkomst van de mail wordt teruggegeven (true/false), zodat het beheerscherm kan waarschuwen.
 */
export async function deliverPreview(req, previewFiles, priceEur) {
  if (req.paid === true) throw new Error("Deze aanvraag is al betaald; een proefversie is niet meer nodig.");
  const files = _checkOpleverFiles(previewFiles, true);
  const price = _checkPrice(priceEur);
  const cfg = await getDocServiceConfig();
  let meta;
  try { meta = await _writeSet(req.id, "preview", _prevPrefix, files); }
  catch (e) { throw new Error("Proefversie uploaden mislukt: " + (e && e.message ? e.message : e)); }
  const keep = new Set();
  meta.forEach((m, f) => { for (let i = 0; i < m.chunks; i++) keep.add(_prevPrefix(f) + "-" + i); });
  await _pruneChunks(req.id, "preview", keep);
  await updateDoc(doc(db, "docRequests", req.id), {
    status: "opgeleverd",
    previewFiles: meta,
    previewChunks: meta[0].chunks,
    previewName: meta[0].name,
    finalPriceEur: price,
    deliveredAt: serverTimestamp(),
    expiresAt: Timestamp.fromMillis(Date.now() + cfg.retentionDays * 86400000),
  });
  return await sendDocDeliveredEmail(req.requesterEmail, req.vveNaam, docTitle(req), cfg.retentionDays, price, true);
}

/**
 * Beheerder uploadt een definitieve versie (1 of meer bestanden). Dit wordt telkens een nieuwe versie:
 * eerdere versies blijven beschikbaar. Zolang er niet is betaald, blijft de versie voor de VvE op slot;
 * met alreadyPaid=true (betaling al afgehandeld) of na 'Markeer als betaald' is hij direct te downloaden.
 */
export async function deliverFinal(req, files, opts) {
  const o = opts || {};
  const list = _checkOpleverFiles(files, false);
  const paid = req.paid === true || o.alreadyPaid === true;
  let price = req.finalPriceEur;
  if (!paid || (o.priceEur !== undefined && o.priceEur !== "")) price = _checkPrice(o.priceEur !== undefined && o.priceEur !== "" ? o.priceEur : req.finalPriceEur);
  if (!paid && !Number.isFinite(price)) throw new Error("Vul de definitieve prijs in; de VvE moet nog betalen.");
  const cfg = await getDocServiceConfig();
  const versions = getVersions(req);
  const n = versions.length ? versions[versions.length - 1].n + 1 : 1;
  let meta;
  try { meta = await _writeSet(req.id, "result", (f) => _verPrefix(n, f), list); }
  catch (e) { throw new Error("Definitieve versie uploaden mislukt: " + (e && e.message ? e.message : e)); }
  const nextVersions = versions.concat([{ n: n, files: meta, createdAtMs: Date.now() }]);
  const data = {
    versions: nextVersions,
    deliveredAt: serverTimestamp(),
    expiresAt: Timestamp.fromMillis(Date.now() + cfg.retentionDays * 86400000),
  };
  if (Number.isFinite(price)) data.finalPriceEur = price;
  const wasWaiting = req.status === "opgeleverd";
  if (paid) {
    data.status = "betaald";
    data.paid = true;
    if (req.paid !== true) data.paidAt = serverTimestamp();
  } else {
    data.status = "opgeleverd";
  }
  await updateDoc(doc(db, "docRequests", req.id), data);
  if (paid) return await sendDocPaidEmail(req.requesterEmail, req.vveNaam, docTitle(req), cfg.retentionDays, n);
  if (!wasWaiting) return await sendDocDeliveredEmail(req.requesterEmail, req.vveNaam, docTitle(req), cfg.retentionDays, price, false);
  return true;
}

/**
 * Beheerder registreert zelf een aanvraag voor een goedgekeurd VvE-account, bijvoorbeeld wanneer de VvE de
 * dienst per mail heeft aangevraagd. Het bronbestand (wat de VvE heeft gemaild) is optioneel.
 * De aanvraag staat direct op 'geaccepteerd'; daarna lever je op zoals gewoonlijk.
 */
export async function createManualDocRequest(account, groupNaam, wens, sourceFiles, aiConsentByMail, soort, omschrijving) {
  if (!account || account.status !== "approved" || !account.groupId) throw new Error("Kies een goedgekeurd VvE-account.");
  if (aiConsentByMail !== true) throw new Error("Bevestig dat de VvE akkoord is met verwerking door AI.");
  const sk = _cleanSoort(soort, omschrijving);
  const list = Array.prototype.slice.call(sourceFiles || []).filter(Boolean);
  if (list.length > DOC_MAX_SOURCE_FILES) throw new Error("Maximaal " + DOC_MAX_SOURCE_FILES + " documenten per aanvraag.");
  list.forEach((f) => validateDocFile(f, false));
  const wensClean = String(wens || "").trim().slice(0, 1000) || "Aangevraagd per e-mail: een simpele, leesbare versie in begrijpelijke taal.";
  const sizes = await Promise.all(list.map(async (f) => (await _fileToChunks(f)).length));
  const reqRef = doc(collection(db, "docRequests"));
  const fields = {
    requesterUid: account.id,
    requesterEmail: account.email,
    vveNaam: String(groupNaam || account.naam || "").slice(0, 120),
    groupId: account.groupId,
    soort: sk.soort,
    wens: wensClean,
    fileName: list.length ? _safeFileName(list[0].name) : "Per e-mail aangeleverd",
    fileSize: list.reduce((t, f) => t + f.size, 0),
    chunkCount: sizes.reduce((t, n) => t + n, 0),
    sourceFiles: list.map((f, i) => ({ name: _safeFileName(f.name), chunks: sizes[i], size: f.size })),
    aiConsent: true,
    aiConsentVia: "email",
    manual: true,
    status: "geaccepteerd",
    paid: false,
    createdAt: serverTimestamp(),
  };
  if (sk.soort === "anders") fields.soortOmschrijving = sk.soortOmschrijving;
  if (list.length) await _writeSourceSet(reqRef, fields, list);
  else await setDoc(reqRef, fields);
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
  const versions = getVersions(req);
  if (versions.length) return await sendDocPaidEmail(req.requesterEmail, req.vveNaam, docTitle(req), cfg.retentionDays, versions[versions.length - 1].n);
  return await sendDocPaymentReceivedEmail(req.requesterEmail, req.vveNaam, docTitle(req));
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

export async function sendDocRequestEmails(email, naam, vveNaam, title, fileNames, wens) {
  const names = Array.isArray(fileNames) ? fileNames.join(", ") : String(fileNames || "");
  await _sendDocMail(ADMIN_EMAIL, "Dave", "Nieuwe aanvraag documentdienst \u2014 VvE e-learning",
    "Er is een aanvraag binnengekomen: " + title + "\n\n" +
    "VvE: " + (vveNaam || "(niet ingevuld)") + "\n" +
    "E-mail: " + email + "\n" +
    "Documenten: " + names + "\n\n" +
    "Toelichting:\n" + wens + "\n\n" +
    "Beoordeel de aanvraag in het beheerscherm:\n" + _adminLink(), "beheer-notificatie documentaanvraag");
  await _sendDocMail(email, naam, "Aanvraag ontvangen \u2014 " + title,
    "Bedankt voor je aanvraag! We hebben je document(en) ontvangen: " + names + ".\n\n" +
    "Zodra we de aanvraag hebben beoordeeld, krijg je bericht. De documenten worden verwerkt met behulp van AI, zoals je bij de aanvraag hebt aangegeven. " +
    "Bij het voorbeeld ontvang je de definitieve prijs; je betaalt pas nadat je het voorbeeld hebt gezien.\n\n" +
    "Je volgt de status hier:\n" + _docPageLink(), "bevestiging documentaanvraag");
}

export async function sendDocDecisionEmail(email, naam, title, accepted, reason) {
  if (accepted) {
    return await _sendDocMail(email, naam, "Je aanvraag is geaccepteerd \u2014 VvE e-learning",
      "Goed nieuws: we gaan aan de slag met je aanvraag '" + title + "'.\n\n" +
      "Je ontvangt een bericht zodra het voorbeeld klaarstaat.\n\n" + _docPageLink(), "acceptatiemail");
  } else {
    return await _sendDocMail(email, naam, "Over je aanvraag \u2014 VvE e-learning",
      "Helaas kunnen we je aanvraag '" + title + "' niet in behandeling nemen." +
      (reason ? "\n\nToelichting:\n" + reason : "") +
      "\n\nHeb je vragen? Reageer gerust op deze mail.", "weigeringsmail");
  }
}

export async function sendDocDeliveredEmail(email, naam, title, retentionDays, priceEur, hasPreview) {
  const price = Number.isFinite(priceEur) ? fmtPrice(priceEur) : DOC_SERVICE_PRICE;
  return await _sendDocMail(email, naam, (hasPreview ? "Je voorbeeld staat klaar" : "Je document staat klaar") + " \u2014 VvE e-learning",
    (hasPreview
      ? "Het voorbeeld van '" + title + "' staat klaar. Een deel van het voorbeeld is bewust onleesbaar (geblurd) gemaakt, zodat je kunt zien hoe de simpele versie eruitziet.\n\n"
      : "De simpele versie van '" + title + "' staat klaar. Na betaling kun je hem downloaden.\n\n") +
    "De definitieve prijs is " + price + ". Maak dat bedrag over naar " + PAYMENT_IBAN + " t.n.v. " + PAYMENT_TNV +
    ", of betaal via de Tikkie-link op de pagina. Zodra de betaling binnen is, schakelen we het volledige document voor je vrij.\n\n" +
    (retentionDays ? "Let op: je bestanden worden " + retentionDays + " dagen bewaard en daarna verwijderd.\n\n" : "") +
    _docPageLink(), "opleveringsmail");
}

export async function sendDocPaidEmail(email, naam, title, retentionDays, versionN) {
  const improved = versionN > 1;
  return await _sendDocMail(email, naam, (improved ? "Er is een verbeterde versie beschikbaar" : "Je document is beschikbaar") + " \u2014 VvE e-learning",
    (improved
      ? "Er staat een verbeterde versie voor je klaar van '" + title + "'. Eerdere versies blijven ook beschikbaar.\n\n"
      : "Bedankt voor je betaling! Je volledige document van '" + title + "' staat klaar om te downloaden.\n\n") +
    "Download het binnen " + retentionDays + " dagen \u2014 daarna wordt het uit veiligheids- en privacyoverwegingen verwijderd.\n\n" +
    "Let op: de samenvatting is een hulpmiddel en vervangt de offici\u00eble stukken niet. Voor rechten en plichten blijven de statuten en het reglement zelf leidend.\n\n" +
    _docPageLink(), "betaalbevestiging documentdienst");
}

export async function sendDocPaymentReceivedEmail(email, naam, title) {
  return await _sendDocMail(email, naam, "Betaling ontvangen \u2014 VvE e-learning",
    "Bedankt voor je betaling voor '" + title + "'. De definitieve versie volgt zo snel mogelijk; je krijgt een mail zodra hij klaarstaat.\n\n" +
    _docPageLink(), "betaling ontvangen");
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
