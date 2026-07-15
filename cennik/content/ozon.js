"use strict";

/*
 * Ценник — контент-скрипт для Ozon.
 * На странице товара показывает плавающую кнопку «Следить за ценой».
 * Ozon — SPA, поэтому следим за сменой URL по таймеру.
 */

(function () {
  console.log("[Ценник] контент-скрипт Ozon загружен");

  let currentPid = null;
  let root = null;

  function pidFromLocation() {
    const m = location.pathname.match(/\/product\/(?:[^\/?#]*-)?(\d{5,})/);
    return m ? m[1] : null;
  }

  // Ozon кладёт цену в микроразметку schema.org (application/ld+json)
  function fromJsonLd() {
    const out = { price: null, title: null };
    const nodes = document.querySelectorAll('script[type="application/ld+json"]');
    for (const node of nodes) {
      let data;
      try {
        data = JSON.parse(node.textContent);
      } catch (e) {
        continue;
      }
      const list = Array.isArray(data) ? data : [data];
      for (const d of list) {
        if (!d || d["@type"] !== "Product") continue;
        const offers = Array.isArray(d.offers) ? d.offers[0] : d.offers;
        if (offers && offers.price != null) {
          const p = Math.round(parseFloat(String(offers.price)));
          if (p > 0) out.price = p;
        }
        if (d.name) out.title = String(d.name);
        return out;
      }
    }
    return out;
  }

  function titleFromDom() {
    const ld = fromJsonLd();
    if (ld.title) return ld.title;
    const h = document.querySelector("h1");
    return h ? h.textContent.trim() : document.title;
  }

  function removeWidget() {
    if (root) {
      root.remove();
      root = null;
    }
  }

  function mount(pid) {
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
      .sendMessage({ type: "isTracked", id: "ozon:" + pid })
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
          source: "ozon",
          pid: pid,
          url: location.origin + location.pathname,
          titleHint: titleFromDom(),
          priceHint: fromJsonLd().price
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
    const pid = pidFromLocation();
    if (pid !== currentPid) {
      currentPid = pid;
      if (pid) {
        mount(pid);
      } else {
        removeWidget();
      }
    }
  }

  tick();
  setInterval(tick, 1500);
})();