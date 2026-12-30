# POTACAT quick reference

[Station setup](radio-setup-guide.md#verify-the-station) · [User guide](user-guide.md) · [Other modes](digital-modes.md) · [Remote operation](echocat-operator-guide.md)

## Hunt and log

| Task | Action |
|---|---|
| Tune a spot | Select the frequency in the table or map popup. |
| Listen on FT8, FT4, or FT2 | Open **More → FT8 / FT4 / FT2**. Selecting a spot can [arm an automatic call](jtcat-operator-guide.md#work-a-spotted-station). |
| Scan filtered spots | Select **Scan**. Mark **Skip** on rows to bypass. Select **Stop** to hold the frequency. |
| Log a spotted contact | Select **Log** on the row or popup. Check the callsign, reports, and reference, then press **Enter**. |
| Log an unspotted contact | Press **Ctrl+L** and enter the callsign. Check band and mode before saving. |
| Verify an entry | Press **F2** and search by callsign and date. |

## Run an activation

1. In **Activator**, enter the reference, check frequency and mode, then select **Start Activation**.
2. For a multi-park activation, press **Ctrl+M** outside the **Hunter Park** field to add your references. With that field focused, the shortcut edits the hunter’s references.
3. Enter the hunter’s call and reports. Add **Hunter Park** for a park-to-park contact. Select **Log**.
4. Check the count and use **Export ADIF** to [save the activation](user-guide.md#exporting-adif).

## Keyboard shortcuts

Use these in the main window with focus outside text fields. On macOS, **⌘** also works for the Ctrl shortcuts below. In the CW callsign field, function keys can send macros.

| Keys | Action |
|---|---|
| **↑ / ↓** | Tune the previous or next visible spot, bypassing skipped rows. |
| **← / →** | After tuning a spot, move down or up 1 kHz. |
| **Space** | Start or stop scanning. **If assigned to remote PTT, Space keys the radio.** |
| **Ctrl+L** / **Ctrl+R** | Quick Log / Quick Re-spot |
| **Ctrl+M** / **Alt+R** | Activator only. Open multi-park entry / recall the last call and reports. |
| **F1** / **F2** | Shortcut help / Logbook |
| **F5** / **F11** | Check for updates / open the welcome screen |
| **Ctrl+=** / **Ctrl+-** / **Ctrl+0** | Zoom in / out / reset |

## Stop transmitting

| Window | Action |
|---|---|
| [FT8, FT4, FT2](jtcat-operator-guide.md) | Press **HALT**. If the Spot Target banner remains, select **Cancel**. |
| [WSPR](digital-modes.md#wspr) | Clear **Beacon TX** to stop scheduling transmissions. |
| [PSK31](digital-modes.md#psk31) or [JTTY](digital-modes.md#jtty) | Press **Stop**. |
| [JS8](digital-modes.md#js8) | Press **Halt**. Turn off **Auto** to stop periodic heartbeats. |
| [SSTV](digital-modes.md#sstv) | Press **HALT TX**. |

[Radio troubleshooting](radio-setup-guide.md#radio-troubleshooting) · [Remote audio](echocat-operator-guide.md#troubleshooting) · [Sync a log](cloud-guide.md#sync-a-second-computer)
