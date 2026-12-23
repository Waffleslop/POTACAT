# Security policy

POTACAT controls real transmitters, and ECHOCAT and Guest Pass let people use them from a distance. If you find a way to misuse any of that, please tell us privately.

## Reporting a problem

1. **Use GitHub's private report.** Open the [Security tab](https://github.com/Waffleslop/POTACAT/security/advisories/new) of this repository and choose "Report a vulnerability". Only you and the maintainer can see it.
2. **If you can't use GitHub,** email support@potacat.com with "Security" in the subject.

Never report a security problem in a public issue, a pull request, a discussion or on Discord. Please keep the details private until a fix is released.

## What to include

- What someone could do with it, and what access they would need first.
- The steps to reproduce it, as few as possible.
- Which part it affects, its version, and your operating system.
- For anything involving a radio: the model, how it is connected, and whether it transmitted.
- Logs or screenshots if they help. Take out passwords, Guest Pass codes, pairing links and other people's details first.

## Supported versions

Only the latest release is supported. Please update and check that the problem is still there before you report it. Security fixes go into a new release, not into older ones.

## Scope

In scope:

- POTACAT for Windows, macOS and Linux
- ECHOCAT, in the phone app and in the browser
- Guest Pass
- POTACAT Cloud
- potacat.com

**Unauthorized transmit is the most serious problem we can have.** That means anything that lets someone key a radio they have no permission to use, keeps a radio transmitting after it should have stopped, or gets a guest past the limits the owner set. Report it even if you are not sure.

Problems in a radio's own firmware, or in other companies' software and services, belong with whoever makes them. If POTACAT makes such a problem worse, tell us too.

## Testing rules

- Test only on your own station and your own account.
- Do not connect to, listen through or transmit from anyone else's station, even if you find that you can. Stop there and report it.
- Do not open, change or keep other people's data. If you come across some, stop and tell us.
- Do not run load tests, denial-of-service tests or automated scans against POTACAT Cloud or potacat.com.
- Transmit into a dummy load where you can. Your licence and your local rules still apply.

## What happens next

The maintainer reads the report, tries to reproduce it, and may write back with questions. If it is confirmed, the fix goes into a release.

POTACAT is a small project, so we do not promise response times. There is no bug bounty, and we do not pay for reports.
