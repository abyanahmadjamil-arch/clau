import fs from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import { Effect } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { startServer } from "./fixture/server"

it.live(
  "lists and streams experimental plugin GUI files with ETag, 304, Range, and dotfile rejection",
  () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const project = path.join(tmp.path, "project")
      const pluginDir = path.join(tmp.path, "my-gui")
      const manifest = 'id = "my-gui"\nname = "My GUI"\nversion = "1.0.0"\ncontract = "1.22"\n'
      yield* Effect.promise(async () => {
        await fs.mkdir(project, { recursive: true })
        await fs.mkdir(pluginDir, { recursive: true })
        await fs.writeFile(
          path.join(pluginDir, "package.json"),
          JSON.stringify({ name: "my-gui", version: "1.0.0", exports: { "./gui-experimental": "./plugin.toml" } }),
        )
        await fs.writeFile(path.join(pluginDir, "plugin.toml"), manifest)
        await fs.writeFile(path.join(pluginDir, "init.js"), "console.log('hi')\n")
        await fs.writeFile(path.join(pluginDir, ".env.json"), '{"secret":true}')
        await fs.writeFile(path.join(project, "opencode.json"), JSON.stringify({ plugin: [pluginDir] }))
      })
      const server = yield* startServer(path.join(tmp.path, "config"))
      const get = (route: string, params: Record<string, string>, extra?: Record<string, string>) =>
        Effect.promise(() => {
          const url = new URL(route, server.base)
          url.searchParams.set("location[directory]", project)
          for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v)
          return fetch(url, { headers: { ...server.headers, ...extra } })
        })

      // Wait briefly for async plugin activation via plugin.list polling.
      let ready = false
      for (let i = 0; i < 40; i++) {
        const res = yield* get("/api/plugin", {})
        const body = yield* Effect.promise(() => res.json() as Promise<{ data: Array<{ id?: string; state: { status: string } }> }>)
        if (body.data.some((p) => p.id === "my-gui" && p.state.status === "active")) {
          ready = true
          break
        }
        yield* Effect.sleep("100 millis")
      }
      expect(ready).toBe(true)

      const desc = yield* get("/api/plugin/gui", { id: "my-gui" })
      expect(desc.status).toBe(200)
      const descBody = yield* Effect.promise(() => desc.json() as Promise<{ data: Record<string, unknown> }>)
      expect(Object.keys(descBody.data).sort()).toEqual(["directory", "manifest", "options", "revision"])

      const listRes = yield* get("/api/experimental/plugin/gui/file/list", { id: "my-gui" })
      expect(listRes.status).toBe(200)
      const listEtag = listRes.headers.get("etag")
      expect(listEtag).toBeTruthy()
      const listBody = yield* Effect.promise(() => listRes.json() as Promise<{ data: Array<{ path: string; bytes: number }> }>)
      expect(listBody.data.map((f) => f.path)).toContain("plugin.toml")
      expect(listBody.data.map((f) => f.path)).toContain("init.js")
      expect(listBody.data.map((f) => f.path)).not.toContain(".env.json")

      const list304 = yield* get("/api/experimental/plugin/gui/file/list", { id: "my-gui" }, { "if-none-match": listEtag! })
      expect(list304.status).toBe(304)

      const readRes = yield* get("/api/experimental/plugin/gui/file/read", { id: "my-gui", path: "init.js" })
      expect(readRes.status).toBe(200)
      expect(readRes.headers.get("content-type")).toBe("text/plain; charset=utf-8")
      const fileEtag = readRes.headers.get("etag")
      expect(fileEtag).toBeTruthy()
      expect(yield* Effect.promise(() => readRes.text())).toBe("console.log('hi')\n")

      const read304 = yield* get("/api/experimental/plugin/gui/file/read", { id: "my-gui", path: "init.js" }, { "if-none-match": fileEtag! })
      expect(read304.status).toBe(304)

      const rangeRes = yield* get("/api/experimental/plugin/gui/file/read", { id: "my-gui", path: "init.js" }, { range: "bytes=0-6" })
      expect(rangeRes.status).toBe(206)
      expect(yield* Effect.promise(() => rangeRes.text())).toBe("console")

      expect((yield* get("/api/experimental/plugin/gui/file/read", { id: "my-gui", path: ".env.json" })).status).toBe(404)
      expect((yield* get("/api/experimental/plugin/gui/file/read", { id: "my-gui", path: "../escape.js" })).status).toBe(404)
      expect((yield* get("/api/experimental/plugin/gui/file/list", { id: "missing" })).status).toBe(404)
    }),
  15_000,
)
