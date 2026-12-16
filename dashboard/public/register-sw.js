if (window.isSecureContext && "serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js?v=3", { scope: "/", updateViaCache: "none" }).catch(() => {});
}
