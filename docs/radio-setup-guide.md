# Radio setup and troubleshooting

[Choose a connection](#choose-a-connection) · [Audio and PTT](#audio-and-ptt) · [Station checks](#verify-the-station) · [Troubleshooting](#radio-troubleshooting) · [Tested radios](#tested-radios) · [Model notes](#model-notes)

## Choose a connection

Open **Settings → Radio → + Add Rig**. Enter a **Rig Name** and select your **Radio Model**. Check the suggested connection type against your station wiring. Where available, **Setup instructions** lists the radio menu settings for that model.

| Station setup | Connection |
|---|---|
| FlexRadio on the local network | [FlexRadio](#flexradio-smartsdr) |
| Kenwood-style CAT server over TCP | [IP Radio (TCP CAT)](#ip-radio-tcp-cat) |
| Kenwood or Yaesu CAT over a serial port | [Serial CAT](#serial-cat-kenwood--yaesu) |
| Icom CI-V over a serial port | [Icom (CI-V)](#icom-ci-v) |
| POTACAT starts Hamlib for your radio | [Other Rig (Hamlib)](#other-rig-hamlib) |
| An existing server controls the radio | [FLRig or rigctld Network](#shared-radio-servers) |
| Win4Yaesu or Win4Icom controls the physical port | [Virtual COM ports](#virtual-com-ports) |
| Audio interface keys the radio without CAT | **No CAT control (VOX)** |

For a network radio with a dedicated connection type, such as **K4 Remote (network)** or **Icom Network (UDP / RS-BA1)**, select the entry that matches the service enabled on the radio. If another computer runs POTACAT and controls the rig, use [remote shack setup](user-guide.md#first-launch).

## FlexRadio (SmartSDR)

1. Select **FlexRadio**. Choose **Discover radio** or enter the radio’s address in **Radio IP**.
2. Select the **POTACAT slice** (A–D) for receive and transmit audio.
3. To display spots in SmartSDR, enable **Show spots on the panadapter**.
4. Select **Save Rig**.

POTACAT connects directly to the radio on port `4992`. SmartSDR can be open or closed. To use a separate CAT server, follow the [TCP CAT instructions](#ip-radio-tcp-cat).

### SmartSDR Panadapter Spots

Choose the sources and filters for the [panadapter overlay](user-guide.md#smartsdr-panadapter-spots) independently of the radio connection.

## IP Radio (TCP CAT)

Select **IP Radio (TCP CAT)** for a server that accepts Kenwood-style CAT commands over TCP. Enter the **Host** and **Port** configured on the server, then select **Save Rig**. Use `127.0.0.1` if the server runs on this computer.

For a K4 or K4D using the radio’s built-in remote protocol, select **K4 Remote (network)**.

## Serial CAT (Kenwood / Yaesu)

1. Select **Serial CAT (Kenwood / Yaesu)**.
2. Choose the [serial port](#finding-your-com-port) and match the radio’s baud rate.
3. Check the [DTR/RTS settings](#dtrrts) before opening the port.
4. Select **Test Connection**, then **Save Rig**.

### DTR/RTS

Some interfaces use DTR or RTS for push-to-talk (PTT). Opening the serial port can key the transmitter if the interface asserts that line. Check the radio and interface settings before testing. Select **Disable DTR/RTS on connect** if the lines must remain inactive.

## Icom (CI-V)

For direct USB control, select **Icom (CI-V)**. Choose the exact model in the CI-V panel and match **Serial Port** and **Baud Rate** to the radio. Select **Test Connection**, then **Save Rig**. If the port opens but the radio does not respond, check that the radio’s CI-V address matches the selected model.

## Other Rig (Hamlib)

Select **Other Rig (Hamlib)** to have POTACAT start a local `rigctld` process for your radio. Select the Hamlib model, choose the serial port, and match the radio’s baud rate. Check [DTR/RTS](#dtrrts), then select **Test Connection** and **Save Rig**.

## Shared radio servers

If another program controls the radio, first verify that it can tune the rig. In POTACAT, select the connection that matches the running server.

| Connection in POTACAT | Protocol | Default port |
|---|---|---|
| **FLRig (a shared radio)** | flrig XML-RPC | `12345` |
| **rigctld Network** | Hamlib rigctld | `4532` |

1. Set **Host** to `127.0.0.1` for a local server or to the address of the computer running the server.
2. Match **Port** to the server configuration. For flrig, check **Config → Setup → Xcvr**.
3. Select the **Transmit (PTT)** method for your station. For flrig, use **Test Connection** to verify communication.
4. Select **Save Rig**.

## Virtual COM ports

With Win4Yaesu Suite or Win4IcomSuites, Win4 controls the physical radio port. POTACAT connects through a virtual pair. Each additional CAT application needs its own pair.

1. Verify that Win4 can tune the radio.
2. Install the signed 64-bit COM0COM driver on Windows. In **COM0COM → Setup**, create a pair with unused names, such as `COM18` and `COM19`. A red name indicates a conflict.
3. Assign one end to Win4 and the other to POTACAT. The example below uses `COM18` in Win4 and `COM19` in POTACAT.

| Program | Win4 end (`COM18`) | POTACAT end (`COM19`) |
|---|---|---|
| Win4Yaesu Suite | Under **Tools → Settings → 3rd Party SW/HW**, assign a free AUX/CAT port. | Select **Serial CAT (Kenwood / Yaesu)** and check **Disable DTR/RTS on connect** for the virtual connection. |
| Win4IcomSuites | Under **Setup → CI-V Interface → Virtual COM Ports**, enable a slot and check the radio’s CI-V address. | Select **Other Rig (Hamlib)** and the exact Icom model. |

Save the Win4 settings and restart Win4 if prompted. In POTACAT, enter the virtual port manually if it is missing from the list. Match the configured baud rate, select **Save Rig**, and check that the dial follows in both applications.

## Audio and PTT

In **Settings → Radio**, edit the active rig. The CAT connection handles radio control. Receive audio, transmit audio, and push-to-talk (PTT) can use separate paths.

| Setting | Selection |
|---|---|
| **Audio source for JTCAT / SSTV** | Choose **Local audio device** for a sound card or USB interface. For direct network audio, choose the source for your radio when available. |
| **RX audio in (from radio)** | The local input carrying receiver audio. This is also the input used for ECHOCAT with local audio. |
| **TX audio out (to radio)** | The local output feeding the radio’s transmit input. |
| **Transmit (PTT)** | Match the keying method to the station. Use **Over CAT** if CAT keys the transmitter, or the VOX option if the audio interface or radio keys on audio. |

The available fields depend on the connection type. Select **Save Rig** after changing the profile.

## Verify the station

Open **More → Station Setup** with the intended rig active. The checklist adapts to the radio and audio source.

1. **Radio control.** For a CAT connection, turn the dial and check that POTACAT follows it. Then tune from POTACAT and verify the radio changes frequency. A [digital spot](jtcat-operator-guide.md#work-a-spotted-station) can arm an automatic call, so use the VFO for this check.
2. **Hearing the radio.** With receiver audio present, select **Listen for 3 seconds**. Use **Listen again** after changing the input.
3. **Sending audio to the radio.** Where available, select **Check** to verify the output device. This checks the audio device without keying the transmitter.
4. **Transmitting.** This separate test keys the radio for three seconds. Before starting, check the frequency, power setting, and antenna or dummy load. Observe the radio’s power meter if POTACAT cannot read forward power.

## Radio troubleshooting

[Connection and tuning](#connection-and-tuning) · [Audio and keying](#audio-problems) · [CAT log](#inspect-cat-traffic)

### Connection and tuning

| Symptom | First check | Next step |
|---|---|---|
| **CAT: off** and an amber **WSJT-X Mode** indicator | WSJT-X has control of the radio. | [Return control to POTACAT](user-guide.md#wsjt-x-mode-not-working) if you plan to operate directly. |
| CAT stays red after saving | Confirm the [active rig](user-guide.md#switching-rigs) and allow a few seconds for reconnection. | Run **Test Connection** if available and match the result below. |
| Serial port missing | [Identify the port](#finding-your-com-port) in the operating system. | For a [virtual pair](#virtual-com-ports), check both names and type the POTACAT end manually. |
| Access denied or port busy | Check [port ownership](#only-one-program-per-com-port). | On Linux, check [serial permissions](../INSTALL.md#serial-port-permissions). |
| Serial connection times out | Check radio power, cable, port, and baud rate. | For Icom, verify the CI-V address. For Hamlib protocol errors, confirm the model. |
| Port opens but tuning fails | Check the connection type and radio model. | Check the [RTS handshake](#dtrrts) and [model notes](#model-notes). With Win4, verify the two applications use opposite ends of the pair. |
| Network connection refused | Confirm the host and port of the running service. | Check the [server protocol](#shared-radio-servers) and the host firewall. |
| Radio keys when the port opens | Stop transmission and check which control line keys PTT. | Review [DTR/RTS](#dtrrts) before reconnecting. |

### Finding your COM port

In Windows, open **Device Manager → Ports (COM & LPT)**. Identify the USB adapter by the port that appears when you connect it. If the radio exposes multiple ports, use the CAT port identified in **Setup instructions** for the selected model.

### Only one program per COM port

If a logger, terminal, or digital mode application owns the physical port, close its connection before opening the port in POTACAT. To keep both applications connected, use a [shared radio server](#shared-radio-servers) or [virtual COM ports](#virtual-com-ports).

### Audio problems

| Symptom | What to check |
|---|---|
| Dial follows but receive audio is silent | Check the active rig’s [audio source and input](#audio-and-ptt). Run **Hearing the radio** in Station Setup. If that passes, check the receiving application’s gain and source. |
| ECHOCAT receives DIGU or DIGL but loses USB or LSB | Keep the same input selected and switch between data and voice modes. If audio follows the mode, check which modes feed the USB codec or accessory jack. Select the main receive stream if the radio exposes separate main and data streams. |
| Radio keys but shows no forward power | End the transmission. Verify the output device, the radio’s selected transmit audio input for this mode, and the application’s drive level. [Check the output device](#verify-the-station) before repeating the transmit test. |
| Output device passes but the radio never keys | Check **Transmit (PTT)**. For CAT, verify radio control. For VOX, confirm audio reaches the interface or radio that detects it. |

For an external interface connected to a data jack, check whether the radio feeds that jack in voice modes. On radios with separate AF and IF outputs, select AF for voice audio. For example, on the IC-7610, check **Menu → Set → Connectors → USB AF/IF Output → Output Select → AF**.

For model-specific menu settings, open **Setup instructions** in the rig editor. For decoder or waterfall issues, see [JTCAT troubleshooting](jtcat-operator-guide.md#troubleshooting).

### Inspect CAT traffic

Enable **Settings → Display → About → Verbose CAT log**, then select **Verbose Log** in the status bar. Repeat the failed action and note the command, response, or timeout. Include the radio model, connection type, operating system, and POTACAT version when [reporting a problem](user-guide.md#community--support).

## Tested radios

These are examples from tested stations. Match the baud rate and control lines to your radio and interface.

| Radio | Connection | Baud | DTR/RTS Off? | Notes |
|-------|-----------|------|:------------:|-------|
| FlexRadio 6000/8000 | FlexRadio | — | — | Direct LAN connection |
| QRP Labs QMX | Serial CAT (Kenwood / Yaesu) | 38400 | Yes | [QMX setup](#potacat-settings) and [terminal mode](#qmx-troubleshooting) |
| QRP Labs QDX | Serial CAT (Kenwood / Yaesu) | 38400 | Yes | DTR = PTT on QDX |
| Yaesu FTX-1 | Serial CAT (Kenwood / Yaesu) | 38400 | No | Hamlib backend failed in testing |
| Xiegu G90 | Other Rig (Hamlib) | 19200 | Only with Digirig | CI-V protocol; try X5105 or IC-718 backend as fallback |
| Kenwood TS-480/590/2000 | Serial CAT (Kenwood / Yaesu) | 9600 | No | Also works with Hamlib |
| Elecraft KX2/KX3/K3 | Serial CAT (Kenwood / Yaesu) | 38400 | No | |
| Elecraft K4 | IP Radio (TCP CAT) | — | — | Ethernet TCP CAT |
| Xiegu X6100 | FLRig (a shared radio) | — | — | CI-V via flrig |

For other models, see the [rig setup guides](https://potacat.com/radios.html).

## Model notes

[QMX and QMX+](#qrp-labs-qmx--qmx) · [QDX](#qrp-labs-qdx) · [Kenwood](#kenwood-radios-ts-480-ts-590-ts-2000-etc) · [Elecraft](#elecraft-kx2-kx3-k3-k3s) · [FT-891](#yaesu-ft-891) · [FT-991A and FTDX101D](#yaesu-ft-991a--ftdx101d) · [FTDX1200, 3000 and 5000](#yaesu-ftdx1200--ftdx3000--ftdx5000)

### QRP Labs QMX / QMX+

The QMX and QMX+ are QRP CW/digital transceivers from QRP Labs that support Kenwood-compatible CAT control over USB. POTACAT connects via Serial CAT for frequency/mode polling and click-to-tune, and ECHOCAT adds remote CW keying from your phone.

#### Firmware Requirements

- **Minimum for CW text macros (KY command):** Firmware 1_00_021 or later
- **Minimum for 3 USB serial ports:** Firmware 1_00_046 or later
- **Recommended:** Latest firmware from [qrp-labs.com/qmx](https://qrp-labs.com/qmx)

#### QMX Configuration

For a three-port configuration, set **USB Serial Ports** to **3** from the QMX front panel or serial terminal. USB 1 carries CAT, USB 2 carries IQ audio, and USB 3 handles CI-V/keying.

1. For terminal access, release the port in POTACAT and connect at **38400 baud, 8N1**.
2. Save the setting, close the terminal, and power cycle the QMX for the new USB configuration to take effect.
3. Identify the three ports in [Device Manager](#finding-your-com-port) and select USB 1 for CAT.

#### POTACAT Settings

| Setting | Value |
|---------|-------|
| Connection type | Serial CAT (Kenwood / Yaesu) |
| COM port | USB 1 (CAT) |
| Baud rate | 38400 |
| Disable DTR/RTS | **Yes** (required) |

The QMX uses DTR as a control signal. Asserting DTR when opening the port can interrupt normal operation. If Hamlib reports a protocol error, use the Serial CAT settings above.

#### ECHOCAT Remote CW

ECHOCAT lets you send CW from your phone (via TinyMIDI paddle or on-screen) through the QMX. There are two methods, each with different trade-offs:

**Method 1: CW Text Macros (KY command)**

Best for programmed messages — CQ calls, exchanges, 73. The QMX's internal keyer plays the text at a fixed speed with clean shaping. You don't control the timing of individual elements.

- Works with firmware 1_00_021+
- ECHOCAT sends `KY` commands to the QMX, which keys internally
- WPM is set via `KS` command (synced from ECHOCAT's WPM slider)
- Supports prosigns: `[` = BT, `_` = AR, `>` = SK, `=` = KN
- 5 programmable macro buttons on the phone (default: CQ, 599, 73, AGN, TU)
- Free-text input field for custom CW text

No additional settings needed — text macros work over the same CAT connection.

**Method 2: Paddle CW (TX;/RX; keying)**

Best for real-time paddle operation — preserves your sending rhythm from the TinyMIDI or on-screen paddle. The phone sends paddle contact events over WebSocket, POTACAT's IambicKeyer generates the timing, and `TX;`/`RX;` commands key the QMX's transmitter.

- Phone sends raw paddle state → desktop IambicKeyer → `TX;`/`RX;` CAT commands
- Preserves your fist/timing (unlike KY text which uses the radio's fixed speed)
- No QMX sidetone — the phone generates local sidetone via Web Audio API
- CW element timing is precise: CAT polling automatically pauses during keying to prevent interleaved commands from disrupting timing
- 2-second watchdog catches lost WebSocket events (prevents stuck keys)

To enable:
1. In POTACAT Settings, under **ECHOCAT**, check **Enable CW Keyer**
2. Connect to ECHOCAT from your phone
3. Open the CW panel and tap the paddle or use a TinyMIDI keyboard paddle

**Method 3: Hardware DTR Keying (external USB-serial adapter)**

Best for absolute timing precision. A dedicated USB-to-serial adapter (FTDI, CH340, or CP2102) wired to the QMX's key jack via a simple transistor circuit toggles DTR for key-down/key-up.

> **Note:** DTR keying through the QMX's own USB ports does **not** work on Windows. The Windows CDC-ACM driver (`usbser.sys`) accepts DTR toggle calls without error but does not send the USB control transfer to the device. This is a Windows driver limitation, not a QMX bug. DTR keying may work on Linux where the `cdc_acm` kernel driver properly handles DTR. The external adapter approach below bypasses this limitation entirely.

**What you need:**
- A USB-to-serial adapter (FTDI FT232, CH340, or CP2102 — any will work)
- An NPN transistor (2N2222, 2N3904, or similar)
- A 1kΩ resistor
- A 3.5mm mono or stereo plug that fits your QMX key jack

**Wiring:**

```
USB-Serial Adapter                 QMX Key Jack (3.5mm)

DTR pin ──── 1kΩ ──── Base
                      2N2222
GND pin ──────────── Emitter ──── Sleeve (GND)
                      Collector ── Tip (Key)
```

When DTR goes high, the transistor saturates and shorts Tip to Sleeve — same as closing a straight key.

**POTACAT Settings:**
1. In Settings, set **CW Key Port** to the COM port of your USB-serial adapter (not the QMX's COM port)
2. The adapter's baud rate doesn't matter — only the DTR line is used
3. ECHOCAT's IambicKeyer drives DTR high/low with element timing
4. DTR is forced low on disconnect, phone disconnect, and app exit (safety)

This method works alongside TX;/RX; and KY macros — all three fire simultaneously when CW is keyed, so you can use the hardware adapter for keying while KY handles text macros.

#### Combining Methods

In practice, you'll likely use both:
- **Paddle CW (TX;/RX;)** or **Hardware DTR** for real-time paddle sending during QSOs
- **CW text macros (KY)** for programmed messages (CQ calls, contest exchanges)

Both are always available in ECHOCAT's CW panel — macro buttons send KY commands, paddle input drives TX;/RX; (and DTR if configured).

#### QMX troubleshooting

**QMX stops responding to CAT / shows diagnostic text:**
Power cycle the QMX. Terminal programs (PuTTY, etc.) can put it into a debug/terminal mode that persists until reboot. Always close terminal programs before connecting POTACAT.

**QMX transmits unexpectedly on connect:**
Make sure **Disable DTR/RTS on connect** is checked in POTACAT's rig settings.

**CW text macros don't send:**
Check that your firmware is 1_00_021 or later. The `KY` command was added in that version.

**Paddle CW sends but QMX CW decoder shows wrong characters:**
Make sure the WPM setting in ECHOCAT matches approximately what you're sending. The QMX decoder has a narrow speed tracking range.

**Paddle gets "stuck" (continuous dit-dah-dit-dah):**
This happens when a WebSocket keyup event is lost. ECHOCAT has a 2-second watchdog that automatically releases stuck paddles. If it persists, tap the **Stop** button in the CW panel or disconnect and reconnect.

#### Known Limitations

- **No QMX sidetone for TX;/RX; keying** — the QMX only generates sidetone for its own internal keyer (paddle/straight key jack, KY command). TX;/RX; keying toggles the transmitter directly. Use the phone's local sidetone instead (generated by ECHOCAT via Web Audio API with near-zero latency).
- **DTR keying via QMX's own USB does not work on Windows** — see the Hardware DTR Keying section above for the workaround.

### QRP Labs QDX

Use [Serial CAT](#serial-cat-kenwood--yaesu) at 38400 baud with **Disable DTR/RTS on connect** checked. The QDX supports digital operation only. ECHOCAT CW keying is unavailable.

### Kenwood Radios (TS-480, TS-590, TS-2000, etc.)

Most Kenwood radios work with either Serial CAT or Hamlib. Serial CAT is simpler if you only need frequency and mode control. Use Hamlib if you need advanced features.

| Setting | Value |
|---------|-------|
| Connection type | Serial CAT (Kenwood / Yaesu) |
| Baud rate | 9600 (check your radio's menu) |
| Disable DTR/RTS | Usually not needed |

### Elecraft (KX2, KX3, K3, K3S)

Elecraft radios support Kenwood CAT commands. Serial CAT works well for basic frequency/mode control.

| Setting | Value |
|---------|-------|
| Connection type | Serial CAT (Kenwood / Yaesu) |
| Baud rate | 38400 (default for most Elecraft radios) |
| Disable DTR/RTS | Usually not needed |

### Yaesu FT-891

| Setting | Value |
|---------|-------|
| Connection type | Serial CAT (Kenwood / Yaesu) |
| Baud rate | 38400 |
| Disable DTR/RTS | No |

The FT-891 uses 9-digit `FA` commands and `MD0` syntax (with VFO selector). POTACAT auto-detects this on first connection.

**ATU / ATAS-120A:** POTACAT's ATU button sends `AC001;` (tuner on) and then `AC002;` (tuning start), the FT-891's Antenna Tuner Control command. The radio tunes the tuner it is set to use: an FC-40/FC-50 or an ATAS-120A. If the radio does not tune from POTACAT, the TNR button on the radio still works.

**Split mode:** The FT-891 does not support the `FT` (Function TX) command for setting split mode via CAT. POTACAT skips this command automatically on Yaesu radios.

### Yaesu FT-991A / FTDX101D

| Setting | Value |
|---------|-------|
| Connection type | Serial CAT (Kenwood / Yaesu) |
| Baud rate | 38400 |
| Disable DTR/RTS | Usually not needed |

These radios support the `AC` command for ATU control. POTACAT's auto-tune-on-band-change feature works with the built-in antenna tuner.

### Yaesu FTDX1200 / FTDX3000 / FTDX5000

| Setting | Value |
|---------|-------|
| Connection type | Serial CAT (Kenwood / Yaesu) |
| Baud rate | 38400 (match radio menu) |
| Disable DTR/RTS | **No** — leave unchecked |

These older FTDX radios gate CAT communication on the **RTS** handshake line. Set the radio's menu accordingly:

- **Menu 037 "CAT SELECT"** → `USB` (if using the radio's built-in USB CAT port)
- **Menu 038 "CAT RATE"** → match the baud rate you set in POTACAT (38400 recommended)
- **Menu 040 "CAT RTS"** → **Enable**

If the port opens but the dial stays fixed, check the RTS handshake. With **CAT RTS** enabled on the radio, leave **Disable DTR/RTS on connect** unchecked in POTACAT.

## CW XIT offset

When tuning to CW spots, you can set a transmit offset in Settings (CW XIT Offset, in Hz). This shifts your tune frequency so your transmit signal lands at the correct offset from the activator's frequency. Typical values are 0 to 700 Hz.
