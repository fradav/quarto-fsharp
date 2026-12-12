# FsharpHost — Verso-backed F# execution host (Quarto engine backend)

A minimal .NET console host that executes F# code received as JSON Lines on stdin, in a
**persistent F# Interactive session**, and writes one JSON Line response per request to
stdout. All diagnostics go to stderr; stdout is exclusively the protocol channel.

## Packages

Added with `dotnet add package` into `FsharpHost/FsharpHost.fsproj`:

| Package | Version | Role |
|---------|---------|------|
| `Verso` | 1.2.3 | Embeddable notebook engine (`Scaffold`, `ExtensionHost`) |
| `Verso.Abstractions` | 1.2.3 | Pure interfaces + models (`CellOutput`) |
| `Verso.FSharp` | 1.2.3 | F# Interactive kernel extension (FCS-based) |

## TFM

`net10.0` — built and run successfully with SDK **11.0.101** (no fallback to `net11.0`
was needed; the net10.0 targeting pack resolved fine).

## API that mattered (exact names)

From the [embedding guide](https://github.com/DataficationSDK/Verso/blob/main/docs/guides/embedding-the-engine.md):

- `Verso.Extensions.ExtensionHost` + `LoadBuiltInExtensionsAsync()`
  - Phase 2 of this scan loads any `*.dll` in the app output directory that references
    `Verso.Abstractions`, so the co-deployed `Verso.FSharp` assembly is **auto-discovered**.
    No manual kernel registration is needed.
- `Verso.Scaffold(NotebookModel(), extensionHost, null)` → call `InitializeSubsystems()`
  after extensions are loaded.
- `Scaffold.RegisteredLanguages` — used at startup to assert the `"fsharp"` kernel is present
  (the F# kernel's `ILanguageKernel.LanguageId` is exactly `"fsharp"`).
- `Scaffold.ExecuteCodeCaptureOutputsAsync(code, "fsharp")` → `Task<IReadOnlyList<CellOutput>>`
  — executes arbitrary code on a transient cell without adding it to the notebook. State
  persists because the kernel owns a long-lived `FsiEvaluationSession`.
- `Verso.Abstractions.CellOutput` (sealed record): `MimeType`, `Content`, `IsError`,
  `ErrorName`, `ErrorStackTrace`.
  - **Errors are returned as outputs with `IsError = true`, not thrown.** The host maps any
    error outputs to `{"ok":false,"error":...}`; a thrown exception is caught as a second
    safety net around each request.
- `Scaffold.DisposeAsync()` on stdin EOF.

## Protocol implementation details

- Request parse: `System.Text.Json.JsonDocument`; the `id` token is kept as **raw JSON** and
  echoed verbatim (numbers stay numbers, absent id → `null`).
- Response build: `System.Text.Json.Nodes.JsonObject/JsonArray`, one compact line + explicit
  `Console.Out.Flush()`.
- **stdout purity**: the Verso F# kernel (`FsiSessionManager.EvalInteraction`) swaps
  `Console.Out`/`Console.Error` for `StringWriter`s during evaluation and restores them in a
  `finally` — kernel output never touches the host's stdout. `printfn` text comes back as
  regular `text/plain` outputs (with its trailing newline), in stream order.
- Host pins `CultureInfo("en-US")` (`DefaultThreadCurrent[UI]Culture`) at startup so FSI
  diagnostics and number formatting don't depend on the machine locale (they otherwise
  followed the OS language — observed French parse errors).
- Empty stdin lines are skipped silently (no response — they are not requests). Malformed
  JSON → `{"id":null,"ok":false,...}`; missing/non-string `code` → error keeping the echoed
  id.
- Single-threaded by design: read line → execute → respond → repeat.

## Build & run

```bash
cd "/Users/fradav/Documents/Dev/dotnet/F#/quarto-engines/fsharp-engine/host/FsharpHost"
dotnet build
# protocol test (state persistence):
printf '{"id":1,"code":"let x = 41"}\n{"id":2,"code":"x + 1"}\n' | dotnet run --no-build
# error path:
printf '{"id":1,"code":"1/0"}\n' | dotnet run --no-build
```

First run restores packages (this machine's NuGet link is slow: ~3 min per package).

## Round-trip transcript (actual)

```json
{"id":1,"ok":true,"outputs":[]}
{"id":2,"ok":true,"outputs":[{"mime":"text/plain","text":"42"}]}
```

→ `x` bound in request 1 is visible in request 2: **state persists**. A `let` binding of
`unit` produces zero outputs (correct for the contract).

Error path:

```json
{"id":1,"ok":false,"error":"System.DivideByZeroException: Attempted to divide by zero."}
```

Extended checks (all stdout lines validated as strict JSON per line):

- `y * y` → `"42"`-style `text/plain`; after a deliberate **parse error** request, a later
  `y + 1` still returned `11` — the session survives failed requests.
- `[1..3]` and an anonymous record → `text/html` outputs (see below).
- `printfn "captured"; 7` → two `text/plain` outputs: `"captured\n"` then `"7"`.
- Malformed lines / missing `code` handled without desyncing the id echo.
- `#r "nuget: Newtonsoft.Json"` → resolves and installs (first resolution ~9 s here), then
  `JsonConvert.SerializeObject({| a = 1 |})` → `{"a":1}` in later requests.

## Limitations / integrator notes

1. **HTML outputs**: produced by Verso's built-in F# data formatters (collections, records,
   DUs, options, results, maps, sets, tuples render as styled HTML fragments; they include a
   `<style>` block per output using `var(--vscode-*, fallback)` CSS custom properties with
   hardcoded defaults, so fragments render standalone outside VS Code). The host passes
   `MimeType`/`Content` through untouched — Quarto receives whatever MIME types the engine
   emits (`text/plain`, `text/html`, and can be `image/svg+xml`, `application/json`, etc.).
2. **`#r "nuget:..."` works** inside cell code (verified with Newtonsoft.Json 13.0.4). The
   installation itself emits an extra `text/html` "Installed Packages" output that appears in
   the outputs array — callers may want to filter or expect it. First package resolution
   costs seconds (network); subsequent requests are ~ms.
3. **No kernel warm-up**: the first request pays FSI startup (~1.1 s locally, including
   assembly reference setup from `TRUSTED_PLATFORM_ASSEMBLIES`). For lower first-cell
   latency, call `scaffold.WarmUpKernelAsync("fsharp")` once at startup (not wired in this
   spike).
4. **No per-request timeout / cancellation**: a runaway cell (`while true do ()`) blocks the
   host process indefinitely — consistent with the single-threaded design mandate, but the
   Quarto side should consider an orchestrated watchdog/restart.
5. Session lifetime = process lifetime. A fresh process = fresh session (no serialization of
   state between host restarts). Kernel restart is available via `Scaffold.RestartKernelAsync`
   if the integrator wants a `restart` request type later.
6. Compile-error text comes from FSI diagnostics (pinned en-US); it includes FSC position
   info (`input.fsx (1,1)-(1,12) parse error ...`) and may be multi-line — it is correctly
   JSON-escaped in the response.
7. Startup failure mode: if the `fsharp` kernel is not registered, the host logs to stderr
   and exits with code 1 before reading stdin.