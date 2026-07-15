"use strict";

/*
 * Ценник — универсальный контент-скрипт: любой магазин.
 * Ищет цену слоями: JSON-LD (schema.org) → микроразметка → мета-теги →
 * JSON-состояние SPA (runParams, __NEXT_DATA__ и т.п.) → видимая цена в DOM.
 * Два последних слоя работают на «сложных» площадках вроде AliExpress и Temu.
 * Кнопка появляется, только если цена нашлась. На WB и Ozon не запускается.
 */

(function () {
  if (window.top !== window) return; // не работаем во фреймах

  console.log("[Ценник] универсальный контент-скрипт загружен");

  let currentUrl = null;
  let attempts = 0;
  let root = null;

  function normUrl() {
    let out = location.origin + location.pathname;
    if (location.pathname !== "/") out = out.replace(/\/+$/, "");
    const params = new URLSearchParams(location.search);
    const drop = [];
    params.forEach(function (v, k) {
      if (/^(utm_|aff_)/i.test(k) || /^(fbclid|gclid|yclid|ysclid|_openstat|spm|scm|pdp_npi|algo_pvid|algo_exp_id|gatewayAdapt|srcSns|terminal_id)$/i.test(k)) drop.push(k);
    });
    for (const k of drop) params.delete(k);
    const q = params.toString();
    return q ? out + "?" + q : out;
  }

  function parseNum(v) {
    if (v == null) return null;
    const n = parseFloat(String(v).replace(/[\s\u00a0]/g, "").replace(",", "."));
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
    // 3) ноды без url считаем «своими»; ноды с чужим url отбрасываем
    for (const p of prods) {
      if (productUrls(p.d).length === 0) return p;
    }
    return null;
  }

  function fromJsonLd() {
    const candidates = [];
    const collect = function (x) {
      if (Array.isArray(x)) x.forEach(collect);
      else if (x && typeof x === "object") {
        candidates.push(x);
        if (x["@graph"]) collect(x["@graph"]);
      }
    };
    const nodes = document.querySelectorAll('script[type="application/ld+json"]');
    for (const node of nodes) {
      try {
        collect(JSON.parse(node.textContent));
      } catch (e) {
        /* битый JSON — пропускаем */
      }
    }
    const pagePaths = [cleanPath(location.pathname)];
    const canonical = document.querySelector('link[rel="canonical"]');
    if (canonical && canonical.href) {
      try {
        pagePaths.push(cleanPath(new URL(canonical.href, location.href).pathname));
      } catch (e) {
        /* кривой canonical — игнорируем */
      }
    }
    const og = document.querySelector('meta[property="og:title"]');
    const h1 = document.querySelector("h1");
    const titleHint = (og && og.getAttribute("content")) || (h1 && h1.textContent) || "";
    const picked = pickProduct(candidates, location.href, pagePaths, titleHint);
    if (!picked) return null;
    const title = picked.d.name ? String(picked.d.name) : (document.title || "").trim();
    return { price: picked.offer.price, currency: picked.offer.currency, title: title };
  }

  function normCur(cur) {
    if (!cur) return null;
    let c = String(cur).trim().toUpperCase();
    if (c === "RUR") c = "RUB";
    return /^[A-Z]{3}$/.test(c) ? c : null;
  }

  function metaContent(names) {
    for (const n of names) {
      const el = document.querySelector('meta[property="' + n + '"], meta[name="' + n + '"], meta[itemprop="' + n + '"]');
      if (el && el.getAttribute("content")) return el.getAttribute("content");
    }
    return null;
  }

  function pageTitle() {
    const og = metaContent(["og:title"]);
    if (og && og.trim()) return og.trim();
    const h1 = document.querySelector("h1");
    if (h1 && h1.textContent.trim()) return h1.textContent.trim();
    return (document.title || "").trim();
  }

  // ---- слой 2: микроразметка schema.org (itemprop) ----
  function microdataProduct() {
    const scopes = document.querySelectorAll('[itemtype*="schema.org/Product"]');
    for (const scope of scopes) {
      const priceEl = scope.querySelector('[itemprop="price"]');
      if (!priceEl) continue;
      const price = parseNum(priceEl.getAttribute("content") || priceEl.textContent);
      if (price == null) continue;
      const curEl = scope.querySelector('[itemprop="priceCurrency"]');
      const nameEl = scope.querySelector('[itemprop="name"]');
      return {
        price: price,
        currency: normCur(curEl && (curEl.getAttribute("content") || curEl.textContent)),
        title: (nameEl && nameEl.textContent.trim()) || pageTitle()
      };
    }
    return null;
  }

  // ---- слой 3: мета-теги og:price / product:price ----
  function metaProduct() {
    const price = parseNum(metaContent(["product:price:amount", "og:price:amount", "price"]));
    if (price == null) return null;
    return {
      price: price,
      currency: normCur(metaContent(["product:price:currency", "og:price:currency", "priceCurrency"])),
      title: pageTitle()
    };
  }

  function hardShop() {
    return /aliexpress\.|temu\./i.test(location.hostname);
  }

  function deepAllowed() {
    if (hardShop()) return true;
    const t = metaContent(["og:type"]);
    return Boolean(t && /product/i.test(t));
  }

  // ---- слой 4: JSON-состояние SPA (runParams, __NEXT_DATA__ и т.п.) ----
  function scanState(rootObj) {
    let best = null;
    let title = null;
    const consider = function (path, value, currency) {
      let score = 0;
      if (/sale|activity|discount|actual|final|current/.test(path)) score += 2;
      if (/min/.test(path)) score += 1;
      if (/old|origin|market|list|cross|max|full/.test(path)) score -= 2;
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
    return { price: best.value, currency: best.currency, title: title || pageTitle() };
  }

  function stateProduct() {
    if (!deepAllowed()) return null;
    const names = ["runParams", "__AER_DATA__", "rawData", "__INITIAL_STATE__", "__NUXT__"];
    const w = window.wrappedJSObject;
    for (const name of names) {
      let rootObj = null;
      try {
        if (w && w[name]) rootObj = JSON.parse(JSON.stringify(w[name]));
      } catch (e) {
        rootObj = null;
      }
      if (!rootObj) continue;
      const found = scanState(rootObj);
      if (found) return found;
    }
    const nd = document.getElementById("__NEXT_DATA__");
    if (nd) {
      try {
        const found = scanState(JSON.parse(nd.textContent));
        if (found) return found;
      } catch (e) {
        /* битый JSON — пропускаем */
      }
    }
    return null;
  }

  // ---- слой 5: видимая цена в DOM (только AliExpress и Temu) ----
  function domProduct() {
    if (!hardShop()) return null;
    const els = document.querySelectorAll('[class*="rice"], [itemprop="price"]');
    for (const el of els) {
      const rect = el.getBoundingClientRect();
      if (!rect.width || !rect.height) continue;
      const txt = (el.getAttribute("content") || el.textContent || "").replace(/\s+/g, " ").trim();
      if (!txt || txt.length > 40) continue;
      const m = txt.match(/(₽|руб\.?|US ?\$|\$|€|₸|₴|¥)?\s?([\d ]+(?:[.,]\d{1,2})?)\s?(₽|руб\.?|US ?\$|\$|€|₸|₴|¥)?/);
      if (!m) continue;
      const sym = m[1] || m[3];
      if (!sym) continue;
      const price = parseNum(m[2]);
      if (price == null) continue;
      let cur = null;
      if (sym === "₽" || sym.indexOf("руб") === 0) cur = "RUB";
      else if (sym.indexOf("$") !== -1) cur = "USD";
      else if (sym === "€") cur = "EUR";
      else if (sym === "₸") cur = "KZT";
      else if (sym === "₴") cur = "UAH";
      else if (sym === "¥") cur = "CNY";
      return { price: price, currency: cur, title: pageTitle() };
    }
    return null;
  }

  // ---------- пипетка цены ----------
  // Пользователь кликает по цене на странице — запоминаем CSS-путь
  // элемента; дальше цена читается из него (и фоном при проверках).

  let pickBox = null;
  let pickTarget = null;
  let pickTries = 0;
  let pickSent = false;

  function priceFromText(txt) {
    const m = String(txt || "").replace(/\s+/g, " ").match(/(₽|руб\.?|US ?\$|\$|€|₸|₴|¥|Kč|zł)?\s?([\d ]+(?:[.,]\d{1,2})?)\s?(₽|руб\.?|US ?\$|\$|€|₸|₴|¥|Kč|zł)?/);
    if (!m) return null;
    const price = parseNum(m[2]);
    if (price == null) return null;
    const sym = m[1] || m[3] || "";
    let cur = null;
    if (sym === "₽" || sym.indexOf("руб") === 0) cur = "RUB";
    else if (sym.indexOf("$") !== -1) cur = "USD";
    else if (sym === "€") cur = "EUR";
    else if (sym === "₸") cur = "KZT";
    else if (sym === "₴") cur = "UAH";
    else if (sym === "¥") cur = "CNY";
    else if (sym === "Kč") cur = "CZK";
    else if (sym === "zł") cur = "PLN";
    return { price: price, currency: cur };
  }

  function cssPath(el) {
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && node !== document.body && parts.length < 10) {
      if (node.id) {
        parts.unshift("#" + CSS.escape(node.id));
        return parts.join(" > ");
      }
      let i = 1;
      let sib = node;
      while ((sib = sib.previousElementSibling)) {
        if (sib.localName === node.localName) i++;
      }
      parts.unshift(node.localName + ":nth-of-type(" + i + ")");
      node = node.parentElement;
    }
    parts.unshift("body");
    return parts.join(" > ");
  }

  function toast(text) {
    const t = document.createElement("div");
    t.textContent = text;
    t.style.cssText = "position:fixed;left:50%;top:14px;transform:translateX(-50%);z-index:2147483647;background:#1f1f1f;color:#fff;font:13px/1.4 sans-serif;padding:9px 14px;border-radius:8px;box-shadow:0 4px 14px rgba(0,0,0,.3);max-width:80vw;";
    document.documentElement.appendChild(t);
    setTimeout(function () { t.remove(); }, 4000);
  }

  function pickMove(e) {
    if (!pickBox) return;
    const el = document.elementFromPoint(e.clientX, e.clientY);
    if (!el || pickBox.contains(el)) return;
    pickTarget = el;
    const r = el.getBoundingClientRect();
    const hl = pickBox.children[0];
    hl.style.display = "block";
    hl.style.top = r.top + "px";
    hl.style.left = r.left + "px";
    hl.style.width = r.width + "px";
    hl.style.height = r.height + "px";
    const found = priceFromText(el.textContent);
    pickBox.children[1].textContent = found
      ? "Цена: " + found.price + (found.currency ? " " + found.currency : "") + " — кликни, чтобы следить (Esc — отмена)"
      : "Наведи на цену и кликни (Esc — отмена)";
  }

  function pickClick(e) {
    if (!pickBox) return;
    e.preventDefault();
    e.stopPropagation();
    const el = pickTarget;
    if (!el) return;
    const found = priceFromText(el.getAttribute("content") || el.textContent);
    if (!found) {
      pickBox.children[1].textContent = "Не вижу здесь числа — кликни точнее по цене";
      return;
    }
    const sel = cssPath(el);
    stopPicker();
    browser.runtime
      .sendMessage({
        type: "addItem",
        source: "web",
        url: normUrl(),
        titleHint: pageTitle(),
        priceHint: found.price,
        currencyHint: found.currency || null,
        pickSel: sel
      })
      .then(function (res) {
        toast(res && res.ok ? "✓ Следим! Цена: " + found.price : "Не получилось добавить товар");
      })
      .catch(function () {
        toast("Не получилось добавить товар");
      });
  }

  function pickKey(e) {
    if (e.key === "Escape") {
      e.preventDefault();
      stopPicker();
    }
  }

  function stopPicker() {
    if (pickBox) {
      pickBox.remove();
      pickBox = null;
    }
    pickTarget = null;
    document.removeEventListener("mousemove", pickMove, true);
    document.removeEventListener("click", pickClick, true);
    document.removeEventListener("keydown", pickKey, true);
  }

  function startPicker() {
    stopPicker();
    pickBox = document.createElement("div");
    pickBox.style.cssText = "position:fixed;inset:0;z-index:2147483647;pointer-events:none;";
    const hl = document.createElement("div");
    hl.style.cssText = "position:fixed;display:none;border:2px solid #2783DE;background:rgba(39,131,222,.12);border-radius:4px;";
    const label = document.createElement("div");
    label.style.cssText = "position:fixed;left:50%;top:14px;transform:translateX(-50%);background:#1f1f1f;color:#fff;font:13px/1.4 sans-serif;padding:9px 14px;border-radius:8px;box-shadow:0 4px 14px rgba(0,0,0,.3);max-width:80vw;";
    label.textContent = "Кликни по цене товара (Esc — отмена)";
    pickBox.appendChild(hl);
    pickBox.appendChild(label);
    document.documentElement.appendChild(pickBox);
    document.addEventListener("mousemove", pickMove, true);
    document.addEventListener("click", pickClick, true);
    document.addEventListener("keydown", pickKey, true);
  }

  browser.runtime.onMessage.addListener(function (msg) {
    if (msg && msg.type === "startPicker") {
      startPicker();
      return Promise.resolve(true);
    }
    return undefined;
  });

  // Пассивное обновление «пипеточных» товаров при заходе на страницу.
  function tryPickSeen(u) {
    const id = "web:" + u;
    browser.runtime
      .sendMessage({ type: "getItem", id: id })
      .then(function (item) {
        if (pickSent) return;
        if (!item || !item.pickSel) {
          pickSent = true;
          return;
        }
        let el = null;
        try {
          el = document.querySelector(item.pickSel);
        } catch (e) {
          el = null;
        }
        const found = el && priceFromText(el.getAttribute("content") || el.textContent);
        if (!found) return;
        pickSent = true;
        browser.runtime
          .sendMessage({
            type: "priceSeen",
            id: id,
            price: found.price,
            currency: found.currency || item.currency || null
          })
          .catch(function () {});
      })
      .catch(function () {});
  }

  // Слои перебираются по очереди — от самых надёжных к эвристикам.
  function findProduct() {
    return fromJsonLd() || microdataProduct() || metaProduct() || stateProduct() || domProduct();
  }

  function removeWidget() {
    if (root) {
      root.remove();
      root = null;
    }
  }

  function mount(product) {
    removeWidget();
    root = document.createElement("div");
    root.id = "cennik-widget";
    root.innerHTML =
      '<svg viewBox="0 0 26 26" fill="none" aria-hidden="true">' +
      '<rect x="1" y="1" width="24" height="24" rx="7" fill="#2783DE"/>' +
      '<path d="M7 15.5 11 11l3 3 5-6" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>' +
      "</svg>" +
      '<button type="button">Следить за ценой</button>';
    document.documentElement.appendChild(root);

    const btn = root.querySelector("button");

    function setDone(text) {
      btn.disabled = true;
      btn.classList.add("cennik-done");
      btn.textContent = text || "✓ Отслеживается";
    }

    browser.runtime
      .sendMessage({ type: "isTracked", id: "web:" + normUrl() })
      .then((tracked) => {
        if (!tracked) return;
        setDone();
        // цена уже видна на странице — передаём её фону (пассивное обновление:
        // работает даже там, где серверный запрос блокирует антибот)
        browser.runtime
          .sendMessage({
            type: "priceSeen",
            id: "web:" + normUrl(),
            price: product.price,
            currency: product.currency || null
          })
          .catch(() => {});
      })
      .catch(() => {});

    btn.addEventListener("click", () => {
      btn.disabled = true;
      btn.textContent = "Добавляю…";
      browser.runtime
        .sendMessage({
          type: "addItem",
          source: "web",
          url: normUrl(),
          titleHint: product.title,
          priceHint: product.price,
          currencyHint: product.currency || null
        })
        .then((res) => {
          if (res && res.ok) {
            setDone("✓ Следим! Открой попап расширения");
          } else {
            btn.disabled = false;
            btn.textContent = "Ошибка — попробовать ещё раз";
          }
        })
        .catch(() => {
          btn.disabled = false;
          btn.textContent = "Ошибка — попробовать ещё раз";
        });
    });
  }

  function tick() {
    const u = normUrl();
    if (u !== currentUrl) {
      currentUrl = u;
      attempts = 0;
      pickTries = 0;
      pickSent = false;
      removeWidget();
    }
    if (!pickSent && pickTries < 15) {
      pickTries++;
      tryPickSeen(u);
    }
    if (root || attempts >= 15) return;
    attempts++;
    const product = findProduct();
    if (product) mount(product);
  }

  tick();
  setInterval(tick, 1500);
})();