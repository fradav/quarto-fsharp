// src/fsharp.ts
var quarto;
var kEngineName = "fsharp";
var kCellLanguage = "fsharp";
var kCellTimeoutMs = 18e4;
var FsharpHost = class {
  #cmd;
  #stdin;
  #nextId = 1;
  #pending = /* @__PURE__ */ new Map();
  #readerDone;
  hostDir() {
    const override = Deno.env.get("QUARTO_FSHARP_HOST_DIR");
    if (override) {
      return override.endsWith("/") ? override : override + "/";
    }
    return decodeURIComponent(new URL("host/", import.meta.url).pathname);
  }
  dotnet() {
    return Deno.env.get("QUARTO_FSHARP_DOTNET") ?? "dotnet";
  }
  /** Locate the compiled host binary (build must have run first). */
  hostBinary() {
    const binDir = this.hostDir() + "bin/Debug";
    try {
      for (const entry of Deno.readDirSync(binDir)) {
        if (!entry.isDirectory) continue;
        for (const exe of [
          "FsharpHost",
          "FsharpHost.exe"
        ]) {
          const p = `${binDir}/${entry.name}/${exe}`;
          try {
            Deno.statSync(p);
            return p;
          } catch {
          }
        }
      }
    } catch {
    }
    return void 0;
  }
  /** Build the host project (first render, or after source changes). */
  async prebuild() {
    const proc = await new Deno.Command(this.dotnet(), {
      args: [
        "build",
        this.hostDir(),
        "-v",
        "q",
        "--nologo"
      ],
      stdin: "null",
      stdout: "piped",
      stderr: "piped"
    }).output();
    if (!proc.success) {
      throw new Error(`F# host build failed:
${new TextDecoder().decode(proc.stderr)}`);
    }
  }
  async spawnHost() {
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
      stderr: "inherit"
    });
  }
  async ensure() {
    if (this.#cmd) return;
    const cmd = await this.spawnHost();
    const child = cmd.spawn();
    this.#cmd = child;
    this.#stdin = child.stdin.getWriter();
    this.#readerDone = (async () => {
      let buffer = "";
      let lastError;
      const handleLine = (line) => {
        if (!line.trim()) return;
        let msg;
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
        const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
        for (; ; ) {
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
      for (const [id, p] of this.#pending) {
        clearTimeout(p.timer);
        this.#pending.delete(id);
        p.resolve({
          id,
          ok: false,
          error: `F# host exited unexpectedly (${lastError ?? "stream closed"}).`
        });
      }
    })();
  }
  async execute(code) {
    await this.ensure();
    const id = this.#nextId++;
    const request = new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        resolve({
          id,
          ok: false,
          error: `F# cell timed out after ${kCellTimeoutMs / 1e3}s.`
        });
      }, kCellTimeoutMs);
      this.#pending.set(id, {
        resolve,
        timer
      });
    });
    await this.#stdin.write(new TextEncoder().encode(JSON.stringify({
      id,
      code
    }) + "\n"));
    return request;
  }
  async shutdown() {
    if (!this.#cmd) return;
    try {
      await this.#stdin?.closed.then(() => void 0).catch(() => void 0);
      this.#stdin?.releaseLock();
      await this.#cmd.stdin.close();
    } catch {
    }
    try {
      await this.#cmd.status;
    } catch {
    }
    this.#cmd = void 0;
    this.#stdin = void 0;
    this.#readerDone = void 0;
  }
};
function textBlock(cls, text) {
  const body = text.endsWith("\n") ? text.slice(0, -1) : text;
  return "\n```{." + cls + "}\n" + body + "\n```\n\n";
}
function rawHtmlBlock(html) {
  return "\n```{=html}\n" + html.trimEnd() + "\n```\n\n";
}
function outputBlocks(resp) {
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
      out += textBlock("cell-output", `[${o.mime}]
${o.text}`);
    }
  }
  return out;
}
function lineStarts(md) {
  const starts = [
    0
  ];
  for (let i = 0; i < md.length; i++) {
    if (md[i] === "\n") starts.push(i + 1);
  }
  return starts;
}
function cellSpan(md, starts, cellStartLine, verbatim) {
  const start = starts[cellStartLine - 1] ?? 0;
  const vi = md.indexOf(verbatim, start);
  if (vi >= 0) return [
    vi,
    vi + verbatim.length
  ];
  const n = verbatim.split("\n").length;
  return [
    start,
    starts[cellStartLine - 1 + n] ?? md.length
  ];
}
function splice(md, repls) {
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
var fsharpEngineDiscovery = {
  init: (quartoAPI) => {
    quarto = quartoAPI;
  },
  name: kEngineName,
  defaultExt: ".qmd",
  defaultYaml: () => [],
  defaultContent: () => [
    "```{" + kCellLanguage + "}",
    "let xs = [ 1..10 ]",
    "xs |> List.map (fun x -> x * x) |> List.sum",
    "```"
  ],
  validExtensions: () => [],
  claimsFile: (_file, _ext) => false,
  claimsLanguage: (language) => {
    return language.toLowerCase() === kCellLanguage;
  },
  canFreeze: false,
  generatesFigures: false,
  launch: (context) => {
    const host = new FsharpHost();
    return {
      name: kEngineName,
      canFreeze: false,
      markdownForFile(file) {
        return Promise.resolve(quarto.mappedString.fromFile(file));
      },
      target: (file, _quiet, markdown) => {
        const md = markdown ?? quarto.mappedString.fromFile(file);
        const target = {
          source: file,
          input: file,
          markdown: md,
          metadata: quarto.markdownRegex.extractYaml(md.value)
        };
        return Promise.resolve(target);
      },
      partitionedMarkdown: (file) => {
        return Promise.resolve(quarto.markdownRegex.partition(Deno.readTextFileSync(file)));
      },
      execute: async (options) => {
        const chunks = await quarto.markdownRegex.breakQuartoMd(options.target.markdown);
        const defaultEcho = options.format?.execute?.echo !== false;
        const defaultOutput = options.format?.execute?.output !== false;
        const original = options.target.markdown.value;
        const starts = lineStarts(original);
        const replacements = [];
        for (const cell of chunks.cells) {
          const isOurs = typeof cell.cell_type === "object" && cell.cell_type.language?.toLowerCase() === kCellLanguage;
          if (!isOurs) continue;
          const opts = cell.options ?? {};
          const echo = opts.echo !== void 0 ? opts.echo !== false : defaultEcho;
          const eval_ = opts.eval !== void 0 ? opts.eval !== false : true;
          const showOutput = opts.output !== void 0 ? opts.output !== false : defaultOutput;
          let block = "";
          if (echo) {
            block += "\n```{.fsharp}\n" + cell.source.value.trimEnd() + "\n```\n\n";
          }
          if (eval_) {
            try {
              const resp = await host.execute(cell.source.value);
              if (showOutput) block += outputBlocks(resp);
            } catch (e) {
              block += textBlock("cell-output cell-output-stderr", `F# host error: ${e}
(Is the .NET SDK installed? Try \`dotnet run --project ${host.hostDir()}\` to diagnose.)`);
            }
          }
          const [start, end] = cellSpan(original, starts, cell.cellStartLine, cell.sourceVerbatim.value);
          replacements.push({
            start,
            end,
            text: block
          });
        }
        return {
          engine: kEngineName,
          markdown: splice(original, replacements),
          supporting: [],
          filters: []
        };
      },
      dependencies: (_options) => {
        return Promise.resolve({
          includes: {}
        });
      },
      postprocess: async (_options) => {
        await host.shutdown();
      }
    };
  }
};
var fsharp_default = fsharpEngineDiscovery;
export {
  fsharp_default as default
};
