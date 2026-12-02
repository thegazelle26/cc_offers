// Runs in the page's own JS world at document_start on the Amex site. It only notes the card id
// (accountNumberProxy / opaqueAccountId) that Amex's own pages send in their own API requests,
// and leaves it in a DOM attribute for content.js to read. Nothing is stored or sent anywhere.
(() => {
  const ids = new Set();
  const publish = () => {
    try { document.documentElement.setAttribute("data-offer-adder-ids", JSON.stringify([...ids])); } catch (_) {}
  };
  const note = (body) => {
    try {
      if (typeof body !== "string" || body.length > 200000) return;
      const j = JSON.parse(body);
      for (const o of Array.isArray(j) ? j : [j]) {
        const v = o && (o.accountNumberProxy || o.opaqueAccountId);
        if (typeof v === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(v)) ids.add(v);
      }
      publish();
    } catch (_) {}
  };

  // TEMPORARY diagnostic: shape-only record of the page's requests (method + path, setting words, list sizes).
  // No query strings, no ids, no offer text. Read by the panel's Diag button.
  const rec = (line) => {
    try {
      if (/treatments\/events|\/beacon|dynatrace\.com|\/b\/ss\/|doubleclick|googlesyndication|observability/.test(line)) return;
      const el = document.documentElement;
      let arr = [];
      try { arr = JSON.parse(el.getAttribute("data-offer-adder-watch") || "[]"); } catch (_) {}
      if (arr[arr.length - 1] === line) return;
      arr.push(line);
      el.setAttribute("data-offer-adder-watch", JSON.stringify(arr.slice(-150)));
    } catch (_) {}
  };
  const shape = (m, u) => {
    try {
      const x = new URL(String(u), location.href);
      const path = x.pathname.split("/").map((seg) => (/^[A-Z][A-Za-z]+(\.[a-z0-9]+)*$/.test(seg) ? seg : /[A-Za-z0-9_-]{16,}/.test(seg) || /\d{5,}/.test(seg) ? "<id>" : seg)).join("/");
      return `${m || "GET"} ${x.hostname.replace(/^.*?([^.]+\.[^.]+)$/, "$1")}${path}`;
    } catch (_) { return `${m || "GET"} (unparsable url)`; }
  };
  rec(`sniffer v3 started top=${window === window.top} page=${location.pathname.split("/").slice(0, 3).join("/")}`);

  const SAFE = (v) => typeof v === "string" && v.length <= 40 && !/[A-Za-z0-9]{10,}/.test(v) && !/\d{4,}/.test(v);
  const watchName = (u) => (String(u).match(/(ReadOffersHubPresentation|ReadCardAccountOffersList|CreateCardAccountOfferEnrollment)/) || [])[1];
  const lists = (o) => {
    const out = []; const seen = new WeakSet();
    const walk = (x, p, d) => {
      if (!x || typeof x !== "object" || seen.has(x) || d > 6 || out.length > 25) return;
      seen.add(x);
      if (Array.isArray(x)) {
        const f = x[0];
        if (x.length && f && typeof f === "object" && ("offerId" in f || "id" in f) && ("title" in f || "name" in f)) out.push(`${p}:array[${x.length}]`);
        return;
      }
      for (const k of Object.keys(x).slice(0, 80)) walk(x[k], p + "." + k, d + 1);
    };
    walk(o, "", 0);
    return out.join(" ") || "(no offer lists)";
  };
  const watch = (url, body, text) => {
    const n = watchName(url);
    if (!n) return;
    try {
      let b = null; try { b = JSON.parse(body); } catch (_) {}
      const keep = ["requestType", "offerPage", "typeOf", "status", "source", "offerRequestType", "identifierType"];
      const settings = b ? keep.filter((k) => k in b).map((k) => k + "=" + (Array.isArray(b[k]) ? "[" + b[k].filter(SAFE).join(",") + "]" : SAFE(b[k]) ? b[k] : "<x>")).join(" ") : "";
      let resp = "";
      if (text) { try { const j = JSON.parse(text); resp = (j.count ? "count=" + JSON.stringify(j.count) + " " : "") + "lists: " + lists(j); } catch (_) {} }
      rec(["  ->", n, settings, resp].join(" ").trim());
    } catch (_) {}
  };
  const isAmex = (u) => /americanexpress\.com/i.test(u) || String(u).startsWith("/");

  const of = window.fetch;
  window.fetch = function (input, init) {
    try {
      const url = typeof input === "string" ? input : input && input.url;
      rec(shape((init && init.method) || (input && input.method), url));
      if (isAmex(url || "") && init) note(init.body);
      if (watchName(url)) {
        const body = init && init.body;
        const p = of.apply(this, arguments);
        p.then((r) => r.clone().text().then((t) => watch(url, body, t)).catch(() => watch(url, body, ""))).catch(() => {});
        return p;
      }
    } catch (_) {}
    return of.apply(this, arguments);
  };
  const xo = XMLHttpRequest.prototype.open, xs = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (m, u) { this.__oaUrl = u; rec("xhr " + shape(m, u)); return xo.apply(this, arguments); };
  XMLHttpRequest.prototype.send = function (body) {
    try {
      if (isAmex(this.__oaUrl || "")) note(body);
      if (watchName(this.__oaUrl)) this.addEventListener("load", () => watch(this.__oaUrl, body, this.responseText));
    } catch (_) {}
    return xs.apply(this, arguments);
  };
})();
