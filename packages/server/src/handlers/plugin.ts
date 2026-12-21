import { Plugin } from "@opencode/core/plugin"
import { listGuiFiles, resolveGuiFile } from "@opencode/core/plugin/gui"
import { PluginUpdate } from "@opencode/core/plugin/update"
import { FileNotFoundError, InvalidRequestError, PluginNotFoundError, ServiceUnavailableError } from "@opencode/protocol/errors"
import { FSUtil } from "@opencode/util/fs-util"
import { createReadStream } from "node:fs"
import { Readable } from "node:stream"
import { Cause, Effect, Exit, Option, PlatformError, Stream } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { ContentHeaders } from "../content-headers"
import { response } from "../location"
import { serveFile } from "./fs"

const requireGui = (id: Plugin.ID) =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const bundle = yield* plugins.gui(id)
    if (!bundle)
      return yield* new PluginNotFoundError({
        pluginID: id,
        message: `No active plugin with a ./gui-experimental manifest: ${id}`,
      })
    return bundle
  })

const streamLocalFile = (
  target: string,
  options?: { readonly offset?: number; readonly bytesToRead?: number },
) => {
  const start = options?.offset ?? 0
  const end = options?.bytesToRead !== undefined ? start + options.bytesToRead - 1 : undefined
  return Stream.fromReadableStream({
    evaluate: () => Readable.toWeb(createReadStream(target, { start, end })) as unknown as ReadableStream<Uint8Array>,
    onError: (cause) =>
      PlatformError.systemError({
        _tag: "Unknown",
        module: "FileSystem",
        method: "stream",
        pathOrDescriptor: target,
        cause,
      }),
  })
}

export const PluginHandler = HttpApiBuilder.group(Api, "server.plugin", (handlers) =>
  handlers
    .handle("plugin.list", () =>
      Effect.gen(function* () {
        return yield* response(Plugin.Service.use((plugin) => plugin.list()))
      }),
    )
    .handle("plugin.gui", (ctx) => response(requireGui(ctx.query.id)))
    .handle("plugin.gui.file.list", (ctx) =>
      response(
        Effect.gen(function* () {
          const bundle = yield* requireGui(ctx.query.id)
          const listed = yield* Effect.promise(() => listGuiFiles(bundle.directory))
          if ("error" in listed) return yield* new InvalidRequestError({ message: listed.error })
          return listed.files
        }),
      ),
    )
    .handleRaw("plugin.gui.file.read", (ctx) =>
      Effect.gen(function* () {
        const bundle = yield* requireGui(ctx.query.id)
        const entry = yield* Effect.promise(() => resolveGuiFile(bundle.directory, ctx.query.path))
        if (!entry)
          return yield* new FileNotFoundError({ path: ctx.query.path, message: `File not found: ${ctx.query.path}` })
        const mime = FSUtil.mimeType(entry.path)
        return serveFile(
          ctx.request,
          {
            mime,
            size: entry.size,
            mtime: entry.mtimeMs > 0 ? Option.some(new Date(entry.mtimeMs)) : Option.none(),
            stream: (options) => streamLocalFile(entry.path, options),
          },
          ContentHeaders.download({ path: ctx.query.path, mime }),
        )
      }),
    )
    .handle("plugin.check", (ctx) =>
      Effect.gen(function* () {
        const plugins = yield* Plugin.Service
        const inventory = yield* plugins.list()
        const targets = [
          ...new Set(inventory.flatMap((plugin) => (plugin.source.type === "package" ? [plugin.source.target] : []))),
        ].filter((target) => ctx.payload.target === undefined || target === ctx.payload.target)
        if (ctx.payload.target !== undefined && !targets.length)
          return yield* new InvalidRequestError({
            message: `Plugin package is not in the current server inventory: ${ctx.payload.target}`,
            field: "target",
          })
        const updates = yield* PluginUpdate.Service
        const outdated = new Map(
          yield* Effect.forEach(
            targets,
            (target) => updates.check(target, { refresh: true }).pipe(Effect.map((value) => [target, value] as const)),
            { concurrency: "unbounded" },
          ),
        )
        return yield* response(
          Effect.succeed(
            inventory.map((plugin) => {
              if (plugin.source.type !== "package" || !outdated.has(plugin.source.target)) return plugin
              return {
                ...plugin,
                source: {
                  type: "package" as const,
                  target: plugin.source.target,
                  ...(plugin.source.version ? { version: plugin.source.version } : {}),
                  ...(outdated.get(plugin.source.target) ? { outdated: true as const } : {}),
                  ...(plugin.source.updating ? { updating: true as const } : {}),
                },
              }
            }),
          ),
        )
      }),
    )
    .handle("plugin.update", (ctx) =>
      Effect.gen(function* () {
        const plugins = yield* Plugin.Service
        const inventory = new Set(
          (yield* plugins.list()).flatMap((plugin) => (plugin.source.type === "package" ? [plugin.source.target] : [])),
        )
        const unknown = ctx.payload.targets.filter((target) => !inventory.has(target))
        if (unknown.length)
          return yield* new InvalidRequestError({
            message: `Plugin packages are not in the current server inventory: ${unknown.join(", ")}`,
            field: "targets",
          })
        const updates = yield* PluginUpdate.Service
        // Let every update run to completion instead of interrupting the rest on the first failure.
        const failures = yield* Effect.forEach(
          ctx.payload.targets,
          (target) =>
            updates.update(target).pipe(
              Effect.exit,
              Effect.map((exit) => (Exit.isFailure(exit) ? [`${target}: ${Cause.pretty(exit.cause)}`] : [])),
            ),
          { concurrency: "unbounded" },
        ).pipe(Effect.map((results) => results.flat()))
        if (failures.length)
          return yield* new ServiceUnavailableError({
            message: `Failed to update plugin packages: ${failures.join("; ")}`,
            service: "plugin",
          })
      }),
    ),
)
