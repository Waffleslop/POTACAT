# Refactoring measures

`main.js` and `renderer/app.js` are being untangled, not only shortened. Line count alone cannot show that: code
can move to another file and stay as tangled as before. These measures show it. Each is counted by a script, has a
number in a committed file, and can only go down. A test fails when the code goes over a number.

## The measures

`node scripts/refactor-measures.js` prints each one with its limit. The numbers are in `scripts/refactor-limits.json`.
`test/refactor-measures-test.js` checks them.

| Measure | What is counted | How to lower it |
| --- | --- | --- |
| `topLevelVars` | Names declared with `let` or `var` at the top level of `main.js`, and of `renderer/app.js` together with `renderer/app/*.js` (those share one scope). `let { a, b } = x` is two names. Any function in the file can change them | Give the state one owner: a module in `lib/` or `main/` that holds it and offers get, set and a change notice |
| `longFunctions` | Every function over 300 lines, by name with its length: one list for `main.js` with `main/*.js`, one for `renderer/app.js` with `renderer/app/*.js`. None may grow, and there may be no new one. A callback counts, so the start-up block in `main.js` is one function. The start function that wraps a whole file in `main/` is the file and is not listed; the functions inside it are | Move a part with one job into a function or file of its own |
| `handed` | For each file in `main/`: the names its start function takes, plus the names `main.js` keeps sending it through `share()`. Each name counts one, nested names too. An object taken whole (`function start(deps)`) is counted by the properties of it the file uses, also through another name for it (`const d = deps`). A rest (`...others`) fails, because it hides what is taken. A new file may be handed 8 | Let the file own its state, so that it needs less from `main.js`. Bundling the same names into one object does not lower the number. An owner with one way in (`store.get('x')`) is one thing. A module from `lib/` is better loaded by the file itself than handed in |
| `reach` | The same count as `handed`, except that an object which comes from another file in `main/` (`windowLook`, `eventBoards`) counts by the names the file uses of it, also through another name for it or a function that gives it (`() => windowLook`). Passed on whole, it counts by all that the other file gives. `handed` counts such an object as one. An owner from `lib/owned-value.js` counts one in both. Each file is held to the value it had on 2026-12-31; a new file may reach 8 | Hand over the few functions that are needed, or move them to the file that uses them |
| `textTests` | Test files that read source as text through `test/_src.js`. They prove the words are there, not that the code works | When a file can be loaded with fakes, test what it does and delete the text test |

A function with no name of its own is listed by what it is assigned to or the call it is handed to, such as
`ipcMain.handle('save-settings') callback`. Two with the same name in one list are `name` and `name #2`, in file
order.

What `handed` cannot see, and a reviewer looks for:

- **A getter.** A file handed `getRadio` that then uses many properties of `getRadio()` counts one. `reach` sees it only
  when what it gives is another file in `main/`.
- **A holder.** A named entry counts one whatever the file uses of it, because for `fs`, `path` or a module from
  `lib/` the properties say nothing about how tangled the file is. So several things bundled into one named
  object (`ctx`, then `ctx.a`, `ctx.b`) count one as well. `main.js` cannot build such an object inside the start
  call (`{ ctx: { a, b } }` is refused by `test/main-process-names-test.js`), but it can build it on the line
  above.

Two rules have no number:

- **No file in `main/` loads another file in `main/`.** `main.js` starts each one and hands it what it needs. Rules
  that two of them share go in `lib/`. The same test checks this.
- **The message names are a committed list**, described below.

### When the test fails

- **A number went up, or there is a new function over 300 lines.** The message names the measure and the file. Do
  what the table says. If the change cannot wait, add the line the message prints to `"raised"` in
  `scripts/refactor-limits.json`, with a reason. A reviewer sees it there. A raise for a measure of `main.js` or
  `renderer/app.js` needs the maintainer's yes first; without it, make room by moving code out.
- **A number is well under its limit, or a listed function is gone.** Run
  `node scripts/refactor-measures.js --lower` and commit the file. `--lower` never raises a number.
- **A listed function was renamed or moved.** By name it is a new function, and its old line is gone. `--lower`
  carries the line over when exactly one function without a line could be the old one: it is no longer than the
  listed length, and it has the same name or is in the same list. It prints each line it carried, and the
  reviewer checks each one: it cannot tell a rename from one long function deleted and another, shorter one added. When two could be it, nothing is carried and the output says which line to add by hand. A function
  that is longer than the old line never gets it.

A number may sit a little above today's value before the test asks for `--lower`: 10 names, 50 lines of a function,
2 things handed, 2 reached, 10 text tests. This only absorbs small drops. It is there so that two pull requests which each
lower the same number do not fail on master once both are merged. If git reports a conflict in
`scripts/refactor-limits.json` for that reason, take either side, run `--lower` and commit.

The list of long functions and the message list have no slack for something that is gone: they fail until the list
is brought down. So when two pull requests each remove a listed function or a message name and both merge, master
can fail though each passed alone. The next pull request on master then runs
`node scripts/refactor-measures.js --lower` (or `node scripts/message-names.js --update`) and commits the result.

There is no command that raises a number. `--baseline` writes the file once, when it does not exist yet, and
refuses after that.

## The message names

`scripts/message-names.json` lists the name of every message between the windows and the main process, and of every
ECHOCAT event the main process listens for:

| List | What it holds |
| --- | --- |
| `mainHandles.handle`, `mainHandles.on` | Names the main process handles (`ipcMain.handle`, `ipcMain.on`) in `main.js`, `main/` and `lib/`, each with how many handlers it has |
| `preloads` | For each preload script: the names it sends (`invoke`, `send`) and the names it listens for (`listen`). A name can be in several scripts; each has its own line |
| `echocat` | Events the main process listens for on the ECHOCAT server (`remoteServer.on`, and listeners attached inside `onRemoteServer`), each with how many listeners it has. Some have two on purpose |

`test/message-names-test.js` fails when the code and the list differ: a name that is new, lost or renamed, a name
lost from one preload script while another keeps it, or one of two listeners for the same event lost. If the change
is meant, run `node scripts/message-names.js --update` and commit the list with the change. The pull request then
shows each difference as one line. A move that should change nothing shows no line.

The list holds names and counts only. Whether each window message is handled exactly once, by the right kind of
handler, is `test/ipc-messages-test.js`. The wire contract with the ECHOCAT app is `docs/echocat-protocol.md`.
