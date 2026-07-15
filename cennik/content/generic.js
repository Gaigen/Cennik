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
    return out;
  }

  function parseNum(v) {
    if (v == null) return null;
    const n = parseFloat(String(v).replace(/[\s\u00a0]/g, "").replace(",", "."));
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
    for (const d of candidates) {
      if (!isProductNode(d) || d.offers == null) continue;
      const price = offerPrice(d.offers);
      if (price == null) continue;
      const title = d.name ? String(d.name) : (document.title || "").trim();
      return { price: price, title: title };
    }
    return null;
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
          priceHint: product.price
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