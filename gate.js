(function () {
  "use strict";

  var SALT_B64 = "oB9jvcLmS4soZzQIvdMVGA==";
  var PBKDF2_ITER = 100000;
  var STORAGE_KEY = "ai_guide_k";
  var blobCache = new Map();
  var activeAesKey = null;

  function b64ToBytes(b64) {
    var bin = atob(b64);
    var arr = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) {
      arr[i] = bin.charCodeAt(i);
    }
    return arr;
  }

  async function deriveAesKey(passcode) {
    var enc = new TextEncoder();
    var baseKey = await crypto.subtle.importKey(
      "raw",
      enc.encode(passcode),
      "PBKDF2",
      false,
      ["deriveKey"]
    );
    return crypto.subtle.deriveKey(
      {
        name: "PBKDF2",
        salt: b64ToBytes(SALT_B64),
        iterations: PBKDF2_ITER,
        hash: "SHA-256",
      },
      baseKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["decrypt"]
    );
  }

  async function decryptBinary(url, aesKey) {
    var resp = await fetch(url);
    if (!resp.ok) {
      throw new Error("HTTP " + resp.status);
    }
    var raw = await resp.arrayBuffer();
    var bytes = new Uint8Array(raw);
    if (bytes.length <= 28) {
      throw new Error("Corrupt payload");
    }
    var iv = bytes.subarray(0, 12);
    var ct = bytes.subarray(12);
    return crypto.subtle.decrypt({ name: "AES-GCM", iv: iv }, aesKey, ct);
  }

  function decryptImageUrl(encSrc, aesKey) {
    if (blobCache.has(encSrc)) {
      return blobCache.get(encSrc);
    }
    var p = decryptBinary(encSrc, aesKey).then(function (plainBuf) {
      var blob = new Blob([plainBuf], { type: "image/webp" });
      return URL.createObjectURL(blob);
    });
    blobCache.set(encSrc, p);
    return p;
  }

  function hydrateSlot(slot, aesKey) {
    if (!slot || slot.dataset.hydrating === "1") return Promise.resolve();
    slot.dataset.hydrating = "1";
    var encSrc = slot.getAttribute("data-enc-src");
    var alt = slot.getAttribute("data-alt") || "";
    if (!encSrc) return Promise.resolve();

    return decryptImageUrl(encSrc, aesKey)
      .then(function (blobUrl) {
        if (!slot.parentNode) return;
        var img = document.createElement("img");
        img.src = blobUrl;
        img.alt = alt;
        slot.parentNode.replaceChild(img, slot);
      })
      .catch(function () {
        slot.dataset.hydrating = "0";
      });
  }

  function startImageHydration(root, aesKey) {
    var slots = Array.prototype.slice.call(root.querySelectorAll(".enc-img-slot"));
    if (!slots.length) return;

    if ("IntersectionObserver" in window) {
      var io = new IntersectionObserver(
        function (entries) {
          entries.forEach(function (entry) {
            if (entry.isIntersecting) {
              hydrateSlot(entry.target, aesKey);
              io.unobserve(entry.target);
            }
          });
        },
        { rootMargin: "600px 0px" }
      );
      slots.forEach(function (s) {
        io.observe(s);
      });
    }

    root.querySelectorAll("details").forEach(function (det) {
      det.addEventListener("toggle", function () {
        if (det.open) {
          det.querySelectorAll(".enc-img-slot").forEach(function (s) {
            hydrateSlot(s, aesKey);
          });
        }
      });
    });

    // Polite background pre-hydration queue so fast scrolling/searching never waits
    var queue = slots.slice();
    var workers = 4;
    function runNext() {
      var next = queue.shift();
      if (!next) return Promise.resolve();
      return hydrateSlot(next, aesKey).then(runNext);
    }
    for (var i = 0; i < workers; i++) {
      runNext();
    }
  }

  window.__decryptAllImages = async function decryptAllImages() {
    var root = document.getElementById("app-root");
    if (!root || !activeAesKey) return;
    var remaining = Array.prototype.slice.call(root.querySelectorAll(".enc-img-slot"));
    await Promise.all(
      remaining.map(function (s) {
        return hydrateSlot(s, activeAesKey);
      })
    );
  };

  async function unlock(rawCode, source) {
    var norm = (rawCode || "").trim().toLowerCase();
    var errEl = document.getElementById("gate-error");
    var submitBtn = document.getElementById("gate-submit");
    var gateScreen = document.getElementById("gate-screen");
    var appRoot = document.getElementById("app-root");
    var payloadPath = document.body.getAttribute("data-payload");

    if (!norm || !payloadPath) return;
    if (errEl) errEl.textContent = "";
    if (submitBtn) submitBtn.disabled = true;

    try {
      var aesKey = await deriveAesKey(norm);
      var plainBuf = await decryptBinary(payloadPath, aesKey);
      var html = new TextDecoder().decode(plainBuf);

      activeAesKey = aesKey;
      try {
        sessionStorage.setItem(STORAGE_KEY, norm);
      } catch (_) {}

      if (location.search) {
        try {
          history.replaceState(null, "", location.pathname + location.hash);
        } catch (_) {}
      }

      appRoot.innerHTML = html;
      gateScreen.hidden = true;
      appRoot.hidden = false;

      if (typeof window.initTutorialApp === "function") {
        window.initTutorialApp();
      }
      startImageHydration(appRoot, aesKey);

      if (location.hash) {
        var targetId = location.hash.slice(1);
        var targetEl = document.getElementById(targetId);
        if (targetEl) {
          setTimeout(function () {
            targetEl.scrollIntoView({ behavior: "auto", block: "start" });
          }, 50);
        }
      }
    } catch (_) {
      try {
        sessionStorage.removeItem(STORAGE_KEY);
      } catch (__) {}
      if (errEl) {
        if (source === "query") {
          errEl.textContent = "链接中的口令已失效，请联系客服获取最新口令";
        } else if (source === "manual") {
          errEl.textContent = "口令不正确，请核对后重试（如忘记口令请联系淘宝「AI 研究所」客服或微信 xsycyw）";
        }
      }
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  }

  document.addEventListener("DOMContentLoaded", function () {
    var form = document.getElementById("gate-form");
    var input = document.getElementById("gate-input");

    if (form && input) {
      form.addEventListener("submit", function (e) {
        e.preventDefault();
        unlock(input.value, "manual");
      });
    }

    var params = new URLSearchParams(location.search);
    var queryCode = params.get("k");
    if (queryCode) {
      unlock(queryCode, "query");
      return;
    }

    try {
      var savedCode = sessionStorage.getItem(STORAGE_KEY);
      if (savedCode) {
        unlock(savedCode, "storage");
      }
    } catch (_) {}
  });
})();
