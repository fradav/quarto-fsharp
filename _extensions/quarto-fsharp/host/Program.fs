module FsharpHost

// JSONL execution host for the Quarto F# engine.
//
// Protocol (stdout is exclusively the protocol channel):
//   stdin line: {"id":1,"code":"<fsharp source>"}
//   stdout out: {"id":1,"ok":true,"outputs":[{"mime":"text/plain","text":"..."}]}
//           err: {"id":1,"ok":false,"error":"<message>"}
//
// Execution runs in a persistent Verso F# Interactive session, so state
// (let bindings, module definitions, opens) survives across requests.
// All diagnostics go to stderr.

open System
open System.Diagnostics
open System.Text.Json
open System.Text.Json.Nodes
open Verso
open Verso.Abstractions
open Verso.Extensions

/// Diagnostics only ever go to stderr; stdout is reserved for protocol lines.
let private log (msg: string) = eprintfn "[fsharp-host] %s" msg

// Raw protocol streams captured at startup. The Verso FSI kernel swaps
// Console.In/Out/Error with its own capture writers during evaluation,
// so the protocol must never touch the mutable Console properties.
let private input =
    new System.IO.StreamReader(System.Console.OpenStandardInput(), System.Text.Encoding.UTF8)

let private output =
    let writer =
        new System.IO.StreamWriter(System.Console.OpenStandardOutput(), System.Text.UTF8Encoding(false))
    writer.AutoFlush <- true
    writer

/// Parses one protocol line. Returns the raw JSON of the `id` token (echoed back
/// verbatim in the response) and the `code` payload when present.
let private tryGetProp (name: string) (root: JsonElement) =
    let mutable value = Unchecked.defaultof<JsonElement>
    if root.TryGetProperty(name, &value) then Some value else None

let private tryParseRequest (line: string) : (string * string option) option =
    try
        use doc = JsonDocument.Parse(line)
        let root = doc.RootElement
        if root.ValueKind <> JsonValueKind.Object then
            None
        else
            let idJson =
                match tryGetProp "id" root with
                | Some el -> el.GetRawText()
                | None -> "null"
            let code =
                match tryGetProp "code" root with
                | Some el when el.ValueKind = JsonValueKind.String -> Some(el.GetString())
                | _ -> None
            Some(idJson, code)
    with :? JsonException ->
        None

let private writeJsonLine (obj: JsonObject) =
    output.WriteLine(obj.ToJsonString())
    output.Flush()

let private writeOk (idJson: string) (outputs: seq<CellOutput>) =
    let items = JsonArray()
    for output in outputs do
        let item = JsonObject()
        item.["mime"] <- JsonValue.Create(output.MimeType)
        item.["text"] <- JsonValue.Create(output.Content)
        items.Add(item)
    let response = JsonObject()
    response.["id"] <- JsonNode.Parse(idJson)
    response.["ok"] <- JsonValue.Create(true)
    response.["outputs"] <- items
    writeJsonLine response

let private writeError (idJson: string) (message: string) =
    let response = JsonObject()
    response.["id"] <- JsonNode.Parse(idJson)
    response.["ok"] <- JsonValue.Create(false)
    response.["error"] <- JsonValue.Create(message)
    writeJsonLine response

[<EntryPoint>]
let main _argv =
    let startup = Stopwatch.StartNew()

    // Keep FSI diagnostics and code-visible formatting deterministic
    // regardless of the host machine's locale.
    let invariant = System.Globalization.CultureInfo("en-US")
    System.Globalization.CultureInfo.DefaultThreadCurrentCulture <- invariant
    System.Globalization.CultureInfo.DefaultThreadCurrentUICulture <- invariant

    // Headless Verso session: load built-ins (discovers the co-deployed
    // Verso.FSharp kernel by scanning output-directory assemblies) and wire
    // up a scaffold over an empty notebook model.
    let extensionHost = new ExtensionHost()
    extensionHost.LoadBuiltInExtensionsAsync().GetAwaiter().GetResult() |> ignore
    let scaffold = new Scaffold(new NotebookModel(), extensionHost, null)
    scaffold.InitializeSubsystems()

    let languages = scaffold.RegisteredLanguages |> Seq.toList
    log <| sprintf "extensions loaded in %d ms; languages: %s"
        startup.ElapsedMilliseconds (String.concat ", " languages)
    if not (languages |> List.exists (fun l -> l = "fsharp")) then
        log "FATAL: no 'fsharp' kernel registered - check the Verso.FSharp package reference."
        scaffold.DisposeAsync().GetAwaiter().GetResult() |> ignore
        exit 1

    let handleLine (line: string) =
        let stopwatch = Stopwatch.StartNew()
        match tryParseRequest line with
        | None ->
            log "malformed JSON request line - responding with id=null"
            writeError "null" "Malformed JSON: could not parse request line."
        | Some(idJson, None) ->
            log "request without a string 'code' property"
            writeError idJson "Request is missing a string 'code' property."
        | Some(idJson, Some code) ->
            try
                // Persistent FSI session: bindings accumulate across requests.
                let outputs =
                    scaffold.ExecuteCodeCaptureOutputsAsync(code, "fsharp")
                    |> Async.AwaitTask
                    |> Async.RunSynchronously
                let errors = outputs |> Seq.filter (fun o -> o.IsError) |> Seq.toList
                if List.isEmpty errors then
                    writeOk idJson outputs
                    log <| sprintf "request ok (%d output(s)) in %d ms" (Seq.length outputs) stopwatch.ElapsedMilliseconds
                else
                    let message = errors |> List.map (fun o -> o.Content) |> String.concat "\n"
                    writeError idJson message
                    let errorName = errors.Head.ErrorName
                    log <| sprintf "request error (%s) in %d ms"
                        (if isNull errorName then "unnamed" else errorName) stopwatch.ElapsedMilliseconds
            with ex ->
                log <| sprintf "request threw: %s" ex.Message
                writeError idJson ex.Message

    // Single-threaded loop: read one request, execute, respond, repeat.
    // stdin EOF ends the session.
    let mutable line = input.ReadLine()
    let mutable requestCount = 0
    while not (isNull line) do
        let current = line
        if not (String.IsNullOrWhiteSpace current) then
            requestCount <- requestCount + 1
            handleLine current
        line <- input.ReadLine()

    log <| sprintf "done: %d request(s) served" requestCount
    scaffold.DisposeAsync().GetAwaiter().GetResult() |> ignore
    0