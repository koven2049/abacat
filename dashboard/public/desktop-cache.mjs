// Served together with cache-view.mjs.
export function createDesktopCache(context, openSessions) {
  let mounted, version = 0;

  function destroy() {
    version += 1;
    mounted?.component?.destroy();
    mounted?.root.replaceChildren();
    mounted = undefined;
  }

  async function mount(root, panel, { refresh = false } = {}) {
    if (mounted?.root !== root) {
      destroy();
      mounted = { root };
    }
    const update = refresh && panel !== mounted.panel;
    mounted.panel = panel;
    const { from, to, activeDevice } = panel;
    const request = ++version;
    try {
      mounted.component ??= createCacheView(root, {
        locale: () => context.language(), mode: "desktop", fetcher: (...args) => context.api(...args),
        onSessions: (filters) => openSessions(filters),
      });
      await mounted.component.load({ from, to, device: activeDevice }, { refresh: update });
    } catch {
      if (version !== request) return;
      const message = root.ownerDocument.createElement("p");
      message.className = "callout";
      message.setAttribute("role", "status");
      message.textContent = context.t("无法加载缓存分析。", "Couldn't load cache analysis.");
      root.replaceChildren(message);
    }
  }

  return {
    mount, destroy,
    connect: (nextContext, callback) => { context = nextContext; openSessions = callback; },
  };
}
