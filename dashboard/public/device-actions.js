export function createDeviceActions({ api, bindDialog, byId, generation, issue, notify, setBusy, setFieldError, t, updateDevice, usageView }) {
  const deviceDialog = byId("device-dialog");
  const deviceForm = byId("device-form");
  const deviceBusy = new Set();
  let currentDevice;
  let dialogAnchor;

  function findRenameButton(id) {
    return [...usageView.querySelectorAll('[data-device-action="rename"]')]
      .find((element) => element.dataset.deviceId === id);
  }

  async function saveVisibility(source, hidden, anchor) {
    if (deviceBusy.has(source.id)) return;
    const requestGeneration = generation();
    deviceBusy.add(source.id);
    anchor.disabled = true;
    try {
      const preference = await api(`/devices/${encodeURIComponent(source.id)}`, {
        method: "PATCH", body: { hidden },
      });
      if (requestGeneration !== generation()) return;
      const refreshed = await updateDevice(source.id, { hidden: preference.hidden });
      if (requestGeneration !== generation()) return;
      if (refreshed && hidden) {
        const details = byId("hidden-devices");
        details.open = true;
        details.querySelector("summary").focus();
      } else if (refreshed) {
        findRenameButton(source.id)?.focus();
      }
      notify(hidden ? t("已隐藏设备。", "Device hidden.") : t("已恢复显示。", "Device visible."));
    } catch (error) {
      if (error.status !== 401) notify(issue(error, hidden ? t("隐藏失败，请重试。", "Couldn't hide the device. Try again.") : t("恢复失败，请重试。", "Couldn't show the device. Try again.")), true);
    } finally {
      if (requestGeneration === generation()) deviceBusy.delete(source.id);
      anchor.disabled = false;
    }
  }

  function editDevice(source, anchor) {
    if (deviceBusy.has(source.id)) return;
    currentDevice = source;
    dialogAnchor = anchor;
    byId("device-name").value = source.name;
    setFieldError(deviceForm, "");
    deviceDialog.showModal();
  }

  deviceForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const name = byId("device-name").value.trim();
    const source = currentDevice;
    if (!name) {
      setFieldError(deviceForm, t("请输入设备名称。", "Enter a device name."));
      return;
    }
    const requestGeneration = generation();
    deviceBusy.add(source.id);
    setBusy(deviceForm, true);
    setFieldError(deviceForm, "");
    try {
      const preference = await api(`/devices/${encodeURIComponent(source.id)}`, {
        method: "PATCH", body: { name },
      });
      if (requestGeneration !== generation()) return;
      deviceDialog.close();
      const refreshed = await updateDevice(source.id, preference);
      if (requestGeneration !== generation()) return;
      if (refreshed) findRenameButton(source.id)?.focus();
      notify(t("设备名称已保存。", "Device name saved."));
    } catch (error) {
      if (error.status !== 401) setFieldError(deviceForm, issue(error, t("无法保存设备名称，请检查后重试。", "Couldn't save the device name. Try again.")));
    } finally {
      if (requestGeneration === generation()) deviceBusy.delete(source.id);
      setBusy(deviceForm, false);
    }
  });

  bindDialog(deviceDialog, () => dialogAnchor, () => { dialogAnchor = null; });

  return { rename: editDevice, hide: (source, anchor) => saveVisibility(source, true, anchor),
    restore: (source, anchor) => saveVisibility(source, false, anchor) };
}
