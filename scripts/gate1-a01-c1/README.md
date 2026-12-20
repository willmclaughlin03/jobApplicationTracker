# Gate 1 A01 C1 Windows build qualification

These two helpers preserve the Windows procedure for a single local production
build of `cd06ce41cec2268f587ded98a0a793038cfeae4a`. The tracked copies support
review and offline tests. They refuse to run the qualification from this directory.
Publishing them does not authorize an attempt or establish a successful build.

## Offline tests

From the repository root with the reviewed dependencies available, use Python 3.13
and Node 22. These commands use in-memory fixtures and mocked process controls.

```sh
python -I -S -B scripts/gate1-a01-c1/__tests__/test_phase_c.py
node --check scripts/gate1-a01-c1/guard.cjs
node node_modules/jest/bin/jest.js --config '{"testEnvironment":"node","roots":["<rootDir>/scripts/gate1-a01-c1"],"transform":{}}' --runInBand --no-cache --runTestsByPath scripts/gate1-a01-c1/__tests__/guard.test.js
node node_modules/eslint/bin/eslint.js --max-warnings=0 scripts/gate1-a01-c1/guard.cjs scripts/gate1-a01-c1/__tests__/guard.test.js
```

The default Jest selections do not include these suites. The tests do not load
native bindings, create a Windows Job Object, change networking or run Next.js.

## Scope of the local procedure

The approved local setup keeps the helpers in `.tmp/a01-redirect-qualification/`
with an empty private `runtime/` directory. The launcher derives the repository
root from that location. It requires the retained `a01-dev-dependencies` and
separate `a01-redirect-qualification` worktrees below `.tmp/worktrees/`. The
qualification tree must contain a physical copy of the reviewed Windows
dependencies. Source, checkout bytes, Node executable and dependency inventory
are pinned. A clean clone alone cannot reproduce these prerequisites. Preserve
any existing working copies, approved evidence and receipts.

- `phase_c.py` checks those inputs and creates a synthetic child environment.
  Its validation mode does not run application code. Execution requires a
  separate operator decision, a disconnected host and local confirmation.
- The operator keeps external network paths disconnected until all child
  processes have stopped. Adapter snapshots cannot establish continuous
  isolation. Local worker IPC, pipes and TCP loopback must remain available.
- Each Node step runs under a Windows job limited to 32 active processes and
  8 GiB of committed memory. The build has a ten-minute deadline within a
  thirty-minute exercise. A reserved `result.json` prevents automatic replay.
  Preserve failures and review uncertain cleanup before any new decision.
- `guard.cjs` verifies package resolution and native loading, then supplements
  the existing protected-page checker with all 33 routes, 13 SSR data paths,
  Node middleware, matcher samples, headers, slash redirect and build roots.
  The supervisor inspects traces, CSS, the local font and synthetic literals.
  It checks generated package junctions against the private dependency copy.

The operator reviews the sanitized receipt and retains the isolated build for a
separate decision. Literal matching cannot establish comprehensive artifact
privacy. Server startup, HTTP requests, hosted behavior and credentialed provider
checks remain outside C1.
