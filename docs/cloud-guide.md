# POTACAT Cloud operator guide

POTACAT Cloud provides remote access to a station and synchronization between logbooks. Each has its own controls under **Settings → Cloud**.

| Goal | Where to start |
|---|---|
| Operate a radio from outside the shack network | [Cloud Tunnel](#connect-the-shack) |
| Back up contacts already on this computer | [Initial upload](#upload-an-existing-log) |
| Use the same log on another computer | [Logbook Sync](#sync-a-second-computer) |
| Save a separate ADIF copy or recover contacts | [Backup and recovery](#backup-and-recovery) |
| Review contacts held after a deletion | [Review pending deletions](#review-pending-deletions) |

If you only need radio access over your local network or Tailscale, follow the [ECHOCAT guide](echocat-operator-guide.md#choose-a-remote-connection). Both routes work without a Cloud subscription.

## Sign in

Open **Settings → Cloud**. Enter the email address or callsign on your account and your password, then select **Sign In**. For a new account, select **Start a free 30-day trial**, enter your callsign, email address, and password, then select **Start Free Trial**.

- **Forgot password?** sends a reset link to the account email when the email address or callsign matches.
- **Change callsign** updates the Cloud account’s callsign. Check the account owner’s callsign before saving, particularly on a club computer.
- **Refresh** updates the account status. Use **Manage subscription** when available to open the billing provider for your account.

## Connect the shack

The Cloud Tunnel gives the shack a browser address without requiring an inbound port forwarding rule. POTACAT must be running on the computer attached to the radio.

1. On the shack computer, open **Settings → ECHOCAT → Who can reach this computer**. Choose **Local network and Cloud** for both routes or **Cloud only** to restrict access to the tunnel.
2. Open **Settings → Cloud** and select **Turn on Cloud Tunnel**. If prompted for **This shack’s name**, enter a name that distinguishes it from your other stations and select **Create this shack’s address**.
3. Wait for **Live**. Under **Settings → Summary → ECHOCAT → Open in a browser**, copy the **Anywhere (POTACAT Cloud)** address.
4. Open that address from a different network and sign in. Confirm the dial follows the radio, then [connect audio](echocat-operator-guide.md#open-echocat-web).

With multiple shacks, check **Your shacks** for the address assigned to each computer. In the mobile app, choose the station under **Paired desktops**.

### After a restart

The tunnel returns when POTACAT starts. The Cloud tab offers two startup options. **Start POTACAT when this computer starts** opens the application at login. **Keep the Remote Launcher running** lets a mobile device restart POTACAT if the application closes.

### Tunnel troubleshooting

| What you see | What to check |
|---|---|
| LAN only | Check the Cloud account status and enable the tunnel on the computer connected to the radio. |
| Cloud Tunnel DNS trouble | Check name resolution and connectivity on the shack computer. Open **Diagnostics** on the ECHOCAT card for the tunnel status. |
| Cloud up · POTACAT not answering | The tunnel is connected, but the local ECHOCAT service failed its check. Verify ECHOCAT access is enabled and review **Diagnostics** before retrying. |
| The radio connects but audio is silent | Check the [ECHOCAT audio connection](echocat-operator-guide.md#troubleshooting) and the [shack’s audio devices](radio-setup-guide.md#audio-problems). |

## Upload an existing log

**Upload a shared log from one computer only.** If you imported the same ADIF file separately on two computers, each copy can have different record IDs. Uploading both copies can duplicate contacts.

1. On the computer with the complete log, press **F2** and check a few recent and older contacts. Confirm the active ADIF file under **Settings → Logging**.
2. Open **Settings → Cloud → Logbook Sync**. Check **Enable QSO Cloud Sync**, give this computer a recognizable **Device Name**, and choose a **Sync Interval**.
3. Check **Cloud QSOs**. If the account already contains these contacts, skip the bulk upload and use **Sync Now**. If the local log contains history missing from Cloud, select **Upload Existing Log**.
4. Review the contact count and estimated time. If POTACAT warns that Cloud already holds contacts, select **Cancel** if this is a second copy. Use **Upload anyway** only after checking which history belongs in the account.
5. Check the completion counts for uploaded contacts and contacts already in Cloud. Press **Sync Now** to exchange pending changes.

For a file exported by another logger, **Import a log into Cloud…** imports the file into the local logbook first. With sync enabled, the new entries then go to Cloud.

## Sync a second computer

Sign in to the same account on the second computer. Under **Logbook Sync**, give it a distinct device name, enable sync, and select **Sync Now**. Open **Logbook** with **F2** and search for a known callsign and date from the first computer.

For example, after a weekend activation, select **Sync Now** on the field laptop first. Once its pending changes have cleared, select **Sync Now** on the home computer and verify the last contact.

| Status | How to read it |
|---|---|
| **Cloud QSOs** | Contact count reported by Cloud. |
| **Pending** | Local changes waiting to be sent. A zero here can still mean that older contacts need an initial upload. |
| **Last sync** | The last exchange with Cloud. A manual sync reports records sent and received, and any conflicts where the Cloud copy replaced a local record. |

If contacts are missing, check the account and local log path on both computers. Run **Sync Now** on the source first and inspect any error. If only older contacts are missing, review the [initial upload](#upload-an-existing-log).

## Review pending deletions

Cloud may hold a batch of deletions for review. Under **Settings → Cloud**, select **Review** and match the callsign, date, time, band, mode, and station call before selecting records.

- **Keep in Cloud** preserves the Cloud entries. A computer that already deleted them locally still needs to [recover the missing contacts](#backup-and-recovery).
- **Delete from Cloud** confirms removal. Other computers receive those deletions when they sync.

Review the selection, then choose **Confirm** or **Cancel**.

## Backup and recovery

The local ADIF file is the working log. Sync propagates edits and deletions, so a dated export gives you a separate copy from a specific point in time.

1. Under **Settings → Cloud → Backup & Recovery**, select **Download Cloud Backup (.adi)**. Save the file under a distinct name, such as `shack-2026-12-30.adi`. Downloading saves a file without changing the active log.
2. To recover contacts, preserve a copy of the current local ADIF file first. Check that the downloaded file contains the missing contacts.
3. Select **Settings → Logging → Import Log** and choose the saved file. POTACAT merges the imported contacts into the active log.
4. Open **Logbook** and verify the recovered entries by callsign and date. If sync is enabled, check **Pending** and the next sync result.

[User guide](user-guide.md) · [Local ADIF log](user-guide.md#adif-file) · [ECHOCAT operator guide](echocat-operator-guide.md)
