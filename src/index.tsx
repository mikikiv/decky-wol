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
  confirmed?: boolean | null;
  elapsed_s?: number;
  attempts?: number;
  error_count?: number;
  targets?: number;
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
const discoverLanHosts = callable<[], DiscoveredHost[]>("discover_lan_hosts");
const resolveHostname = callable<[ip: string], string>("resolve_hostname");
const getSteamMatches = callable<[], { ip: string; name: string }[]>("get_steam_matches");
const isAwake = callable<[ip: string], { ok: boolean; awake: boolean; reason: string }>("is_awake");

let lanCache: { at: number; hosts: DiscoveredHost[] } | null = null;
const LAN_CACHE_MS = 30000;

let devicesCache: Device[] | null = null;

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
  const [scanKey, setScanKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      setError(null);
      try {
        let list: DiscoveredHost[];
        const now = Date.now();
        if (scanKey === 0 && lanCache && now - lanCache.at < LAN_CACHE_MS) {
          list = lanCache.hosts;
        } else {
          setHosts(null);
          const res = await load();
          list = Array.isArray(res) ? res : [];
          lanCache = { at: Date.now(), hosts: list };
        }
        if (cancelled) return;
        // Sort Steam-matched first (steam_name may already be set by loader in some modes)
        const sorted = [...list].sort((a, b) => Number(!!b.steam_name) - Number(!!a.steam_name));
        setHosts(sorted);

        // Match Steam Remote Play hosts in background (DNS for known Steam names only).
        void (async () => {
          try {
            const matches = await getSteamMatches();
            if (cancelled || !Array.isArray(matches) || matches.length === 0) return;
            const byIp = new Map(matches.filter((m) => m && m.ip && m.name).map((m) => [m.ip, m.name]));
            setHosts((prev) => {
              const next = (prev || []).map((p) => {
                const sn = p.ip ? byIp.get(p.ip) : undefined;
                if (!sn) return p;
                return { ...p, name: sn, steam_name: sn, source: "steam+arp" };
              });
              next.sort((a, b) => Number(!!b.steam_name) - Number(!!a.steam_name));
              lanCache = { at: Date.now(), hosts: next };
              return next;
            });
          } catch {
            // ignore
          }
        })();

        // Resolve reverse DNS names in background and update UI as they arrive.
        const targets = sorted.filter((h) => h.ip && !h.steam_name && (!h.name || h.name.startsWith("LAN device (")));
        void Promise.allSettled(
          targets.map(async (h) => {
            try {
              const name = await resolveHostname(h.ip as string);
              if (cancelled || !name) return;
              setHosts((prev) => {
                const next = (prev || []).map((p) =>
                  p.mac === h.mac && !p.steam_name && (!p.name || p.name.startsWith("LAN device ("))
                    ? { ...p, name }
                    : p
                );
                lanCache = { at: Date.now(), hosts: next };
                return next;
              });
            } catch {
              // ignore per-host lookup failures
            }
          })
        );
      } catch (e: any) {
        if (!cancelled) setError(e?.message ?? String(e));
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [scanKey]);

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
        <Focusable style={{ display: "flex", gap: "8px", justifyContent: "flex-end", marginTop: "8px" }}>
          <DialogButton onClick={() => { lanCache = null; setHosts(null); setScanKey((k) => k + 1); }}>Rescan</DialogButton>
          <DialogButton onClick={closeModal}>Close</DialogButton>
        </Focusable>
      </div>
    </ModalRoot>
  );
}

function Content() {
  const [devices, setDevices] = useState<Device[]>(devicesCache ?? []);
  const [loading, setLoading] = useState(devicesCache === null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [awakeMap, setAwakeMap] = useState<Record<string, "awake" | "offline" | "unknown" | "checking">>({});
  const [lastChecked, setLastChecked] = useState<number | null>(null);

  const refreshAwake = (list: Device[]) => {
    setLastChecked(Date.now());
    list.forEach((d) => {
      const ip = (d.ip || "").trim();
      if (!ip || ip === "255.255.255.255" || ip.endsWith(".255")) {
        setAwakeMap((prev) => ({ ...prev, [d.id]: "unknown" }));
        return;
      }
      setAwakeMap((prev) => ({ ...prev, [d.id]: "checking" }));
      void (async () => {
        try {
          const res = await isAwake(ip);
          const status = res?.reason === "unknown" ? "unknown" : res?.awake ? "awake" : "offline";
          setAwakeMap((prev) => ({ ...prev, [d.id]: status }));
        } catch {
          setAwakeMap((prev) => ({ ...prev, [d.id]: "unknown" }));
        }
      })();
    });
  };

  const refresh = async (showLoading = false) => {
    if (showLoading && devicesCache === null) setLoading(true);
    try {
      const list = await getDevices();
      const next = Array.isArray(list) ? list : [];
      devicesCache = next;
      setDevices(next);
      refreshAwake(next);
    } catch (e: any) {
      toaster.toast({ title: "Wake on LAN", body: `Failed to load devices: ${e?.message ?? String(e)}` });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void refresh(false);
  }, []);

  const onWake = async (device: Device) => {
    setBusyId(device.id);
    setAwakeMap((prev) => ({ ...prev, [device.id]: "checking" }));
    setLastChecked(Date.now());
    toaster.toast({ title: "Wake on LAN", body: `Waking ${device.name} — listening for it...` });

    try {
      const res = await wakeDevice(device.id);
      if (!res?.ok) {
        setAwakeMap((prev) => ({ ...prev, [device.id]: "unknown" }));
        toaster.toast({ title: "Wake on LAN failed", body: res?.error ?? "Unknown error" });
        return;
      }

      if (res.confirmed === true) {
        setAwakeMap((prev) => ({ ...prev, [device.id]: "awake" }));
        toaster.toast({ title: "Wake on LAN", body: res.message ?? `${device.name} is awake` });
      } else if (res.confirmed === false) {
        setAwakeMap((prev) => ({ ...prev, [device.id]: "offline" }));
        toaster.toast({ title: "Wake on LAN", body: res.message ?? `Sent wake packets to ${device.name}; no response` });
      } else {
        setAwakeMap((prev) => ({ ...prev, [device.id]: "unknown" }));
        toaster.toast({ title: "Wake on LAN", body: res.message ?? `Magic packet sent to ${device.name}` });
      }
    } catch (e: any) {
      setAwakeMap((prev) => ({ ...prev, [device.id]: "unknown" }));
      toaster.toast({ title: "Wake on LAN failed", body: e?.message ?? String(e) });
    } finally {
      setBusyId(null);
    }
  };

  const onAdd = () => {
    showModal(<DeviceModal onSaved={refresh} />);
  };

  const onDiscoverLan = () => {
    const existingMacs = new Set(devices.map((d) => d.mac.toLowerCase()));
    showModal(
      <DiscoverModal
        title="Find Devices"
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
                  description={`${device.mac} • ${device.ip}:${device.port}${awakeMap[device.id] === "awake" ? " • Awake" : awakeMap[device.id] === "offline" ? " • No response" : awakeMap[device.id] === "checking" ? " • Checking..." : ""}`}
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
        {lastChecked && (
          <PanelSectionRow>
            <Field label="Status checked" description={new Date(lastChecked).toLocaleTimeString()} />
          </PanelSectionRow>
        )}
        <PanelSectionRow>
          <ButtonItem layout="below" onClick={onAdd}>
            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
              <FaPlus />
              <span>Add computer</span>
            </div>
          </ButtonItem>
        </PanelSectionRow>
        <PanelSectionRow>
          <ButtonItem layout="below" onClick={onDiscoverLan}>
            Find devices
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
