# test-honesty

A local ESLint plugin with six rules that catch tests which pass or fail for the wrong reason. It
is one plain ESM file with no dependencies and works with ESLint 9 and 10 flat config.

## Rules

| Rule                    | Flags                                                                                                     | Do instead                                                       | Runs on    |
| ----------------------- | --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ---------- |
| `no-wall-clock-assert`  | An upper bound on elapsed real time, such as `expect(Date.now() - started).toBeLessThan(1500)`            | Fake timers, or assert the event order that proves the deadline  | test files |
| `no-fixed-sleep`        | Awaiting a fixed sleep in a test or hook, such as `await new Promise((r) => setTimeout(r, 50))`           | Fake timers, or await the event or promise that signals the work | test files |
| `no-spy-polling`        | `vi.waitFor`, `vi.waitUntil` or `expect.poll` on a spy or call recorder, and loops until a clock deadline | Await a promise the handler resolves, or the operation itself    | test files |
| `no-conditional-assert` | An `expect` behind `if`, `?:`, `&&`, `switch` or `catch` inside a test, fakes in the test included        | Split or parametrize the test so every case asserts              | test files |
| `no-branching-expected` | An expected value chosen by branching on a `test.each` or `describe.each` row                             | Give the table an expected column, or split the table            | test files |
| `no-empty-catch`        | A discarded promise with an empty rejection handler, such as `send().catch(() => {})`                     | Handle or log the rejection, or disable the line with a reason   | every file |

## Wiring it into a repo

Copy `test-honesty.js` and `test-honesty.test.js` into `eslint/` at the repo root, then spread the
plugin's recommended entries at the end of `eslint.config.js`:

```js
import js from "@eslint/js";
import tseslint from "typescript-eslint";
import testHonesty from "./eslint/test-honesty.js";

export default tseslint.config(
    // the repo's existing entries stay as they are
    ...testHonesty.configs.recommended,
);
```

`configs.recommended` is these two entries, which a repo can also write out by hand to change the
globs:

```js
const sources = "{js,mjs,cjs,jsx,ts,mts,cts,tsx}";

export const entries = [
    {
        files: [
            `**/*.{test,spec}.${sources}`,
            `**/{test,tests,__tests__,e2e,testing}/**/*.${sources}`,
        ],
        plugins: { "test-honesty": testHonesty },
        rules: {
            "test-honesty/no-wall-clock-assert": "error",
            "test-honesty/no-fixed-sleep": "error",
            "test-honesty/no-spy-polling": "error",
            "test-honesty/no-conditional-assert": "error",
            "test-honesty/no-branching-expected": "error",
        },
    },
    {
        plugins: { "test-honesty": testHonesty },
        rules: { "test-honesty/no-empty-catch": "error" },
    },
];
```

The plugin also exports the test globs as `testFiles`. Keep the extensions in them. A bare
`**/test/**` makes ESLint try to parse the JSON, Go and other files in those folders.

## Running the rule tests

The tests use ESLint's `RuleTester` with the `typescript-eslint` parser, both of which each repo
already has.

```sh
node --test eslint/test-honesty.test.js
```

Under Vitest the same file runs once its path is in `test.include`, for example
`"eslint/*.test.js"`.

## Turning one finding off

Only for a deliberate case, with the reason after `--`:

```ts
// eslint-disable-next-line test-honesty/no-empty-catch -- the stream may already be closed
reader.cancel().catch(() => {});
```

## What each rule leaves alone

- Fake timers: a sleep or a wall-clock bound is skipped only inside the test or `describe` that
  calls `vi.useFakeTimers()` (or `jest.useFakeTimers()`), or everywhere when the call sits at module
  level, and only when the faked APIs cover it. `vi.useFakeTimers({ toFake: ["setInterval"] })`
  leaves `setTimeout` and `Date` real, so a sleep or an elapsed bound in that test is still flagged.
- `no-wall-clock-assert` allows lower bounds such as `toBeGreaterThanOrEqual(50)`, which a real
  delay always meets.
- `no-fixed-sleep` flags only a sleep the test or hook awaits itself, or one inside an `act`,
  `waitFor`, `then`, `catch`, `finally` or `step` callback it runs. A delay inside a fake server's
  handler, a timer the test does not await, and `setImmediate` are allowed. A sleep helper is
  followed when it is defined in the same file.
- `no-spy-polling` allows `vi.waitFor` on any value that is not a spy, a `.mock` record, or a
  `.length` or `.size` count, and any callback with more than one statement. Its clock-deadline
  loop check runs only in `*.test.*`, `*.spec.*`, `*.e2e.*`, `*.fixture.*` and `*.test-utils.*`
  files and under `test`, `tests`, `__tests__` and `e2e` folders, so retry loops in app code and in
  `testing/` harnesses stay allowed.
- `no-conditional-assert` allows `if (!r.ok) throw ...` followed by an unconditional `expect`, and
  helpers outside a test body.
- `no-branching-expected` looks only at branches inside an `expect` call's arguments.
- `no-empty-catch` flags only a promise whose result is dropped (an expression statement or
  `void`). An awaited, assigned or returned `.catch(() => {})` is left alone, as is a handler that
  does anything.

Rules left out on purpose: bans on fakes in tests, raised timeouts, process starts in tests, and
every style rule.

## Origin

The rule logic is adapted from these rules of `@interfere/landmines` 0.3.1, an Oxlint plugin:
`no-elapsed-time-bound`, `no-fixed-sleep`, `no-unsignaled-poll`, `no-conditional-expect`,
`no-parameter-branch` and `no-silent-catch`. The port drops the per-file allowlists, makes the
fake-timer check follow the test and the faked APIs instead of the whole file, and lets
`no-empty-catch` run on test files too.

```text
MIT License

Copyright (c) 2026 Interfere, Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
