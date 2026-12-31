# Refactoring measures

`main.js` and `renderer/app.js` are being untangled, not only shortened. Line count alone cannot show that: code
can move to another file and stay as tangled as before. These measures show it. Each is counted by a script, has a
number in a committed file, and can only go down. A test fails when the code goes over a number.

## The measures

`node scripts/refactor-measures.js` prints each one with its limit. The numbers are in `scripts/refactor-limits.json`.
`test/refactor-measures-test.js` checks them.

| Measure | What is counted | How to lower it |
| --- | --- | --- |
| `topLevelVars` | Names declared with `let` or `var` at the top level of `main.js`, and of `renderer/app.js` together with `renderer/app/*.js` (those share one scope). Any function in the file can change them | Give the state one owner: a module in `lib/` or `main/` that holds it and offers get, set and a change notice |
| `longestFunction` | Lines of the longest function in `main.js` and `main/*.js`, and in `renderer/app.js` and `renderer/app/*.js`. A callback counts, so the start-up block in `main.js` is one function | Move a part with one job into a function or file of its own |
| `handed` | For each file in `main/`: the names its start function takes, plus the names `main.js` keeps sending it through `share()`. A new file may be handed 8 | Let the file own its state, or hand it one object that does. A long list means the file is not yet separate |
| `textTests` | Test files that read source as text through `test/_src.js`. They prove the words are there, not that the code works | When a file can be loaded with fakes, test what it does and delete the text test |

Two rules have no number:

- **No file in `main/` loads another file in `main/`.** `main.js` starts each one and hands it what it needs. Rules
  that two of them share go in `lib/`. The same test checks this.
- **The message names are a committed list**, described below.

### When the test fails

- **A number went up.** The message names the measure and the file. Do what the table says. If the change cannot
  wait, add the line the message prints to `"raised"` in `scripts/refactor-limits.json`, with a reason. A reviewer
  sees it there.
- **A number is well under its limit.** Run `node scripts/refactor-measures.js --lower` and commit the file.
  `--lower` never raises a number. A small difference is let be, so that two pull requests which each lower the
  same number do not fail once both are merged.

`--baseline` sets every number to today's value, up or down. It is for the pull request that adds a measure. After
that a number goes up only through `"raised"`.

## The message names

`scripts/message-names.json` lists the name of every message between the windows and the main process, and of every
ECHOCAT event the main process listens for:

| List | What it holds |
| --- | --- |
| `mainHandles.handle`, `mainHandles.on` | Names the main process handles (`ipcMain.handle`, `ipcMain.on`) in `main.js`, `main/` and `lib/` |
| `windowsSend.invoke`, `windowsSend.send` | Names the preload scripts send |
| `windowsListen` | Names the preload scripts listen for |
| `echocat` | Events the main process listens for on the ECHOCAT server (`remoteServer.on`, and listeners attached inside `onRemoteServer`) |

`test/message-names-test.js` fails when the code and the list differ. If the change is meant, run
`node scripts/message-names.js --update` and commit the list with the change. The pull request then shows each
new, renamed or lost name as one line. A move that should change nothing shows no line.

The list holds names only. Whether each window message is handled exactly once, by the right kind of handler, is
`test/ipc-messages-test.js`. The wire contract with the ECHOCAT app is `docs/echocat-protocol.md`.
