# F# Quarto Engine

A Quarto [execution engine extension](https://quarto.org/docs/extensions/engine.html)
that runs `{fsharp}` code cells on the **Verso F# Interactive kernel**
(the successor to .NET Interactive's F# kernel), through a persistent
host process. State is shared across all cells of a document, just like a
notebook kernel.

## Install

```bash
quarto add fradav/quarto-fsharp
```

Requirements: Quarto ≥ 1.11 and a .NET SDK (`dotnet`). The first render
builds the small host project (`dotnet build`, ~1 min with the NuGet
download); later renders start in ~1 s.

## Usage

````markdown
```{fsharp}
let squares n = [ 1 .. n ] |> List.map (fun x -> x * x)
squares 10
```
````

This repository also contains a demo document that renders against the
extension in `_extensions/`:

```bash
quarto render example.qmd
```

Note: Quarto binds a single execution engine per document — a given
`.qmd` can use `{fsharp}` cells or `{fable}` cells (the
[`quarto-fable`](https://github.com/fradav/quarto-fable) engine), but not
both in the same file.

## How it works

- `src/fsharp.ts` (bundled to `_extensions/quarto-fsharp/fsharp.js`) claims
  `{fsharp}` cells, launches the host, and rewrites the document: each
  claimed cell becomes an echo block (` ```{.fsharp} `) plus output blocks
  (` ```{.cell-output} ` for text, ` ```{=html} ` raw HTML for rich
  output, error blocks for exceptions).
- `_extensions/quarto-fsharp/host/` is a small .NET console app referencing
  the `Verso`, `Verso.Abstractions` and `Verso.FSharp` NuGet packages. It
  speaks JSONL on stdin/stdout:
  `{"id":1,"code":"let x = 1"}` → `{"id":1,"ok":true,"outputs":[{"mime":"text/html","text":"…"}]}`.
- The host is built automatically on first render; one host runs per
  document render and exits when the render finishes.
- Verso's F# formatters produce styled HTML automatically for records,
  collections, DUs, options, results…

## Rich / interactive output

`display value` is pre-injected by the kernel. For raw HTML (and thus any
client-side interactive widget — see the Chart.js cell in
`example.qmd`):

```fsharp
let html (s: string) =
  Verso.Abstractions.DisplayExtensions.Display(s, "text/html")

html "<div><canvas id='c'></canvas><script src='…'></script></div>"
```

`#r "nuget: Package, Version"` works inside cells (the first use downloads
the package and the cell output may include an extra "Installed Packages"
HTML block).

## Environment overrides

- `QUARTO_FSHARP_DOTNET` — dotnet executable (default `dotnet`)
- `QUARTO_FSHARP_HOST_DIR` — alternate host project directory

## Development

Edit `src/fsharp.ts`, then rebuild the bundle:

```bash
quarto call build-ts-extension src/fsharp.ts
```

(`src/deno.d.ts` and `src/quarto-types.d.ts` are editor-only shims; Quarto
supplies the real `Deno` and `@quarto/types` surfaces at runtime.)

## Troubleshooting

- First render builds the host (~1 min with package download); later
  renders start in ~1 s.
- `HOST-NOTES.md` documents the host protocol internals and known quirks
  (the kernel swaps `Console.*` during evaluation, which is why the host
  captures raw std streams at startup and why responses arrive only
  between requests).
