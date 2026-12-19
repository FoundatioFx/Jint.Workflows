# Playground

The docs site's playground at `/playground/`: Jint.Workflows compiled to WebAssembly and run in a Web Worker, with a Monaco editor in the same style as the Jint.TypeScript playground. It's static, so GitHub Pages serves it with the rest of the docs.

- `Jint.Workflows.Playground/` is the .NET side. `PlaygroundRunner` runs one activation the way a host does: deserialize the saved state, build a fresh `WorkflowEngine`, run until the script finishes or suspends, and serialize the state again. `SimulatedSteps` holds the stand-in host steps (an LLM, email, payments...). It's trimmed with reflection-based JSON turned off, which also proves the library works in trimmed and Native AOT apps.
- `web/` is the page (Vite + Monaco). `web/public/worker.js` boots .NET in a worker so a runaway script only blocks a thread the page can terminate. `web/src/workflow.d.ts` describes what scripts can call; keep it in sync with `SimulatedSteps`.
- `examples/` holds the sample workflows. The docs' example pages import the same files.
- `web/designer/` and `web/src/designer/` are the Script Designer at `/playground/designer/` (see below).

## Build

```bash
cd docs
npm run playground:build             # publish .NET, copy _framework, build the page into docs/public/playground/
npm run playground:build -- --check  # and drive every example through the runtime, and run the designer's tests
```

Or directly: `node playground/build.mjs [--check] [--skip-dotnet]`. No workload is needed: the publish is trimmed and interpreted. The project isn't in the solution, so the regular build and test jobs don't need the WebAssembly SDK.

For page work, run the build once (it copies `_framework/` into `web/public/`), then `npm run dev` in `web/` and open http://127.0.0.1:5287/playground/.

## How a session works

- **Run** starts the workflow with the arguments from the Arguments tab. The page owns a virtual clock that starts at the current minute.
- When the run suspends, the page keeps only the JSON state. Each pending suspension gets a card: **Skip ahead** moves the clock to a timer's due time and resumes, **Retry now** does the same for a durable retry, **Raise event** delivers a payload, and **Time out** times out an event wait.
- Every activation is a fresh engine built from that JSON, so the timeline shows what a restart looks like: journal entries replayed, steps that actually ran, and the state size.
- Resuming uses the editor's current script. Change a suspended workflow's steps and the resume fails with `JournalCompatibilityException`, which is what versioning is about.
- An activation that runs longer than 20 seconds terminates the worker and starts a new one. Jint's limits (statements, recursion, memory, time) usually stop runaway scripts first.

## Script Designer

`/playground/designer/` builds workflows and scripts, in JavaScript or TypeScript, as a diagram and shows runs on it live. The docs page is [Visual Designer](../docs/guide/visual-designer.md). The code in `web/src/designer/`:

- `model.ts`: the document, a tree of blocks. `catalog.ts`: what scripts can call, described for people.
- `codegen.ts` writes code and records where each block's code is; `parse.ts` reads code back into blocks (anything without a block stays as custom code); `strip-types.ts` blanks TypeScript types out with spaces so offsets don't move.
- `scope.ts`, `validate.ts`: the data picker's values and the plain-words checks.
- `trace.ts` maps what `ExecutionTracer.cs` reports (statement offsets, step calls) onto blocks. `run-session.ts` drives a test run.
- `ui/`: the designer component (`designer.ts`), the canvas layout (`canvas.ts`), the settings forms (`inspector.ts`, `fields.ts`). No framework.

The page is `web/src/designer-page.ts`. `ExecutionTracer` only runs for requests with `trace: true`, so the playground pays nothing for it.

```bash
cd playground/web
npm test            # unit tests, plus every template on the WebAssembly runtime (needs the build above)
npm run test:e2e    # Playwright, against a build it serves (npx playwright install chromium once; E2E_DEV=1 uses a dev server)
```
