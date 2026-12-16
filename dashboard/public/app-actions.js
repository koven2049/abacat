export function createAppActions(context) {
  const {
    api, appendCopy, button, byId, ensureStyles, generation, issue, language, node, notify,
    refreshPrices, refreshUsage, setBusy, setFieldError, showMessage, signOut, t,
  } = context;
  let managementModule = typeof createManagement === "function" ? { createManagement } : undefined;
  let management, operationsModule, operations;
  let syncFormat;
  let formatLanguage;

  function timeText(value) {
    const date = new Date(value);
    if (!value || Number.isNaN(date.getTime())) return null;
    if (formatLanguage !== language()) {
      formatLanguage = language();
      syncFormat = new Intl.DateTimeFormat(formatLanguage, { dateStyle: "medium", timeStyle: "short" });
    }
    const time = node("time", null, syncFormat.format(date));
    time.dateTime = date.toISOString();
    return time;
  }

  async function withManagement(view, action) {
    const current = generation();
    managementModule ??= import("./management.js").catch((error) => {
      managementModule = undefined;
      throw error;
    });
    const [module] = await Promise.all([managementModule, ensureStyles("management")]);
    if (current !== generation() || view.hidden) return;
    management ??= module.createManagement({
      api, appendCopy, button, issue, node, notify, setBusy, setFieldError, signOut, t, timeText,
    });
    return action(management);
  }

  async function collect(reprice) {
    const current = generation();
    operationsModule ??= import("./operations.js").catch((error) => {
      operationsModule = undefined;
      throw error;
    });
    const { createOperations } = await operationsModule;
    if (current !== generation()) return;
    operations ??= createOperations({
      api, byId, issue, notify, showMessage, t, generation, refreshPrices, refreshUsage,
    });
    return operations.start(reprice);
  }

  return {
    renderManagement: (view, translate) => withManagement(view, (actor) => actor.render(view, translate)),
    enroll: (anchor) => withManagement(byId("usage"), (actor) => actor.enroll(anchor, { onChange: refreshUsage })),
    collect,
    updateControls: () => operations?.updateControls(),
    close() { management?.reset(); operations?.close(); },
  };
}
