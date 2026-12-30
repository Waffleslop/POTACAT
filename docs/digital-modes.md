# Digital modes and messaging

| Operating goal | Open from **More** |
|---|---|
| Exchange reports | [FT8 / FT4 / FT2](jtcat-operator-guide.md) or [MSK144](#msk144) in JTCAT |
| Check propagation | [WSPR](#wspr) |
| Work keyboard contacts | [PSK31](#psk31) or [JTTY](#jtty) |
| Exchange messages or leave mail | [JS8](#js8) |
| Send or receive pictures | [SSTV](#sstv) |
| Track stations or report a position | [APRS](#aprs) |
| Exchange email | [Winlink Mail](#winlink-mail) |
| Chat or transfer files over HF | [Mercury HF Data](#mercury-hf-data), where available |

For [FreeDV voice reception](#freedv), start from a spot in the main window.

Check [audio and PTT](radio-setup-guide.md#audio-and-ptt) before transmitting. Switching modes in JTCAT stops transmission and clears the decode history. Opening SSTV or starting APRS reception on the radio stops JTCAT. Reopen JTCAT when you return to it.

## WSPR

Select **More → WSPR** and choose a band. Leave **Beacon TX** off to listen. Allow a full two-minute period for the first decode.

To beacon, check the radio’s output power first. **TX %** sets the share of two-minute periods used for transmission. At 20%, the beacon transmits in roughly one period out of five, with the periods chosen at random.

Select **Beacon TX**, choose a duration, and confirm **Start beacon**. Check actual output on a meter. The reported power in dBm identifies your signal in reception reports. Use **TX Pwr** on supported radios to change RF output. Clear **Beacon TX** to end the schedule.

## PSK31

Open **More → PSK31** and click a trace in the waterfall. Watch for readable text and a steady **Q** reading. Double-click the station’s callsign in the received text to fill **THEIR CALL** for macros.

Type your reply and select **Send**. POTACAT sends the full text in one transmission. Use **Stop** to interrupt it and **Log** to record the contact.

## JTTY

Open **More → JTTY** (beta). Double-click a decoded row to open a chat with that station. Check the destination and TX frequency before replying. **Hold** keeps your transmit frequency fixed when you select another station.

Type a message and press **Enter** or **Send** to transmit. The address counts toward the 80-character limit. If the message exceeds the character, frame, or time limit, split it into shorter transmissions. **Stop** interrupts transmission. **Log** opens the contact for review.

## MSK144

For meteor scatter on 6 m and up, open **More → FT8 / FT4 / FT2** and select **MSK144 (Beta)** in the mode selector. Choose the band and match the other station’s **Period** (15 or 30 seconds).

Double-click a CQ to answer. Expect **RRR** during the exchange. The same message can repeat over several periods while you wait for a return ping. **Sh messages** are available on 2 m and up. **Tx until 73** can repeat your closing 73 up to ten times. Turn TX off to end the repeats.

Hunt and Run are unavailable in MSK144. Check **F2** in the main window to verify the logged exchange.

## JS8

Open **More → JS8**, select a band, and press **Start** if stopped. Select a heard station to address a message. Check the callsign, type your reply, and select **Send**. Transmission starts at a period boundary.

- **CQ** calls for a contact. **HB** sends one heartbeat. **Auto** schedules recurring heartbeats.
- **Map** shows stations you hear and stations that hear you.
- **Halt** interrupts the current transmission. Disable **Auto** to prevent the next scheduled heartbeat.

Under **Mailbox**, **Hold mail for other stations** stores decoded `MSG TO:` messages for later collection. Stations can request mail with `QUERY MSGS`. Review **Serve mail while away** before leaving the station, since delivering stored messages keys the radio.

## SSTV

Open **More → SSTV**, choose a frequency, and select **Tune**. Watch the receive level as the picture builds. Use **Fix slant** to straighten an image. If **Keep** appears on a weak picture, select it before the next image replaces it.

For a contact, select **Reply** on the received image or use **Photo…** to load a background. Check the callsigns, preview, mode, and transmission time. Select **TRANSMIT** when the frequency is clear. **HALT TX** stops the picture in progress.

## APRS

Open **More → APRS**. Select **APRS-IS** for the internet feed or **Listen on my radio** for local reception. With both sources active, select **Heard by my radio** to see which stations reached your receiver.

Check the position and delivery route before sending a beacon. The internet timer posts to APRS-IS. The radio timer transmits on 2 m while the window is open and radio reception is active. On 30 m, send each beacon manually.

## Winlink Mail

1. In **Settings → Station → Winlink (email over radio)**, enter your Winlink password and select **Check my account**.
2. Open **More → Winlink Mail → New message**. Enter the recipient, subject, and message. Select **Put in Outbox** to queue it.
3. Choose the internet connection or select a radio gateway for your band and modem. For a radio session, verify the dial frequency and listen for traffic.
4. Select **Send / Receive**. Check the session result and Outbox before retrying. **Abort** ends the session.

If mail stays in the Outbox, try an internet session to check the account separately from the radio path.

## Mercury HF Data

Mercury is experimental and requires the external modem. **Settings → Station → Mercury (HF data)** holds the binary path. Enabling the modem alone does not expose the chat window on every installation.

If **More → Mercury HF Data** is available, agree on frequency and bandwidth with the other operator. Enter the station’s call and select **Connect**. Once connected, use **Send** for text or **Send File…** for a file. Select **Disconnect** when finished.

## FreeDV

Enable **FreeDV Digital Voice** under **Settings → Station**. Select **FreeDV** in **Spots**, then click a FreeDV spot to tune and decode. Watch the sync indicator and any tuning hint. If the spot appears but speech is missing, check [receive audio](radio-setup-guide.md#audio-problems) and the radio’s filter width.

POTACAT currently receives FreeDV voice only. PTT is disabled in FreeDV modes.

[Quick reference](quick-reference.md) · [JTCAT operator guide](jtcat-operator-guide.md) · [User guide](user-guide.md)
