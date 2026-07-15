"use strict";

/*
 * Ценник — фоновый скрипт.
 * Периодически проверяет цены через API Wildberries и Ozon,
 * а для остальных магазинов — через разметку schema.org (JSON-LD),
 * ведёт локальную историю и шлёт уведомления (браузер + Telegram).
 */

const DEFAULTS = {
  intervalMin: 180,
  browserNotif: true,
  notifyOnDrop: true,
  notifyPctDrop: 0,
  tgToken: "",
  tgChatId: "",
  tgName: ""
};

const ALARM = "cennik-check";
const CHECK_TIMEOUT_MS = 20000;
let checkPromise = null;
const notifUrls = new Map();

// ---------- storage ----------

async function getAll() {
  const raw = await browser.storage.local.get({ items: [], settings: {} });
  return {
    items: raw.items,
    settings: Object.assign({}, DEFAULTS, raw.settings)
  };
}

function saveItems(items) {
  return browser.storage.local.set({ items });
}

function fmt(p, cur) {
  const c = cur || "RUB";
  try {
    return new Intl.NumberFormat("ru-RU", {
      style: "currency",
      currency: c,
      minimumFractionDigits: 0,
      maximumFractionDigits: 2
    }).format(p);
  } catch (e) {
    return new Intl.NumberFormat("ru-RU").format(p) + " " + c;
  }
}

// ---------- Wildberries ----------

function wbCardUrl(nmId) {
  return (
    "https://card.wb.ru/cards/v4/detail?appType=1&curr=rub&dest=-1257786&spp=30&nm=" +
    encodeURIComponent(nmId)
  );
}

async function fetchWb(nmId) {
  const res = await fetch(wbCardUrl(nmId));
  if (!res.ok) throw new Error("WB API HTTP " + res.status);
  const data = await res.json();
  const products =
    (data && data.products) || (data && data.data && data.data.products) || [];
  const p = products[0];
  if (!p) return null;
  let kop = null;
  if (Array.isArray(p.sizes)) {
    for (const s of p.sizes) {
      if (s && s.price && s.price.product) {
        kop = s.price.product;
        break;
      }
    }
  }
  if (kop == null && p.salePriceU) kop = p.salePriceU;
  if (kop == null && p.priceU) kop = p.priceU;
  return {
    price: kop != null ? Math.round(kop / 100) : null,
    title: [p.brand, p.name].filter(Boolean).join(" · ")
  };
}

// ---------- Ozon ----------

function ozonApiUrl(pid) {
  return (
    "https://www.ozon.ru/api/composer-api.bx/page/json/v2?url=" +
    encodeURIComponent("/product/" + pid + "/")
  );
}

function parseRubles(v) {
  if (v == null) return null;
  const digits = String(v).replace(/[^\d]/g, "");
  return digits ? parseInt(digits, 10) : null;
}

// Запрос идёт из браузера с куками пользователя (credentials: include),
// поэтому антибот Ozon обычно не мешает.
async function fetchOzon(pid) {
  const res = await fetch(ozonApiUrl(pid), {
    credentials: "include",
    headers: { Accept: "application/json" }
  });
  if (!res.ok) throw new Error("Ozon API HTTP " + res.status);
  const data = await res.json();
  const widgets = (data && data.widgetStates) || {};
  let price = null;
  let title = null;
  for (const key of Object.keys(widgets)) {
    let w;
    try {
      w = JSON.parse(widgets[key]);
    } catch (e) {
      continue;
    }
    if (!w) continue;
    if (price == null && key.indexOf("webPrice") === 0) {
      price = parseRubles(w.price) || parseRubles(w.cardPrice);
    }
    if (w.cellTrackingInfo && w.cellTrackingInfo.product) {
      const p = w.cellTrackingInfo.product;
      if (price == null && p.finalPrice != null) price = parseRubles(p.finalPrice);
      if (!title && p.title) title = String(p.title);
    }
    if (!title && key.indexOf("webStickyProducts") === 0 && w.name) {
      title = String(w.name);
    }
  }
  if (!title && data && data.seo && data.seo.title) {
    title = String(data.seo.title).split(" купить ")[0];
  }
  return { price: price, title: title };
}

// ---------- любой магазин: schema.org / JSON-LD ----------

function parseNum(v) {
  if (v == null) return null;
  const n = parseFloat(String(v).replace(/[\s ]/g, "").replace(",", "."));
  return isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null;
}

function offerInfo(offers) {
  const list = Array.isArray(offers) ? offers : [offers];
  for (const o of list) {
    if (!o || typeof o !== "object") continue;
    const ps = Array.isArray(o.priceSpecification) ? o.priceSpecification[0] : o.priceSpecification;
    let p = parseNum(o.price);
    if (p == null) p = parseNum(o.lowPrice);
    if (p == null && ps) p = parseNum(ps.price);
    if (p != null) {
      let cur = o.priceCurrency || (ps && ps.priceCurrency) || null;
      if (cur) cur = String(cur).toUpperCase();
      if (cur === "RUR") cur = "RUB";
      return { price: p, currency: cur };
    }
  }
  return null;
}

function isProductNode(d) {
  const t = d && d["@type"];
  return t === "Product" || (Array.isArray(t) && t.indexOf("Product") !== -1);
}

function normTitle(s) {
  return String(s || "").toLowerCase().replace(/\s+/g, " ").trim();
}

function cleanPath(p) {
  return p !== "/" ? p.replace(/\/+$/, "") : p;
}

function productUrls(d) {
  const out = [];
  const push = function (u) {
    if (typeof u === "string" && u) out.push(u);
  };
  push(d.url);
  push(d["@id"]);
  const offers = Array.isArray(d.offers) ? d.offers : [d.offers];
  for (const o of offers) {
    if (o && typeof o === "object") push(o.url);
  }
  return out;
}

function pageProductId(baseUrl) {
  try {
    const m = cleanPath(new URL(baseUrl).pathname).match(/\/products?\/(\d+)/i);
    return m ? m[1] : null;
  } catch (e) {
    return null;
  }
}

function productIdFromNode(d) {
  const ids = [];
  if (d.sku != null) ids.push(String(d.sku));
  if (d.productID != null) ids.push(String(d.productID));
  for (const u of productUrls(d)) {
    const m = String(u).match(/\/products?\/(\d+)/i);
    if (m) ids.push(m[1]);
  }
  return ids;
}

// Выбирает ноду, относящуюся именно к этой странице: SPA-магазины часто
// кладут в серверный HTML разметку чужого товара («товар дня» и т.п.).
function pickProduct(candidates, baseUrl, pagePaths, titleHint) {
  const prods = [];
  for (const d of candidates) {
    if (!isProductNode(d) || d.offers == null) continue;
    const offer = offerInfo(d.offers);
    if (!offer) continue;
    prods.push({ d: d, offer: offer });
  }
  if (!prods.length) return null;
  const matchesPage = function (u) {
    try {
      return pagePaths.indexOf(cleanPath(new URL(u, baseUrl).pathname)) !== -1;
    } catch (e) {
      return false;
    }
  };
  const pid = pageProductId(baseUrl);
  if (pid) {
    for (const p of prods) {
      if (productIdFromNode(p.d).indexOf(pid) !== -1) return p;
    }
  }
  // 1) у ноды указан url именно этой страницы
  for (const p of prods) {
    if (productUrls(p.d).some(matchesPage)) return p;
  }
  // 2) имя ноды совпадает с заголовком страницы
  const hint = normTitle(titleHint);
  if (hint) {
    for (const p of prods) {
      const name = normTitle(p.d.name);
      if (name && (hint.indexOf(name) !== -1 || name.indexOf(hint) !== -1)) return p;
    }
  }
  // 3) без url — только если такая нода одна
  const noUrl = prods.filter(function (p) {
    return productUrls(p.d).length === 0;
  });
  if (noUrl.length === 1) return noUrl[0];
  return null;
}

// ---------- запасные слои: микроразметка, мета-теги, JSON-состояние ----------

function normCur(cur) {
  if (!cur) return null;
  let c = String(cur).trim().toUpperCase();
  if (c === "RUR") c = "RUB";
  return /^[A-Z]{3}$/.test(c) ? c : null;
}

// Берём не первый попавшийся Product, а тот, чьё имя совпадает с
// заголовком страницы: в блоках «другие товары» разметка тоже бывает.
function microdataProduct(doc, titleHint) {
  const scopes = doc.querySelectorAll('[itemtype*="schema.org/Product"]');
  const hint = normTitle(titleHint);
  let fallback = null;
  let withPrice = 0;
  for (const scope of scopes) {
    const priceEl = scope.querySelector('[itemprop="price"]');
    if (!priceEl) continue;
    const found = priceFromElement(priceEl);
    if (!found || found.price == null) continue;
    withPrice++;
    const curEl = scope.querySelector('[itemprop="priceCurrency"]');
    const nameEl = scope.querySelector('[itemprop="name"]');
    const cand = {
      price: found.price,
      currency: found.currency || normCur(curEl && (curEl.getAttribute("content") || curEl.textContent)),
      title: nameEl ? nameEl.textContent.trim() : null
    };
    const name = normTitle(nameEl && nameEl.textContent);
    if (name && hint && (hint.indexOf(name) !== -1 || name.indexOf(hint) !== -1)) return cand;
    if (!fallback) fallback = cand;
  }
  // ни одно имя не совпало — доверяем, только если Product с ценой один
  return withPrice === 1 ? fallback : null;
}

function metaContent(doc, names) {
  for (const n of names) {
    const el = doc.querySelector('meta[property="' + n + '"], meta[name="' + n + '"], meta[itemprop="' + n + '"]');
    if (el && el.getAttribute("content")) return el.getAttribute("content");
  }
  return null;
}

function metaProduct(doc, titleHint) {
  const price = parseNum(metaContent(doc, ["product:price:amount", "og:price:amount", "price"]));
  if (price == null) return null;
  return {
    price: price,
    currency: normCur(metaContent(doc, ["product:price:currency", "og:price:currency", "priceCurrency"])),
    title: titleHint || null
  };
}

// Ищет цену в больших JSON-состояниях SPA-магазинов (__NEXT_DATA__ и т.п.).
function scanState(rootObj, fallbackTitle) {
  let best = null;
  let title = null;
  const consider = function (path, value, currency) {
    let score = 0;
    if (/sale|activity|discount|actual|final|current/.test(path)) score += 2;
    if (/min/.test(path)) score += 1;
    if (/old|origin|market|list|cross|max|full/.test(path)) score -= 2;
    if (/week|catalog|carousel|listing|block|related|similar|recommend|upsell|hover|grid/.test(path)) score -= 6;
    if (!best || score > best.score || (score === best.score && value < best.value)) {
      best = { score: score, value: value, currency: currency };
    }
  };
  const seen = new Set();
  const stack = [{ v: rootObj, path: "", d: 0 }];
  let n = 0;
  while (stack.length && n < 30000) {
    const cur = stack.pop();
    const v = cur.v;
    n++;
    if (!v || typeof v !== "object" || cur.d > 14 || seen.has(v)) continue;
    seen.add(v);
    for (const k of Object.keys(v)) {
      const val = v[k];
      const path = cur.path + "." + k.toLowerCase();
      if (val && typeof val === "object") {
        if (/price|amount/i.test(k)) {
          const num = parseNum(val.value != null ? val.value : val.amount);
          if (num != null) {
            consider(path, num, normCur(val.currency));
            continue;
          }
        }
        stack.push({ v: val, path: path, d: cur.d + 1 });
      } else {
        if (!title && typeof val === "string" && val.trim().length > 8 && /^(subject|productTitle|itemTitle|goodsName|goods_name)$/i.test(k)) {
          title = val.trim();
        }
        if (/price/i.test(k) && !/id|text|str|unit|per|old|origin|max|full/i.test(k)) {
          const num = parseNum(val);
          if (num != null && num < 100000000) consider(path, num, null);
        }
      }
    }
  }
  if (!best) return null;
  return { price: best.value, currency: best.currency, title: title || fallbackTitle || null };
}

function nextDataProduct(doc, titleHint) {
  const el = doc.getElementById("__NEXT_DATA__");
  if (!el) return null;
  try {
    return scanState(JSON.parse(el.textContent), titleHint);
  } catch (e) {
    return null;
  }
}

function fallbackFromDoc(doc, titleHint) {
  const found = microdataProduct(doc, titleHint) || metaProduct(doc, titleHint) || nextDataProduct(doc, titleHint);
  if (!found) return null;
  if (!found.title) found.title = titleHint || (doc.title || "").trim() || null;
  return found;
}

function productFromDoc(doc, pageUrl) {
  const candidates = [];
  const collect = function (x) {
    if (Array.isArray(x)) x.forEach(collect);
    else if (x && typeof x === "object") {
      candidates.push(x);
      if (x["@graph"]) collect(x["@graph"]);
    }
  };
  const nodes = doc.querySelectorAll('script[type="application/ld+json"]');
  for (const node of nodes) {
    try {
      collect(JSON.parse(node.textContent));
    } catch (e) {
      /* битый JSON — пропускаем */
    }
  }
  const pagePaths = [];
  try {
    pagePaths.push(cleanPath(new URL(pageUrl).pathname));
  } catch (e) {
    /* некорректный url — сверяем только canonical */
  }
  const canonical = doc.querySelector('link[rel="canonical"]');
  if (canonical) {
    const href = canonical.getAttribute("href");
    if (href) {
      try {
        pagePaths.push(cleanPath(new URL(href, pageUrl).pathname));
      } catch (e) {
        /* кривой canonical — игнорируем */
      }
    }
  }
  const og = doc.querySelector('meta[property="og:title"]');
  const h1 = doc.querySelector("h1");
  const titleHint = (og && og.getAttribute("content")) || (h1 && h1.textContent) || "";
  const picked = pickProduct(candidates, pageUrl, pagePaths, titleHint);
  if (!picked) return fallbackFromDoc(doc, titleHint);
  let title = picked.d.name ? String(picked.d.name) : null;
  if (!title) {
    title = (og && og.getAttribute("content")) || (doc.title || "").trim() || null;
  }
  return { price: picked.offer.price, currency: picked.offer.currency, title: title };
}

function normalizeWebUrl(raw) {
  const u = new URL(raw);
  let out = u.origin + u.pathname;
  if (u.pathname !== "/") out = out.replace(/\/+$/, "");
  const params = new URLSearchParams(u.search);
  const drop = [];
  params.forEach(function (v, k) {
    if (/^(utm_|aff_)/i.test(k) || /^(fbclid|gclid|yclid|ysclid|_openstat|spm|scm|pdp_npi|algo_pvid|algo_exp_id|gatewayAdapt|srcSns|terminal_id)$/i.test(k)) drop.push(k);
  });
  for (const k of drop) params.delete(k);
  const q = params.toString();
  return q ? out + "?" + q : out;
}

// Скачиваем HTML страницы товара с куками пользователя
// и достаём цену из JSON-LD — работает для большинства магазинов.
async function fetchGeneric(url, pickSel) {
  const res = await fetch(url, {
    credentials: "include",
    headers: { Accept: "text/html" }
  });
  if (!res.ok) throw new Error("HTTP " + res.status);
  const html = await res.text();
  const doc = new DOMParser().parseFromString(html, "text/html");
  // приоритет — элемент, выбранный пипеткой
  if (pickSel) {
    const found = pickedFromDoc(doc, pickSel);
    if (found) return found;
  }
  return productFromDoc(doc, url);
}

// ---------- фоновая вкладка для SPA-магазинов ----------
// Если серверный HTML — пустой каркас (Kaufland и т.п.), открываем товар
// в фоновой вкладке без фокуса, даём JS отрисовать страницу,
// читаем цену через контент-скрипт и закрываем вкладку.
// Вкладки открываются строго по одной (очередь).

const TAB_FETCH_MS = 25000;
let tabQueue = Promise.resolve();

function sleep(ms) {
  return new Promise(function (r) { setTimeout(r, ms); });
}

function fetchViaTab(url, pickSel) {
  const run = tabQueue.then(function () {
    return tabFetchNow(url, pickSel);
  });
  tabQueue = run.catch(function () {});
  return run;
}

async function tabFetchNow(url, pickSel) {
  if (navigator.onLine === false) throw new Error("Нет сети");
  const tab = await browser.tabs.create({ url: url, active: false });
  const started = Date.now();
  try {
    while (Date.now() - started < TAB_FETCH_MS) {
      await sleep(2000);
      let found = null;
      try {
        found = await browser.tabs.sendMessage(tab.id, { type: "readPrice", pickSel: pickSel || null });
      } catch (e) {
        found = null; // контент-скрипт ещё не загрузился
      }
      if (found && found.price != null) {
        return { price: found.price, currency: found.currency || null, title: null };
      }
    }
    throw new Error("Страница не отдала цену");
  } finally {
    browser.tabs.remove(tab.id).catch(function () {});
  }
}

// Сначала лёгкий запрос HTML, при неудаче — фоновая вкладка.
async function fetchWeb(url, pickSel) {
  try {
    return await withTimeout(fetchGeneric(url, pickSel), CHECK_TIMEOUT_MS);
  } catch (e) {
    return fetchViaTab(url, pickSel);
  }
}

function symToCur(sym) {
  if (!sym) return null;
  if (sym === "₽" || sym.indexOf("руб") === 0) return "RUB";
  if (sym.indexOf("$") !== -1) return "USD";
  if (sym === "€") return "EUR";
  if (sym === "₸" || /^тг/i.test(sym) || /^tenge/i.test(sym)) return "KZT";
  if (sym === "₴") return "UAH";
  if (sym === "¥") return "CNY";
  if (sym === "Kč") return "CZK";
  if (sym === "zł") return "PLN";
  return null;
}

function normalizePriceText(txt) {
  return String(txt || "")
    .replace(/\u00a0/g, " ")
    .replace(/,-/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function rawToPrice(raw) {
  let r = raw.replace(/ /g, "");
  const lastDot = r.lastIndexOf(".");
  const lastCom = r.lastIndexOf(",");
  if (lastDot !== -1 && lastCom !== -1) {
    r = lastCom > lastDot ? r.replace(/\./g, "") : r.replace(/,/g, "");
  } else if (/^\d{1,3}([.,]\d{3})+$/.test(r)) {
    r = r.replace(/[.,]/g, "");
  }
  return parseNum(r);
}

function currencyNear(el) {
  const scope = el.closest && el.closest('[itemtype*="schema.org/Product"], [itemtype*="Product"]');
  if (!scope) return null;
  const c = scope.querySelector('[itemprop="priceCurrency"]');
  return normCur(c && (c.getAttribute("content") || c.textContent));
}

// Число и валюта из текста вида «1 234,56 ₽» / «US $12.30» / «2, 19 €» / «2 299,- Kč».
function priceFromText(txt) {
  const s = normalizePriceText(txt);
  if (!s) return null;
  const symRe = "(?:₽|руб\\.?|US ?\\$|\\$|€|₸|тг\\.?|tenge|₴|¥|Kč|zł)";
  const best = { score: -999, price: null, currency: null };
  const curInText = (function () {
    const cm = s.match(new RegExp(symRe));
    return cm ? symToCur(cm[0]) : null;
  })();

  function consider(price, currency, score, index) {
    if (price == null || price <= 0) return;
    const before = s.slice(Math.max(0, index - 10), index).toLowerCase();
    if (/old|was|strike|del|cross|origin|prev/.test(before)) score -= 15;
    const total = score + index / 25 - index / 400;
    if (total > best.score) {
      best.score = total;
      best.price = price;
      best.currency = currency;
    }
  }

  const splitEu = new RegExp("(\\d+)\\s*[,\\.]\\s*(\\d{2})\\s*(" + symRe + ")", "gi");
  let sm;
  while ((sm = splitEu.exec(s)) !== null) {
    const before = s.slice(Math.max(0, sm.index - 14), sm.index).toLowerCase();
    let score = 10;
    if (/\b(1\s*kg|kg|100\s*g|pro)\s*$/.test(before)) score -= 20;
    consider(parseNum(sm[1] + "." + sm[2]), symToCur(sm[3]), score, sm.index);
  }

  const spaced = /(\d{1,3}(?:\s\d{3})+(?:[.,]\d{1,2})?)/g;
  let sp;
  while ((sp = spaced.exec(s)) !== null) {
    const after = s.slice(sp.index + sp[0].length, sp.index + sp[0].length + 12);
    const cur =
      curInText ||
      (after.match(new RegExp(symRe)) ? symToCur(after.match(new RegExp(symRe))[0]) : null);
    if (!cur) continue;
    let score = 12;
    const before = s.slice(Math.max(0, sp.index - 14), sp.index).toLowerCase();
    if (/\b(1\s*kg|kg|100\s*g|pro)\s*$/.test(before)) score -= 20;
    consider(rawToPrice(sp[1]), cur, score, sp.index);
  }

  const re = new RegExp(
    "(" + symRe + ")?\\s?(\\d{1,3}(?:[ .]\\d{3})+(?:[.,]\\d{1,2})?|\\d+(?:[.,]\\d{1,2})?)\\s?(" + symRe + ")?",
    "gi"
  );
  let m;
  while ((m = re.exec(s)) !== null) {
    const cur = symToCur(m[1] || m[3]) || curInText;
    if (!m[1] && !m[3] && !curInText) continue;
    const raw = m[2].replace(/ /g, "");
    const price = rawToPrice(m[2]);
    let score = 0;
    if (cur) score += 3;
    if (/[.,]\d{2}$/.test(raw)) score += 6;
    if (/\s\d{3}/.test(m[2])) score += 8;
    const before = s.slice(Math.max(0, m.index - 14), m.index).toLowerCase();
    if (/\b(1\s*kg|kg|100\s*g|pro)\s*$/.test(before)) score -= 20;
    if (cur && price < 100 && !/[.,]\d{2}$/.test(raw) && !/\s\d{3}/.test(m[2])) score -= 8;
    consider(price, cur, score, m.index);
  }

  return best.price != null ? { price: best.price, currency: best.currency } : null;
}

function textWithSiblings(el) {
  let txt = normalizePriceText(el.textContent);
  let prev = el.previousElementSibling;
  for (let i = 0; i < 4 && prev; i++) {
    const pt = normalizePriceText(prev.textContent);
    if (!pt) {
      prev = prev.previousElementSibling;
      continue;
    }
    if (/^\d{1,3}$/.test(pt) || (/^[\d\s,.-]+$/.test(pt) && pt.length <= 10 && !/(?:Kč|€|₽|руб|\$|тг|₸)/i.test(pt))) {
      txt = pt + " " + txt;
      prev = prev.previousElementSibling;
    } else {
      break;
    }
  }
  return txt;
}

function priceFromElement(el) {
  if (!el) return null;
  let node = el;
  let fallback = null;
  for (let i = 0; node && node.nodeType === 1 && i < 6; i++) {
    const attr = node.getAttribute && node.getAttribute("content");
    if (attr != null && String(attr).trim() !== "") {
      const p = parseNum(attr);
      if (p != null) return { price: p, currency: currencyNear(node) };
    }
    const txt = textWithSiblings(node);
    if (txt.length > 0 && txt.length <= 120) {
      const found = priceFromText(txt);
      if (found) {
        if (found.currency) return found;
        const cur = currencyNear(node);
        if (cur) return { price: found.price, currency: cur };
        if (!fallback) fallback = found;
      }
    }
    node = node.parentElement;
  }
  return fallback;
}

// Цена из элемента, выбранного пипеткой (CSS-путь сохранён в товаре).
function pickedFromDoc(doc, pickSel) {
  let el = null;
  try {
    el = doc.querySelector(pickSel);
  } catch (e) {
    return null;
  }
  if (!el) return null;
  const found = priceFromElement(el);
  if (!found) return null;
  return { price: found.price, currency: found.currency, title: null };
}

function fetchInfo(item) {
  if (item.source === "ozon") return withTimeout(fetchOzon(item.pid), CHECK_TIMEOUT_MS);
  if (item.source === "web") return fetchWeb(item.url, item.pickSel);
  return withTimeout(fetchWb(item.nmId), CHECK_TIMEOUT_MS);
}

// ---------- уведомления ----------

async function notifyAll(settings, title, message, url) {
  if (settings.browserNotif) {
    try {
      const id = await browser.notifications.create({
        type: "basic",
        iconUrl: browser.runtime.getURL("icons/icon.svg"),
        title: title,
        message: message
      });
      if (url) notifUrls.set(id, url);
    } catch (e) {
      /* уведомления могут быть запрещены системой — не падаем */
    }
  }
  await tgSend(settings, title + "\n" + message + (url ? "\n" + url : ""));
}

browser.notifications.onClicked.addListener((id) => {
  const url = notifUrls.get(id);
  if (url) {
    browser.tabs.create({ url });
    notifUrls.delete(id);
  }
  browser.notifications.clear(id);
});

// ---------- Telegram (напрямую через бота пользователя) ----------

async function tgSend(settings, text) {
  if (!settings.tgToken || !settings.tgChatId) return false;
  try {
    const res = await fetch(
      "https://api.telegram.org/bot" + settings.tgToken + "/sendMessage",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: settings.tgChatId,
          text: text,
          disable_web_page_preview: true
        })
      }
    );
    return res.ok;
  } catch (e) {
    return false;
  }
}

// Определяем chat_id: пользователь шлёт своему боту /start,
// мы забираем чат из getUpdates.
async function tgDetect(token) {
  const res = await fetch("https://api.telegram.org/bot" + token + "/getUpdates");
  if (!res.ok) return { ok: false, error: "Токен не принят (HTTP " + res.status + ")" };
  const data = await res.json();
  if (!data.ok) return { ok: false, error: "Токен не принят" };
  const updates = (data.result || []).slice().reverse();
  for (const u of updates) {
    const chat = u.message && u.message.chat;
    if (chat && chat.id) {
      return {
        ok: true,
        chatId: String(chat.id),
        name: chat.username ? "@" + chat.username : chat.first_name || "чат " + chat.id
      };
    }
  }
  return {
    ok: false,
    error: "Сообщений не видно. Отправь своему боту /start и нажми ещё раз."
  };
}

// ---------- проверка цен ----------

function withTimeout(promise, ms) {
  return new Promise(function (resolve, reject) {
    const t = setTimeout(function () {
      reject(new Error("Таймаут запроса"));
    }, ms);
    promise.then(
      function (v) { clearTimeout(t); resolve(v); },
      function (e) { clearTimeout(t); reject(e); }
    );
  });
}

// Порог «уведомлять при падении на N%» из настроек.
function pctDropHit(settings, prev, price) {
  const pct = Number(settings.notifyPctDrop) || 0;
  if (pct <= 0 || prev == null || !prev) return false;
  return ((prev - price) / prev) * 100 >= pct;
}

// Проверяет один товар. Мутирует item, сохранение — на вызывающем.
async function checkItem(item, settings, presetInfo) {
  const info = presetInfo || (await fetchInfo(item));
  if (!info || info.price == null) throw new Error("Цена не пришла");
  const prev = item.lastPrice;
  if (info.currency && info.currency !== item.currency) item.currency = info.currency;
  item.lastChecked = Date.now();
  if (info.price === prev) return "same";
  item.lastPrice = info.price;
  item.history.push({ t: Date.now(), p: info.price });
  if (item.history.length > 500) item.history = item.history.slice(-500);
  const dropped = prev != null && info.price < prev;
  const targetHit =
    item.target != null &&
    info.price <= item.target &&
    (prev == null || prev > item.target);
  // Про эту цену уже уведомляли (цена «мигает» туда-сюда) — молчим.
  const alreadyNotified = item.notifiedPrice != null && item.notifiedPrice === info.price;
  if (targetHit && !alreadyNotified) {
    item.notifiedPrice = info.price;
    await notifyAll(
      settings,
      "🎯 Цель достигнута: " + fmt(info.price, item.currency),
      item.title + "\nЦель была " + fmt(item.target, item.currency),
      item.url
    );
  } else if (dropped && !alreadyNotified && pctDropHit(settings, prev, info.price)) {
    item.notifiedPrice = info.price;
    await notifyAll(
      settings,
      "📉 Минус " + Math.round(((prev - info.price) / prev) * 100) + "%: " + fmt(prev, item.currency) + " → " + fmt(info.price, item.currency),
      item.title,
      item.url
    );
  } else if (dropped && settings.notifyOnDrop && !(Number(settings.notifyPctDrop) > 0) && !alreadyNotified) {
    item.notifiedPrice = info.price;
    await notifyAll(
      settings,
      "📉 Цена упала: " + fmt(prev, item.currency) + " → " + fmt(info.price, item.currency),
      item.title,
      item.url
    );
  }
  return "changed";
}

// Все товары проверяются параллельно; повторный вызов во время
// уже идущей проверки просто ждёт её результат — без дублей.
function checkAll() {
  if (checkPromise) return checkPromise;
  checkPromise = (async function () {
    const { items, settings } = await getAll();
    let changed = 0;
    let errors = 0;
    await Promise.all(
      items.map(function (item) {
        if (item.paused) return Promise.resolve();
        return checkItem(item, settings).then(
          function (r) {
            if (r === "changed") changed++;
          },
          function () {
            errors++;
          }
        );
      })
    );
    await saveItems(items);
    return { checked: items.length, changed: changed, errors: errors };
  })();
  return checkPromise.finally(function () {
    checkPromise = null;
  });
}

async function checkOne(id) {
  if (checkPromise) await checkPromise.catch(function () {});
  const { items, settings } = await getAll();
  const item = items.find(function (x) {
    return x.id === id;
  });
  if (!item) return { ok: false, error: "Товар не найден" };
  try {
    await checkItem(item, settings);
    await saveItems(items);
    return { ok: true, item: item };
  } catch (e) {
    await saveItems(items);
    return { ok: false, error: "Магазин не ответил или цены нет в разметке" };
  }
}

// ---------- добавление товара ----------

async function addItem(msg) {
  const source = msg.source === "ozon" ? "ozon" : msg.source === "web" ? "web" : "wb";
  let pid = null;
  let id = null;
  let url = null;

  if (source === "web") {
    try {
      url = normalizeWebUrl(msg.url);
    } catch (e) {
      return { ok: false, error: "Не понимаю эту ссылку" };
    }
    id = "web:" + url;
  } else {
    pid = String(msg.pid || msg.nmId);
    id = source + ":" + pid;
    url =
      msg.url ||
      (source === "ozon"
        ? "https://www.ozon.ru/product/" + pid + "/"
        : "https://www.wildberries.ru/catalog/" + pid + "/detail.aspx");
  }

  const { items } = await getAll();
  if (items.some((x) => x.id === id)) return { ok: true, existed: true };

  let price = msg.priceHint != null ? msg.priceHint : null;
  let title = msg.titleHint || (source === "web" ? url : "Товар " + pid);
  let currency = msg.currencyHint || null;
  try {
    const info =
      source === "web"
        ? await fetchWeb(url, msg.pickSel || null)
        : source === "ozon"
          ? await fetchOzon(pid)
          : await fetchWb(pid);
    if (info) {
      if (info.price != null) price = info.price;
      if (info.title) title = info.title;
      if (info.currency) currency = info.currency;
    }
  } catch (e) {
    /* нет сети или API лёг — берём данные со страницы */
  }
  if (price == null) {
    const errors = {
      wb: "Цены нет в ответе WB — возможно, товара нет в наличии",
      ozon: "Не удалось получить цену — открой товар на Ozon и нажми кнопку на странице",
      web: "Не удалось получить цену даже из фоновой вкладки — открой товар и добавь его кнопкой или пипеткой"
    };
    return { ok: false, error: errors[source] };
  }

  const item = {
    id: id,
    source: source,
    url: url,
    title: title,
    currency: currency || "RUB",
    target: null,
    added: Date.now(),
    lastChecked: Date.now(),
    lastPrice: price,
    history: [{ t: Date.now(), p: price }]
  };
  if (source === "ozon") item.pid = pid;
  if (source === "wb") item.nmId = pid;
  if (source === "web" && msg.pickSel) item.pickSel = String(msg.pickSel);
  items.push(item);
  await saveItems(items);
  return { ok: true, item: item };
}

// ---------- будильник ----------

async function setupAlarm() {
  const { settings } = await getAll();
  await browser.alarms.clear(ALARM);
  browser.alarms.create(ALARM, {
    periodInMinutes: settings.intervalMin,
    delayInMinutes: 1
  });
}

browser.alarms.onAlarm.addListener((a) => {
  if (a.name === ALARM) checkAll();
});
browser.runtime.onInstalled.addListener(() => setupAlarm());
browser.runtime.onStartup.addListener(() => setupAlarm());
setupAlarm();

// ---------- сообщения от попапа и контент-скрипта ----------

browser.runtime.onMessage.addListener((msg) => {
  switch (msg && msg.type) {
    case "isTracked":
      return getAll().then(({ items }) => items.some((x) => x.id === msg.id));
    case "getItem":
      return getAll().then(
        ({ items }) => items.find((x) => x.id === msg.id) || null
      );
    case "addItem":
      return addItem(msg);
    case "checkNow":
      return checkAll();
    case "checkOne":
      return checkOne(msg.id);
    case "priceSeen":
      return (async function () {
        if (!msg.id || msg.price == null) return false;
        if (checkPromise) await checkPromise.catch(function () {});
        const { items, settings } = await getAll();
        const item = items.find(function (x) {
          return x.id === msg.id;
        });
        if (!item) return false;
        try {
          await checkItem(item, settings, { price: msg.price, currency: msg.currency || null });
          await saveItems(items);
        } catch (e) {
          /* некорректная цена — игнорируем */
        }
        return true;
      })();
    case "reschedule":
      return setupAlarm();
    case "tgDetect":
      return tgDetect(msg.token);
    case "tgTest":
      return getAll().then(({ settings }) =>
        tgSend(settings, "✅ Ценник на связи. Уведомления будут приходить сюда.")
      );
    default:
      return undefined;
  }
});