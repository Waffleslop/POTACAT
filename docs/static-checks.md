# Static checks

Two tools read the code without running it. Both pass on the code as it is: a fault that was there when a check
was added is on a list, and only a new one fails. `test/static-checks-test.js` runs both, so `npm test`, the
pre-push hook and CI do too. Both are dev dependencies; "is not installed" means run `npm ci`.

The lists only go down. No command raises a number: `--lower` brings a list down to today's code, and a new line
is added only by hand, where a reviewer sees it. Something that is on a list and no longer in the
code fails until `--lower` is run, so a fault that was fixed cannot come back unseen.

## ESLint: `npm run lint`

`eslint.config.js` holds the rules, a small set to start:

| Rule | Where | What it finds |
| --- | --- | --- |
| `no-undef` | `main.js`, `main/`, `lib/`, `preload*.js` | A name that is used and never declared |
| `no-implicit-globals` | the same files | A global made by accident, such as an assignment to a name that was never declared |
| `potacat/max-function-lines` | those and `renderer/` | A function over 150 lines that is not on the list, or a listed one that grew |

In `renderer/` only function length is checked. A window's scripts share one scope, so every top-level name there
is a global on purpose and most names come from another file. The first two rules cannot tell a fault from that
design. Tests, generated code and the native add-ons are not linted.

Two shapes are a whole file, not a long function, and are not counted; the functions inside them are:

- the start function of a file in `main/` (`module.exports = function startX({ ... }) {`), in `main/` only;
- a module wrapper called at once as a statement at the top of a file
  (`(function (root, factory) { ... })(this, function () { ... });`), the way `lib/` modules that also load in a
  page are written. The same wrapper inside a function is counted.

### The lists

`scripts/lint-baseline.json`:

- `longFunctions`: each function that was over 150 lines when the rule was added, by file and name, with its
  length. A listed function may get shorter, never longer. A function with no name of its own is listed by what
  it is assigned to or the call it is handed to, such as `ipcMain.handle('save-settings') callback`; two alike in
  one file are `name` and `name #2`, in file order.
- `switchedOff`: per file, how many comments switch a check off (`eslint-disable`, `@ts-nocheck`, `@ts-ignore`,
  `@ts-expect-error`). The count may not rise. The eight there today switch off rules of other tools.

`scripts/eslint-suppressions.json` is ESLint's own list for the other rules, a count per file. It holds the seven
`no-undef` faults that were there.

### When it fails

- **A new long function, or a listed one grew.** Move a part with one job into a function of its own, or into
  `lib/`. If it cannot wait, add the line the message prints to `scripts/lint-baseline.json`. For `main.js` and
  `renderer/app.js` that needs the maintainer's yes first.
- **A new undeclared name or leaked global.** Declare it or load it.
- **A new comment that switches a check off.** Fix what the check reports.
- **Something listed is gone** (a function shortened under the limit, renamed, moved or deleted; a file deleted; a
  comment removed; a listed `no-undef` fixed). Run `node scripts/lint.js --lower` and commit the lists.
- **A listed function was renamed or moved** (within a file, or to a file in `main/` or `lib/`). By name it is a new
  function. `--lower` carries its line over when exactly one function without a line could be the old one: it is
  no longer than the listed length, and it has the same name (in any linted file) or is in the same file. Each
  carried line is printed, and the reviewer checks each one: it cannot tell a rename from one long function
  deleted and another, shorter one added. When two could be it, nothing is carried and the output says
  which line to add by hand. A function that is longer than the old line never gets it. So after a move: run
  `--lower`, read what it carried, commit.

The lists are exact about what is gone, so two pull requests that each fix a listed fault can both pass alone and
fail together on master: the second one's list still names what the first removed, or the other way round. The
next pull request on master then runs `node scripts/lint.js --lower` (it prunes ESLint's own list too) and
`node scripts/typecheck.js --lower`, and commits the result.

## Type checking from comments: `npm run typecheck`

No TypeScript files. `tsc` reads the JavaScript and its JSDoc comments (`jsconfig.json`), and `scripts/typecheck.js`
keeps the errors of the files being checked:

- every file in `main/`, its folders included;
- a file in `lib/` that opts in with `// @ts-check` in its first lines. A new file in `lib/` should.

`tsc` also reads the files those load, but their errors are not reported until they opt in.
`node scripts/typecheck.js --all` shows everything.

The errors that were in `main/` when the check was added are in `scripts/typecheck-baseline.json`, counted per file
and error code.

- **A new error.** The output shows every error of that kind in the file, because a listed one and a new one look
  the same. Fix the new one: say what the value is in a JSDoc comment (`/** @type {...} */`, `@param`), or check it
  before use. Do not switch it off with a comment; those are counted.
- **Fewer errors than listed.** Run `node scripts/typecheck.js --lower` and commit the file. `--lower` never raises
  a count and never adds one.
