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
  tgToken: "",
  tgChatId: "",
  tgName: ""
};

const ALARM = "cennik-check";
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

function fmt(p) {
  return new Intl.NumberFormat("ru-RU").format(p) + " ₽";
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
  return isFinite(n) && n > 0 ? Math.round(n) : null;
}

function offerPrice(offers) {
  const list = Array.isArray(offers) ? offers : [offers];
  for (const o of list) {
    if (!o || typeof o !== "object") continue;
    let p = parseNum(o.price);
    if (p == null) p = parseNum(o.lowPrice);
    if (p == null && o.priceSpecification) {
      const ps = Array.isArray(o.priceSpecification) ? o.priceSpecification[0] : o.priceSpecification;
      if (ps) p = parseNum(ps.price);
    }
    if (p != null) return p;
  }
  return null;
}

function isProductNode(d) {
  const t = d && d["@type"];
  return t === "Product" || (Array.isArray(t) && t.indexOf("Product") !== -1);
}

function productFromDoc(doc) {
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
  for (const d of candidates) {
    if (!isProductNode(d) || d.offers == null) continue;
    const price = offerPrice(d.offers);
    if (price == null) continue;
    let title = d.name ? String(d.name) : null;
    if (!title) {
      const og = doc.querySelector('meta[property="og:title"]');
      title = (og && og.getAttribute("content")) || (doc.title || "").trim() || null;
    }
    return { price: price, title: title };
  }
  return null;
}

function normalizeWebUrl(raw) {
  const u = new URL(raw);
  let out = u.origin + u.pathname;
  if (u.pathname !== "/") out = out.replace(/\/+$/, "");
  return out;
}

// Скачиваем HTML страницы товара с куками пользователя
// и достаём цену из JSON-LD — работает для большинства магазинов.
async function fetchGeneric(url) {
  const res = await fetch(url, {
    credentials: "include",
    headers: { Accept: "text/html" }
  });
  if (!res.ok) throw new Error("HTTP " + res.status);
  const html = await res.text();
  const doc = new DOMParser().parseFromString(html, "text/html");
  return productFromDoc(doc);
}

function fetchInfo(item) {
  if (item.source === "ozon") return fetchOzon(item.pid);
  if (item.source === "web") return fetchGeneric(item.url);
  return fetchWb(item.nmId);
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

async function checkAll() {
  const { items, settings } = await getAll();
  let changed = 0;
  let errors = 0;
  for (const item of items) {
    try {
      const info = await fetchInfo(item);
      if (!info || info.price == null) {
        errors++;
        continue;
      }
      const prev = item.lastPrice;
      if (info.price !== prev) {
        item.lastPrice = info.price;
        item.history.push({ t: Date.now(), p: info.price });
        if (item.history.length > 500) item.history = item.history.slice(-500);
        changed++;
        const dropped = prev != null && info.price < prev;
        const targetHit =
          item.target != null &&
          info.price <= item.target &&
          (prev == null || prev > item.target);
        if (targetHit) {
          await notifyAll(
            settings,
            "🎯 Цель достигнута: " + fmt(info.price),
            item.title + "\nЦель была " + fmt(item.target),
            item.url
          );
        } else if (dropped && settings.notifyOnDrop) {
          await notifyAll(
            settings,
            "📉 Цена упала: " + fmt(prev) + " → " + fmt(info.price),
            item.title,
            item.url
          );
        }
      }
      item.lastChecked = Date.now();
    } catch (e) {
      errors++;
    }
  }
  await saveItems(items);
  return { checked: items.length, changed: changed, errors: errors };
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
  try {
    const info =
      source === "web"
        ? await fetchGeneric(url)
        : source === "ozon"
          ? await fetchOzon(pid)
          : await fetchWb(pid);
    if (info) {
      if (info.price != null) price = info.price;
      if (info.title) title = info.title;
    }
  } catch (e) {
    /* нет сети или API лёг — берём данные со страницы */
  }
  if (price == null) {
    const errors = {
      wb: "Цены нет в ответе WB — возможно, товара нет в наличии",
      ozon: "Не удалось получить цену — открой товар на Ozon и нажми кнопку на странице",
      web: "Не нашёл цену в разметке страницы (schema.org) — этот магазин пока не поддерживается"
    };
    return { ok: false, error: errors[source] };
  }

  const item = {
    id: id,
    source: source,
    url: url,
    title: title,
    target: null,
    added: Date.now(),
    lastChecked: Date.now(),
    lastPrice: price,
    history: [{ t: Date.now(), p: price }]
  };
  if (source === "ozon") item.pid = pid;
  if (source === "wb") item.nmId = pid;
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
    case "addItem":
      return addItem(msg);
    case "checkNow":
      return checkAll();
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