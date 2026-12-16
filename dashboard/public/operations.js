export function createOperations({ api, byId, generation, issue, notify, refreshPrices, refreshUsage, showMessage, t }) {
  let collectionTimer;
  let collectionBusy = false;
  let collectionTarget;

  let collectionRetryUntil = 0;

  function updateCollectionControls() {
    const disabled = collectionBusy || Date.now() < collectionRetryUntil;
    const collect = byId("collect-now");
    if (collect) {
      collect.disabled = disabled;
      collect.textContent = collectionBusy ? t("采集中…", "Collecting…") : t("立即采集", "Collect now");
    }
    const reprice = byId("reprice");
    if (reprice) reprice.disabled = disabled;
  }

  function setCollectionBusy(busy) {
    collectionBusy = busy;
    updateCollectionControls();
  }

  function showCollection(result) {
    if (result.status === "running") {
      if (collectionTarget === "reprice") {
        if (byId("reprice-status")) showMessage(byId("reprice-status"), t("正在重算账本…", "Recalculating the ledger…"));
      }
      collectionTimer = setTimeout(() => pollCollection(), Math.max(1, result.retryAfterSeconds ?? 1) * 1000);
      return;
    }
    const reprice = collectionTarget === "reprice";
    collectionTarget = undefined;
    setCollectionBusy(false);
    if (reprice && byId("reprice-status")) {
      showMessage(byId("reprice-status"), t("价格已更新，可按新价格重算账本。", "Prices changed. Recalculate the ledger to apply them."));
    }
    if (result.status === "succeeded") {
      notify(reprice ? t("账本重算完成。", "Ledger recalculated.") : t("采集完成。", "Collection complete."));
      if (reprice) refreshPrices();
      refreshUsage();
    } else if (result.status === "failed") {
      let message = reprice ? t("账本重算失败。", "Couldn't recalculate the ledger.")
        : t("采集失败。", "Collection failed.");
      if (result.error?.includes("ledger sync")) {
        message = t("请先运行 abacat ledger sync 导入用量。", "Run abacat ledger sync to import usage first.");
      } else if (result.error?.includes("ledger.js rebuild")) {
        message = t("请运行 node ledger.js rebuild 检查手工修正。", "Run node ledger.js rebuild to review manual corrections.");
      } else if (result.error?.includes("ledger status")) {
        message = `${message} ${t("请运行 abacat ledger status 检查账本。", "Run abacat ledger status to check the ledger.")}`;
      }
      const delay = result.retryAfterSeconds;
      if (delay > 0) {
        collectionRetryUntil = Date.now() + delay * 1000;
        updateCollectionControls();
        collectionTimer = setTimeout(updateCollectionControls, delay * 1000);
        message += ` ${t(`${delay} 秒后可重试。`, `Retry in ${delay} seconds.`)}`;
      }
      notify(message, true);
    }
  }

  async function pollCollection(failures = 0) {
    const requestGeneration = generation();
    try {
      const result = await api("/collect");
      if (requestGeneration === generation()) showCollection(result);
    } catch (error) {
      if (requestGeneration !== generation()) return;
      if (!failures) notify(issue(error, t("无法读取采集状态，稍后重试。", "Couldn't check collection status. Retrying.")), true);
      collectionTimer = setTimeout(() => pollCollection(failures + 1), Math.min(30, 2 ** failures) * 1000);
    }
  }

  async function startCollection(reprice = false) {
    if (collectionBusy || Date.now() < collectionRetryUntil) return;
    const requestGeneration = generation();
    collectionTarget = reprice ? "reprice" : "collect";
    setCollectionBusy(true);
    try {
      const result = await api(reprice ? "/prices/reprice" : "/collect", { method: "POST", body: {} });
      if (requestGeneration === generation()) showCollection(result);
    } catch (error) {
      if (requestGeneration !== generation()) return;
      setCollectionBusy(false);
      collectionTarget = undefined;
      notify(issue(error, reprice ? t("无法启动重算。", "Couldn't start recalculation.")
        : t("无法启动采集。", "Couldn't start collection.")), true);
    }
  }

  return { start: startCollection, updateControls: updateCollectionControls, close: () => clearTimeout(collectionTimer) };
}
