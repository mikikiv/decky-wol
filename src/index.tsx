import {
  ButtonItem,
  ConfirmModal,
  DialogButton,
  Field,
  Focusable,
  ModalRoot,
  PanelSection,
  PanelSectionRow,
  TextField,
  showModal,
  staticClasses,
} from "@decky/ui";
import { callable, definePlugin, toaster } from "@decky/api";
import { useEffect, useState } from "react";
import { FaPowerOff, FaPlus, FaTrash, FaEdit } from "react-icons/fa";

type Device = {
  id: string;
  name: string;
  mac: string;
  ip: string;
  port: number;
};

type WakeResult = {
  ok: boolean;
  message?: string;
  error?: string;
};

type DiscoveredHost = {
  name: string;
  mac: string;
  ip?: string;
  source?: string;
  steam_name?: string;
};

const getDevices = callable<[], Device[]>("get_devices");
const addDevice = callable<[name: string, mac: string, ip: string, port: number], Device>("add_device");
const updateDevice = callable<[id: string, name: string, mac: string, ip: string, port: number], Device>("update_device");
const removeDevice = callable<[id: string], boolean>("remove_device");
const wakeDevice = callable<[id: string], WakeResult>("wake_device");
const discoverHosts = callable<[], DiscoveredHost[]>("discover_hosts");
const discoverLanHosts = callable<[], DiscoveredHost[]>("discover_lan_hosts");
const resolveHostname = callable<[ip: string], string>("resolve_hostname");
const getSteamMatches = callable<[], { ip: string; name: string }[]>("get_steam_matches");

function DeviceModal({
  closeModal,
  onSaved,
  device,
}: {
  closeModal?: () => void;
  onSaved: () => void;
  device?: Device;
}) {
  const [name, setName] = useState(device?.name ?? "");
  const [mac, setMac] = useState(device?.mac ?? "");
  const [ip, setIp] = useState(device?.ip ?? "255.255.255.255");
  const [port, setPort] = useState(String(device?.port ?? 9));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const isEdit = !!device;

  const onSave = async () => {
    setError(null);
    const trimmedName = name.trim();
    const trimmedMac = mac.trim();
    const trimmedIp = ip.trim() || "255.255.255.255";
    const parsedPort = Number.parseInt(port, 10);

    if (!trimmedName) {
      setError("Name is required.");
      return;
    }
    if (!trimmedMac) {
      setError("MAC address is required.");
      return;
    }
    if (!Number.isFinite(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      setError("Port must be a number between 1 and 65535.");
      return;
    }

    setSaving(true);
    try {
      if (isEdit && device) {
        await updateDevice(device.id, trimmedName, trimmedMac, trimmedIp, parsedPort);
        toaster.toast({ title: "Wake on LAN", body: `Updated ${trimmedName}` });
      } else {
        await addDevice(trimmedName, trimmedMac, trimmedIp, parsedPort);
        toaster.toast({ title: "Wake on LAN", body: `Added ${trimmedName}` });
      }
      onSaved();
      closeModal?.();
    } catch (e: any) {
      setError(e?.message ?? String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalRoot closeModal={closeModal} onCancel={closeModal} onEscKeypress={closeModal}>
      <div style={{ padding: "16px", display: "flex", flexDirection: "column", gap: "8px" }}>
        <h2 style={{ margin: 0 }}>{isEdit ? "Edit Computer" : "Add Computer"}</h2>
        <TextField
          label="Name"
          value={name}
          onChange={(e: any) => setName(e?.target?.value ?? "")}
        />
        <TextField
          label="MAC address"
          value={mac}
          onChange={(e: any) => setMac(e?.target?.value ?? "")}
          // @ts-ignore - bShowClearButton exists in decky TextField
          bShowClearButton={false}
        />
        <TextField
          label="Broadcast / IP address"
          value={ip}
          onChange={(e: any) => setIp(e?.target?.value ?? "")}
        />
        <TextField
          label="Port"
          value={port}
          onChange={(e: any) => setPort(e?.target?.value ?? "")}
        />
        {error && (
          <div style={{ color: "#ff6b6b", fontSize: "12px" }}>{error}</div>
        )}
        <div style={{ fontSize: "12px", opacity: 0.75 }}>
          Tip: Use the target machine's MAC address. Default broadcast is 255.255.255.255 and port 9.
        </div>
        <Focusable style={{ display: "flex", gap: "8px", justifyContent: "flex-end", marginTop: "8px" }}>
          <DialogButton onClick={closeModal}>Cancel</DialogButton>
          <DialogButton onClick={onSave} disabled={saving}>
            {saving ? "Saving..." : isEdit ? "Save" : "Add"}
          </DialogButton>
        </Focusable>
      </div>
    </ModalRoot>
  );
}

function DiscoverModal({
  closeModal,
  load,
  existingMacs,
  onSaved,
  title,
}: {
  closeModal?: () => void;
  load: () => Promise<DiscoveredHost[]>;
  existingMacs: Set<string>;
  onSaved: () => void;
  title?: string;
}) {
  const [hosts, setHosts] = useState<DiscoveredHost[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  const [added, setAdded] = useState<Set<string>>(new Set());

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await load();
        const list = Array.isArray(res) ? res : [];
        if (cancelled) return;
        setHosts(list);

        // Match Steam Remote Play hosts in background (DNS for known Steam names only).
        void (async () => {
          try {
            const matches = await getSteamMatches();
            if (cancelled || !Array.isArray(matches) || matches.length === 0) return;
            const byIp = new Map(matches.filter((m) => m && m.ip && m.name).map((m) => [m.ip, m.name]));
            setHosts((prev) =>
              (prev || []).map((p) => {
                const sn = p.ip ? byIp.get(p.ip) : undefined;
                if (!sn) return p;
                return { ...p, name: sn, steam_name: sn, source: "steam+arp" };
              })
            );
          } catch {
            // ignore
          }
        })();

        // Resolve reverse DNS names in background and update UI as they arrive.
        const targets = list.filter((h) => h.ip && !h.steam_name && (!h.name || h.name.startsWith("LAN device (")));
        void Promise.allSettled(
          targets.map(async (h) => {
            try {
              const name = await resolveHostname(h.ip as string);
              if (cancelled || !name) return;
              setHosts((prev) =>
                (prev || []).map((p) =>
                  p.mac === h.mac && !p.steam_name && (!p.name || p.name.startsWith("LAN device ("))
                    ? { ...p, name }
                    : p
                )
              );
            } catch {
              // ignore per-host lookup failures
            }
          })
        );
      } catch (e: any) {
        if (!cancelled) setError(e?.message ?? String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const onAdd = async (host: DiscoveredHost) => {
    setAdding(host.mac);
    try {
      await addDevice(host.name || `LAN device (${host.mac})`, host.mac, host.ip || "255.255.255.255", 9);
      setAdded((prev) => new Set(prev).add(host.mac));
      toaster.toast({ title: "Wake on LAN", body: `Added ${host.name || host.mac}` });
      onSaved();
    } catch (e: any) {
      toaster.toast({ title: "Wake on LAN", body: `Failed to add: ${e?.message ?? String(e)}` });
    } finally {
      setAdding(null);
    }
  };

  return (
    <ModalRoot closeModal={closeModal} onCancel={closeModal} onEscKeypress={closeModal}>
      <div style={{ padding: "16px", display: "flex", flexDirection: "column", gap: "10px" }}>
        <h2 style={{ margin: 0 }}>{title || "Discovered Devices"}</h2>
        {hosts === null && !error && <div style={{ opacity: 0.75 }}>Searching...</div>}
        {error && <div style={{ color: "#ff6b6b" }}>{error}</div>}
        {hosts !== null && hosts.length === 0 && <div style={{ opacity: 0.75 }}>No devices found.</div>}
        {hosts?.map((host) => {
          const already = existingMacs.has(host.mac.toLowerCase()) || added.has(host.mac);
          return (
            <div key={host.mac} style={{ display: "flex", flexDirection: "column", gap: "4px", padding: "8px 0", borderBottom: "1px solid rgba(255,255,255,0.1)" }}>
              <div style={{ fontWeight: 600 }}>
                {host.name || "Unknown host"}
                {host.steam_name ? <span style={{ marginLeft: "8px", fontSize: "11px", opacity: 0.8 }}>(Steam Remote Play)</span> : null}
              </div>
              <div style={{ fontSize: "12px", opacity: 0.75 }}>{host.mac}{host.ip ? ` • ${host.ip}` : ""}</div>
              <DialogButton onClick={() => onAdd(host)} disabled={already || adding === host.mac}>
                {already ? "Already added" : adding === host.mac ? "Adding..." : "Add"}
              </DialogButton>
            </div>
          );
        })}
        <Focusable style={{ display: "flex", justifyContent: "flex-end", marginTop: "8px" }}>
          <DialogButton onClick={closeModal}>Close</DialogButton>
        </Focusable>
      </div>
    </ModalRoot>
  );
}

function Content() {
  const [devices, setDevices] = useState<Device[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);

  const refresh = async () => {
    setLoading(true);
    try {
      const list = await getDevices();
      setDevices(Array.isArray(list) ? list : []);
    } catch (e: any) {
      toaster.toast({ title: "Wake on LAN", body: `Failed to load devices: ${e?.message ?? String(e)}` });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void refresh();
  }, []);

  const onWake = async (device: Device) => {
    setBusyId(device.id);
    try {
      const res = await wakeDevice(device.id);
      if (res?.ok) {
        toaster.toast({ title: "Wake on LAN", body: res.message ?? `Magic packet sent to ${device.name}` });
      } else {
        toaster.toast({ title: "Wake on LAN failed", body: res?.error ?? "Unknown error" });
      }
    } catch (e: any) {
      toaster.toast({ title: "Wake on LAN failed", body: e?.message ?? String(e) });
    } finally {
      setBusyId(null);
    }
  };

  const onAdd = () => {
    showModal(<DeviceModal onSaved={refresh} />);
  };

  const onDiscover = () => {
    const existingMacs = new Set(devices.map((d) => d.mac.toLowerCase()));
    showModal(
      <DiscoverModal
        title="Steam Remote Play"
        load={async () => {
          const [configHosts, lanHosts, steamMatches] = await Promise.all([discoverHosts(), discoverLanHosts(), getSteamMatches()]);
          const byIp = new Map((Array.isArray(steamMatches) ? steamMatches : []).filter((m: any) => m && m.ip && m.name).map((m: any) => [m.ip, m.name]));
          const merged: DiscoveredHost[] = [];
          const seen = new Set<string>();
          for (const h of (Array.isArray(lanHosts) ? lanHosts : [])) {
            if (!h?.mac) continue;
            const steamName = h.steam_name || (h.ip ? byIp.get(h.ip) : undefined);
            if (!steamName) continue; // only show Steam Remote Play hosts
            const mac = h.mac.toLowerCase();
            if (seen.has(mac)) continue;
            seen.add(mac);
            merged.push({ ...h, name: steamName, steam_name: steamName });
          }
          for (const h of (Array.isArray(configHosts) ? configHosts : [])) {
            if (!h?.mac) continue;
            const mac = h.mac.toLowerCase();
            if (seen.has(mac)) continue;
            seen.add(mac);
            merged.push(h);
          }
          return merged;
        }}
        existingMacs={existingMacs}
        onSaved={refresh}
      />
    );
  };

  const onDiscoverLan = () => {
    const existingMacs = new Set(devices.map((d) => d.mac.toLowerCase()));
    showModal(
      <DiscoverModal
        title="LAN Devices"
        load={discoverLanHosts}
        existingMacs={existingMacs}
        onSaved={refresh}
      />
    );
  };

  const onEdit = (device: Device) => {
    showModal(<DeviceModal device={device} onSaved={refresh} />);
  };

  const onDelete = (device: Device) => {
    showModal(
      <ConfirmModal
        strTitle="Remove computer?"
        strDescription={`Remove "${device.name}" (${device.mac}) from Wake on LAN?`}
        strOKButtonText="Remove"
        strCancelButtonText="Cancel"
        onOK={async () => {
          try {
            await removeDevice(device.id);
            toaster.toast({ title: "Wake on LAN", body: `Removed ${device.name}` });
            await refresh();
          } catch (e: any) {
            toaster.toast({ title: "Wake on LAN", body: `Failed to remove: ${e?.message ?? String(e)}` });
          }
        }}
      />
    );
  };

  return (
    <>
      <PanelSection title="Computers">
        {loading && (
          <PanelSectionRow>
            <Field label="Loading..." description="Fetching saved computers" />
          </PanelSectionRow>
        )}

        {!loading && devices.length === 0 && (
          <PanelSectionRow>
            <Field
              label="No computers yet"
              description="Add a computer with its MAC address to wake it from your Steam Deck."
            />
          </PanelSectionRow>
        )}

        {!loading &&
          devices.map((device) => (
            <PanelSectionRow key={device.id}>
              <div style={{ width: "100%", display: "flex", flexDirection: "column", gap: "6px" }}>
                <ButtonItem
                  layout="below"
                  onClick={() => onWake(device)}
                  disabled={busyId === device.id}
                  description={`${device.mac} • ${device.ip}:${device.port}`}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                    <FaPowerOff />
                    <span>{busyId === device.id ? `Waking ${device.name}...` : `Wake ${device.name}`}</span>
                  </div>
                </ButtonItem>
                <Focusable style={{ display: "flex", gap: "8px" }}>
                  <DialogButton
                    style={{ minWidth: 0, padding: "6px 10px", fontSize: "12px" }}
                    onClick={() => onEdit(device)}
                  >
                    <FaEdit style={{ marginRight: "6px" }} />
                    Edit
                  </DialogButton>
                  <DialogButton
                    style={{ minWidth: 0, padding: "6px 10px", fontSize: "12px" }}
                    onClick={() => onDelete(device)}
                  >
                    <FaTrash style={{ marginRight: "6px" }} />
                    Remove
                  </DialogButton>
                </Focusable>
              </div>
            </PanelSectionRow>
          ))}
      </PanelSection>

      <PanelSection title="Manage">
        <PanelSectionRow>
          <ButtonItem layout="below" onClick={onAdd}>
            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
              <FaPlus />
              <span>Add computer</span>
            </div>
          </ButtonItem>
        </PanelSectionRow>
        <PanelSectionRow>
          <ButtonItem layout="below" onClick={() => void onDiscoverLan()}>
            Find devices on LAN
          </ButtonItem>
        </PanelSectionRow>
        <PanelSectionRow>
          <ButtonItem layout="below" onClick={() => void onDiscover()}>
            Import from Steam Remote Play
          </ButtonItem>
        </PanelSectionRow>
        <PanelSectionRow>
          <ButtonItem layout="below" onClick={() => void refresh()}>
            Refresh list
          </ButtonItem>
        </PanelSectionRow>
      </PanelSection>
    </>
  );
}

export default definePlugin(() => {
  return {
    name: "Wake on LAN",
    titleView: <div className={staticClasses.Title}>Wake on LAN</div>,
    content: <Content />,
    icon: <FaPowerOff />,
    onDismount() {
      // no-op
    },
  };
});
