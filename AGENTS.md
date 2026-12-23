# uniz

## Workspace layout

- This repository is a Bun Workspaces monorepo (`apps/*`, `packages/*`), with workspace packages published under the `@escyezi/*` scope.
- `packages/zero` (`@escyezi/zero`) is the zero-runtime-dependency plugin framework package: keep `dependencies`, `peerDependencies`, and `optionalDependencies` empty, avoid external, `node:*`, or `bun:*` imports in production source files (`src/**`), and maintain Sheriff layer boundaries (`layer0` <- `layer1` <- `layer2`).

## Technology

- Use Bun to install dependencies, run scripts, and execute tests (`bun run test` runs workspace tests; `bun run lint` runs formatting, per-package type-checking, Sheriff architecture verification, oxlint, and Knip dead-code checking).
- Run Zero's [standalone smoke test](packages/zero/test/verification/gc/PLAN.md) on Bun and Node.js. Zero has no compatibility requirements for other runtimes.
- Dependency preference order: Web standard APIs -> Node-compatible APIs -> Bun-specific APIs at runtime boundaries -> small, straightforward utility functions implemented locally -> stable third-party libraries for non-trivial functionality.

## Code conventions

- Comment non-obvious intent and constraints, not implementation steps.
- Use JSDoc for public APIs, including `@throws` for expected errors.

## Testing

- Test observable behavior and meaningful failures through module boundaries. During refactoring, update implementation-coupled tests while preserving required behavior coverage.
- Make dependencies explicit and provide narrow seams for time and external IO when useful; avoid abstractions or exposed internals solely for mocking.

## Workflow

- Keep changes scoped to the request; make local refactors when needed to preserve clear boundaries, but avoid unrelated redesigns.
- Before wrapping up, review the changed execution path for unnecessary complexity and implementation-coupled tests. Simplify issues found and report material findings.
- Run `bun run lint` after modifying code.
- Run relevant tests after behavioral changes, for example `bun test <paths>`. Report which checks were run and any that could not be run.
- Do not run `git add` unless explicitly requested by the user.
