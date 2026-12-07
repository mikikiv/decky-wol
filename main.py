import asyncio
import glob
import json
import os
import re
import socket
import subprocess
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Dict, List, Tuple

import decky

SETTINGS_FILE = os.path.join(decky.DECKY_PLUGIN_SETTINGS_DIR, "devices.json")
DEFAULT_IP = "255.255.255.255"
DEFAULT_PORT = 9
MAC_RE = re.compile(r"^[0-9A-Fa-f]{2}([:\-]?)[0-9A-Fa-f]{2}(\1[0-9A-Fa-f]{2}){4}$")

# Wake confirmation settings (adapted from HostSleep's approach).
WAKE_WINDOW_S = 30
WAKE_RETRY_S = 3.0
ETH_P_ALL = 0x0003


def _ensure_settings_dir() -> None:
    os.makedirs(decky.DECKY_PLUGIN_SETTINGS_DIR, exist_ok=True)


def _load_devices() -> List[Dict[str, Any]]:
    _ensure_settings_dir()
    if not os.path.exists(SETTINGS_FILE):
        return []
    try:
        with open(SETTINGS_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
        if isinstance(data, list):
            return data
    except Exception as e:
        decky.logger.error(f"Failed to load devices: {e}")
    return []


def _save_devices(devices: List[Dict[str, Any]]) -> None:
    _ensure_settings_dir()
    with open(SETTINGS_FILE, "w", encoding="utf-8") as f:
        json.dump(devices, f, indent=2)


def _normalize_mac(mac: str) -> str:
    """Validate and normalize a MAC address to colon-separated lowercase form."""
    mac = mac.strip()
    if not MAC_RE.match(mac):
        raise ValueError(f"Invalid MAC address: {mac}")
    cleaned = re.sub(r"[:\-]", "", mac).lower()
    return ":".join(cleaned[i:i + 2] for i in range(0, 12, 2))


def _mac_to_bytes(mac: str) -> bytes:
    cleaned = _normalize_mac(mac).replace(":", "")
    return bytes.fromhex(cleaned)


def _build_magic_packet(mac: str) -> bytes:
    mac_bytes = _mac_to_bytes(mac)
    return b"\xff" * 6 + mac_bytes * 16


def _udp_targets(ip: str, port: Any) -> List[Tuple[str, int]]:
    """Build a broad target list for WOL delivery.

    Different routers forward different broadcast forms, and WOL NICs listen on
    multiple ports, so send to all common forms instead of just one.
    """
    configured = (ip or DEFAULT_IP).strip() or DEFAULT_IP
    port_clean = _sanitize_port(port or DEFAULT_PORT)

    broadcasts = {DEFAULT_IP}
    if configured:
        broadcasts.add(configured)
        if re.fullmatch(r"\d{1,3}(?:\.\d{1,3}){3}", configured):
            broadcasts.add(configured.rsplit(".", 1)[0] + ".255")

    ports = {port_clean, 7}
    targets: List[Tuple[str, int]] = []
    seen = set()
    for bcast in broadcasts:
        for p in sorted(ports):
            key = (bcast, p)
            if key not in seen:
                seen.add(key)
                targets.append(key)

    # Unicast helps on non-isolating networks; skip broadcast addresses.
    if configured != DEFAULT_IP and not configured.endswith(".255"):
        key = (configured, port_clean)
        if key not in seen:
            targets.append(key)
    return targets


def _send_udp(packet: bytes, targets: List[Tuple[str, int]]) -> List[str]:
    """Send one UDP datagram to each target; return per-target errors."""
    errors: List[str] = []
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        try:
            for target in targets:
                try:
                    sock.sendto(packet, target)
                except OSError as e:
                    errors.append(f"{target[0]}:{target[1]}: {e}")
        finally:
            sock.close()
    except OSError as e:
        errors.append(f"socket: {e}")
    return errors


def _open_host_listener():
    """Raw socket to hear the host announce itself after wake, or None."""
    try:
        sock = socket.socket(socket.AF_PACKET, socket.SOCK_RAW, socket.htons(ETH_P_ALL))
        sock.setblocking(False)
        return sock
    except (AttributeError, OSError):
        return None


async def _heard_host(sock, mac_bytes: bytes, deadline: float) -> bool:
    """True if a broadcast frame from the target MAC arrives before deadline."""
    drained = 0
    while time.monotonic() < deadline:
        try:
            frame = sock.recv(2048)
        except (BlockingIOError, InterruptedError):
            await asyncio.sleep(0.05)
            continue
        except OSError:
            return False
        # Ethernet header: destination[0:6], source[6:12], ethertype[12:14].
        if len(frame) >= 12 and frame[6:12] == mac_bytes and frame[0] & 1:
            return True
        drained += 1
        if drained % 50 == 0:
            await asyncio.sleep(0)  # don't starve the event loop on busy LANs
    return False


async def _wake_blind(packet: bytes, targets: List[Tuple[str, int]]) -> Dict[str, Any]:
    """Fallback when no raw listener is available: send a short burst."""
    errors: List[str] = []
    for i in range(8):
        errors.extend(await asyncio.to_thread(_send_udp, packet, targets))
        if i < 7:
            await asyncio.sleep(0.7)
    if errors and len(errors) >= 8 * len(targets):
        return {"ok": False, "error": "network unreachable during wake burst"}
    return {"ok": True, "confirmed": None, "attempts": 8, "error_count": len(errors)}


async def _wake_with_confirmation(mac: str, ip: str, port: Any) -> Dict[str, Any]:
    """Send WOL packets until the host is heard announcing itself."""
    try:
        mac_bytes = _mac_to_bytes(mac)
    except Exception as e:
        return {"ok": False, "error": str(e)}

    packet = _build_magic_packet(mac)
    targets = _udp_targets(ip, port)
    listener = _open_host_listener()
    if listener is None:
        return await _wake_blind(packet, targets)

    started = time.monotonic()
    deadline = started + WAKE_WINDOW_S
    attempts = 0
    error_count = 0
    confirmed = False
    try:
        while not confirmed and time.monotonic() < deadline:
            attempts += 1
            errors = await asyncio.to_thread(_send_udp, packet, targets)
            error_count += len(errors)
            if errors:
                decky.logger.debug(f"WOL send errors: {errors}")
            confirmed = await _heard_host(
                listener, mac_bytes,
                min(time.monotonic() + WAKE_RETRY_S, deadline),
            )
    finally:
        listener.close()

    elapsed = round(time.monotonic() - started, 1)
    if confirmed:
        return {
            "ok": True,
            "confirmed": True,
            "elapsed_s": elapsed,
            "attempts": attempts,
            "error_count": error_count,
            "targets": len(targets),
        }
    if error_count >= attempts * len(targets):
        return {
            "ok": False,
            "error": "network unreachable for the whole wake window",
            "elapsed_s": elapsed,
            "attempts": attempts,
        }
    return {
        "ok": True,
        "confirmed": False,
        "elapsed_s": elapsed,
        "attempts": attempts,
        "error_count": error_count,
        "targets": len(targets),
    }


def _sanitize_port(port: Any) -> int:
    try:
        value = int(port)
    except Exception:
        value = DEFAULT_PORT
    if value < 1 or value > 65535:
        raise ValueError("Port must be between 1 and 65535")
    return value


def _candidate_steam_config_paths() -> List[str]:
    homes: List[str] = []
    # Common Steam Deck/home locations
    for home in [os.environ.get("HOME"), getattr(decky, "DECKY_USER_HOME", None), "/home/deck", os.path.expanduser("~")]:
        if home:
            homes.append(home)
    paths: List[str] = []
    for home in list(dict.fromkeys(homes)):
        paths.extend(glob.glob(os.path.join(home, ".steam", "steam", "userdata", "*", "config", "localconfig.vdf")))
        paths.extend(glob.glob(os.path.join(home, ".steam", "root", "userdata", "*", "config", "localconfig.vdf")))
        paths.extend(glob.glob(os.path.join(home, ".local", "share", "Steam", "userdata", "*", "config", "localconfig.vdf")))
        for rel in [
            ("config", "config.vdf"),
            (".steam", "steam", "config", "config.vdf"),
            (".steam", "root", "config", "config.vdf"),
            (".local", "share", "Steam", "config", "config.vdf"),
        ]:
            paths.append(os.path.join(home, *rel))
    seen = set()
    out: List[str] = []
    for p in paths:
        if p not in seen and os.path.isfile(p):
            seen.add(p)
            out.append(p)
    return out


def _extract_mac_names_from_text(text: str) -> List[Dict[str, str]]:
    """Best-effort extraction of (name, mac) pairs from Steam VDF-like config text."""
    results: List[Dict[str, str]] = []
    # Capture quoted key/value pairs in order.
    kv_re = re.compile(r'"([^"\\]*)"\s*"([^"\\]*)"')
    pending_name: str | None = None
    pending_mac: str | None = None
    # Track names seen near mac keys
    last_name: str | None = None
    name_keys = {"name", "friendlyname", "hostname", "computername", "devicename", "clientname", "machinename"}
    mac_keys = {"mac", "macaddress", "wakeonlanmac", "wolmac", "ethernetmac"}

    for m in kv_re.finditer(text):
        key = m.group(1).strip()
        value = m.group(2).strip()
        key_lower = key.lower()

        if key_lower in name_keys and value:
            last_name = value
            pending_name = value
        elif key_lower in mac_keys and value:
            # value may be a MAC
            try:
                mac_norm = _normalize_mac(value)
            except Exception:
                continue
            name = pending_name or last_name or f"Steam host ({mac_norm})"
            results.append({"name": name, "mac": mac_norm})
            pending_mac = None
        else:
            # Also detect raw MAC values in any value field (some formats store differently)
            if re.fullmatch(r"[0-9A-Fa-f]{2}([:\-])[0-9A-Fa-f]{2}(\1[0-9A-Fa-f]{2}){4}", value or ""):
                # only accept if key looks vaguely relevant or we have a name context
                if key_lower in mac_keys or "mac" in key_lower:
                    try:
                        mac_norm = _normalize_mac(value)
                    except Exception:
                        continue
                    name = pending_name or last_name or f"Steam host ({mac_norm})"
                    results.append({"name": name, "mac": mac_norm})

    # Fallback: find bare MACs and pair with no name (better than nothing)
    if not results:
        for m in re.finditer(r"\b([0-9A-Fa-f]{2}([:\-])[0-9A-Fa-f]{2}(?:\2[0-9A-Fa-f]{2}){4})\b", text):
            try:
                mac_norm = _normalize_mac(m.group(1))
            except Exception:
                continue
            results.append({"name": f"Steam host ({mac_norm})", "mac": mac_norm})

    # de-dupe by mac, keep first (best name)
    seen = set()
    deduped: List[Dict[str, str]] = []
    for r in results:
        if r["mac"] in seen:
            continue
        seen.add(r["mac"])
        deduped.append(r)
    return deduped


def discover_steam_hosts() -> List[Dict[str, str]]:
    """Scan Steam config files for Remote Play/WOL host candidates."""
    found: List[Dict[str, str]] = []
    for path in _candidate_steam_config_paths():
        try:
            with open(path, "r", encoding="utf-8", errors="ignore") as f:
                text = f.read()
            for item in _extract_mac_names_from_text(text):
                item["source"] = path
                found.append(item)
        except Exception as e:
            decky.logger.debug(f"Could not read {path}: {e}")

    # de-dupe by mac across files
    seen = set()
    out: List[Dict[str, str]] = []
    for item in found:
        mac = item.get("mac")
        if not mac or mac in seen:
            continue
        seen.add(mac)
        out.append({"name": item.get("name") or f"Steam host ({mac})", "mac": mac, "source": item.get("source", "")})
    return out


def _read_remoteclient_names() -> List[str]:
    """Return hostnames from Steam remoteclients.vdf (Steam Remote Play peers)."""
    names: List[str] = []
    for home in [os.environ.get("HOME"), getattr(decky, "DECKY_USER_HOME", None), "/home/deck", os.path.expanduser("~")]:
        if not home:
            continue
        p = os.path.join(home, ".steam", "steam", "config", "remoteclients.vdf")
        if not os.path.isfile(p):
            continue
        try:
            text = open(p, "r", encoding="utf-8", errors="ignore").read()
            for m in re.finditer(r'"hostname"\s*"([^"]+)"', text, re.IGNORECASE):
                name = m.group(1).strip()
                if name and name not in names:
                    names.append(name)
        except Exception:
            pass
    return names


def _resolve_steam_ip_map() -> Dict[str, str]:
    """Resolve Steam Remote Play hostnames to IPs (best-effort, bounded)."""
    steam_names = [n.strip() for n in _read_remoteclient_names() if n and n.strip()]
    steam_ip_to_name: Dict[str, str] = {}

    def _resolve_name(sn: str):
        old_timeout = socket.getdefaulttimeout()
        try:
            socket.setdefaulttimeout(0.25)
            for candidate in [sn, f"{sn}.local"]:
                try:
                    ip = socket.gethostbyname(candidate)
                    if ip:
                        return ip, sn
                except Exception:
                    continue
        finally:
            socket.setdefaulttimeout(old_timeout)
        return None

    if steam_names:
        with ThreadPoolExecutor(max_workers=min(8, len(steam_names))) as ex:
            for res in ex.map(_resolve_name, steam_names):
                if res:
                    ip, sn = res
                    steam_ip_to_name.setdefault(ip, sn)
    return steam_ip_to_name


def discover_lan_hosts() -> List[Dict[str, str]]:
    """Discover LAN neighbors (IP+MAC) via ARP/neigh table; fast, no DNS."""
    results: List[Dict[str, str]] = []
    # Prefer `ip neigh show` (local, fast)
    try:
        proc = subprocess.run(["ip", "neigh", "show"], capture_output=True, text=True, timeout=2)
        lines = proc.stdout.splitlines()
    except Exception:
        lines = []
        # fallback to /proc/net/arp
        try:
            with open("/proc/net/arp", "r", encoding="utf-8", errors="ignore") as f:
                arp = f.read().splitlines()
            for line in arp[1:]:
                parts = line.split()
                if len(parts) >= 4:
                    ip, mac = parts[0], parts[3]
                    if mac and mac != "00:00:00:00:00:00":
                        lines.append(f"{ip} dev - lladdr {mac} REACHABLE")
        except Exception:
            pass

    for line in lines:
        # example: 192.168.68.1 dev wlp0s20f3 lladdr 5c:62:8b:41:65:78 REACHABLE
        m = re.search(r"^(\S+)\s+.*\blladdr\s+([0-9a-fA-F:]{17})\b", line)
        if not m:
            continue
        ip = m.group(1)
        mac_raw = m.group(2)
        try:
            mac_norm = _normalize_mac(mac_raw)
        except Exception:
            continue
        if mac_norm.lower() == "ff:ff:ff:ff:ff:ff":
            continue
        results.append({"name": f"LAN device ({ip})", "mac": mac_norm, "ip": ip, "source": "arp", "steam_name": ""})

    # de-dupe by mac
    seen = set()
    out: List[Dict[str, str]] = []
    for item in results:
        mac = item.get("mac", "")
        if not mac or mac in seen:
            continue
        seen.add(mac)
        out.append(item)
    return out


def _sanitize_device(name: str, mac: str, ip: str, port: Any) -> Dict[str, Any]:
    name = (name or "").strip()
    if not name:
        raise ValueError("Name is required")
    mac_norm = _normalize_mac(mac)
    ip_clean = (ip or DEFAULT_IP).strip() or DEFAULT_IP
    port_clean = _sanitize_port(port or DEFAULT_PORT)
    return {
        "name": name,
        "mac": mac_norm,
        "ip": ip_clean,
        "port": port_clean,
    }


class Plugin:
    async def get_devices(self) -> List[Dict[str, Any]]:
        """Return all saved devices."""
        return _load_devices()

    async def add_device(self, name: str, mac: str, ip: str = DEFAULT_IP, port: int = DEFAULT_PORT) -> Dict[str, Any]:
        """Add a new device and persist it."""
        device = _sanitize_device(name, mac, ip, port)
        devices = _load_devices()
        device["id"] = uuid.uuid4().hex[:10]
        devices.append(device)
        _save_devices(devices)
        decky.logger.info(f"Added WOL device: {device['name']} ({device['mac']})")
        return device

    async def update_device(self, device_id: str, name: str, mac: str, ip: str = DEFAULT_IP, port: int = DEFAULT_PORT) -> Dict[str, Any]:
        """Update an existing device."""
        updated = _sanitize_device(name, mac, ip, port)
        devices = _load_devices()
        for i, dev in enumerate(devices):
            if dev.get("id") == device_id:
                updated["id"] = device_id
                devices[i] = updated
                _save_devices(devices)
                decky.logger.info(f"Updated WOL device: {updated['name']} ({updated['mac']})")
                return updated
        raise ValueError(f"Device not found: {device_id}")

    async def remove_device(self, device_id: str) -> bool:
        """Remove a device by id."""
        devices = _load_devices()
        new_devices = [d for d in devices if d.get("id") != device_id]
        if len(new_devices) == len(devices):
            return False
        _save_devices(new_devices)
        decky.logger.info(f"Removed WOL device: {device_id}")
        return True

    async def wake_device(self, device_id: str) -> Dict[str, Any]:
        """Send WOL packets to a saved device and try to confirm it woke."""
        devices = _load_devices()
        device = next((d for d in devices if d.get("id") == device_id), None)
        if not device:
            return {"ok": False, "error": "Device not found"}

        try:
            result = await _wake_with_confirmation(
                device["mac"],
                device.get("ip", DEFAULT_IP),
                device.get("port", DEFAULT_PORT),
            )
            if result.get("ok"):
                if result.get("confirmed") is True:
                    result["message"] = f"{device['name']} is awake (confirmed in {result.get('elapsed_s')}s)"
                    decky.logger.info(f"WOL confirmed for {device['name']} ({device['mac']})")
                elif result.get("confirmed") is False:
                    result["message"] = f"Wake packets sent to {device['name']}; no response after {result.get('elapsed_s')}s"
                    decky.logger.info(f"WOL sent but unconfirmed for {device['name']} ({device['mac']})")
                else:
                    result["message"] = f"Magic packet sent to {device['name']}"
                    decky.logger.info(f"WOL burst sent to {device['name']} ({device['mac']})")
            return result
        except Exception as e:
            decky.logger.error(f"Failed to send WOL packet: {e}")
            return {"ok": False, "error": str(e)}

    async def wake_mac(self, mac: str, ip: str = DEFAULT_IP, port: int = DEFAULT_PORT) -> Dict[str, Any]:
        """Send WOL packets to an arbitrary MAC address and try to confirm."""
        try:
            mac_norm = _normalize_mac(mac)
            port_clean = _sanitize_port(port or DEFAULT_PORT)
            ip_clean = (ip or DEFAULT_IP).strip() or DEFAULT_IP
            result = await _wake_with_confirmation(mac_norm, ip_clean, port_clean)
            if result.get("ok"):
                if result.get("confirmed") is True:
                    result["message"] = f"{mac_norm} is awake (confirmed in {result.get('elapsed_s')}s)"
                elif result.get("confirmed") is False:
                    result["message"] = f"Wake packets sent to {mac_norm}; no response after {result.get('elapsed_s')}s"
                else:
                    result["message"] = f"Magic packet sent to {mac_norm}"
            return result
        except Exception as e:
            decky.logger.error(f"Failed to send WOL packet: {e}")
            return {"ok": False, "error": str(e)}

    async def discover_hosts(self) -> List[Dict[str, str]]:
        """Best-effort scan of Steam config files for Remote Play/WOL hosts."""
        try:
            hosts = discover_steam_hosts()
            decky.logger.info(f"Discovered {len(hosts)} Steam host candidate(s)")
            return hosts
        except Exception as e:
            decky.logger.error(f"Host discovery failed: {e}")
            return []

    async def discover_lan_hosts(self) -> List[Dict[str, str]]:
        """Discover LAN neighbors from ARP/neigh table (returns name/ip/mac)."""
        try:
            hosts = discover_lan_hosts()
            decky.logger.info(f"Discovered {len(hosts)} LAN neighbor(s)")
            return hosts
        except Exception as e:
            decky.logger.error(f"LAN discovery failed: {e}")
            return []

    async def resolve_hostname(self, ip: str) -> str:
        """Best-effort reverse DNS lookup for a single IP (short timeout)."""
        ip = (ip or "").strip()
        if not ip:
            return ""

        def _lookup():
            old_timeout = socket.getdefaulttimeout()
            try:
                socket.setdefaulttimeout(0.4)
                name = socket.gethostbyaddr(ip)[0]
                return name or ""
            except Exception:
                return ""
            finally:
                socket.setdefaulttimeout(old_timeout)

        return await asyncio.to_thread(_lookup)

    async def get_steam_matches(self) -> List[Dict[str, str]]:
        """Resolve Steam Remote Play hostnames to IP->name matches."""
        try:
            mapping = await asyncio.to_thread(_resolve_steam_ip_map)
            return [{"ip": ip, "name": name} for ip, name in mapping.items()]
        except Exception as e:
            decky.logger.error(f"Steam match lookup failed: {e}")
            return []

    async def is_awake(self, ip: str) -> Dict[str, Any]:
        """Best-effort awake check via ping. Returns {ok, awake, reason}."""
        ip = (ip or "").strip()
        if not ip or ip == "255.255.255.255" or ip.endswith(".255"):
            return {"ok": True, "awake": False, "reason": "unknown"}

        def _ping():
            try:
                r = subprocess.run(["ping", "-c", "1", "-W", "1", ip], capture_output=True, text=True, timeout=2)
                return r.returncode == 0
            except Exception:
                return False

        awake = await asyncio.to_thread(_ping)
        return {"ok": True, "awake": bool(awake), "reason": "ping"}

    # Asyncio-compatible long-running code, executed in a task when the plugin is loaded
    async def _main(self):
        _ensure_settings_dir()
        decky.logger.info("Wake on LAN plugin loaded")

    # Function called first during the unload process
    async def _unload(self):
        decky.logger.info("Wake on LAN plugin unloaded")

    # Function called during uninstall
    async def _uninstall(self):
        decky.logger.info("Wake on LAN plugin uninstalled")
