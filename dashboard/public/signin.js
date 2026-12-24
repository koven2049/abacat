const loginForm = byId("login-form");
const anonymousButton = byId("anonymous-login");
const allowAnonymous = settings.dataset.allowAnonymous === "true";
let setupRequired = settings.dataset.initialSession === "setup";

function showLogin(needsSetup = false) {
  setupRequired = needsSetup;
  const loginTitle = byId("login-title");
  if (!loginTitle.dataset.seoTitle) {
    loginTitle.textContent = setupRequired ? t("设置密码", "Set a password") : t("登录", "Sign in");
  }
  byId("password-setup").hidden = !setupRequired;
  loginForm.hidden = setupRequired;
  if (anonymousButton) anonymousButton.hidden = setupRequired || !allowAnonymous;
  if (setupRequired) showCommand(byId("setup-command"), "abacat ui init");
  else byId("setup-command").replaceChildren();
  byId("login").hidden = false;
  byId("login").dataset.ready = "login";
}

byId("setup-recheck").addEventListener("click", async (event) => {
  const control = event.currentTarget;
  control.disabled = true;
  try {
    const session = await api("/session");
    if (session.authenticated) location.reload();
    else if (!session.setupRequired) {
      showLogin();
      byId("password").focus();
    } else notify(t("尚未设置密码。", "No password has been set."));
  } catch (error) {
    notify(issue(error, t("无法检查设置状态。", "Couldn't check setup status.")), true);
  } finally {
    control.disabled = false;
  }
});
loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const input = byId("password");
  const request = api("/login", { method: "POST", body: { password: input.value } });
  setFieldError(loginForm, "");
  setBusy(loginForm, true);
  byId("login-button").textContent = t("登录中…", "Signing in…");
  input.value = "";
  try {
    await request;
    location.reload();
  } catch (error) {
    if (error.code === "PASSWORD_SETUP_REQUIRED") {
      showLogin(true);
      byId("setup-recheck").focus();
      return;
    }
    const message = {
      401: t("密码不正确。", "Incorrect password."),
      429: t("尝试次数过多，请稍后再试。", "Too many attempts. Try again later."),
      503: t("服务暂时无法登录，请稍后再试。", "Sign-in is temporarily unavailable. Try again later."),
    }[error.status];
    setFieldError(loginForm, issue(error, message ?? t("登录失败，请检查连接后重试。", "Couldn't sign in. Check your connection and try again.")));
  } finally {
    setBusy(loginForm, false);
    byId("login-button").textContent = t("登录", "Sign in");
    if (!setupRequired) input.focus();
  }
});

if (anonymousButton) anonymousButton.addEventListener("click", async () => {
  setFieldError(loginForm, "");
  setBusy(loginForm, true);
  anonymousButton.textContent = t("登录中…", "Signing in…");
  try {
    await api("/login/anonymous", { method: "POST", body: {} });
    location.reload();
  } catch (error) {
    if (error.code === "PASSWORD_SETUP_REQUIRED") {
      showLogin(true);
      byId("setup-recheck").focus();
      return;
    }
    const message = {
      429: t("尝试次数过多，请稍后再试。", "Too many attempts. Try again later."),
      503: t("服务暂时无法登录，请稍后再试。", "Sign-in is temporarily unavailable. Try again later."),
    }[error.status];
    setFieldError(loginForm, issue(error, message ?? t("匿名登录失败，请稍后重试。", "Couldn't sign in anonymously. Try again.")));
  } finally {
    setBusy(loginForm, false);
    anonymousButton.textContent = t("匿名登录", "Anonymous sign-in");
  }
});

let publicTasks = null;
try {
  const embedded = byId("public-tasks-data")?.textContent;
  if (embedded) publicTasks = JSON.parse(embedded);
} catch { /* public summary is optional on the sign-in page */ }

function renderPublicTasks() {
  if (!publicTasks) return;
  const section = byId("public-tasks");
  if (!section) return;
  renderPublicSummary(byId("public-tasks-body"), publicTasks, { locale });
  section.hidden = false;
}

initAppearance(() => {
  showLogin(setupRequired);
  renderPublicTasks();
});

try {
  if (sessionStorage.getItem("aiusage.expired")) {
    sessionStorage.removeItem("aiusage.expired");
    if (!setupRequired) setFieldError(loginForm, t("登录已过期，请重新登录。", "Your session expired. Sign in again."));
  }
} catch {
  // Storage is only used for the session-expiry message.
}
