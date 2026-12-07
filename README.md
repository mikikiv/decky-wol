# Decky Wake on LAN

A [Decky Loader](https://github.com/SteamDeckHomebrew/decky-loader) plugin for the Steam Deck that lets you wake computers on your local network using Wake-on-LAN (WOL) magic packets.

## Features

- Save a list of computers (name, MAC address, broadcast/IP, port)
- Wake any saved computer with one tap from the Decky side menu
- Edit or remove saved computers
- Discover devices on your LAN (steam hostname matching, cached results)
- Shows whether a saved computer is awake (best-effort ping) and when status was last checked
- WOL delivery to multiple targets: global broadcast, configured broadcast, `/24` directed broadcast, unicast host IP, UDP ports `9` and `7`
- Wake confirmation: retries every 3s for up to 30s and listens for the host announcing itself (gratuitous ARP/DHCP), falling back to a blind burst when raw sockets are unavailable
- Apps like this do no background polling: status checks run only when you open the panel or press Wake

## Requirements

- Steam Deck (or any Decky Loader compatible device)
- [Decky Loader](https://github.com/SteamDeckHomebrew/decky-loader) installed
- Target computer(s) configured for Wake-on-LAN:
  - WOL enabled in BIOS/UEFI (and OS/network adapter settings)
  - Connected via Ethernet (Wi-Fi WOL is unreliable/unsupported on many systems)
  - The Steam Deck must be on the same local network

## Usage

1. Open the Decky menu (`...` button) and select **Wake on LAN**.
2. Click **Add computer**.
3. Enter:
   - **Name**: a friendly name (e.g. `Gaming PC`)
   - **MAC address**: the target machine's NIC MAC (e.g. `AA:BB:CC:DD:EE:FF`)
   - **Broadcast / IP address**: usually `255.255.255.255` (default). You can also use a subnet broadcast like `192.168.1.255` or the machine's last known IP.
   - **Port**: usually `9` (default). Some setups use `7`.
4. Tap **Wake <name>** to send the magic packet.

## Development

This plugin follows the structure of the official [decky-plugin-template](https://github.com/SteamDeckHomebrew/decky-plugin-template).

### Prerequisites

- Node.js 16.14+ and `pnpm`
- (Optional) [decky-cli](https://github.com/SteamDeckHomebrew/cli) for building/deploying

### Install & build

```bash
pnpm install
pnpm run build
```

The frontend bundle is emitted to `dist/index.js`.

### Deploy to a Steam Deck (manual)

Copy the plugin folder to the Decky plugins directory on your Deck (default):

```bash
# Example (adjust user/host as needed)
scp -r ./decky-wol deck@steamdeck.local:~/homebrew/plugins/
```

Then restart Decky Loader or reload plugins from the Decky settings.

### Deploy with decky-cli

If you have `decky-cli` configured:

```bash
decky plugin build
decky plugin deploy
```

(See the decky-cli docs for host configuration.)

## Project structure

```text
decky-wol/
├── main.py            # Python backend (WOL + settings persistence)
├── plugin.json        # Decky plugin metadata
├── package.json       # Frontend dependencies/build scripts
├── rollup.config.js   # Rollup build config (via @decky/rollup)
├── tsconfig.json      # TypeScript config
├── src/
│   └── index.tsx      # Frontend UI (Decky side panel)
└── dist/              # Built frontend bundle (generated)
```

## How it works

The Python backend builds a standard Wake-on-LAN magic packet (6 bytes of `0xFF` followed by the target MAC address repeated 16 times) and sends it as a UDP broadcast. Saved devices are stored in Decky's plugin settings directory as `devices.json`.

## Notes / Troubleshooting

- **Nothing wakes up**: confirm WOL is enabled in BIOS/UEFI and in the OS NIC settings; disable "Deep Sleep"/ERP power saving modes that cut NIC power.
- **Different subnet/VLAN**: WOL broadcasts may not cross routers. Use a directed broadcast or configure your network accordingly.
- **MAC format**: accepted formats include `AA:BB:CC:DD:EE:FF`, `AA-BB-CC-DD-EE-FF`, and `AABBCCDDEEFF`.
- **Steam Deck sleep**: the Deck cannot send packets while asleep; wake the Deck first.

## License

BSD-3-Clause (see [LICENSE](LICENSE)).
