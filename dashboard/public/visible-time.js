(() => {
  const { id, endpoint } = document.currentScript?.dataset ?? {};
  if (!id || !endpoint) return;
  let target;
  try {
    target = new URL(endpoint, location.origin);
  } catch {
    return;
  }
  if (target.origin !== location.origin || target.username || target.password) return;

  let total = 0;
  let visibleSince = null;
  let reported = -1;
  let page = id;
  let active = true;

  function flush() {
    if (visibleSince === null) return;
    total += performance.now() - visibleSince;
    visibleSince = null;
    const duration = Math.floor(total / 1000);
    if (duration <= reported) return;
    reported = duration;
    if (typeof page === "string") report(page, duration);
    else page.then(next => { if (next) report(next, duration); });
  }

  function report(id, duration) {
    // Keepalive queues the request during pagehide. CORS mode keeps Origin with no-referrer.
    void fetch(target, {
      method: "POST",
      mode: "cors",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, duration }),
      keepalive: true,
      referrerPolicy: "no-referrer",
      redirect: "error",
    }).catch(() => {});
  }

  function syncVisibility() {
    if (active && document.visibilityState === "visible") visibleSince ??= performance.now();
    else flush();
  }

  addEventListener("visible-time:page", (event) => {
    flush();
    page = event.detail;
    total = 0;
    reported = -1;
    syncVisibility();
  });
  // A long-lived foreground page may outlive the server's page-ID cache.
  setInterval(() => {
    if (visibleSince !== null) {
      flush();
      syncVisibility();
    }
  }, 600000);
  document.addEventListener("visibilitychange", syncVisibility);
  addEventListener("pagehide", () => {
    active = false;
    syncVisibility();
  });
  addEventListener("pageshow", () => {
    active = true;
    syncVisibility();
  });
  syncVisibility();
})();
