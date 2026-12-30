# JTCAT operator guide

JTCAT is POTACAT’s built-in digital mode window. This guide covers FT8, FT4, and FT2 on the desktop. For [WSPR](digital-modes.md#wspr), [PSK31](digital-modes.md#psk31), [JTTY](digital-modes.md#jtty), or [MSK144](digital-modes.md#msk144), see the digital modes guide.

**To listen**, open **More → FT8 / FT4 / FT2**. Reception starts automatically. Clicking an FT8, FT4, or FT2 spot in the main spot table can also [arm an automatic call](#work-a-spotted-station).

**To stop transmitting**, press **HALT**. This ends the current exchange, stops Tune, Hunt, and Run, and leaves the receiver active. If a Spot Target banner remains, select **Cancel** to stop watching that station.

[Station setup](#station-setup) · [Read the decodes](#read-the-decodes) · [Waterfall and meters](#waterfall-and-meters) · [Make a contact](#make-a-contact) · [Hunt](#hunt) · [Logging](#logging) · [Troubleshooting](#troubleshooting)

## Station setup

1. Check your callsign and Maidenhead grid in **Settings → Station**.
2. Check the active rig’s [audio and PTT settings](radio-setup-guide.md#audio-and-ptt). Use [Station Setup](radio-setup-guide.md#verify-the-station) to verify reception and the transmit audio device.
3. Open **More → FT8 / FT4 / FT2**. Press **B** or select the band and mode at the top of the window. Choose the mode and band, then verify the frequency on the radio.
4. Check **Sync** in the bottom strip. If JTCAT reports a clock offset, synchronize the computer clock and select **Recheck**.

If you use the separate WSJT-X application, check the main window for an amber **WSJT-X Mode** indicator. Select it and choose **Turn off WSJT-X Mode** to return direct radio control to POTACAT.

For receive-only monitoring through a WebSDR, select **Options → Receive audio → WebSDR**. JTCAT disables transmission while this source is active. Click **RX: WebSDR ×** to return to the radio.

## Read the decodes

**Band Activity** lists decoded messages. **My Activity** collects messages related to your station. Drag the divider to resize the panes or double-click it to restore an even split.

| View or control | What it shows |
|---|---|
| **Stream** | Each decode in arrival order, newest at the bottom. |
| **Stations** | One row per callsign, updated with the latest decode. Double-clicking acts on that latest message. |
| **Filter by call or word** | Messages matching any of the terms you enter. Separate terms with spaces or commas. |
| **CQ & 73** | CQs, closing messages, and calls to your station. |
| **Wanted** | Stations that match a need in your worked history. In Stations view, **D** marks a new country, **G** a new grid, and **C** a new callsign. |
| **dB** | Strongest signals first. A report of −5 dB is stronger than −15 dB. |
| **Clear** | Clears the activity list. Saved QSOs remain in the logbook. |

The countdown and progress bar at the bottom follow the current transmit or receive period. Each period lasts **15 seconds on FT8**, **7.5 seconds on FT4**, or **3.8 seconds on FT2**. The two stations transmit in alternating periods.

Changing modes stops transmission and clears the previous mode’s activity. To keep stations visible longer between decodes, adjust **Stations list keeps a station for** under **Options → Contacts**.

## Waterfall and meters

The radio frequency at the top of the window is the dial frequency. The red **TX** value is the audio offset in hertz. For example, with a 14.074 MHz USB dial and a 1,500 Hz offset, the transmitted signal is at 14.0755 MHz.

- **Click the waterfall** to move both receive and transmit markers.
- **Shift-click** to move only the transmit marker. You can also click the red **TX** value, enter an offset, and press **Enter**.
- To keep a clear transmit frequency while answering stations elsewhere in the passband, enable **Options → Contacts → Stay on my own audio frequency**. You can still move the marker manually.

With **Fake It** enabled on a supported CAT connection, the dial may shift during transmission. JTCAT adjusts the audio tone to keep it near the middle of the transmit filter, then restores the dial on receive. The transmitted RF frequency stays the same.

### Controls and readings

| Label | Function |
|---|---|
| **RX** | Receive gain into the decoder. At zero, the waterfall goes silent. JTCAT remembers this setting by band. |
| **TX Pwr** | The radio’s power setting, usually in watts. Some radios report a percentage or offer fixed levels. |
| **Drive** | Transmit audio level sent to the radio. With SmartSDR Direct, this control is dimmed. Use **TX Pwr** to adjust RF power. |
| **S** | Signal strength reported by the receiver. The dB value on a decoded row describes that individual signal. |
| **PWR** | Measured forward power during transmission, when the radio reports it. Compare it with the **TX Pwr** setting. |
| **SWR** | Standing wave ratio reported during transmission. |
| **ALC** (if shown) | Automatic level control as a percentage of the radio’s meter scale. A dash means no reading has arrived. A reported zero appears as **0%**. |

Available controls and meters depend on the radio, connection, and POTACAT version. Use the mouse wheel over a slider or its value for fine adjustments. For an adjustable numeric value, click the number, type the setting, and press **Enter**.

**Tune** transmits a steady tone for up to 90 seconds. Select it again to stop early. **ATU** starts the radio’s antenna matching cycle on supported rigs.

### Fit the window to the display

Under **Options → The picture → Layout**, choose **Automatic**, **Full**, or **Compact**. Automatic uses the available screen height. Compact shortens the controls and waterfall while preserving text size. Toggle **Map** to give the decode lists more width.

**Waterfall floor** changes which levels appear black. Use it to improve contrast. Use **RX** to adjust the audio reaching the decoder.

## Make a contact

### Answer a CQ

1. Find a CQ in **Band Activity**. Check the callsign and the current TX offset.
2. Set **Transmit in** to **whichever half is free**. JTCAT replies in the period opposite the calling station. If you lock the first or second half, JTCAT skips stations transmitting in that half.
3. **Double-click the CQ to start the reply.** JTCAT enables transmission and sequences the exchange. Follow the highlighted message in the QSO tracker.
4. Check **Logbook** after the exchange. Use **HALT** at any point to stop.

For example, assume your station is `W9XYZ` in grid `EN37` and you answer `K1ABC`. A standard grid-first exchange looks like this.

| Station | Message | Meaning |
|---|---|---|
| K1ABC | `CQ K1ABC FN42` | Calling CQ from FN42 |
| W9XYZ | `K1ABC W9XYZ EN37` | Your reply with your grid |
| K1ABC | `W9XYZ K1ABC -12` | Your signal is −12 dB at K1ABC |
| W9XYZ | `K1ABC W9XYZ R-08` | You acknowledge the report and send −8 dB |
| K1ABC | `W9XYZ K1ABC RR73` | K1ABC confirms receipt. JTCAT logs the contact here by default. |
| W9XYZ | `K1ABC W9XYZ 73` | Your closing message |

To open with a signal report, enable **Options → Contacts → Faster contacts**. The other station then receives your report in the first reply.

### Call CQ

Choose the audience in **Call** and check the **Sends** preview. **Show only these** filters the display. Press **Call CQ** to enable transmission and begin calling. The button reads **Calling CQ** while the call is active.

Where **Run** is available, it resumes calling CQ after each contact. Run and Hunt are mutually exclusive.

### Work a spotted station

Click the frequency of an FT8, FT4, or FT2 spot in POTACAT’s main table. **Spot Target** watches for the station’s CQ or the end of its current exchange. Once JTCAT decodes an eligible opening, it can call automatically using the station’s observed period and offset.

**Call now** uses the last decode to initiate a call. **Cancel** stops watching the target. If a call has already started, use **HALT**. The target expires after ten minutes without a decode from that station.

## Hunt

Hunt answers eligible CQs one contact at a time. Choose the target beside **Hunt** before enabling it. For example, select **POTA activators** to hunt parks, or **Custom** to combine targets under **Filters**.

| Filter | Effect |
|---|---|
| **Who goes first** | Prioritizes the strongest, farthest, or most needed station when several qualify. |
| **Don’t answer below** | Sets a minimum signal level for automatic replies. A per-band entry overrides the general level. |
| **Never answer** | Excludes a callsign or prefix from Hunt. For example, `VE3*` matches calls beginning with VE3. |
| **Hide decodes below** | Changes the display only. Use the reply threshold above to limit who Hunt calls. |

For park or summit hunting, **Options → Contacts → Hunt activators who call a plain CQ** also matches a station identified by a live spot on the same band. **Answer stations that call me** lets an idle Hunt respond to a direct call.

Press **Hunt** to begin. The button changes to **Hunting**. Monitor the station during automatic operation. Press **HALT** to stop immediately.

### Set operating limits

Under **Options → Contacts**, choose the limit that fits the operating session.

- **Stop repeating a message after** counts transmissions of the current message. A new exchange step starts a new count.
- **Stop calling after** measures time without operator activity or progress in the exchange.
- **Stop Run and Hunt after** limits the entire session. When time expires, JTCAT finishes or abandons the current exchange before stopping.

## Special exchanges

Under **Options → Special events only**, enable **ARRL Field Day** to exchange class and section, such as `2A EMA`. Check for the **FD** indicator and your exchange before calling.

Use **DXpedition Hound** when the expedition is operating as a Fox. JTCAT calls above 1,000 Hz and follows the Fox’s frequency assignment for the report. The Hound omits the final 73. Turn off **HOUND** when returning to standard FT8.

## Logging

For a standard FT8, FT4, or FT2 contact, JTCAT logs once when it receives **RR73**, **RRR**, or **73** for the QSO, or starts transmitting one of those messages, whichever happens first. If the exchange ends earlier, check **Logbook** before entering the contact manually.

To review each desktop contact, enable **Options → Contacts → Open the Log QSO window before saving**. Select **Save QSO** to write the entry or **Don’t log** to discard it. Contacts operated from a phone still log automatically.

For park contacts, **Log every park of a two-fer** checks the activator’s latest self-spot. If the listed references match the stated park count and country, JTCAT logs each park. Otherwise it uses the spotted reference. **Re-spot the activator after a hunted contact** can publish a POTA or WWFF spot under your callsign.

## Troubleshooting

| Symptom | Check |
|---|---|
| Waterfall is blank | Check **Show the audio waterfall** under **Options → The picture**, the selected receive source, and **RX** gain on this band. If the display stays blank, [check receiver audio](radio-setup-guide.md#audio-problems). |
| Signals appear but the list is empty | Clear the search field and display filters. Check the mode, dial frequency, and **Sync**, then allow a full receive period. |
| JTCAT skips a particular CQ | Check **Transmit in** for a locked period. For Hunt, also check target, signal threshold, excluded calls, and recent contacts. |
| Transmit controls are unavailable | Look for **RX: WebSDR**. Check the active rig, live dial reading, and any frequency or privilege warning. |
| Radio keys but shows no RF output | Press **HALT**. Check **Drive** and **TX Pwr**, then [verify the transmit audio path](radio-setup-guide.md#audio-problems). A missing PWR reading alone can mean the radio supplies no forward-power data. |
| A completed contact is missing | Check for a pending Log QSO window, the duplicate logging interval, and the last message in **My Activity**. |

[User guide](user-guide.md) · [Radio setup](radio-setup-guide.md) · [QSO logging](user-guide.md#qso-logging)
