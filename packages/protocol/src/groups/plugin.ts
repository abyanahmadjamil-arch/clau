import { Location } from "@opencode/schema/location"
import { Plugin } from "@opencode/schema/plugin"
import { RelativePath } from "@opencode/schema/schema"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api"
import { FileNotFoundError, InvalidRequestError, PluginNotFoundError, ServiceUnavailableError } from "../errors.js"
import { LocationQuery, locationQueryOpenApi } from "./location.js"

export const PluginGroup = HttpApiGroup.make("server.plugin")
  .add(
    HttpApiEndpoint.get("plugin.list", "/api/plugin", {
      query: LocationQuery,
      success: Location.response(Schema.Array(Plugin.Info)),
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "plugin.list",
          summary: "List plugins",
          description: "Retrieve enabled server plugins and their current status.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.get("plugin.gui", "/api/plugin/gui", {
      query: Schema.Struct({
        ...LocationQuery.fields,
        id: Plugin.ID,
      }),
      success: Location.response(Plugin.GuiBundle),
      error: PluginNotFoundError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "plugin.gui",
          summary: "Read plugin GUI manifest",
          description:
            "Read an active plugin's Psychoscript `./gui-experimental` manifest descriptor (`directory`, `manifest`, `revision`, and `options`). Fails with not found when no active plugin has the id or the plugin exports no supported `./gui-experimental` manifest.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.get("plugin.gui.file.list", "/api/experimental/plugin/gui/file/list", {
      query: Schema.Struct({
        ...LocationQuery.fields,
        id: Plugin.ID,
      }),
      success: Location.response(Schema.Array(Plugin.GuiFile)),
      error: [InvalidRequestError, PluginNotFoundError],
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.plugin.gui.file.list",
          summary: "List plugin GUI files",
          description:
            "List kept files inside an active plugin's Psychoscript `./gui-experimental` folder with their byte sizes. Experimental: may change without compatibility guarantees.",
          transform: (operation) => ({ ...operation, tags: ["experimental"] }),
        }),
      ),
  )
  .add(
    HttpApiEndpoint.get("plugin.gui.file.read", "/api/experimental/plugin/gui/file/read", {
      query: Schema.Struct({
        ...LocationQuery.fields,
        id: Plugin.ID,
        path: RelativePath,
      }),
      success: Schema.Uint8Array.pipe(HttpApiSchema.asUint8Array()),
      error: [PluginNotFoundError, FileNotFoundError],
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.plugin.gui.file.read",
          summary: "Read plugin GUI file",
          description:
            "Stream one file from an active plugin's Psychoscript `./gui-experimental` folder with ETag, Last-Modified, and single-range HTTP Range support (206 Partial Content, 304 Not Modified, and 416 Range Not Satisfiable). Experimental: may change without compatibility guarantees.",
          transform: (operation) => ({ ...operation, tags: ["experimental"] }),
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("plugin.check", "/api/plugin/check", {
      query: LocationQuery,
      payload: Schema.Struct({ target: Schema.String.pipe(Schema.optional) }),
      success: Location.response(Schema.Array(Plugin.Info)),
      error: InvalidRequestError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "plugin.check",
          summary: "Check plugin updates",
          description: "Check one or all package plugins for available updates.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("plugin.update", "/api/plugin/update", {
      query: LocationQuery,
      payload: Schema.Struct({ targets: Schema.Array(Schema.String) }),
      success: HttpApiSchema.NoContent,
      error: [InvalidRequestError, ServiceUnavailableError],
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "plugin.update",
          summary: "Update plugins",
          description:
            "Update package plugins concurrently and notify active locations to reload them. Responds once every update has finished; fails when any update fails.",
        }),
      ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "plugin",
      description: "Experimental plugin routes.",
    }),
  )
