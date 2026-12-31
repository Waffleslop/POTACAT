# Static checks

Two tools read the code without running it. Both pass on the code as it is: a fault that was there when a check
was added is on a list, and only a new one fails. `test/static-checks-test.js` runs both, so `npm test`, the
pre-push hook and CI do too. Both are dev dependencies; "is not installed" means run `npm ci`.

## ESLint: `npm run lint`

`eslint.config.js` holds the rules, a small set to start:

| Rule | Where | What it finds |
| --- | --- | --- |
| `no-undef` | `main.js`, `main/`, `lib/`, `preload*.js` | A name that is used and never declared |
| `no-implicit-globals` | the same files | A global made by accident, such as an assignment to a name that was never declared |
| `potacat/max-function-lines` | those and `renderer/` | A function over 150 lines. The start function that wraps a whole file in `main/` is not counted; the functions inside it are |

In `renderer/` only function length is checked. A window's scripts share one scope, so every top-level name there
is a global on purpose and most names come from another file. The first two rules cannot tell a fault from that
design. Tests, generated code and the native add-ons are not linted.

The list of faults already there is `scripts/eslint-suppressions.json`: for each file, how many of each rule.

- **A new fault.** The output names the file, line and rule. Fix it: move part of a long function into a function of
  its own or into `lib/`; declare or load the missing name.
- **You fixed a listed fault.** Run `node scripts/lint.js --prune-suppressions` and commit the list. A list that
  lags behind is not an error, so that two pull requests which each shorten it do not fail once both are merged.
- **The fault cannot be fixed now.** `node scripts/lint.js --suppress-all` adds it to the list. The pull request
  then shows the list growing, where a reviewer sees it.

## Type checking from comments: `npm run typecheck`

No TypeScript files. `tsc` reads the JavaScript and its JSDoc comments (`jsconfig.json`), and `scripts/typecheck.js`
keeps the errors of the files being checked:

- every file in `main/`;
- a file in `lib/` that opts in with `// @ts-check` in its first lines. A new file in `lib/` should.

`tsc` also reads the files those load, but their errors are not reported until they opt in.
`node scripts/typecheck.js --all` shows everything.

The errors that were in `main/` when the check was added are in `scripts/typecheck-baseline.json`, counted per file
and error code.

- **A new error.** The output shows every error of that kind in the file, because a listed one and a new one look
  the same. Fix the new one: say what the value is in a JSDoc comment (`/** @type {...} */`, `@param`), or check it
  before use.
- **You fixed a listed error.** Run `node scripts/typecheck.js --lower` and commit the file. `--lower` never raises
  a count.
