<div align="center">

<a href="https://potacat.com"><img src="https://potacat.com/images/og-image-v2.png" alt="POTACAT — Hunt faster. Operate anywhere." width="860"></a>

# 🐱 POTACAT

### Hunt faster. Operate anywhere.

Eight live spot sources on one screen, one-click CAT tuning — then hand the whole station to your phone.

*Hunt POTA, SOTA and DX from the desk. Work SSB, CW, FT8 and SSTV from the car, the hotel, or the trailhead.*

**Free and open source · Windows · macOS · Linux · 200+ radios · Optional Cloud services**

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://potacat.com/images/main-table-dark.png">
  <img src="https://potacat.com/images/main-table-light.png" alt="The POTACAT spot table — POTA, SOTA, DX cluster and RBN spots merged into one sortable list, each row one click from a tuned radio" width="900">
</picture>

⚡ **Local hunting requires no account, API keys, or port forwarding.** **[→ Install](#-install)**

<br>

> *"I want you to know I love this platform. **It is the most awesome POTA platform I have seen.**"*
> — **K5MUL**, POTACAT Discord

### Watch it first

<a href="https://www.youtube.com/watch?v=QyjFec5rQF0">
  <img src="https://i.ytimg.com/vi/QyjFec5rQF0/hqdefault.jpg" alt="KM4ACK's video: The Free App Remote Hams Are Switching To - POTACAT" width="720">
</a>

▶️ **[The Free App Remote Hams Are Switching To - POTACAT](https://www.youtube.com/watch?v=QyjFec5rQF0)** — KM4ACK

<br>

**More videos**

<table>
<tr>
<td align="center" width="33%" valign="top">
<a href="https://www.youtube.com/watch?v=JOUWVSQPK4Y"><img src="https://i.ytimg.com/vi/JOUWVSQPK4Y/hqdefault.jpg" alt="Casey K3SBP and Jason KM4ACK discussing POTACAT" width="260"></a><br>
<sub><a href="https://www.youtube.com/watch?v=JOUWVSQPK4Y">POTACAT on KM4ACK's channel</a><br>a walkthrough of what it does and why it was built</sub>
</td>
<td align="center" width="33%" valign="top">
<a href="https://www.youtube.com/watch?v=3DuQkHkYB8w"><img src="https://i.ytimg.com/vi/3DuQkHkYB8w/hqdefault.jpg" alt="Ham Radio Tube: How To Do HF Ham Radio While Grocery Shopping" width="260"></a><br>
<sub><a href="https://www.youtube.com/watch?v=3DuQkHkYB8w">How To Do HF Ham Radio While Grocery Shopping</a><br>Ham Radio Tube</sub>
</td>
<td align="center" width="33%" valign="top">
<a href="https://www.youtube.com/watch?v=U4p4HK-u5wo"><img src="https://i.ytimg.com/vi/U4p4HK-u5wo/hqdefault.jpg" alt="Ham Radio 2.0: POTACAT - FREE Remote and Rig Control Software for your Radio" width="260"></a><br>
<sub><a href="https://www.youtube.com/watch?v=U4p4HK-u5wo">POTACAT - FREE Remote and Rig Control Software for your Radio</a><br>Ham Radio 2.0</sub>
</td>
</tr>
</table>

</div>

---

<div align="center">

**[Install](#-install) · [First Five Minutes](#-the-first-five-minutes) · [What's Inside](#-whats-inside) · [ECHOCAT](#-echocat) · [Share My Rig](#-share-my-rig) · [POTACAT Cloud](#-potacat-cloud) · [Build from Source](#-build-from-source) · [Community](#-community--support)**

[Website](https://potacat.com) · [Docs](https://potacat.com/docs) · [Discord](https://potacat.com/discord) · [Support](https://potacat.com/support.html) · [Buy me a coffee](https://potacat.com/coffee)

</div>

---

## 📻 Why POTACAT Exists

Chasing an activation used to mean three browser tabs, a cluster window, and a hand on the VFO knob.
By the time you'd read the spot, typed the frequency, and picked the right sideband, the pileup had
moved on.

POTACAT collapses all of that into one row and one click. Every major activity network — POTA, SOTA,
GMA, the DX cluster, RBN, WSJT-X — lands in the same table, de-duplicated and filtered down to the
bands you can actually work. Click the row and the radio is already there: frequency, mode, CW
offset, and a log entry pre-filled with the park reference.

Then it keeps going. The same app that drives your rig serves it to your phone, so the station
doesn't stop working when you leave the house.

> Half of it is a spot aggregator that happens to control your radio.
> The other half is your entire shack, on a screen the size of your hand.

Works with **FlexRadio**, **Icom**, **Yaesu**, **Kenwood**, **Elecraft**, **QRP Labs** — and 200+
more rigs via Hamlib. Written by **Casey, K3SBP**, shaped every week by the operators who use it,
and shipped most weeks.

---

## ⚡ Install

Download the [latest release](https://github.com/Waffleslop/POTACAT/releases/latest) for your platform.

| Platform | Installation guide |
|---|---|
| Windows 10/11 | [Installer or portable executable](INSTALL.md#windows) · x86-64 |
| macOS | [Disk image](INSTALL.md#macos) · Apple silicon or Intel |
| Linux | [AppImage, Debian or RPM package](INSTALL.md#linux) · x86-64 or ARM64 |

---

## 🕐 The First Five Minutes

1. **Set up your station.** Enter your callsign and grid square on the [welcome screen](docs/user-guide.md#first-launch).
2. **Connect a radio.** Choose **Here** for a local radio or **On another computer running POTACAT** for a remote shack. Select **No radio yet** to browse spots without rig control.
3. **Choose spot sources** from the **Spots** menu. Use the band and mode filters to narrow the list.
4. **Tune and log a contact.** With a radio connected, click a frequency in the spot table to tune. For a manual entry, select **Log**, check the reports, and press **Enter**. FT8, FT4, and FT2 spots can [start an automatic call](docs/jtcat-operator-guide.md#work-a-spotted-station).

[User guide](docs/user-guide.md) · [Radio setup](docs/radio-setup-guide.md) · [Quick reference](docs/quick-reference.md) · [Digital modes and messaging](docs/digital-modes.md) · [Troubleshooting](docs/user-guide.md#troubleshooting)

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://potacat.com/images/map-view-dark.png">
  <img src="https://potacat.com/images/map-view-light.png" alt="POTACAT map view — colour-coded spot markers by source, home QTH marker, and a great-circle arc to the station being worked" width="880">
</picture>
</div>

> *"POTACAT shines in its ability to make hunting easy, whether that's POTA, SOTA, DX or others."*
> — **K8IKO**

---

## 🎛️ What's Inside

- **📡 Eight spot sources, one table.** POTA, SOTA, GMA, DX Cluster, RBN, WSJT-X, PSKReporter and a
  DXpedition feed — merged, de-duplicated, and filtered by band, mode, distance and what you still
  need. Hide worked parks; hide anything outside your license privileges.
- **🎯 One-click QSY.** Click a spot and the rig tunes — frequency, mode and CW offset. FlexRadio
  native, Icom over USB or the network, the Elecraft K4 over the network, Zeus and Thetis SDRs over
  TCI, Hamlib, or direct serial. A **potacat://** tune link on a web page tunes the same way and
  never makes the radio transmit. The VFO window comes Large or Small, showing what you choose, and
  rig presets set TX power, RF gain and AF gain in one tap.
- **🗺️ Table, map and split views.** Sortable, resizable table; Leaflet map with per-source marker
  colours, day/night terminator, and a pop-out window driven by the same filters.
- **📻 Flex Direct.** POTACAT drives a FlexRadio all by itself — tune, listen and key CW with no
  SmartSDR running. An SWR guard aborts TX into a bad match before your finals notice.
- **🔊 FT8 built in.** [JTCAT](docs/jtcat-operator-guide.md) runs FT8, FT4 and FT2 with
  auto-sequencing, a-priori decoding and clock-sync checks. **Spot Target** watches for a
  specific station and can call it automatically. **Hunt** answers eligible CQs one contact
  at a time. JTTY adds keyboard chats with a tab per station.
- **Winlink email.** Over the internet, ARDOP, packet, or your own copy of VARA, through the
  bundled Pat. The Winlink Standard Forms (ICS-213, Winlink Check-in and the rest), templates, an
  address book, gateways ranked by propagation with your favourites starred, and a dropped link
  that says what happened and tries once more by itself. Internet mail runs on Windows, macOS and Linux; ARDOP
  and packet over the radio on Windows and Linux.
- **APRS.** A map of the stations near you, listening on your own radio on 2 m or 30 m, a
  one-click position beacon over the radio or the internet, messages, and an iGate you can turn on.
  Your beacon shows you near home, about a mile out, never at your door.
- **📬 JS8 mailbox.** Keyboard-to-keyboard when you're at the desk; a message drop that quietly
  collects `@ALLCALL` and directed traffic when you're not.
- **🌍 WSPR beacon & footprint.** Run a 1-watt beacon overnight, hop bands on a schedule, and wake
  up to a map of every receiver that actually heard you — then spend your real operating time on
  the band that was working.
- **🖼️ More digital modes.** SSTV send and receive, PSK31 with a live keyboard, FreeDV digital
  voice receive on Windows, macOS and Linux (RADE V2 and V1 and the older modes), and the Mercury HF data modem for chat
  and file transfer. No extra software to babysit.
- **📖 Logs everywhere you do.** Local ADIF always, forwarded live to Log4OM, DXKeeper, Ham Radio
  Deluxe, N3FJP / ACLog, Logger32, MacLoggerDX, HamRS, RUMlogNG, Wavelog and World Radio League,
  with uploads to LoTW, Club Log and QRZ Logbook and Cloud sync across your devices. A two-fer
  reaches your logger with every park, and the frequency is kept to the hertz. Import a POTA CSV
  for "NEW park" badges, or an ADIF log for a DXCC band/mode matrix.
- **👥 Multi-operator.** Shared shack? Each operator gets their own callsign, logbook, macros and
  watchlist on one install. Ctrl-click several spots to log a multi-op activation in one go.
- **🏁 Contest & event aware.** 13 Colonies, WRTC, America 250 — event checklists and banners show
  up on their own, tick themselves off as you log, and sync to your phone.
- **🔭 Rotators, propagation, alerts.** Rotor-EZ / RotorCard / DCU-1 control, a solar and band
  conditions panel, watchlist desktop notifications, and a scan mode that steps through filtered
  spots on a dwell timer.
- **Transmit you can trust.** Every transmission POTACAT starts has a time limit, after which the
  radio is unkeyed by every route POTACAT has. An SWR guard stops TX into a bad match, a Winlink
  gateway the radio cannot transmit on is refused before anything keys, and a tune link never keys
  the radio.
- **Six themes, the same as ECHOCAT.** POTACAT Light, She's On Frequency, POTACAT Dark, Midnight,
  Acid Burn and Miami Nights, in every window and in ECHOCAT Web, with Light, Dark or System to
  follow your computer.

### 📶 Your spots, on the panadapter

If you already stare at a waterfall all day, the spot table shouldn't be somewhere else on the
screen. Every spot POTACAT is tracking gets pushed onto the scope as a **labelled marker sitting on
the actual frequency** — you watch the band the way you already do, and the callsigns are simply
*there*, on the signals, updating as the feeds do. Click one and POTACAT does the rest.

<div align="center">
  <img src="https://potacat.com/images/flex-panadapter-spots.png" alt="Spot callsigns rendered as labelled markers on a FlexRadio panadapter, sitting on the actual signals" width="620">
</div>

Works with **SmartSDR** (FlexRadio 6000/8000), **AetherSDR**, **Thetis** for ANAN / Apache Labs /
Hermes-Lite over TCI — or your rig's own built-in panadapter.

No panadapter software? POTACAT's **Band Scope** window shows the radio's own scope, with click to
tune: the FT-710, Icom over USB or LAN, FlexRadio, the Yaesu SCU-LAN10, Zeus and Thetis over TCI,
and, newest, the Elecraft K4 and Kenwood TS-890S. It is on your phone too.

> *"AetherSDR and POTACAT is going to be a game changer. It's exciting times to be a Flex user."*
> — **N5ZC**

**[Full documentation →](https://potacat.com/docs)**

---

## 📱 ECHOCAT

### Your radio, anywhere you are.

<div align="center">
  <img src="https://potacat.com/images/phone-spots.png" alt="ECHOCAT spots screen on iPhone — POTA spots with distance, mode and a Log button" width="235">
  &nbsp;&nbsp;&nbsp;
  <img src="https://potacat.com/images/phone-vfo.png" alt="ECHOCAT VFO screen — tuning knob, tuned spot detail and a large PTT button" width="235">
</div>

<div align="center">

<a href="https://apps.apple.com/us/app/echocat-ham-radio-remote/id6766321194"><img src="https://potacat.com/images/badge-app-store.svg" alt="Download ECHOCAT on the App Store" height="44"></a> <a href="https://play.google.com/store/apps/details?id=co.cmox.echocat"><img src="https://potacat.com/images/badge-google-play.png" alt="Get ECHOCAT on Google Play" height="66"></a>

**$9.99, once.** No subscription.

</div>

The [ECHOCAT operator guide](docs/echocat-operator-guide.md) covers phone pairing, browser
access, and remote operation from a second computer. The shack computer controls the radio.

- **SSB** — Two-way audio, push-to-talk, and recorded voice macros.
- **CW** — Paddle keying with local sidetone and one-tap macros. Supported adapters include
  TinyMIDI, HaliKey MIDI, Vail Adapter, and VBand.
- **FT8 / FT4** — The shack computer decodes signals and sequences the exchange.
- **SSTV** — Send and receive images and apply callsign templates.
- **JS8 and WSPR** — Read the JS8 mailbox and review beacon spots.

> *"I'm sitting in my hotel in Boston, connected to my rig in Upstate NY, and just worked a station
> in Hungary… **it's like magic.**"* — **KD2TJU**

> *"Sitting here in a parking lot waiting on my kid to finish practice. I got a POTA, three
> different W1AWs, Uruguay, and Mexico on remote CW… **This project is amazing.**"* — **AA6C**

> *"I operated for a week from family & friends' homes and hotels. Stations I regularly talk to
> said they couldn't tell I was working remote on SSB."* — **KQ4QWH**

**Prefer a browser?** The web client built into POTACAT is free and does most of the same job over
your LAN or Tailscale.

**Have a laptop?** A second POTACAT can run your shack the way your phone does: pair it to the
station PC and its VFO window, hold to talk, FT8, JS8, SSTV, CW, voice macros and band scope all
drive the radio at home.

**No radio yet?** Listen to SDR receivers across the globe in ECHOCAT Web — no install, no account,
just **[sdr.potacat.com](https://sdr.potacat.com)**.

### How it all connects

Your shack computer is the station. Everything else is a remote.

```
                                                    ┌─▶  Your phone — ECHOCAT
                                                    │    SSB · CW · FT8 · SSTV
  Your radio  ──cable or IP──▶  Shack computer  ────┼─▶  Your laptop at the office
  any of 200+ rigs               running POTACAT    │    POTACAT as a client
                                                    └─▶  Your buddy's phone or tablet
                                                         via a Share My Rig guest pass
```

Choose a [connection to the shack](docs/echocat-operator-guide.md#choose-a-remote-connection) over
the local network, Tailscale, or POTACAT Cloud Tunnel.

---

## 🤝 Share My Rig

[Issue a Guest Pass](docs/echocat-operator-guide.md#issue-a-guest-pass) to grant another operator
temporary access. Set the operating window, license privileges, and maximum transmit power.
You can take control of the radio or cancel the pass during a session.

> *"My father-in-law in assisted living isn't doing his physical therapy like he's supposed to, so
> I'm going over the next few weeks to work with him — and **his reward is getting on the air**."*
> — **W7RTA**, POTACAT Discord

> *"Being able to limit their TX power is fantastic!!!"* — **KB2UXB**

---

## ☁️ POTACAT Cloud

[POTACAT Cloud](docs/cloud-guide.md) offers two services for operators working across locations.

- [Cloud Tunnel](docs/cloud-guide.md#connect-the-shack) provides remote access even behind carrier-grade NAT, without port forwarding.
- [Logbook Sync](docs/cloud-guide.md#upload-an-existing-log) keeps contacts synchronized across computers and provides a downloadable ADIF backup.

Local network and Tailscale access work without a Cloud subscription. See **Settings → Cloud** for account and subscription options.

---

## 🔧 Build from Source

POTACAT is open source, telemetry included — clone it, audit it, fork it. Requires
[Git](https://git-scm.com) and [Node.js 22+](https://nodejs.org).

```bash
git clone https://github.com/Waffleslop/POTACAT.git
cd POTACAT
npm install
npm run build-natives     # FT8 / JS8 / FreeDV native decoders
npm start
```

On Linux, install the build dependencies first:

```bash
sudo apt install build-essential python3 libudev-dev cmake libhamlib-utils
```

`build-natives` needs a C/C++ toolchain — Xcode Command Line Tools on macOS, Visual Studio Build
Tools on Windows (its CMake is found by itself). RADE also needs CMake: `brew install cmake` on macOS. Skipping it still runs, but FT8 falls back to a slower WASM decoder with fewer
features, and JS8 and FreeDV are unavailable.

**To package installers:**

```bash
npm run dist:win        # installer + portable
npm run dist:mac        # .dmg  (run this on a Mac)
npm run dist:linux      # AppImage + .deb + .rpm
```

Output lands in `dist/`. The `dist:*` scripts refuse to package until `build-natives` has run — a
build without the native decoders ships a broken JS8 and a degraded FT8. Set
`POTACAT_SKIP_NATIVE_CHECK=1` if you really mean to override that.

Patches welcome — see [CONTRIBUTING.md](CONTRIBUTING.md).

### 🍓 Headless / Raspberry Pi

Run POTACAT with no GUI to serve only the remote interface — ideal for a Pi sitting next to the
radio:

```bash
npm start -- --headless
```

CAT control, spots, the FT8 engine, the CW keyer and ECHOCAT all work headless.

---

## 🎓 Also from the POTACAT Workshop

<table>
<tr>
<td width="50%" valign="top">

### [MorseCAT](https://potacat.com/morsecat/)

Learn Morse code the way it's meant to be heard. An **instant character recognition** trainer for
iOS and Android: characters at full speed from day one, answers keyed on your own paddle, and a
Space Invaders clone you play by ear. **Free.**

</td>
<td width="50%" valign="top">

### [ScoutCAT](https://potacat.com/scoutcat/)

An activation planner for finding the parks and summits worth your Saturday — what's near you,
what's never been activated, and where the gaps in the map are.

</td>
</tr>
</table>

---

## 💬 Community & Support

Use Discord for setup questions and GitHub Issues for reproducible bugs. Include your POTACAT version, operating system, and radio model when reporting a connection problem.

| | |
|---|---|
| 💬 **Discord** | [potacat.com/discord](https://potacat.com/discord) |
| 📚 **Documentation** | [potacat.com/docs](https://potacat.com/docs) |
| 🛟 **Support & FAQ** | [potacat.com/support.html](https://potacat.com/support.html) |
| 📻 **Rig setup guides** | [potacat.com/radios.html](https://potacat.com/radios.html) |
| 🐛 **Bug reports** | [GitHub Issues](https://github.com/Waffleslop/POTACAT/issues) |
| 📝 **Changelog** | [Releases](https://github.com/Waffleslop/POTACAT/releases) |
| ☕ **Support development** | [potacat.com/coffee](https://potacat.com/coffee) |

**Your data stays yours.** Logs live in a local ADIF file on your machine. Anonymous usage statistics are on by default
(turn them off on the Welcome screen or in Settings > Display) and [published publicly](https://telemetry.potacat.com/stats) — what you see there is
everything that gets collected. Full
[privacy policy and terms](https://potacat.com/privacy-terms.html).

> *"I'd been wondering whether this could be integrated into POTACAT — and a few days later you
> release that feature. Amazing."* — **DA2PK**

> *"I love this stuff! 77 years old in ABQ, NM."* — **N2GJ**

---

## ⚖️ License

POTACAT is licensed under the **[GNU General Public License v3.0](LICENSE)** or later, because it
incorporates the JS8 modem from
[JS8Call-improved](https://github.com/JS8Call-improved/JS8Call-improved). Files written for POTACAT
carry an `SPDX-License-Identifier: Apache-2.0` header and are additionally available under the
[Apache License 2.0](LICENSES/Apache-2.0.txt) from the copyright holder; the combined work you
download is GPLv3. See [`NOTICE`](NOTICE).

**"POTACAT" and "ECHOCAT" are trademarks of Casey Stanton.** The license covers the source code,
not the names — see [TRADEMARKS.md](TRADEMARKS.md). If you fork and redistribute a modified build,
please give it a different name.

ECHOCAT mobile is a separate, independent program that talks to POTACAT over a documented network
protocol and contains no GPL code.

<details>
<summary><strong>Third-party software</strong></summary>

<br>

The JS8 modem is compiled in from JS8Call-improved (GPLv3), vendored under
[`third_party/js8call/`](third_party/js8call/). Other GPL tools ship as **separate executables**
invoked over a process boundary. See [`NOTICE`](NOTICE) for the full list.

- [Hamlib](https://hamlib.github.io/) `rigctld` for radio control —
  [GPLv2](https://www.gnu.org/licenses/old-licenses/gpl-2.0.html); source at
  [github.com/Hamlib/Hamlib](https://github.com/Hamlib/Hamlib).
- `wsprd` WSPR decoder (K1JT / K9AN, WSJT Development Group) —
  [GPLv3](https://www.gnu.org/licenses/gpl-3.0.html); bundled as a standalone binary, not linked.
  See [`third_party/wsprd/`](third_party/wsprd/).
- POTACAT Cloud's optional tunnel uses Cloudflare's
  [`cloudflared`](https://github.com/cloudflare/cloudflared).

</details>

---

<div align="center">

### Ready to chase some parks?

**[⬇ Download POTACAT](https://github.com/Waffleslop/POTACAT/releases/latest)** · **[Join the Discord](https://potacat.com/discord)** · **[Buy me a coffee](https://potacat.com/coffee)**

<br>

> *"Just worked pota station in **alaska over the northpole** now. found him tnx to potacat 🙂"*
> — **LB3AG**

<br>

<sub>73, Casey **K3SBP** · Built for the ham radio community</sub>

`/\_/\  meow  /\_/\`

</div>
