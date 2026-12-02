(() => {
  "use strict";
  if (window.top !== window) return;

  const DEBUG = true;
  const log = (...a) => DEBUG && console.log("[offer-adder]", ...a);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const jitter = (min, max) => min + Math.random() * (max - min);
  const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "\u2019", lsquo: "\u2018", ndash: "\u2013", mdash: "\u2014", reg: "\u00ae", trade: "\u2122" };
  const strip = (s) =>
    typeof s === "string"
      ? s
          .replace(/<[^>]*>/g, " ")
          .replace(/&(#?\w+);/g, (m, e) => (e[0] === "#" ? String.fromCharCode(e[1] === "x" ? parseInt(e.slice(2), 16) : +e.slice(1)) : ENT[e] ?? m))
          .replace(/\s+/g, " ")
          .trim()
      : "";
  const cookie = (name) => {
    const m = document.cookie.match(new RegExp("(?:^|; )" + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "=([^;]*)"));
    return m ? decodeURIComponent(m[1]) : "";
  };

  // Pull the first non-empty text value whose key matches `re`, searching a few levels deep.
  // Field names differ per bank and aren't documented, so match loosely.
  // ISO timestamps (Chase) -> local M/D/YYYY; anything else passes through unchanged.
  const fmtDate = (t) => (/^\d{4}-\d{2}-\d{2}T/.test(t) && !isNaN(Date.parse(t)) ? new Date(t).toLocaleDateString("en-US") : t);
  const isCode = (t) => /^[A-Z0-9_]+$/.test(t); // enum placeholders like NONE, MIN_SPEND_AMOUNT
  // Collect text values whose key matches `re`, searching a few levels deep, and return the longest real one.
  // Field names differ per bank and aren't documented, so match loosely.
  const findText = (obj, re) => {
    let best = "";
    const walk = (o, depth) => {
      if (!o || typeof o !== "object" || depth > 4) return;
      for (const [k, v] of Object.entries(o)) {
        if (re.test(k)) {
          let t = "";
          if (v && typeof v === "object" && !Array.isArray(v)) {
            // e.g. Amex's terms / expiration objects: take the longest text inside
            const leaves = [];
            const gather = (x, d) => {
              if (d > 3 || !x) return;
              if (typeof x === "string") leaves.push(x);
              else if (typeof x === "object") Object.values(x).forEach((y) => gather(y, d + 1));
            };
            gather(v, 0);
            t = strip(leaves.sort((a, b) => b.length - a.length)[0] || "");
          } else {
            t = strip(Array.isArray(v) ? v.filter((x) => typeof x === "string").join(" ") : typeof v === "string" || typeof v === "number" ? String(v) : "");
          }
          if (t && !isCode(t) && t.length > best.length) best = t;
        }
        if (v && typeof v === "object") walk(v, depth + 1);
      }
    };
    walk(obj, 0);
    return best;
  };

  // Every adapter implements:
  //   cards():                     -> [{id, name}]
  //   offers(card, wantAdded):     -> [{key, title, detail, raw}]   (offers not yet added, or already added if wantAdded)
  //   add(card, offer):   -> {ok, status, retry?}
  const host = location.hostname;
  let adapter = null;

  // ---------------------------------------------------------------- AMEX
  const amex = {
    name: "American Express",
    delay: [1000, 2000],     // Amex rate-limits (429) at ~200-300ms per add, so go slower
    concurrency: 1,
    pauseEvery: 25,          // longer breather after every 25 requests
    pauseMs: 10000,
    async cards() {
      let products;
      try {
        products = JSON.parse(localStorage.getItem("products") || "null");
      } catch (_) {}
      if (Array.isArray(products)) {
        return products
          .filter((p) => {
            const st = Array.isArray(p.status) ? p.status[0] : p.status;
            return st !== "Canceled" && (p.lineOfBusiness === "CONSUMER" || p.lineOfBusiness === "COMPANY_CARD");
          })
          .map((p) => ({ id: p.id, name: p.description || p.name || p.id, locale: p.locale }));
      }
      // Business accounts don't save `products`. Their Offers pages link to each card's offers
      // with ?opaqueAccountId=<id>, which is the id the offers API expects.
      const ids = new Set();
      const take = (u) => {
        try {
          const id = new URL(u, location.href).searchParams.get("opaqueAccountId");
          if (id && /^[A-Za-z0-9_-]{8,64}$/.test(id)) ids.add(id);
        } catch (_) {}
      };
      take(location.href);
      document.querySelectorAll('a[href*="opaqueAccountId="]').forEach((a) => take(a.href));
      // Also the ids Amex's own page sent in its own requests (noted by id-sniffer.js).
      try {
        for (const id of JSON.parse(document.documentElement.getAttribute("data-offer-adder-ids") || "[]")) {
          if (/^[A-Za-z0-9_-]{8,64}$/.test(id)) ids.add(id);
        }
      } catch (_) {}
      if (!ids.size) {
        throw new Error("Amex card list not found. Reload the Amex page (so the extension can see its requests), wait for it to finish loading, then retry.");
      }
      log("amex: card ids from page links:", ids.size);
      return [...ids].map((id, i) => ({ id, name: ids.size > 1 ? `Amex card ${i + 1} (…${id.slice(-4)})` : `Amex card (…${id.slice(-4)})`, locale: "en-US" }));
    },
    async hubCall(card, page, requestType) {
      return fetch("https://functions.americanexpress.com/ReadOffersHubPresentation.web.v1", {
        method: "POST",
        headers: {
          accept: "application/json",
          "ce-source": "WEB",
          "content-type": "application/json",
          "one-data-correlation-id": crypto.randomUUID(),
        },
        credentials: "include",
        body: JSON.stringify({
          accountNumberProxy: card.id,
          locale: card.locale || "en-US",
          offerPage: "page" + page,
          requestType,
        }),
      });
    },
    async addedOffers(card) {
      const out = new Map();
      for (let page = 1; page <= 20; page++) {
        const res = await this.hubCall(card, page, "ADDEDTOCARD_LANDING");
        if (!res.ok) {
          if (page === 1) throw new Error("Amex added-offers request failed: " + res.status);
          break;
        }
        const j = await res.json();
        const list = j?.addedToCardViewAll?.offersList?.["page" + page] || [];
        // Shape-only note for the panel when nothing comes back (no values).
        this.lastNote = `added view page${page}: HTTP ${res.status}, ${Array.isArray(list) ? list.length : "?"} items, top-level keys: ${Object.keys(j || {}).slice(0, 12).join(",") || "(none)"}`;
        if (!Array.isArray(list) || !list.length) break;
        let fresh = 0;
        for (const o of list) {
          const id = o?.offerId || o?.id;
          if (!id || out.has(id)) continue;
          fresh++;
          out.set(id, {
            key: id,
            title: o.title || o.name || o.merchantName || id,
            detail: strip(o.shortDescription || o.longDescription || o.description || ""),
            raw: o,
          });
        }
        if (!fresh) break;
        await sleep(400);
      }
      const counts = {};
      for (const o of out.values()) {
        const e = o.raw?.enrollmentDetails || {};
        const k = Object.entries(e).filter(([, v]) => typeof v === "string" && v.length < 30).map(([kk, v]) => kk + "=" + v).join(",") || "(no enrollmentDetails)";
        counts[k] = (counts[k] || 0) + 1;
      }
      log("amex added view: " + out.size + " offers; enrollment status counts:", JSON.stringify(counts));
      return [...out.values()];
    },
    async listOffers(card, statuses) {
      const d = new Date();
      const off = -d.getTimezoneOffset();
      const p2 = (n) => String(Math.abs(n)).padStart(2, "0");
      const userOffset = `${off >= 0 ? "+" : "-"}${p2(Math.floor(Math.abs(off) / 60))}:${p2(Math.abs(off) % 60)}`;
      const res = await fetch("https://functions.americanexpress.com/ReadCardAccountOffersList.v1", {
        method: "POST",
        headers: { accept: "application/json", "ce-source": "WEB", "content-type": "application/json", "one-data-correlation-id": crypto.randomUUID() },
        credentials: "include",
        body: JSON.stringify({
          accountNumberProxy: card.id,
          locale: card.locale || "en-US",
          // No `source` / `typeOf` filter: with them Amex returns only 7 of the ~100 eligible offers.
          status: statuses,
          offerRequestType: "LIST",
          userOffset,
        }),
      });
      if (!res.ok) throw new Error("Amex offers list request failed: " + res.status);
      const j = await res.json();
      return { offers: Array.isArray(j?.offers) ? j.offers : [], count: j?.count };
    },
    // TEMPORARY diagnostic: read-only. Tries request variants and reports shape-only results (counts, key names).
    async probe(card) {
      const hdr = () => ({ accept: "application/json", "ce-source": "WEB", "content-type": "application/json", "one-data-correlation-id": crypto.randomUUID() });
      const base = { accountNumberProxy: card.id, locale: card.locale || "en-US", source: "STANDARD", typeOf: "MERCHANT", status: ["ELIGIBLE"], offerRequestType: "LIST", userOffset: "-06:00" };
      const without = (...ks) => { const b = { ...base }; ks.forEach((k) => delete b[k]); return b; };
      const lens = (o) => { const out = []; const walk = (x, p, d) => { if (!x || typeof x !== "object" || d > 6 || out.length > 12) return; if (Array.isArray(x)) { if (x.length) out.push(`${p}[${x.length}]`); return; } for (const k of Object.keys(x).slice(0, 60)) walk(x[k], p + "." + k, d + 1); }; walk(o, "", 0); return out.join(" ") || "(no lists)"; };
      const tries = [
        ["list ELIGIBLE typeOf=MERCHANT (current)", "ReadCardAccountOffersList.v1", base],
        ["list ELIGIBLE no typeOf", "ReadCardAccountOffersList.v1", without("typeOf")],
        ["list ELIGIBLE no typeOf no source", "ReadCardAccountOffersList.v1", without("typeOf", "source")],
        ["list no status filter", "ReadCardAccountOffersList.v1", without("status")],
        ["list ELIGIBLE typeOf=ALL", "ReadCardAccountOffersList.v1", { ...base, typeOf: "ALL" }],
        ["hub OFFERSHUB_LANDING page1", "ReadOffersHubPresentation.web.v1", { accountNumberProxy: card.id, locale: card.locale || "en-US", offerPage: "page1", requestType: "OFFERSHUB_LANDING" }],
        ["hub OFFERSHUB_LANDING page2", "ReadOffersHubPresentation.web.v1", { accountNumberProxy: card.id, locale: card.locale || "en-US", offerPage: "page2", requestType: "OFFERSHUB_LANDING" }],
        ["hub ALLOFFERS_LANDING page1", "ReadOffersHubPresentation.web.v1", { accountNumberProxy: card.id, locale: card.locale || "en-US", offerPage: "page1", requestType: "ALLOFFERS_LANDING" }],
        ["hub AVAILABLE_LANDING page1", "ReadOffersHubPresentation.web.v1", { accountNumberProxy: card.id, locale: card.locale || "en-US", offerPage: "page1", requestType: "AVAILABLE_LANDING" }],
      ];
      const lines = [];
      for (const [label, fn, body] of tries) {
        try {
          const res = await fetch("https://functions.americanexpress.com/" + fn, { method: "POST", headers: hdr(), credentials: "include", body: JSON.stringify(body) });
          let desc = "";
          if (res.ok) { const j = await res.json(); desc = (j && j.count ? "count=" + JSON.stringify(j.count) + " " : "") + lens(j); }
          lines.push(`${label}: HTTP ${res.status} ${desc}`);
        } catch (e) { lines.push(`${label}: error ${String(e).slice(0, 60)}`); }
        await sleep(300);
      }
      return lines;
    },
    async offers(card, wantAdded = false) {
      if (wantAdded) {
        try {
          const added = await this.addedOffers(card);
          if (added.length) return added;
        } catch (e) {
          log("amex: added view failed, falling back:", String(e));
        }
      } else {
        // Available offers: the account's offer list (works for business accounts), topped up from the hub view.
        const out = new Map();
        try {
          const { offers, count } = await this.listOffers(card, ["ELIGIBLE"]);
          for (const o of offers) {
            if (!o?.id || out.has(o.id) || (o.status && o.status !== "ELIGIBLE")) continue;
            out.set(o.id, { key: o.id, title: o.name || o.id, detail: strip(o.short_description || o.long_description || ""), raw: o });
          }
          log("amex list API: eligible returned " + out.size + ", count says", JSON.stringify(count));
        } catch (e) {
          log("amex list API failed:", String(e));
        }
        try {
          const before = out.size;
          for (const o of await this.hubAvailable(card)) if (!out.has(o.key)) out.set(o.key, o);
          log("amex hub view added " + (out.size - before) + " more");
        } catch (e) {
          log("amex hub view failed:", String(e));
        }
        return [...out.values()];
      }
      return this.hubAvailable(card, wantAdded);
    },
    async hubAvailable(card, wantAdded = false) {
      const out = new Map();
      for (let page = 1; page <= 10; page++) {
        const res = await this.hubCall(card, page, "OFFERSHUB_LANDING");
        if (!res.ok) {
          if (page === 1) throw new Error("Amex offers request failed: " + res.status);
          break;
        }
        const j = await res.json();
        const list = j?.recommendedOffers?.offersList?.["page" + page] || [];
        if (!Array.isArray(list) || !list.length) break;
        let fresh = 0;
        for (const o of list) {
          if (!o?.id || out.has(o.id)) continue;
          fresh++;
          if ((o.enrollmentDetails?.status === "ENROLLED") !== wantAdded) continue;
          out.set(o.id, {
            key: o.id,
            title: o.name || o.merchantName || o.id,
            detail: strip(o.short_description || o.description || o.shortDescription || ""),
            raw: o,
          });
        }
        if (!fresh) break;
        await sleep(400);
      }
      return [...out.values()];
    },
    async add(card, offer) {
      const d = new Date();
      const off = -d.getTimezoneOffset();
      const sign = off >= 0 ? "+" : "-";
      const p2 = (n) => String(Math.abs(n)).padStart(2, "0");
      const userOffset = `${sign}${p2(Math.floor(Math.abs(off) / 60))}:${p2(Math.abs(off) % 60)}`;
      const stamp =
        `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}T` +
        `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}${userOffset}`;
      let res;
      try {
        res = await fetch("https://functions.americanexpress.com/CreateCardAccountOfferEnrollment.v1", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json", "ce-source": "offers.enroll" },
          credentials: "include",
          body: JSON.stringify({
            accountNumberProxy: card.id,
            identifier: offer.key,
            locale: card.locale || "en-US",
            requestDateTimeWithOffset: stamp,
            userOffset,
          }),
        });
      } catch (e) {
        // Amex's 429 carries no CORS headers, so the browser reports it as "Failed to fetch" with no status.
        // Treat a network-level failure as rate limiting and back off for a long while.
        return { ok: false, status: 429, retry: true, retryAfterMs: 60000, note: "rate limited (blocked response)" };
      }
      let j = null;
      try { j = await res.json(); } catch (_) {}
      const enrolled = j && j.isEnrolled && String(j.isEnrolled).toLowerCase() !== "false";
      if (res.status === 200 && enrolled) return { ok: true, status: 200 };
      // Already enrolled on another card counts as done, not a failure.
      if (res.status === 200 && j?.explanationCode === "PZN4107") return { ok: true, status: 200, note: "already on another card" };
      const ra = Number(res.headers.get("retry-after"));
      return {
        ok: false,
        status: res.status,
        retry: res.status === 429,
        retryAfterMs: ra > 0 ? ra * 1000 : 3000,
        note: j?.explanationCode,
      };
    },
  };

  // --------------------------------------------------------------- CHASE
  const chase = {
    name: "Chase",
    delay: [100, 250],
    concurrency: 3,
    eci() {
      const v = cookie("PC_1_0");
      const m = v && v.match(/ECI=([^|]+)/);
      if (!m) throw new Error("Chase customer id not found in cookies. Reload the Chase dashboard and retry.");
      return m[1];
    },
    async cards() {
      const res = await fetch(`${location.origin}/svc/rr/accounts/secure/v1/dashboard/overview/accounts/list`, {
        method: "POST",
        headers: {
          accept: "*/*",
          "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
          "x-jpmc-channel": "id=C30",
          "x-jpmc-client-request-id": "",
          "x-jpmc-csrf-token": "NONE",
        },
        credentials: "include",
        body: "refresh=false",
      });
      if (!res.ok) throw new Error("Chase card list failed: " + res.status);
      const j = await res.json();
      return (j.accounts || [])
        .filter((a) => a.groupType === "CARD" && !a.detail?.closed)
        .map((a) => ({ id: String(a.id), name: a.nickname || a.detail?.cardType || String(a.id) }));
    },
    async offers(card, wantAdded = false) {
      const eci = this.eci();
      const url =
        `${location.origin}/svc/wr/profile/secure/gateway/ccb/marketing/offer-management/digital-customer-targeted-offers/v3/customer-offers` +
        `?offer-count=&offerStatusNameList=NEW,ACTIVATED,SERVED&source-application-system-name=CHASE_WEB` +
        `&source-request-component-name=OFFERS_HUB_CAROUSELS&is-include-summary=true`;
      const res = await fetch(url, {
        headers: {
          accept: "application/json, text/plain, */*",
          "path-params": JSON.stringify({ enterprisePartyIdentifier: eci, primaryDigitalAccountIdentifierList: [Number(card.id)] }),
          "channel-identifier": "C30",
          "channel-type": "WEB",
          "x-jpmc-channel": "id=C30",
          "x-jpmc-client-request-id": crypto.randomUUID(),
          "x-jpmc-csrf-token": "NONE",
        },
        credentials: "include",
        referrerPolicy: "no-referrer",
      });
      if (res.status === 204) return [];
      if (!res.ok) throw new Error("Chase offers request failed: " + res.status);
      const txt = await res.text();
      if (!txt) return [];
      const j = JSON.parse(txt);
      let list = j.customerOffers;
      if (list?.length) {
        const mine = list.find((x) => String(x.digitalAccountIdentifier) === card.id);
        list = mine?.offers || list[0].offers;
      }
      return (list || [])
        .filter((o) => (o.offerStatusName === "ACTIVATED") === wantAdded)
        .map((o) => ({
          key: o.offerIdentifier,
          title: o.merchantDetails?.merchantName || o.MerchantName || o.offerIdentifier,
          detail: strip(o.offerDisplayDetails?.shortPreMessageText || o.offerDisplayDetails?.offerHeaderText || o.ShortPreMessage || ""),
          raw: o,
        }));
    },
    async add(card, offer) {
      const o = offer.raw;
      const q = new URLSearchParams({
        "recommendation-event-type-code": "CLICK",
        "recommendation-identifier": o.recommendationIdentifier,
        "enterprise-party-identifier": this.eci(),
        "source-application-system-name": "CHASE_WEB",
        "source-request-component-name": "OFFERS_HUB_ALL",
        "offer-identifier": o.offerIdentifier,
        "offer-impression-token-identifier": o.offerImpressionTokenIdentifier,
        "request-context": "MERCHANT_OFFERS",
        "offer-session-token-identifier": "",
        "digital-account-identifier": card.id,
      });
      const res = await fetch(
        "https://reco.chase.com/events/recoengine/public/recommendation/ccb/sales-relationship/crm/personalization-recommendation-interactions/v2/customer-interaction?" + q,
        { headers: { accept: "application/json, text/plain, */*" }, credentials: "omit" }
      );
      return { ok: res.ok, status: res.status, retry: res.status === 429 };
    },
  };

  // ---------------------------------------------------------------- CITI
  const citi = {
    name: "Citi",
    delay: [100, 250],
    concurrency: 1,
    useFallback: false,
    headers() {
      return {
        Accept: "application/json",
        "Accept-language": "en_US",
        "Content-Type": "application/json",
        TMXSessionId: cookie("tmx_sessionid"),
        appVersion: cookie("appVersion"),
        businessCode: cookie("businessCode"),
        channelId: cookie("channelId"),
        client_id: cookie("client_id"),
        countryCode: cookie("countryCode"),
        environmentID: "SuperMarioPROD",
      };
    },
    async call(url, method, body) {
      const res = await fetch(url, {
        method,
        headers: this.headers(),
        credentials: "include",
        body: body ? JSON.stringify(body) : undefined,
      });
      let j = null;
      try { j = await res.json(); } catch (_) {}
      return { status: res.status, body: j };
    },
    async cards() {
      const r = await this.call("https://online.citi.com/gcgapi/prod/public/v1/v2/digital/customers/dashboardTiles/accountDetails", "GET");
      if (r.status !== 200) throw new Error("Citi card list failed: " + r.status + ". Open your Citi dashboard first.");
      return (r.body?.creditCardAccount?.accountDetails || [])
        .filter((a) => a.accountStatus === "ACTIVE" && a.personalAccount == 1)
        .map((a) => ({ id: a.accountId, name: a.accountName || a.productName || a.accountId }));
    },
    async offers(card, wantAdded = false) {
      const r = await this.call("https://online.citi.com/gcgapi/prod/public/v1/digital/customers/creditCards/merchantOffers/retrieve", "POST", { accountId: card.id });
      if (r.status !== 200 || !Array.isArray(r.body?.merchantOffers)) throw new Error("Citi offers request failed: " + r.status);
      const seen = new Set();
      const out = [];
      for (const grp of r.body.merchantOffers) {
        for (const o of grp?.offers || []) {
          const key = o.offerId + "|" + (o.offerEndDate || "");
          if (seen.has(key) || (o.offerStatus === "AVAILABLE") === wantAdded) continue;
          seen.add(key);
          out.push({
            key: o.offerId,
            title: o.merchantName || o.offerTitle || o.title || o.offerId,
            detail: strip(o.offerDescription || o.shortDescription || o.description || ""),
            raw: o,
          });
        }
      }
      return out;
    },
    async add(card, offer) {
      const body = { offerId: offer.raw.offerId, accountId: card.id };
      const primary = "https://online.citi.com/gcgapi/prod/public/v1/digital/customers/creditCards/accounts/rewards/specialOffers/enrollMerchantOffer";
      const fallback = "https://online.citi.com/gcgapi/prod/public/v1/digital/customers/creditCards/merchantOffers/enrollment";
      let r = await this.call(this.useFallback ? fallback : primary, "POST", body);
      if (r.status === 404 && !this.useFallback) {
        this.useFallback = true;
        r = await this.call(fallback, "POST", body);
      }
      const done = r.status === 200 && (r.body?.EnrolledOfferInfo?.enrollmentId || r.body?.enrollmentId);
      return { ok: !!done, status: r.status, retry: r.status === 429 };
    },
  };

  if (host === "global.americanexpress.com") adapter = amex;
  else if (host.endsWith(".chase.com")) adapter = chase;
  else if (host === "online.citi.com") adapter = citi;
  if (!adapter) return;

  // ------------------------------------------------------------------ UI
  const hostEl = document.createElement("div");
  hostEl.style.cssText = "position:fixed;inset:auto 16px 16px auto;z-index:2147483647";
  const root = hostEl.attachShadow({ mode: "closed" });
  root.innerHTML = `
    <style>
      *{box-sizing:border-box}
      .fab{font:600 14px system-ui;padding:10px 14px;border:0;border-radius:8px;background:#0b57d0;color:#fff;cursor:pointer;box-shadow:0 2px 8px #0005}
      .panel{display:none;position:fixed;right:16px;bottom:64px;width:min(420px,calc(100vw - 32px));max-height:min(620px,calc(100vh - 96px));
        flex-direction:column;background:#fff;color:#1b1b1f;border-radius:12px;box-shadow:0 8px 32px #0006;font:14px system-ui}
      .panel.open{display:flex}
      header{padding:12px 14px;border-bottom:1px solid #ddd;display:flex;gap:8px;align-items:center}
      header b{flex:1}
      select,button{font:inherit}
      select{max-width:60%;padding:4px}
      .bar{padding:8px 14px;display:flex;gap:10px;align-items:center;border-bottom:1px solid #eee}
      .list{overflow:auto;flex:1;padding:4px 0}
      label.row{display:flex;gap:10px;padding:7px 14px;cursor:pointer;align-items:flex-start}
      label.row:hover{background:#f3f4f8}
      .t{font-weight:600}.d{color:#555;font-size:12px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
      .st{margin-left:auto;font-size:12px;white-space:nowrap}
      .ok{color:#0a7a2f}.bad{color:#b3261e}
      footer{padding:10px 14px;border-top:1px solid #ddd;display:flex;gap:8px;align-items:center}
      footer span{flex:1;font-size:12px;color:#555}
      .go{padding:8px 14px;border:0;border-radius:8px;background:#0b57d0;color:#fff;font-weight:600;cursor:pointer}
      .go:disabled{opacity:.5;cursor:default}
      .copy{padding:8px 10px;border:1px solid #0b57d0;border-radius:8px;background:#fff;color:#0b57d0;font-weight:600;cursor:pointer}
      .copy:disabled{opacity:.5;cursor:default}
      .x{border:0;background:none;font-size:18px;cursor:pointer}
      .out{margin:0 14px 8px;height:140px;font:12px ui-monospace,monospace;resize:vertical}
      .out[hidden]{display:none}
      .msg{padding:16px 14px;color:#555}
    </style>
    <button class="fab">Offers</button>
    <div class="panel" role="dialog" aria-label="Add offers">
      <header><b></b><select aria-label="Card"></select><button class="x" aria-label="Close">×</button></header>
      <div class="bar"><label><input type="checkbox" class="all"> Select all</label><span class="count"></span></div>
      <div class="list"></div>
      <textarea class="out" readonly hidden aria-label="Copied offers"></textarea>
      <footer><span class="status"></span><button class="diag" title="TEMPORARY: show the offers requests Amex's page has made (no personal values)">Diag</button><button class="copy" title="Copy every offer already added to the selected card(s)">Copy added</button><button class="go" disabled>Add selected</button></footer>
    </div>`;
  const $ = (s) => root.querySelector(s);
  const fab = $(".fab"), panel = $(".panel"), sel = $("select"), list = $(".list");
  const all = $(".all"), go = $(".go"), copyBtn = $(".copy"), out = $(".out"), status = $(".status"), count = $(".count");
  $("header b").textContent = adapter.name + " offers";

  let cards = [], offers = [], busy = false, stop = false;

  const setStatus = (t) => (status.textContent = t);
  const checks = () => [...list.querySelectorAll("input[type=checkbox]")];
  const refreshCount = () => {
    const n = checks().filter((c) => c.checked).length;
    count.textContent = offers.length ? `${n} of ${offers.length} selected` : "";
    go.disabled = busy ? false : n === 0;
    all.checked = offers.length > 0 && n === offers.length;
  };

  function renderMsg(text) {
    list.replaceChildren();
    const d = document.createElement("div");
    d.className = "msg";
    d.textContent = text;
    list.appendChild(d);
  }

  function renderOffers() {
    list.replaceChildren();
    if (!offers.length) return renderMsg("No unadded offers for this card.");
    offers.forEach((o, i) => {
      const row = document.createElement("label");
      row.className = "row";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.dataset.i = i;
      cb.addEventListener("change", refreshCount);
      const box = document.createElement("div");
      const t = document.createElement("div"); t.className = "t"; t.textContent = o.title;
      const d = document.createElement("div"); d.className = "d"; d.textContent = o.detail;
      box.append(t, d);
      const st = document.createElement("span"); st.className = "st";
      row.append(cb, box, st);
      o.statusEl = st;
      list.appendChild(row);
    });
    refreshCount();
  }

  // sel option 0 is "All cards" when there is more than one card.
  const hasAll = () => cards.length > 1;
  const selectedCards = () => (hasAll() && sel.selectedIndex === 0 ? cards : [cards[sel.selectedIndex - (hasAll() ? 1 : 0)]]);

  async function loadOffers() {
    const targets = selectedCards().filter(Boolean);
    if (!targets.length) return;
    offers = [];
    renderMsg("Loading offers…");
    refreshCount();
    const errors = [];
    for (const card of targets) {
      try {
        const found = await adapter.offers(card);
        for (const o of found) {
          o.card = card;
          if (targets.length > 1) o.detail = `${card.name}${o.detail ? " · " + o.detail : ""}`;
          offers.push(o);
        }
        log("offers", card.name, found.length);
      } catch (e) {
        console.error("[offer-adder]", card.name, e);
        errors.push(`${card.name}: ${e.message || e}`);
      }
      if (targets.length > 1) await sleep(300);
    }
    renderOffers();
    if (errors.length) setStatus(errors.join(" | "));
  }

  async function loadCards() {
    renderMsg("Loading cards…");
    try {
      cards = await adapter.cards();
      if (!cards.length) return renderMsg("No eligible cards found.");
      const names = cards.map((c) => c.name);
      if (cards.length > 1) names.unshift("All cards");
      sel.replaceChildren(...names.map((n) => Object.assign(document.createElement("option"), { textContent: n })));
      await loadOffers();
    } catch (e) {
      console.error("[offer-adder]", e);
      renderMsg(e.message || String(e));
    }
  }

  async function copyAdded() {
    const targets = selectedCards().filter(Boolean);
    if (!targets.length) return;
    copyBtn.disabled = true;
    setStatus("Collecting added offers…");
    const groups = new Map(), errors = [];
    let total = 0, sampled = false;
    for (const card of targets) {
      try {
        const found = await adapter.offers(card, true);
        total += found.length;
        for (const o of found) {
          const r = o.raw || {};
          let offer = findText(r, /reward.?desc/i) || o.detail || "n/a";
          let terms = findText(r, /terms|legal|disclaimer|fine.?print/i);
          // Some offers have no separate terms field: description, blurb and terms are one blob.
          const cut = offer.search(/Offer expires/i);
          if (cut >= 0 && (!terms || terms.length < 60)) {
            terms = offer.slice(cut);
            const head = offer.slice(0, cut).trim();
            const sents = head.split(/(?<=[a-z)])\.\s+(?=[A-Z])/);
            let first = sents[0];
            if (sents[1] && /^(Limit of|Please note)/.test(sents[1])) first += ". " + sents[1];
            offer = first.replace(/\.?$/, ".");
          }
          if (!terms) terms = o.detail || "none listed";
          const expires =
            fmtDate(findText(r, /expir|end.?(date|dt|time)|valid.?(to|thru|through|until)/i)) ||
            (terms.match(/expires?(?: on)?\s+(\d{1,2}\/\d{1,2}\/\d{2,4})/i) || [])[1] ||
            "unknown";
          if (!sampled) { sampled = true; console.log("[offer-adder] sample raw offer:", JSON.stringify(r)); }
          const k = [o.title, offer, expires].join("|");
          const g = groups.get(k) || { vendor: o.title, offer, expires, terms, cards: [] };
          if (!g.cards.includes(card.name)) g.cards.push(card.name);
          groups.set(k, g);
        }
      } catch (e) {
        errors.push(`${card.name}: ${e.message || e}`);
      }
      if (targets.length > 1) await sleep(300);
    }
    const blocks = [...groups.values()].map(
      (g) => `Cards: ${g.cards.join(", ")}\nVendor: ${g.vendor}\nOffer: ${g.offer}\nExpires: ${g.expires}\nTerms: ${g.terms}`
    );
    const text = `${adapter.name} offers already added (${blocks.length} unique, ${total} across cards):\n\n` + blocks.join("\n\n");
    let copied = false;
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch (_) {
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        root.appendChild(ta);
        ta.select();
        copied = document.execCommand("copy");
        ta.remove();
      } catch (_) {}
    }
    copyBtn.disabled = false;
    if (!total && adapter.lastNote) errors.push(adapter.lastNote + ` | cards in dropdown: ${cards.length}`);
    if (copied) {
      out.hidden = true;
      setStatus(errors.length ? errors.join(" | ") : `Copied ${total} added offers to clipboard.`);
    } else {
      // Browser blocked the write (page not focused, e.g. DevTools has focus). Let the user copy by hand.
      out.hidden = false;
      out.value = text;
      out.focus();
      out.select();
      setStatus("Auto-copy blocked. Text is selected below: press Cmd/Ctrl+C." + (errors.length ? " " + errors.join(" | ") : ""));
    }
  }

  async function addSelected() {
    const picks = checks().filter((c) => c.checked).map((c) => offers[Number(c.dataset.i)]);
    busy = true; stop = false;
    go.textContent = "Stop";
    go.disabled = false;
    all.disabled = sel.disabled = true;
    let done = 0, failed = 0, streak = 0, next = 0, sent = 0, pauseUntil = 0, tripped = false;
    let lastFail = "";

    const worker = async () => {
      while (!stop && !tripped) {
        const o = picks[next++];
        if (!o) return;
        const wait = pauseUntil - Date.now();
        if (wait > 0) await sleep(wait);
        let r;
        try { r = await adapter.add(o.card, o); } catch (e) { r = { ok: false, status: 0, note: String(e) }; }
        if (!r.ok && r.retry && !stop) {
          // Rate limited: pause every worker, then retry this offer once.
          const backoff = (r.retryAfterMs || 5000) + jitter(50, 150);
          pauseUntil = Date.now() + backoff;
          o.statusEl.textContent = "rate limited, waiting…";
          await sleep(backoff);
          try { r = await adapter.add(o.card, o); } catch (e) { r = { ok: false, status: 0 }; }
        }
        o.statusEl.className = "st " + (r.ok ? "ok" : "bad");
        o.statusEl.textContent = r.ok ? "added" : "failed " + (r.status || "") + (r.note ? " " + r.note : "");
        if (!r.ok) lastFail = `HTTP ${r.status || "?"}${r.note ? " " + r.note : ""}`;
        log("add", o.card.name, o.title, r);
        if (r.ok) { done++; streak = 0; } else { failed++; streak++; }
        setStatus(`${done} added, ${failed} failed of ${picks.length}`);
        if (streak >= 3) { tripped = true; setStatus(`Stopped after 3 failures in a row (last: ${lastFail}). ${done} added.`); return; }
        sent++;
        if (adapter.pauseEvery && sent % adapter.pauseEvery === 0) await sleep(adapter.pauseMs + jitter(50, 150));
        await sleep(jitter(...adapter.delay));
      }
    };
    await Promise.all(Array.from({ length: adapter.concurrency || 1 }, worker));

    busy = false;
    go.textContent = "Add selected";
    all.disabled = sel.disabled = false;
    if (!tripped) setStatus(`${stop ? "Stopped" : "Done"}: ${done} added, ${failed} failed.`);
    refreshCount();
  }

  fab.addEventListener("click", () => {
    panel.classList.toggle("open");
    if (panel.classList.contains("open") && !cards.length) loadCards();
  });
  $(".x").addEventListener("click", () => panel.classList.remove("open"));
  sel.addEventListener("change", loadOffers);
  copyBtn.addEventListener("click", copyAdded);
  // TEMPORARY diagnostic: show request shapes recorded by id-sniffer.js (settings words + list sizes only).
  const diagBtn = $(".diag");
  let diagReady = false;
  diagBtn.addEventListener("click", async () => {
    if (diagReady) {
      // Fresh click = fresh permission to write the clipboard.
      let ok = false;
      try { await navigator.clipboard.writeText(out.value); ok = true; } catch (_) {}
      if (!ok) { try { out.focus(); out.select(); ok = document.execCommand("copy"); } catch (_) {} }
      setStatus(ok ? "Copied. Paste it into the chat with Cmd+V." : "Copy blocked: click in the box, press Cmd+A then Cmd+C.");
      return;
    }
    diagBtn.disabled = true;
    let probeLines = [];
    if (adapter.probe) {
      setStatus("Probing Amex request variants (about 10 seconds)…");
      try { probeLines = await adapter.probe(selectedCards().filter(Boolean)[0]); } catch (e) { probeLines = ["probe failed: " + String(e).slice(0, 80)]; }
    }
    let lines = [];
    try { lines = JSON.parse(document.documentElement.getAttribute("data-offer-adder-watch") || "[]"); } catch (_) {}
    lines = lines.filter((l) => !/qualtrics|ReadScriptRegistry|\/chats\/|aexp-static|prodregistry|adtrafficquality|one-nav|ReadUserSession|\.css|\.js\b|\.json/.test(l));
    lines = ["=== DIAG v4 " + new Date().toISOString().slice(11, 19) + " ===", ...probeLines, "---- page requests ----", ...lines];
    out.style.height = "260px";
    out.hidden = false;
    out.value = lines.join("\n");
    diagBtn.disabled = false;
    diagBtn.textContent = "Copy results";
    diagReady = true;
    setStatus("Done. Click Copy results, then paste into the chat.");
  });
  all.addEventListener("change", () => {
    checks().forEach((c) => (c.checked = all.checked));
    refreshCount();
  });
  go.addEventListener("click", () => (busy ? ((stop = true), setStatus("Stopping…")) : addSelected()));

  document.documentElement.appendChild(hostEl);
})();
