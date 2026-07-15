"use strict";

/*
 * Ценник — универсальный контент-скрипт: любой магазин с разметкой
 * schema.org (JSON-LD). Кнопка появляется, только если на странице
 * нашлась цена товара. На WB и Ozon не запускается — у них свои скрипты.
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
      if (/^utm_/i.test(k) || /^(fbclid|gclid|yclid|ysclid|_openstat)$/i.test(k)) drop.push(k);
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

  function findProduct() {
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
        if (tracked) setDone();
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
      removeWidget();
    }
    if (root || attempts >= 15) return;
    attempts++;
    const product = findProduct();
    if (product) mount(product);
  }

  tick();
  setInterval(tick, 1500);
})();