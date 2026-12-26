// fix 61
// Gedeelde weergave van de documentaanvragen van een VvE: per aanvraag een eigen blok.
// Alle tekst gaat via textContent (nooit innerHTML), zodat gegevens uit de database niets kunnen uitvoeren.
import {
  downloadPreviewFile, downloadVersionFile, getPreviewFiles, getVersions, getSourceFiles,
  docTitle, docStatusLabel, kindPriceLabel, fmtPrice, safeTikkieUrl
} from "./vve-auth.js?v61";
import { DOC_SERVICE_PRICE, PAYMENT_IBAN, PAYMENT_TNV } from "./firebase-config.js?v61";

const CSS = `
.dr-card{background:var(--paper,#ECE4D1); border-radius:4px; padding:20px 22px; margin:0 0 16px; border-left:4px solid var(--amber,#C98A2C);
  box-shadow:0 1px 0 var(--rule-soft,#2F4F4433), 0 10px 24px -16px #00000080; color:var(--ink-text,#2A2118);}
.dr-card.dr-attn{border-left-color:var(--amber-deep,#a86f1c); box-shadow:0 0 0 2px #C98A2C66, 0 10px 24px -16px #00000080;}
.dr-head{display:flex; justify-content:space-between; gap:8px 12px; flex-wrap:wrap; align-items:baseline; margin-bottom:8px;}
.dr-file{font-family:'Fraunces',serif; font-size:17px; font-weight:600; overflow-wrap:anywhere;}
.dr-badge{font-family:'IBM Plex Mono',monospace; font-size:10.5px; font-weight:600; letter-spacing:.04em; text-transform:uppercase;
  padding:4px 9px; border-radius:2px; border:1px solid #C98A2C55; background:#C98A2C22; color:var(--amber-deep,#a86f1c);}
.dr-badge.good{background:#3d6b5222; color:var(--credit,#3d6b52); border-color:#3d6b5255;}
.dr-badge.bad{background:#a13d2c18; color:#a13d2c; border-color:#a13d2c55;}
.dr-meta{font-size:12.5px; color:var(--ink-fade,#5A5040); margin:0 0 8px;}
.dr-retention{margin:10px 0; padding:10px 12px; border:1px solid #C98A2C66; border-radius:3px; background:#C98A2C14; font-size:13.5px; line-height:1.5;}
.dr-wens{font-size:13px; white-space:pre-wrap; overflow-wrap:anywhere; margin:0 0 12px; padding:10px 12px; background:#fff8; border-left:3px solid var(--rule-soft,#2F4F4433);}
.dr-actions{display:flex; gap:10px; flex-wrap:wrap; margin-top:10px;}
.dr-btn{padding:10px 16px; border:none; border-radius:3px; background:var(--amber,#C98A2C); color:#0d1a1f; font-weight:600; font-size:14px; cursor:pointer;
  font-family:'IBM Plex Sans',sans-serif; text-decoration:none; display:inline-block;}
.dr-btn:hover{background:#e0a94b;}
.dr-btn:disabled{opacity:.6; cursor:default;}
.dr-btn.dr-ghost{background:none; border:1px solid var(--ink-fade,#5A5040); color:var(--ink-text,#2A2118);}
.dr-pay{margin-top:12px; padding:14px 16px; border:1px dashed var(--amber-deep,#a86f1c); border-radius:3px; font-size:13.5px; line-height:1.6;}
.dr-pay strong{font-family:'IBM Plex Mono',monospace;}
.dr-empty{font-size:14px; color:var(--ink-fade,#5A5040); padding:6px 0 18px;}
`;

let cssDone = false;
function ensureCss() {
  if (cssDone) return;
  cssDone = true;
  const st = document.createElement("style");
  st.textContent = CSS;
  document.head.appendChild(st);
}

function div(cls, text) {
  const d = document.createElement("div");
  if (cls) d.className = cls;
  if (text != null) d.textContent = text;
  return d;
}

export function fmtDate(ts) {
  if (!ts || !ts.toDate) return "";
  return ts.toDate().toLocaleDateString("nl-NL", { day: "numeric", month: "long", year: "numeric" });
}

function daysLeft(req) {
  const exp = req.expiresAt && req.expiresAt.toMillis ? req.expiresAt.toMillis() : null;
  return exp === null ? null : Math.max(0, Math.ceil((exp - Date.now()) / 86400000));
}

/** Vraagt deze aanvraag aandacht van de VvE? (voorbeeld klaar/betaling open, of bijna verlopen) */
export function needsAttention(req) {
  if (req.status === "opgeleverd") return true;
  if (req.status === "betaald") {
    const d = daysLeft(req);
    return d !== null && d <= 7;
  }
  return false;
}

// Volgorde: eerst wat aandacht vraagt (betaling open vóór bijna verlopen), dan lopende aanvragen,
// dan betaalde/klaar, onderaan geweigerd. Binnen een groep staat de nieuwste bovenaan.
const GROUP_RANK = { aangevraagd: 10, geaccepteerd: 10, opgeleverd: 10, betaald: 11, geweigerd: 12 };

export function sortDocRequests(reqs) {
  const ms = (r) => (r.createdAt && r.createdAt.toMillis ? r.createdAt.toMillis() : 0);
  const rank = (r) => (needsAttention(r) ? (r.status === "opgeleverd" ? 0 : 1) : (GROUP_RANK[r.status] !== undefined ? GROUP_RANK[r.status] : 13));
  return reqs.slice().sort((a, b) => rank(a) - rank(b) || ms(b) - ms(a));
}

function downloadBtn(label, fetcher, ghost) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "dr-btn" + (ghost ? " dr-ghost" : "");
  b.textContent = label;
  b.addEventListener("click", async function () {
    b.disabled = true;
    const old = b.textContent;
    b.textContent = "Bezig...";
    try { await fetcher(); }
    catch (e) { alert("Downloaden mislukt: " + (e && e.message ? e.message : e)); }
    finally { b.disabled = false; b.textContent = old; }
  });
  return b;
}

function paymentBlock(req, cfg) {
  const box = div("dr-pay");
  const l1 = div(); l1.append("Definitieve prijs: ");
  const s1 = document.createElement("strong");
  s1.textContent = Number.isFinite(req.finalPriceEur) ? fmtPrice(req.finalPriceEur) : DOC_SERVICE_PRICE;
  l1.appendChild(s1);
  const l2 = div(); l2.append("Overmaken naar ");
  const s2 = document.createElement("strong"); s2.textContent = PAYMENT_IBAN; l2.appendChild(s2);
  l2.append(" t.n.v. " + PAYMENT_TNV);
  const l3 = div(); l3.append("Vermeld bij de betaling: ");
  const s3 = document.createElement("strong"); s3.textContent = "Documentdienst " + String(req.id).slice(0, 6); l3.appendChild(s3);
  box.appendChild(l1); box.appendChild(l2); box.appendChild(l3);
  const url = safeTikkieUrl(cfg.tikkieLink);
  const today = new Date().toISOString().slice(0, 10);
  const tikkieOk = url && cfg.tikkieExpiresAt && cfg.tikkieExpiresAt >= today;
  const l4 = div(); l4.style.marginTop = "8px";
  if (tikkieOk) {
    const a = document.createElement("a");
    a.href = url; a.target = "_blank"; a.rel = "noopener noreferrer"; a.className = "dr-btn dr-ghost";
    a.textContent = "Betaal via Tikkie";
    l4.appendChild(a);
  } else {
    l4.style.cssText = "margin-top:8px; font-size:12.5px; color:#5A5040;";
    l4.textContent = "Een Tikkie-link is op dit moment niet beschikbaar; betalen kan via overmaken.";
  }
  box.appendChild(l4);
  const note = div(null, "Na ontvangst van je betaling schakelen we het volledige document voor je vrij en krijg je een mail.");
  note.style.cssText = "margin-top:8px; font-size:12.5px; color:#5A5040;";
  box.appendChild(note);
  return box;
}

function retentionNote(req, cfg) {
  if (req.status === "geweigerd") return null;
  const box = div("dr-retention");
  const delivered = req.status === "opgeleverd" || req.status === "betaald";
  const days = daysLeft(req);
  if (delivered && days !== null) {
    const strong = document.createElement("strong");
    strong.textContent = "Bewaartermijn: beschikbaar tot " + fmtDate(req.expiresAt) + (days === 1 ? " (nog 1 dag)" : " (nog " + days + " dagen)");
    if (days <= 7) strong.style.color = "#a13d2c";
    box.appendChild(strong);
    box.appendChild(div(null, "Daarna worden je bestanden uit privacyoverwegingen verwijderd. Download ze op tijd."));
  } else {
    box.textContent = "Bewaartermijn: na oplevering kun je je bestanden " + cfg.retentionDays + " dagen downloaden. Daarna worden ze uit privacyoverwegingen verwijderd.";
  }
  return box;
}

function priceLine(req) {
  if (req.status === "geweigerd") return null;
  if (Number.isFinite(req.finalPriceEur)) return "Definitieve prijs: " + fmtPrice(req.finalPriceEur);
  if (req.soort) return "Indicatieve prijs: " + kindPriceLabel(req.soort).replace(" (indicatief)", "") + ". De definitieve prijs ontvang je bij het voorbeeld.";
  return null;
}

function fileButtons(req, files, fetcherFor, many) {
  const out = [];
  files.forEach(function (rf, idx) {
    const label = files.length === 1 && !many ? "Download volledig document" : "Download " + (files.length > 1 ? (idx + 1) + "/" + files.length + ": " : "") + rf.name;
    out.push(downloadBtn(label, fetcherFor(rf, idx), false));
  });
  return out;
}

/** Eén blok voor één aanvraag. cfg = { retentionDays, tikkieLink, tikkieExpiresAt }. */
export function renderDocRequest(req, cfg) {
  ensureCss();
  const card = div("dr-card" + (needsAttention(req) ? " dr-attn" : ""));
  const head = div("dr-head");
  head.appendChild(div("dr-file", docTitle(req)));
  head.appendChild(div("dr-badge" + (req.status === "betaald" ? " good" : req.status === "geweigerd" ? " bad" : ""), docStatusLabel(req)));
  card.appendChild(head);
  card.appendChild(div("dr-meta", "Aangevraagd op " + (fmtDate(req.createdAt) || "\u2026")));
  const src = getSourceFiles(req).map((x) => x.name);
  if (req.soort && src.length) card.appendChild(div("dr-meta", (src.length > 1 ? "Documenten: " : "Document: ") + src.join(", ")));
  const pl = priceLine(req);
  if (pl) card.appendChild(div("dr-meta", pl));
  const rn = retentionNote(req, cfg);
  if (rn) card.appendChild(rn);
  if (req.wens) {
    const w = div("dr-wens", req.wens);
    card.appendChild(w);
  }
  if (req.status === "geweigerd" && req.rejectReason) card.appendChild(div("dr-meta", "Toelichting: " + req.rejectReason));

  const versions = getVersions(req);
  const paid = req.status === "betaald" && req.paid === true;
  const actions = div("dr-actions");
  const previews = getPreviewFiles(req);
  // Het voorbeeld is er om te beoordelen; zodra de definitieve versie beschikbaar is, hebben we het niet meer nodig.
  if ((req.status === "opgeleverd" || (paid && !versions.length)) && previews.length) {
    previews.forEach(function (pf, idx) {
      const b = downloadBtn("Download voorbeeld" + (previews.length > 1 ? " " + (idx + 1) + "/" + previews.length : "") + " (deels geblurd)",
        () => downloadPreviewFile(req.id, idx, pf.chunks, pf.name), true);
      actions.appendChild(b);
    });
  }
  if (actions.childNodes.length) card.appendChild(actions);

  if (paid && versions.length) {
    const sorted = versions.slice().sort((a, b) => b.n - a.n);
    sorted.forEach(function (v, i) {
      const grp = div("dr-actions");
      if (sorted.length > 1) {
        const h = div("dr-meta", "Versie " + v.n + (i === 0 ? " (nieuwste)" : ""));
        h.style.cssText = "width:100%; font-weight:600; margin:8px 0 0;";
        card.appendChild(h);
      }
      fileButtons(req, v.files, (rf, idx) => () => downloadVersionFile(req.id, v.n, idx, rf.chunks, rf.name), sorted.length > 1)
        .forEach((b) => grp.appendChild(b));
      card.appendChild(grp);
    });
  } else if (req.status === "opgeleverd" && versions.length) {
    card.appendChild(div("dr-meta", "De definitieve versie staat klaar en wordt beschikbaar zodra je betaald hebt."));
  }
  if (req.status === "opgeleverd") card.appendChild(paymentBlock(req, cfg));
  return card;
}

/** Vult een container met een blok per aanvraag (gesorteerd). */
export function renderDocRequestList(container, reqs, cfg) {
  container.textContent = "";
  if (!reqs.length) {
    ensureCss();
    container.appendChild(div("dr-empty", "Je hebt nog geen aanvragen."));
    return;
  }
  sortDocRequests(reqs).forEach((r) => container.appendChild(renderDocRequest(r, cfg)));
}
