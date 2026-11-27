# Contributing

Thanks for your interest in txflow. Bug reports, design discussion and pull requests are all
welcome.

## Development setup

Requires Node.js 20 or later and npm.

```sh
npm install
npm test          # Vitest, against the simulated chain (no network, no real node)
npm run lint      # ESLint (type-aware) + Prettier check
npm run typecheck
npm run build     # tsup: ESM + CJS + type declarations for each entry point
npm run example   # ambiguous-send walkthrough in examples/
```

## Guidelines

- **Open an issue first** for anything beyond a small fix, so the design can be agreed before
  code is written.
- **Safety over liveness.** When the chain's answer is ambiguous, txflow waits and re-checks; it
  never re-signs an existing intent. Changes that trade this away will not be merged.
- **State machine changes** go through `src/state-machine.ts` and the README diagram together.
- **Store changes go through the conformance suite.** Behaviour shared by stores belongs in
  `test/conformance/store-conformance.ts`. A new store is done when it passes that suite
  unchanged.
- **New failure modes get a `SimulatedChain` test** that reproduces them deterministically.
- Run `npm run format` before committing. CI runs lint, typecheck, test and build on Node 20
  and 22.
- Update `CHANGELOG.md` under the unreleased section for user-visible changes.

## Reporting security issues

Please do not open public issues for security problems. Contact the maintainer privately via the
email on their GitHub profile.
