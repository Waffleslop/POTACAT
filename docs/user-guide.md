# POTACAT User Guide

[Installation](../INSTALL.md) · [Radio setup](radio-setup-guide.md) · [Quick start](#quick-start) · [Quick reference](quick-reference.md) · [Troubleshooting](#troubleshooting)

[Join the Discord](https://discord.gg/cuNQpES38C) · [Support POTACAT](https://buymeacoffee.com/potacat) · [Website](https://potacat.com)

---

## Table of Contents

- [Getting Started](#getting-started)
  - [Installation](#installation)
  - [First Launch](#first-launch)
- [Quick Start](#quick-start)
- [Hunter Mode](#hunter-mode)
  - [Spot Table](#spot-table)
  - [Map View](#map-view)
  - [Split View](#split-view)
  - [Pop-out Windows](#pop-out-windows)
- [JTCAT — FT8, FT4, and FT2](jtcat-operator-guide.md)
- [Digital modes and messaging](digital-modes.md)
  - [WSPR](digital-modes.md#wspr), [PSK31](digital-modes.md#psk31), [JTTY](digital-modes.md#jtty), and [MSK144](digital-modes.md#msk144)
  - [JS8](digital-modes.md#js8), [SSTV](digital-modes.md#sstv), and [FreeDV](digital-modes.md#freedv)
  - [APRS](digital-modes.md#aprs), [Winlink Mail](digital-modes.md#winlink-mail), and [Mercury](digital-modes.md#mercury-hf-data)
- [ECHOCAT remote operation](echocat-operator-guide.md)
  - [Pair a phone or tablet](echocat-operator-guide.md#pair-a-phone-or-tablet)
  - [Open ECHOCAT Web](echocat-operator-guide.md#open-echocat-web)
  - [Connect a second desktop](echocat-operator-guide.md#connect-a-second-desktop)
- [POTACAT Cloud](cloud-guide.md)
  - [Cloud Tunnel](cloud-guide.md#connect-the-shack)
  - [Logbook Sync](cloud-guide.md#upload-an-existing-log)
  - [Backup and recovery](cloud-guide.md#backup-and-recovery)
- [Activator Mode](#activator-mode)
  - [Starting an Activation](#starting-an-activation)
  - [Logging Contacts](#logging-contacts)
  - [Multi-Park Activations](#multi-park-activations)
  - [Exporting ADIF](#exporting-adif)
- [Spot Sources](#spot-sources)
  - [POTA](#pota)
  - [SOTA](#sota)
  - [WWFF & LLOTA](#wwff--llota)
  - [DX Cluster](#dx-cluster)
  - [Reverse Beacon Network (RBN)](#reverse-beacon-network-rbn)
  - [FreeDV / PSKReporter](#freedv--pskreporter)
  - [WSJT-X](#wsjt-x)
  - [DX Expeditions](#dx-expeditions)
- [Filters](#filters)
  - [Band & Mode](#band--mode)
  - [Region](#region)
  - [Hide Worked Parks](#hide-worked-parks)
  - [Hide Out-of-Privilege](#hide-out-of-privilege)
  - [Watchlist](#watchlist)
  - [Max Spot Age](#max-spot-age)
- [Radio Setup](#radio-setup)
  - [Connection types](radio-setup-guide.md)
  - [Switching rigs](#switching-rigs)
  - [Tested radios](radio-setup-guide.md#tested-radios)
  - [SmartSDR Panadapter Spots](#smartsdr-panadapter-spots)
  - [TCI Panadapter Spots](#tci-panadapter-spots)
- [QSO Logging](#qso-logging)
  - [Log Dialog](#log-dialog)
  - [Quick Log](#quick-log)
  - [ADIF File](#adif-file)
  - [Logbook Forwarding](#logbook-forwarding)
  - [Pop-out QSO Logbook](#pop-out-qso-logbook)
- [Tracking & Enrichment](#tracking--enrichment)
  - [Parks Worked](#parks-worked)
  - [DXCC Tracker](#dxcc-tracker)
  - [QRZ Lookup](#qrz-lookup)
  - [DX Expedition Tracking](#dx-expedition-tracking)
- [CW Keyer](#cw-keyer)
- [Scan Mode](#scan-mode)
- [Keyboard Shortcuts](#keyboard-shortcuts)
- [Settings Reference](#settings-reference)
- [Troubleshooting](#troubleshooting)
  - [Radio control and audio](radio-setup-guide.md#radio-troubleshooting)
  - [JTCAT](jtcat-operator-guide.md#troubleshooting)
- [Community & Support](#community--support)

---

## Getting Started

### Installation

The [installation guide](../INSTALL.md) lists downloads and installation steps for [Windows](../INSTALL.md#windows), [macOS](../INSTALL.md#macos), and [Linux](../INSTALL.md#linux).

### First Launch

Enter your callsign and Maidenhead grid square (for example, `FN20jb`). POTACAT uses the grid for distance, heading, and your position on the map. If you leave it blank, you can add it later in **Settings → Station**.

Choose a theme, review **Usage Statistics**, and select **Next**.

Under **Where is your radio?**, choose the option that matches your station.

| Option | When to use it |
|--------|----------------|
| **Here** | The radio connects directly to this computer or shares its local network. Select the model, configure the connection, and choose **Save and check it**. The check verifies radio control and receive audio without transmitting. |
| **On another computer running POTACAT** | Another computer controls the radio. Select a shack on the local network, sign in to POTACAT Cloud, or paste a [desktop pairing link](echocat-operator-guide.md#connect-a-second-desktop). |
| **No radio yet** | Browse live spots without rig control. Add a radio later in **Settings → Radio**. |

Press **F11** to reopen the welcome screen.

---

## Quick Start

For FT8, FT4, or FT2, see the [JTCAT operator guide](jtcat-operator-guide.md). Selecting a digital spot in one of these modes can arm an automatic call.

For a manually logged contact in **Hunter** mode, connect your radio and follow these steps.

1. **Tune** from the table by clicking the spot’s frequency. On the map, select a marker and click the frequency in the popup.
2. **Log** the contact from the spot row or map popup. POTACAT fills in the callsign, frequency, mode, and band.
3. Check the signal reports and press **Enter** to save the QSO.

For an unspotted contact, press **Ctrl+L** to open the [log dialog](#log-dialog).

---

## Hunter Mode

Hunter is the default view. It displays live spots from enabled sources in a table, on a map, or in both panes side by side.

### Spot Table

The main table shows one row per spot with these columns (right-click any column header to show/hide columns):

| Column | Description |
|--------|-------------|
| Log | Click to open the log dialog for this contact |
| Callsign | Activator's callsign (click to open QRZ page, hover for operator name) |
| Operator | Operator's name (from QRZ lookup) |
| Freq (kHz) | Frequency — click the row to tune your radio here |
| Mode | CW, SSB, FT8, FT4, FM, RTTY, FreeDV |
| Source | POTA, SOTA, WWFF, LLOTA, DXC, RBN, PSKR, WSJT, DXP |
| Ref | Park or summit reference (e.g. K-1234, W6/CT-001) |
| Name | Park or summit name |
| State | US state or DX entity |
| Grid | Maidenhead grid square |
| Dist | Distance from your QTH in miles or km |
| Heading | Beam heading from your QTH in degrees |
| Age | Time since the spot was posted (e.g. "5m", "1h 30m") |
| Comments | Spot comment text |
| Skip | Toggle to skip this spot during scan |

**Column widths** are resizable — drag the border between column headers. Widths are saved automatically.

**Sorting** — Click any column header to sort. Click again to reverse. Sort state is preserved across sessions.

**Color coding** — Rows are tinted by source: green for POTA, orange for SOTA, purple for DX Cluster. Spots for new (unworked) parks show a green border and "NEW" badge when you have parks worked data loaded.

**Watchlist stars** — Spots matching your watchlist callsigns show a star icon.

**WSJT-X decodes** — When WSJT-X Mode is on, a decode indicator appears on rows where POTACAT hears the activator in WSJT-X.

### Map View

Toggle between Table and Map using the view buttons in the toolbar.

The map uses dark OpenStreetMap tiles and shows:

- **Your QTH** as a home marker
- **POTA activators** as green markers with park info popups
- **SOTA activators** as orange markers
- **DX Cluster spots** as purple markers (positioned via cty.dat country database)
- **Tune arcs** — great-circle lines from your QTH to the selected spot
- **Band activity heatmap** — a color bar at the bottom showing spot density per band (enable in Settings → Display)

Click any marker to see spot details in a popup. Click the frequency in the popup to tune. The map remembers your zoom level and center position.

### Split View

Turn on **Settings → Display → Enable split view** and choose a **Split Layout**. Select both **Table** and **Map** in the toolbar. Drag the divider to resize the panes. POTACAT saves the layout.

### Pop-out Windows

POTACAT supports detachable pop-out windows:

- **Pop-out Map** — Click the ↗ button in the view toolbar. Opens the map in its own resizable window with full functionality (markers, popups, tune arcs, Log button). Remembers position and size.
- **Pop-out Spots** — In Activator mode, click the pop-out button in the activator toolbar to detach the hunter spots table into a separate window.
- **Pop-out QSO Logbook** — Press **F2** or click the Logbook toolbar button. See [Pop-out QSO Logbook](#pop-out-qso-logbook).

Pop-out windows sync theme (dark/light) with the main window and auto-reopen if they were open when you last closed POTACAT.

---

## Activator Mode

Switch to Activator mode from the Settings quick dropdown in the toolbar, or in Settings → App Mode.

Activator mode replaces the hunter table with a streamlined interface for running a POTA/SOTA/WWFF activation.

### Starting an Activation

1. **Enter your park reference** (e.g. `K-1234`) in the park input field — autocomplete helps you find parks
2. **Set your frequency** — type it or let POTACAT read it from your radio via CAT
3. **Select your mode** (CW, SSB, FT8, etc.)
4. Click **Start Activation**

A timer starts counting your activation time. Your contact count is displayed prominently.

### Logging Contacts

The quick-log form at the top has:
- **Callsign** — type the hunter's callsign
- **RST Sent / Received** — split-digit input boxes with auto-advance (or single-field N1MM-style if enabled in Settings)
- **Hunter Park** — if the hunter is also at a park (park-to-park QSO), enter their reference
- **Operator name** — auto-filled from QRZ lookup

Press **Enter** or click **Log** to save. The contact appears in the activation log table below.

Use **Alt+R** to reload the last contact into the form (handy for correcting mistakes).

### Multi-Park Activations

If you're activating multiple parks from the same location (two-fer, three-fer), press **Ctrl+M** to open the Multi-Park dialog. Add additional park references and all your contacts will be logged for each park.

### Exporting ADIF

Click **Export ADIF** in the activator toolbar to save your activation log as an ADIF file for upload to pota.app or sotadata.org.uk. For multi-park activations, you can export per-park or combined.

The activator toolbar also has buttons for:
- **Map** — show your park location on a map
- **Past activations** — view your previous activations at this park
- **Spots** — toggle the hunter spot table below the activator view (split view)
- **Logbook** (F2) — open the pop-out QSO logbook

---

## Spot Sources

Toggle sources on and off from the **Spots dropdown** in the toolbar (the funnel icon) or in Settings → Spots → Spot Sources.

### POTA

Parks on the Air spots from the [POTA API](https://api.pota.app). Refreshed automatically (default every 60 seconds, configurable). Green markers on the map.

[Import your Parks Worked CSV](#parks-worked) to identify new parks and filter out previous contacts.

**Stats overlay:** When parks data is loaded, click the Stats button in the status bar to see your Parks Worked count, Total QSOs, unique locations, and how many new-to-you parks are on the air right now.

### SOTA

Summits on the Air spots from the SOTA API. Orange markers on the map positioned at summit coordinates.

### WWFF & LLOTA

World Wide Flora & Fauna and Lighthouses on the Air spots. These are additional park/award programs that pull from their respective APIs.

### DX Cluster

Live DX spots streamed via telnet from DX cluster nodes. POTACAT supports up to **3 simultaneous cluster connections**.

**Setup:**
1. Enable DX Cluster in Settings → Spots → Spot Sources
2. Enter your callsign (required for cluster login)
3. Choose from 13 preset nodes (W3LPL, VE7CC, DXUSA, NC7J, K1TTT, and more) or add a custom node
4. Optionally add a second and third node for broader coverage

DX Cluster spots appear with a purple left border in the table and purple markers on the map. Location is resolved from the callsign using the bundled cty.dat country database.

**DX Command Bar:** When DX Cluster is enabled, a command bar appears below the table. Use it to self-spot or spot other stations on the cluster. Enter a callsign, frequency, and optional comment, then click Send.

**Spotting on the cluster:** The Log dialog includes a "Spot on DX Cluster" checkbox for non-park contacts. Press **Ctrl+R** for quick re-spotting with template variables.

### Reverse Beacon Network (RBN)

The RBN shows where your CQ calls (and watchlist callsigns) are being heard by the worldwide skimmer network.

**Setup:**
1. Enable RBN in Settings → Spots → Spot Sources
2. Enter your callsign

A dedicated **RBN view** appears in the view toolbar. It shows a map with band-colored circle markers (sized by SNR), a spot table, and a dynamic legend. Filters for band and max age are available at the top.

### FreeDV / PSKReporter

See [FreeDV reception](digital-modes.md#freedv) to decode voice from a spot. POTACAT retrieves FreeDV spots from PSKReporter. Polls every 5 minutes (with automatic backoff on server errors). Coral-colored spots in the table and map.

Hover over the FreeDV checkbox in the Spots dropdown to see a countdown to the next poll.

### WSJT-X

For POTACAT’s built-in decoder, open [JTCAT](jtcat-operator-guide.md). The settings below apply to the separate WSJT-X application.

Enable **WSJT-X Mode** in **Settings → Spots → Spot Sources**. WSJT-X controls the radio. POTACAT receives decodes over UDP and marks matching spots in the table.

Match **UDP Port** to the server port in **WSJT-X → Settings → Reporting** (default `2237`). Enable **Accept UDP requests** in WSJT-X. In POTACAT, you can enable **Highlight POTA activators in WSJT-X** and **Auto-log WSJT-X QSOs to POTACAT** independently.

### DX Expeditions

POTACAT checks the [Club Log](https://clublog.org) DX expedition database and marks active expeditions with a **DXP** badge. DX expedition spots are pinned to the top of the table and shown with a red/gold marker on the map.

---

## Filters

### Band & Mode

Use the **Band** and **Mode** dropdowns in the toolbar to filter spots:

- **Bands:** All, 160m, 80m, 60m, 40m, 30m, 20m, 17m, 15m, 12m, 10m, 6m
- **Modes:** All, CW, SSB, FT8, FT4, FM, RTTY, FreeDV

The default view shows 20m CW. These filters apply to both the table and map views.

### Region

Filter spots by continent using the **Region** dropdown: All, AF (Africa), AS (Asia), EU (Europe), NA (North America), OC (Oceania), SA (South America).

### Hide Worked Parks

Available in the Spots dropdown when you have parks worked data loaded. Hides spots for parks you've already activated or hunted.

### Hide Out-of-Privilege

Hides spots on frequencies outside your license privileges. Set your license class in Settings → Station (or the welcome screen) to enable this.

### Watchlist

Enter comma-separated callsigns in Settings → Spots → Spot Filters → Watchlist. Spots matching these callsigns show a star icon in the table.

**Notifications:** Enable pop-up and/or sound notifications for watchlist matches in Settings → Spots → Spot Filters. Configure auto-dismiss duration.

### Max Spot Age

Set in Settings → Spots → Spot Filters. Spots older than this value (in minutes) are hidden. Set to 0 for no limit.

---

## Radio Setup

Use the [radio setup guide](radio-setup-guide.md) to choose a connection, [configure audio and PTT](radio-setup-guide.md#audio-and-ptt), and [verify the station](radio-setup-guide.md#verify-the-station). For example settings, see [tested radios](radio-setup-guide.md#tested-radios).

### Switching rigs

Save a profile for each radio or connection. To switch profiles, select the CAT indicator in the status bar and choose a rig.

### SmartSDR Panadapter Spots

Enable **Show spots on the panadapter** in the [FlexRadio profile](radio-setup-guide.md#flexradio-smartsdr).

Under **Settings → Spots → Panadapter & Bandscope**, keep **Sync with Spot Table View** enabled to follow the table’s sources. Clear it to choose separate sources for the panadapter, TCI, and bandscope.

### TCI Panadapter Spots

Under **Settings → Spots → Panadapter & Bandscope**, enable **Push spots to Thetis/TCI panadapter**. Match the host and port to the TCI server (default `127.0.0.1:50001`). Set **Max spot age** in minutes or use `0` for no limit.

---

## QSO Logging

### Log Dialog

Select **Log** on a spot row or map popup. POTACAT fills in the callsign, frequency, mode, band, and any park or summit reference. QRZ lookup can supply the operator’s name.

Check the sent and received RST reports and TX power. The power field uses your default from Settings. For non-park contacts, **Spot on DX Cluster** is available in the dialog. Press **Enter** to save.

### Quick Log

Press **Ctrl+L** to log a contact without a spot.

### ADIF File

QSOs are saved to a local ADIF file. Set the file path in Settings → Logging. Each QSO is appended as a standard ADIF record with fields including CALL, FREQ, MODE, BAND, RST_SENT, RST_RCVD, QSO_DATE, TIME_ON, OPERATOR, TX_PWR, SIG_INFO (park ref), and QRZ-derived fields (NAME, STATE, CNTY, GRIDSQUARE, COUNTRY).

For multiple computers, see [Cloud logbook sync](cloud-guide.md#sync-a-second-computer). To save an ADIF copy from Cloud, see [Backup and recovery](cloud-guide.md#backup-and-recovery).

### Logbook Forwarding

POTACAT can forward QSOs in real-time to external logging software:

| Logbook | Protocol | Default Port |
|---------|----------|:------------:|
| Log4OM 2 | UDP ADIF | 2237 |
| N1MM Logger+ | UDP ADIF | 2333 |
| N3FJP | TCP XML-wrapped ADIF | 1100 |
| Ham Radio Deluxe | UDP ADIF | 2333 |
| DXKeeper | TCP `externallog` | 52001 |

Enable in Settings → Logging → Send to Logbook. Select your logger and configure the host/port.

### Pop-out QSO Logbook

Press **F2** or click the **Logbook** button in the toolbar to open a detachable logbook window showing all your logged QSOs.

Features:
- **Search** across all fields
- **Sortable columns** (click headers)
- **Inline edit** — click any cell to modify
- **Delete** — two-click delete (click once to confirm, click again to remove)
- **Export ADIF** — save your entire log
- **Real-time updates** — new QSOs appear instantly via toast notifications
- **Stats footer** — total QSO count and session summary

---

## Tracking & Enrichment

### Parks Worked

1. Open [POTA statistics](https://pota.app/#/user/stats) and select **Export CSV** under **Hunted Parks**.
2. In **Settings → Spots → Spot Sources**, select **Browse** beside **POTA Parks Worked CSV** and choose the exported file.

POTACAT uses the imported history in the spot table and statistics overlay.

- New (unworked) parks show a **green border** and **"NEW" badge** on table rows
- The **Hide worked parks** filter removes already-worked parks from the table
- The **Stats overlay** (status bar button) shows your progress

### DXCC Tracker

Enable the DXCC Tracker in the Spots dropdown → Events & Awards → check **DXCC Tracker**, then click **Board**.

The tracker shows a band × entity matrix of your worked DXCC entities. It reads from your POTACAT logfile (no separate ADIF import needed).

Features:
- Band and mode filter dropdowns
- Entity count and DXCC Challenge score (total band-entity slots)
- **"DXCC!"** badge when you reach 100+ entities

### QRZ Lookup

If you enter your QRZ credentials in Settings → Station, POTACAT enriches spots with operator names, grid squares, state, county, and country from QRZ.

- **Hover tooltip** — hover over a callsign in the table to see the operator's name
- **Nickname preference** — POTACAT uses the QRZ nickname field when available (e.g. "Bob" instead of "Robert")
- **Log dialog** — the operator name is shown in a read-only field

### DX Expedition Tracking

POTACAT checks Club Log for active DX expeditions. Matched spots receive:
- A **DXP** source badge
- **Pinned-to-top** positioning in the table
- A **red/gold map marker**

Active events are shown in the Spots dropdown → Events & Awards section with a track/progress button.

---

## CW Keyer

POTACAT includes a built-in CW keyer for FlexRadio users with a MIDI paddle (e.g. HaliKey).

**Setup:**
1. Enable CW Keyer in Settings → CW Keyer
2. Select your **Keyer Mode**: Iambic B, Iambic A, or Straight key
3. Set your **Speed** (WPM)
4. Click **Refresh** to detect MIDI devices, then select yours
5. Use the **Learn** buttons to map dit and dah MIDI notes from your paddle
6. Enable **Local sidetone** and adjust pitch/volume

**How it works:** POTACAT reads MIDI paddle events via the Web MIDI API, runs an Iambic keyer state machine, and sends `cw key` commands directly to your FlexRadio via the SmartSDR TCP API. This preserves your exact fist timing — no buffering.

**CW status:** The CW pill in the status bar shows keyer state. Click it for a popover with volume and WPM controls. The sidetone requires one click anywhere in the app to unlock (browser audio policy).

---

## Scan Mode

Select **Scan** in the toolbar. **Space** also toggles scanning unless assigned to remote PTT.

Scan automatically tunes through all visible (filtered) spots, dwelling on each for a configurable time (Settings → Tuning → Scan Dwell Time, default 7 seconds).

- The current scan row is highlighted and auto-scrolled into view
- **Skip** individual spots by checking the Skip column — scan will skip those frequencies
- Select **Stop** to hold the current frequency

---

## Keyboard Shortcuts

Press **F1** in the main window for shortcut help. The [quick reference](quick-reference.md#keyboard-shortcuts) lists the keys for tuning, logging, scanning, and display size, including macOS alternatives.

---

## Settings Reference

Select **Settings** in the toolbar.

### Station

| Setting | Description |
|---------|-------------|
| My Callsign | Your callsign — used for DX Cluster login, RBN, logging, and OPERATOR field |
| QTH Grid Square | Maidenhead locator for distance/heading calculations |
| QRZ Lookup | Username and password for QRZ XML data (operator name, grid, state, country) |
| Distance Unit | Miles or kilometers |
| License Class | US (Technician/General/Advanced/Extra) or Canadian (Basic/Honours) — for out-of-privilege filter |

### Radio

Add, edit, or delete rig profiles in **Settings → Radio**. See [Switching rigs](#switching-rigs).

### Spot Sources

| Setting | Description |
|---------|-------------|
| POTA | Enable POTA spots + parks CSV import |
| SOTA | Enable SOTA spots |
| WWFF | Enable WWFF spots |
| LLOTA | Enable LLOTA spots |
| DX Cluster | Enable telnet cluster (up to 3 nodes, 13 presets + custom) |
| Show Beacons | Include beacon spots from DX Cluster |
| DX Command Bar | Show the DX spotting command bar below the table |
| RBN | Enable Reverse Beacon Network view |
| WSJT-X | UDP port, highlight activators, auto-log |
| FreeDV | PSKReporter FreeDV spots |
| Panadapter & Bandscope | [Spot sources](#smartsdr-panadapter-spots) and [TCI server settings](#tci-panadapter-spots) |

### Spot Filters

| Setting | Description |
|---------|-------------|
| Max Spot Age | Hide spots older than this (minutes, 0 = no limit) |
| Refresh Interval | POTA/SOTA poll interval in seconds (default 60) |
| Hide Out-of-Band | Hide spots outside your license privileges |
| Hide Already-Worked | Hide spots for stations you've already worked |
| Watchlist | Comma-separated callsigns to highlight with a star |
| Notifications | Pop-up and/or sound alerts for watchlist matches + auto-dismiss duration |

### Tuning

| Setting | Description |
|---------|-------------|
| Scan Dwell Time | Seconds per frequency during scan (default 7) |
| CW XIT Offset | Hz offset for CW spots (range -999 to +999) |
| CW/SSB/Digital Filter Width | Filter bandwidth in Hz sent to the radio when tuning |
| Enable Split Mode | Tune using split (VFO B) for certain modes |
| Tune Confirmation Sound | Audio feedback when tuning completes |

### Antenna

| Setting | Description |
|---------|-------------|
| Show Beam Heading | Display heading column and tune arc on map |
| PstRotator | Enable rotor control via PstRotator (host/port, default port 12040) |

### Logging

| Setting | Description |
|---------|-------------|
| Enable QSO Logging | Master toggle for logging |
| ADIF Path | Where to save the log file |
| Import Log | Import an existing ADIF file |
| Default TX Power | Pre-filled power in the log dialog |
| N1MM-style RST | Single-field RST input instead of split digits |
| Send to Logbook | Forward QSOs to Log4OM / DXKeeper / N1MM+ / N3FJP / HRD |

### Events & Awards

| Setting | Description |
|---------|-------------|
| Active Events | List of currently tracked events |
| DXCC Tracker | Enable the DXCC board view |

### Display

| Setting | Description |
|---------|-------------|
| Dark/Light Mode | Toggle app theme |
| Color Rows by Source | Tint table rows by spot source |
| Solar Propagation | Show SFI/A/K indices in the status bar |
| Band Activity Heatmap | Show band activity bar on the map |
| Split View | Enable side-by-side table + map |
| Split Layout | Side-by-side or stacked |

### CW Keyer

| Setting | Description |
|---------|-------------|
| Enable | Master toggle |
| Keyer Mode | Iambic B, Iambic A, or Straight key |
| Speed (WPM) | Keying speed |
| Swap Paddles | Reverse dit/dah |
| MIDI Device | Select your paddle's MIDI device |
| Dit/Dah Note | Map MIDI notes with Learn buttons |
| Local Sidetone | Enable/disable sidetone with pitch and volume controls |

### About

| Setting | Description |
|---------|-------------|
| Disable automatic updates | Skip the update check at startup |
| Verbose CAT Log | Show raw CAT commands in a slide-out panel (for debugging) |

---

## Troubleshooting

### Radio won't connect

Start with the [radio troubleshooting table](radio-setup-guide.md#radio-troubleshooting) for a red CAT indicator, a missing port, a dial that fails to follow, or a failed connection test.

For audio problems, check [receive and transmit routing](radio-setup-guide.md#audio-problems). If the waterfall shows signals but no stations decode, see [JTCAT troubleshooting](jtcat-operator-guide.md#troubleshooting).

### Remote access and Cloud

- [Phone pairing, browser access, and remote audio](echocat-operator-guide.md#troubleshooting)
- [Cloud Tunnel status and connection errors](cloud-guide.md#tunnel-troubleshooting)
- [Missing contacts on another computer](cloud-guide.md#sync-a-second-computer)

### Spots not appearing

- Check that at least one source is enabled in the Spots dropdown
- Verify your internet connection
- Check band/mode/region filters — try setting all to "All"
- Check the Max Spot Age filter (set to 0 for no limit)

### SmartScreen blocks the installer

See [Windows installer troubleshooting](../INSTALL.md#if-windows-blocks-the-installer).

### DX Cluster won't connect

- Enter your callsign in Settings → Station (required for cluster login)
- Verify the cluster node is reachable (some nodes may be down)
- Check your firewall isn't blocking outbound telnet connections
- Connection status pills at the top of Settings show live status

### WSJT-X Mode not working

**CAT: off** is expected while WSJT-X controls the radio. Select the amber **WSJT-X Mode** indicator to check communication. To return control to POTACAT, select **Turn off WSJT-X Mode**.

If decodes are missing, check the [UDP settings](#wsjt-x). Start WSJT-X first, then POTACAT, then any external logger.

### CW Keyer not producing audio

- Click anywhere in the POTACAT window first — the browser audio policy requires a user gesture to start audio
- Verify your MIDI device is detected (click Refresh in CW Keyer settings)
- Check the sidetone volume is not at zero

---

## Community & Support

**Website:** [potacat.com](https://potacat.com)

**Discord:** Join the community at [discord.gg/cuNQpES38C](https://discord.gg/cuNQpES38C) — get help, share your setup, request features, and chat with other POTACAT users.

**Support development:** If POTACAT helps you chase parks, consider supporting the project at [buymeacoffee.com/potacat](https://buymeacoffee.com/potacat).

**Report bugs:** [github.com/Waffleslop/POTACAT/issues](https://github.com/Waffleslop/POTACAT/issues)

**Author:** Casey Stanton, K3SBP

**License** — See the [project license](../LICENSE) and [third-party notices](../NOTICE).
