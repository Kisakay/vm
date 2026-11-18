/**
 * Releasing a public IP, shared by #/public-ips and the VM screen: confirm,
 * POST release; when the edge is unreachable the server refuses (nothing
 * changed) and the admin may force it (the edge keeps forwarding the
 * address until its next successful sync).
 */
import { t } from "../../core/i18n.js";
import { api, errorText, ApiError } from "../../core/api.js";
import { confirmDialog, toast } from "../../ui/index.js";
import { logActivity } from "../../actions.js";
import { isEdgeRefusal } from "./pubip-model.js";

/** Release; an unreachable edge refuses, then the admin may force. */
export async function releasePublicIp(address: string, vmName: string, after: () => Promise<void> | void): Promise<void> {
  if (!(await confirmDialog({ title: t("pip_cf_rel_t", { ip: address, name: vmName }), body: t("pip_cf_rel_d"), confirmLabel: t("pip_release_named", { ip: address }), danger: true }))) return;
  const go = async (force: boolean) => {
    const j = await api<{ warnings?: string[] }>("/api/public-ips/" + address + "/release", { method: "POST", body: { force } });
    toast.ok(t("pip_released", { ip: address, name: vmName }), j.warnings?.length ? j.warnings.join(" · ") : undefined);
    logActivity(t("pip_released", { ip: address, name: vmName }));
  };
  try {
    await go(false);
  } catch (e) {
    if (e instanceof ApiError && isEdgeRefusal(e.status, e.message)) {
      const force = await confirmDialog({ title: t("pip_cf_force_t", { ip: address }), body: t("pip_cf_force_d", { error: e.message }), confirmLabel: t("pip_force"), danger: true });
      if (!force) return;
      try {
        await go(true);
      } catch (e2) {
        toast.error(t("pip_release_failed", { ip: address }), errorText(e2));
      }
    } else {
      toast.error(t("pip_release_failed", { ip: address }), errorText(e));
    }
  }
  await after();
}

