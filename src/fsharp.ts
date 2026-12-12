/*
 * fsharp.ts
 *
 * Quarto execution engine for F# code cells, backed by the Verso F#
 * Interactive kernel through a persistent .NET host process
 * (`_extensions/fsharp/host`, a small dotnet console app speaking JSONL
 * over stdio). State (`let` bindings, opens, types) persists across cells
 * of one document, exactly like a notebook kernel.
 *
 * Outputs:
 *  - text/plain  -> fenced ```{.cell-output}``` block
 *  - text/html   -> raw ```{=html}``` block (Verso F# formatters emit HTML
 *    for tables/records, so rich output comes for free)
 *  - errors      -> ```{.cell-output .cell-output-stderr}``` block
 */

// Type imports from Quarto via import map
import type {
  DependenciesOptions,
  EngineProjectContext,
  ExecuteOptions,
  ExecuteResult,
  ExecutionEngineDiscovery,
  ExecutionEngineInstance,
  ExecutionTarget,
  MappedString,
  PostProcessOptions,
  QuartoAPI,
} from "@quarto/types";

let quarto: QuartoAPI;

const kEngineName = "fsharp";
const kCellLanguage = "fsharp";
const kCellTimeoutMs = 180_000;

interface HostOutput {
  mime: string;
  text: string;
}

interface HostResponse {
  id: number;
  ok: boolean;
  outputs?: HostOutput[];
  error?: string;
}

interface Pending {
  resolve: (res: HostResponse) => void;
  timer: number;
}

/**
 * The persistent `dotnet run` host process plus JSONL request/response
 * plumbing. One host is spawned lazily per document render; its stdin is
 * closed in `postprocess` so the process exits when the render is done.
 */
class FsharpHost {
  #cmd: Deno.ChildProcess | undefined;
  #stdin: WritableStreamDefaultWriter<Uint8Array> | undefined;
  #nextId = 1;
  #pending = new Map<number, Pending>();
  #readerDone: Promise<void> | undefined;

  hostDir(): string {
    const override = Deno.env.get("QUARTO_FSHARP_HOST_DIR");
    if (override) {
      return override.endsWith("/") ? override : override + "/";
    }
    // the host project ships alongside the engine bundle
    return decodeURIComponent(new URL("host/", import.meta.url).pathname);
  }

  dotnet(): string {
    return Deno.env.get("QUARTO_FSHARP_DOTNET") ?? "dotnet";
  }

  /** Locate the compiled host binary (build must have run first). */
  hostBinary(): string | undefined {
    const binDir = this.hostDir() + "bin/Debug";
    try {
      for (const entry of Deno.readDirSync(binDir)) {
        if (!entry.isDirectory) continue;
        for (const exe of ["FsharpHost", "FsharpHost.exe"]) {
          const p = `${binDir}/${entry.name}/${exe}`;
          try {
            Deno.statSync(p);
            return p;
          } catch { /* not here */ }
        }
      }
    } catch { /* not built yet */ }
    return undefined;
  }

  /** Build the host project (first render, or after source changes). */
  async prebuild(): Promise<void> {
    const proc = await new Deno.Command(this.dotnet(), {
      args: ["build", this.hostDir(), "-v", "q", "--nologo"],
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).output();
    if (!proc.success) {
      throw new Error(
        `F# host build failed:\n${new TextDecoder().decode(proc.stderr)}`,
      );
    }
  }

  async spawnHost(): Promise<Deno.Command> {
    let bin = this.hostBinary();
    if (!bin) {
      console.error("[fsharp-engine] building F# host (first run)...");
      await this.prebuild();
      bin = this.hostBinary();
    }
    if (!bin) throw new Error("F# host binary not found after build.");
    return new Deno.Command(bin, {
      stdin: "piped",
      stdout: "piped",
      stderr: "inherit",
    });
  }

  async ensure(): Promise<void> {
    if (this.#cmd) return;
    const cmd = await this.spawnHost();
    const child = cmd.spawn();
    this.#cmd = child;
    this.#stdin = child.stdin.getWriter();

    this.#readerDone = (async () => {
      let buffer = "";
      let lastError: string | undefined;
      const handleLine = (line: string) => {
        if (!line.trim()) return;
        let msg: HostResponse;
        try {
          msg = JSON.parse(line);
        } catch {
          console.error(`[fsharp-engine] non-JSON host line: ${line}`);
          return;
        }
        const p = this.#pending.get(msg.id);
        if (p) {
          clearTimeout(p.timer);
          this.#pending.delete(msg.id);
          p.resolve(msg);
        }
      };
      try {
        const reader = child.stdout.pipeThrough(
          new TextDecoderStream() as unknown as ReadableWritablePair<
            string,
            Uint8Array
          >,
        ).getReader();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += value;
          let nl = buffer.indexOf("\n");
          while (nl >= 0) {
            handleLine(buffer.slice(0, nl));
            buffer = buffer.slice(nl + 1);
            nl = buffer.indexOf("\n");
          }
        }
      } catch (e) {
        console.error(`[fsharp-engine] host reader failed: ${e}`);
        lastError = String(e);
      }
      if (buffer.trim()) handleLine(buffer);
      // host gone: fail everything still in flight
      for (const [id, p] of this.#pending) {
        clearTimeout(p.timer);
        this.#pending.delete(id);
        p.resolve({
          id,
          ok: false,
          error: `F# host exited unexpectedly (${lastError ?? "stream closed"}).`,
        });
      }
    })();
  }

  async execute(code: string): Promise<HostResponse> {
    await this.ensure();
    const id = this.#nextId++;
    const request = new Promise<HostResponse>((resolve) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        resolve({
          id,
          ok: false,
          error: `F# cell timed out after ${kCellTimeoutMs / 1000}s.`,
        });
      }, kCellTimeoutMs);
      this.#pending.set(id, { resolve, timer });
    });
    await this.#stdin!.write(
      new TextEncoder().encode(JSON.stringify({ id, code }) + "\n"),
    );
    return request;
  }

  async shutdown(): Promise<void> {
    if (!this.#cmd) return;
    try {
      await this.#stdin?.closed.then(() => undefined).catch(() => undefined);
      this.#stdin?.releaseLock();
      await this.#cmd.stdin.close();
    } catch { /* already closed */ }
    try {
      await this.#cmd.status;
    } catch { /* ignore */ }
    this.#cmd = undefined;
    this.#stdin = undefined;
    this.#readerDone = undefined;
  }
}

function textBlock(cls: string, text: string): string {
  const body = text.endsWith("\n") ? text.slice(0, -1) : text;
  return "\n```{." + cls + "}\n" + body + "\n```\n\n";
}

function rawHtmlBlock(html: string): string {
  return "\n```{=html}\n" + html.trimEnd() + "\n```\n\n";
}

function outputBlocks(resp: HostResponse): string {
  if (!resp.ok) {
    return textBlock("cell-output cell-output-stderr", resp.error ?? "unknown error");
  }
  let out = "";
  for (const o of resp.outputs ?? []) {
    if (o.mime === "text/html") {
      out += rawHtmlBlock(o.text);
    } else if (o.mime === "text/plain") {
      if (o.text.trim() !== "") out += textBlock("cell-output", o.text);
    } else {
      // unknown mime: surface as text so nothing is silently lost
      out += textBlock("cell-output", `[${o.mime}]\n${o.text}`);
    }
  }
  return out;
}

/** Offsets of each line start in `md` (index 0 = line 1). */
function lineStarts(md: string): number[] {
  const starts = [0];
  for (let i = 0; i < md.length; i++) {
    if (md[i] === "\n") starts.push(i + 1);
  }
  return starts;
}

/** Character span of a cell (including its fences) within the markdown. */
function cellSpan(
  md: string,
  starts: number[],
  cellStartLine: number,
  verbatim: string,
): [number, number] {
  const start = starts[cellStartLine - 1] ?? 0;
  const vi = md.indexOf(verbatim, start);
  if (vi >= 0) return [vi, vi + verbatim.length];
  const n = verbatim.split("\n").length;
  return [start, starts[cellStartLine - 1 + n] ?? md.length];
}

/** Replace non-overlapping [start,end) spans of `md` with new text. */
function splice(
  md: string,
  repls: { start: number; end: number; text: string }[],
): string {
  repls.sort((a, b) => a.start - b.start);
  let out = "";
  let cursor = 0;
  for (const r of repls) {
    if (r.start < cursor) continue;
    out += md.slice(cursor, r.start) + r.text;
    cursor = r.end;
  }
  return out + md.slice(cursor);
}

const fsharpEngineDiscovery: ExecutionEngineDiscovery = {
  init: (quartoAPI: QuartoAPI) => {
    quarto = quartoAPI;
  },

  name: kEngineName,
  defaultExt: ".qmd",
  defaultYaml: () => [],
  defaultContent: () => [
    "```{" + kCellLanguage + "}",
    "let xs = [ 1..10 ]",
    "xs |> List.map (fun x -> x * x) |> List.sum",
    "```",
  ],
  validExtensions: () => [],

  claimsFile: (_file: string, _ext: string) => false,

  claimsLanguage: (language: string): boolean => {
    return language.toLowerCase() === kCellLanguage;
  },

  canFreeze: false,
  generatesFigures: false,

  launch: (context: EngineProjectContext): ExecutionEngineInstance => {
    const host = new FsharpHost();

    return {
      name: kEngineName,
      canFreeze: false,

      markdownForFile(file: string): Promise<MappedString> {
        return Promise.resolve(quarto.mappedString.fromFile(file));
      },

      target: (file: string, _quiet?: boolean, markdown?: MappedString) => {
        const md = markdown ?? quarto.mappedString.fromFile(file);
        const target: ExecutionTarget = {
          source: file,
          input: file,
          markdown: md,
          metadata: quarto.markdownRegex.extractYaml(md.value),
        };
        return Promise.resolve(target);
      },

      partitionedMarkdown: (file: string) => {
        return Promise.resolve(
          quarto.markdownRegex.partition(Deno.readTextFileSync(file)),
        );
      },

      execute: async (options: ExecuteOptions): Promise<ExecuteResult> => {
        const chunks = await quarto.markdownRegex.breakQuartoMd(
          options.target.markdown,
        );

        const defaultEcho = options.format?.execute?.echo !== false;
        const defaultOutput = options.format?.execute?.output !== false;

        const original = options.target.markdown.value;
        const starts = lineStarts(original);
        const replacements: { start: number; end: number; text: string }[] = [];
        for (const cell of chunks.cells) {
          const isOurs = typeof cell.cell_type === "object" &&
            cell.cell_type.language?.toLowerCase() === kCellLanguage;
          if (!isOurs) continue;

          const opts = cell.options ?? {};
          const echo = opts.echo !== undefined
            ? opts.echo !== false
            : defaultEcho;
          const eval_ = opts.eval !== undefined ? opts.eval !== false : true;
          const showOutput = opts.output !== undefined
            ? opts.output !== false
            : defaultOutput;

          let block = "";
          if (echo) {
            block += "\n```{.fsharp}\n" + cell.source.value.trimEnd() + "\n```\n\n";
          }
          if (eval_) {
            try {
              const resp = await host.execute(cell.source.value);
              if (showOutput) block += outputBlocks(resp);
            } catch (e) {
              block += textBlock(
                "cell-output cell-output-stderr",
                `F# host error: ${e}\n` +
                  `(Is the .NET SDK installed? Try \`dotnet run --project ${host.hostDir()}\` to diagnose.)`,
              );
            }
          }
          const [start, end] = cellSpan(
            original,
            starts,
            cell.cellStartLine,
            cell.sourceVerbatim.value,
          );
          replacements.push({ start, end, text: block });
        }

        return {
          engine: kEngineName,
          markdown: splice(original, replacements),
          supporting: [],
          filters: [],
        };
      },

      dependencies: (_options: DependenciesOptions) => {
        return Promise.resolve({ includes: {} });
      },

      postprocess: async (_options: PostProcessOptions) => {
        await host.shutdown();
      },
    };
  },
};

export default fsharpEngineDiscovery;
