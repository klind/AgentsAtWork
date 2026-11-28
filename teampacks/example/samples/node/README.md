# Reference sample: a module in a Node HTTP service

This is how this team adds a module to a Node service. A greenfield job reads it before it writes
anything, and builds the new module the same way. Where a prompt and this sample disagree, the
sample wins.

Replace it with your own: a small, real module from your codebase that builds and has tests, kept
up to date as your conventions change.

## What it shows

A `greetings` module with two features, adding a greeting and listing them, plugged into a small
HTTP server. It runs as TypeScript on Node 24 with no compile step and no runtime dependencies;
`npm run build` type-checks, and `npm test` runs Node's own test runner.

```
src/
  http.ts                          shared by every module: the route, sending, reading a body, ValidationError
  server.ts                        the server: one line per module in MODULES
  greetings/
    store.ts                       the module's data and its rules, kept in memory   (foundation)
    module.ts                      the module's route table, one line per feature    (finalize)
    features/
      add/add.ts                   POST /greetings                                    (a slice)
      list/list.ts                 GET  /greetings                                    (a slice)
test/
  support.ts                       starts the server on a free port and calls it      (foundation)
  greetings/
    module.test.ts                 what spans the module                              (tests pass)
    features/
      add/add.test.ts              the add feature's own tests                        (a slice)
      list/list.test.ts            the list feature's own tests                       (a slice)
```

## The rules it follows

1. A module lives in `src/<module>/`, its tests in `test/<module>/`.
2. Each feature is a folder of its own, `src/<module>/features/<feature>/`, with its tests in
   `test/<module>/features/<feature>/`. A feature exports one handler that takes a `Route` and
   answers whether it handled it.
3. What more than one feature uses is in the module's `store.ts`: the data, its type, and the rules
   that check input. Features never import each other.
4. The module's `module.ts` is its route table: it asks each feature in turn. A new feature is one
   more line there.
5. The server knows modules, not features: `MODULES` in `src/server.ts` is one line per module.
6. Bad input throws `ValidationError` from `src/http.ts`, and the server answers 400 with its
   message. Anything else unexpected answers 500. Every answer is JSON, `{"error": "..."}` on
   failure.
7. Tests go through HTTP, with `test/support.ts`, the way a client would use the API. Each test file
   starts its own server, so tests never share data.
8. Every change adds a line to the changelog, under Unreleased, saying what changed for someone who
   uses the API.
