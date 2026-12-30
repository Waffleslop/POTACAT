# ECHOCAT operator guide

The shack computer runs POTACAT and controls the radio. Keep it awake and connected while operating from a phone, browser, or second computer.

| Operating from | Start here |
|---|---|
| ECHOCAT mobile app | [Pair a phone or tablet](#pair-a-phone-or-tablet) |
| Web browser | [Open ECHOCAT Web](#open-echocat-web) |
| Another computer running POTACAT | [Connect a second desktop](#connect-a-second-desktop) |
| Outside the shack network | [Choose a remote connection](#choose-a-remote-connection) |
| Another operator’s device | [Issue a Guest Pass](#issue-a-guest-pass) |

## Prepare the shack

1. Run [Station Setup](radio-setup-guide.md#verify-the-station) on the shack computer. Verify radio control and receive audio before connecting remotely.
2. Open **Settings → ECHOCAT → Who can reach this computer**. Choose the access level below.
3. For local or Tailscale browser access, review **Password-protect your rig**. With password protection off, anyone who can reach the local ECHOCAT address can control the radio. To require a password, enable **Require a password to reach my ECHOCAT address** and set the password.
4. Open **Settings → Summary**. The **ECHOCAT** card shows connection status, browser addresses, and paired devices.

| Access | Available connections |
|---|---|
| **Local network and Cloud** | Local network, Tailscale where configured, and the Cloud address when the tunnel is live. Use this for local discovery. |
| **Cloud only** | The [Cloud Tunnel](cloud-guide.md#connect-the-shack) provides the only route. Local Wi-Fi and Tailscale addresses are unavailable. |
| **Off** | Disables ECHOCAT access, including browser connections, the Cloud address, and Guest Pass access. |

## Pair a phone or tablet

With the phone on the shack’s local network, open ECHOCAT and select the discovered computer. Compare the six-digit number on the phone and desktop. Select **Approve** on the desktop when the numbers match.

To pair by QR code, open **Settings → Summary → ECHOCAT → Pair my device…** on the shack computer. Scan the code with the phone’s camera and open the link in ECHOCAT.

If scanning fails, expand **Trouble pairing?** and choose manual pairing in the app. Copy the **Host**, **Pairing token (one use)**, and **Certificate fingerprint** from the same code. If the code changes, use the new set of values.

Check **My devices** on the ECHOCAT card. Use **Rename** to identify each device and **Revoke** to remove a pairing. On a phone paired with several computers, switch stations under **Paired desktops**.

## Open ECHOCAT Web

On the shack computer, find **Open in a browser** on the ECHOCAT card. Open the displayed HTTPS address on the operating device, including the port when shown.

- **Local network or Tailscale** — Enter the ECHOCAT address password if prompted and select **Connect**.
- **Anywhere (POTACAT Cloud)** — Sign in with the Cloud account for the shack. The browser appears under **My devices**.

Select **Tap to Connect Audio**. Allow microphone access for voice operation. If the button changes to **Tap once more to finish**, select it again. Verify that you hear the receiver and that the displayed frequency follows the radio.

## Connect a second desktop

1. On the shack computer, open **Settings → Summary → ECHOCAT → Pair my device…**. Expand **Trouble pairing?** and select **Copy a link for another computer**. The link works once and expires after 24 hours.
2. On the operating computer, open **More → Remote Radios…**. Paste the link under **Add a remote radio** and select **Connect**.
3. In **Settings → ECHOCAT → Driving a remote shack**, choose the local **Speaker** and **Microphone**.
4. To switch back, open **More → Remote Radios…** and select **Use local rig**.

The operating computer handles your microphone and speakers. The shack’s [radio profile](radio-setup-guide.md#audio-and-ptt) determines which devices carry audio to and from the rig.

## Choose a remote connection

A local connection works on the shack network without a Cloud subscription. Before leaving the shack, test the route you plan to use from outside that network.

- **Tailscale** — Connect both devices to the same Tailscale network. For browser access, use **Away from home (Tailscale)** on the ECHOCAT card.
- **POTACAT Cloud** — [Enable the tunnel](cloud-guide.md#connect-the-shack) on the shack computer. When the address appears, test it from a phone using cellular data with Wi-Fi off.

## Operate the radio

For voice, hold **PTT** while speaking and release it to return to receive. The shack’s **Settings → ECHOCAT → Audio & PTT** section includes **PTT Safety Timeout**. On a second desktop, an optional **Hold a key to talk** shortcut works while the main window has focus and the cursor is outside a text field.

For CW, check **Settings → ECHOCAT → Remote CW Keyer** on the shack. If the interface uses a separate CW keying port, select it under **CW Key Port**. Reserve the CAT port for radio control.

For FT8 and FT4, the shack computer runs the decoder and transmits the exchange. See [JTCAT operating procedures](jtcat-operator-guide.md#make-a-contact) for message sequencing and logging.

## Issue a Guest Pass

On the ECHOCAT card, select **Share my rig…**. Set the operating window, license privileges, and maximum TX power. Enter the guest’s callsign to restrict the pass to that account. Select **Generate share link** and send the guest the resulting link.

A guest admitted without Cloud sign-in can listen and log. Transmission requires a signed-in guest and a rig that can report power for the cap.

During a session, **Take the radio** returns control to you immediately or in five minutes. **Give it back** resumes guest access. **Cancel pass** ends access and invalidates the link.

## Troubleshooting

| Symptom | What to check |
|---|---|
| Phone cannot find the shack | Confirm both devices are on the same local network. Check **Local network and Cloud** and **Advanced ECHOCAT settings → Allow tap-to-pair from the local network**. Try the QR code. |
| Browser works at home but fails away | Use the Tailscale or Cloud address shown on the shack. Check [Cloud Tunnel status](cloud-guide.md#tunnel-troubleshooting) if the Cloud address is missing. |
| Frequency updates but audio is silent | In the browser, connect audio. Check [receiver audio at the shack](radio-setup-guide.md#audio-problems). If audio stopped after a Remote Desktop session, select **Restart audio** under **Audio & PTT**. |
| Connecting a second device disconnects the first | By default the latest connection takes control. **Advanced ECHOCAT settings → Allow more than one of my devices at a time (beta)** permits concurrent owner connections. Only one device holds PTT at a time. |
| A desktop pairing link fails | Check whether it expired or was used. Generate a fresh link on the shack computer. |

[User guide](user-guide.md) · [Radio troubleshooting](radio-setup-guide.md#radio-troubleshooting) · [POTACAT Cloud](cloud-guide.md)
