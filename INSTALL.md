# Installing POTACAT

Choose a file from the [latest release](https://github.com/Waffleslop/POTACAT/releases/latest). In the filenames below, `<ver>` stands for the release number.

| Platform | Architecture | Download |
|---|---|---|
| **Windows 10/11** | 64-bit Intel/AMD | `POTACAT-Setup-<ver>.exe` — installer *(recommended)* |
| **Windows 10/11** | 64-bit Intel/AMD | `POTACAT-Portable-<ver>.exe` — no install, run from anywhere |
| **macOS** — Apple silicon | arm64 | `POTACAT-<ver>-arm64.dmg` |
| **macOS** — Intel | x86-64 | `POTACAT-<ver>.dmg` |
| **Linux** — PC / server | x86-64 | `POTACAT-<ver>.AppImage` · `potacat_<ver>_amd64.deb` · `potacat-<ver>.x86_64.rpm` |
| **Linux** — Raspberry Pi 4/5, ARM SBC | arm64 | `POTACAT-<ver>-arm64.AppImage` · `potacat_<ver>_arm64.deb` · `potacat-<ver>.aarch64.rpm` |

The in-app updater uses the Mac ZIP archives and `latest*.yml` files. For a manual installation, use the packages listed above.

## Windows

Run the **Setup** executable and follow the installer prompts. Launch POTACAT from the Start menu or desktop shortcut.

For a portable installation, run the **Portable** executable directly. Both versions use the same settings folder.

### If Windows blocks the installer

Windows builds are unsigned. SmartScreen may display “Windows protected your PC.” Check the download source against the [project releases](https://github.com/Waffleslop/POTACAT/releases) before proceeding. See [code signing](CODE_SIGNING.md) for details.

If installation fails, include the error message and, if available, `potacat-install.log` from the installer directory in your [bug report](https://github.com/Waffleslop/POTACAT/issues).

## macOS

1. Open **Apple menu → About This Mac**. For an Apple chip, download the `-arm64.dmg` file. For an Intel processor, use the `.dmg` without the architecture suffix.
2. Open the disk image and drag **POTACAT** into **Applications**.
3. Launch POTACAT from **Applications**.

The macOS builds are signed and notarized. If macOS reports that the app is damaged, check the architecture and download a fresh disk image from the latest release.

## Linux

Run `uname -m` to identify the architecture. For `x86_64`, use the Intel/AMD package. For `aarch64`, use the ARM64 package.

Choose one format. Run the commands from the download directory, replacing the example filename with the file you downloaded.

| Format | Command |
|---|---|
| AppImage | `chmod +x POTACAT.AppImage` then `./POTACAT.AppImage` |
| Debian or Ubuntu | `sudo apt install ./potacat.deb` |
| Fedora or RHEL | `sudo dnf install ./potacat.rpm` |
| openSUSE | `sudo zypper install ./potacat.rpm` |

The Debian and RPM packages include an AppArmor profile. If the AppImage fails to start because of a sandbox restriction, try the package for your distribution.

### Serial port permissions

If the radio appears in Linux but POTACAT cannot open its serial port, check which group owns the device. On systems that use `dialout`, add your account to that group and sign out and back in.

```bash
sudo usermod -aG dialout "$USER"
```

## First launch

Continue with [station setup](docs/user-guide.md#first-launch) or the [radio setup guide](docs/radio-setup-guide.md).
