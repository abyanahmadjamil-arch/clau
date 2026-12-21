import { readdir, readFile, realpath, stat } from "node:fs/promises"
import path from "node:path"
import { Plugin } from "@opencode/schema/plugin"
import { RelativePath } from "@opencode/schema/schema"
import { FSUtil } from "@opencode/util/fs-util"

const MAX_GUI_WALK_DEPTH = 16
const MAX_GUI_FILES = 512
const MAX_GUI_FILE_BYTES = 2 * 1024 * 1024
const MAX_GUI_TOTAL_BYTES = 16 * 1024 * 1024
const utf8Decoder = new TextDecoder("utf-8", { fatal: true })

// Mirrors `opencode_plugin_runtime::sources::kept` while rejecting dotfiles and skipped segments.
function isKeptGuiFile(rel: string): boolean {
  const parts = rel.split("/")
  const name = parts.pop()
  if (!name || name.startsWith(".")) return false
  if (parts.some((dir) => dir.startsWith(".") || dir === "node_modules" || dir === "target")) return false
  if (parts[0] === "icons" && parts.length <= 3 && name.endsWith(".svg")) return true
  if (name === "plugin.toml") return true
  if (name.endsWith(".d.ts")) return false
  return (
    name.endsWith(".js") ||
    name.endsWith(".jsx") ||
    name.endsWith(".ts") ||
    name.endsWith(".tsx") ||
    name.endsWith(".json") ||
    name.endsWith(".html") ||
    name.endsWith(".css") ||
    name.endsWith(".wgsl")
  )
}

function hasSkippedSegment(rel: string): boolean {
  return rel.split("/").some((seg) => seg.startsWith(".") || seg === "node_modules" || seg === "target")
}

function decodeUtf8(bytes: Uint8Array): string | undefined {
  try {
    return utf8Decoder.decode(bytes)
  } catch {
    return undefined
  }
}

type ResolvedGuiFile = {
  readonly rel: string
  readonly path: string
  readonly size: number
  readonly mtimeMs: number
}

async function walkGuiFiles(
  directory: string,
): Promise<{ readonly entries: ResolvedGuiFile[] } | { readonly error: string }> {
  const root = await realpath(directory).catch(() => undefined)
  if (!root) return { entries: [] }
  const visited = new Set<string>([root])
  const entries: ResolvedGuiFile[] = []
  const state = { error: undefined as string | undefined }

  async function walk(rootDir: string, dir: string, depth: number): Promise<void> {
    if (depth >= MAX_GUI_WALK_DEPTH || state.error) return
    const items = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of items) {
      if (state.error) return
      const full = path.join(dir, entry.name)
      const resolved = entry.isSymbolicLink() ? await realpath(full).catch(() => undefined) : full
      if (!resolved || !FSUtil.contains(rootDir, resolved)) continue
      const info = entry.isSymbolicLink() ? await stat(resolved).catch(() => undefined) : undefined
      const isDir = info ? info.isDirectory() : entry.isDirectory()
      if (isDir) {
        if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "target") continue
        const canonDir = entry.isSymbolicLink() ? resolved : await realpath(full).catch(() => undefined)
        if (!canonDir || !FSUtil.contains(rootDir, canonDir) || visited.has(canonDir)) continue
        const canonRel = path.relative(rootDir, canonDir).replaceAll("\\", "/")
        if (canonRel && hasSkippedSegment(canonRel)) continue
        visited.add(canonDir)
        await walk(rootDir, full, depth + 1)
        continue
      }
      const isFile = info ? info.isFile() : entry.isFile()
      if (!isFile) continue
      const rel = path.relative(rootDir, full).replaceAll("\\", "/")
      if (!isKeptGuiFile(rel)) continue
      if (entry.isSymbolicLink() && !isKeptGuiFile(path.relative(rootDir, resolved).replaceAll("\\", "/"))) continue
      if (entries.length >= MAX_GUI_FILES) {
        state.error = `plugin folder exceeds ${MAX_GUI_FILES} file limit`
        return
      }
      const fileInfo = info ?? (await stat(resolved).catch(() => undefined))
      if (!fileInfo || !fileInfo.isFile()) continue
      entries.push({ rel, path: resolved, size: fileInfo.size, mtimeMs: fileInfo.mtimeMs })
    }
  }

  await walk(root, root, 0)
  if (state.error) return { error: state.error }
  entries.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
  return { entries }
}

export async function listGuiFiles(
  directory: string,
): Promise<{ readonly files: Plugin.GuiFile[] } | { readonly error: string }> {
  const walked = await walkGuiFiles(directory)
  if ("error" in walked) return walked
  return {
    files: walked.entries.map((entry) => ({
      path: RelativePath.make(entry.rel),
      bytes: entry.size,
    })),
  }
}

export async function resolveGuiFile(
  directory: string,
  rel: string,
): Promise<{ readonly path: string; readonly size: number; readonly mtimeMs: number } | undefined> {
  if (!rel || rel.startsWith("/") || rel.includes("\\") || rel.includes("\0")) return undefined
  if (rel.split("/").some((seg) => !seg || seg === "." || seg === "..")) return undefined
  if (!isKeptGuiFile(rel)) return undefined
  const root = await realpath(directory).catch(() => undefined)
  if (!root) return undefined
  const resolved = await realpath(path.join(root, rel)).catch(() => undefined)
  if (!resolved || !FSUtil.contains(root, resolved)) return undefined
  const canonRel = path.relative(root, resolved).replaceAll("\\", "/")
  if (!isKeptGuiFile(canonRel)) return undefined
  const info = await stat(resolved).catch(() => undefined)
  if (!info || !info.isFile()) return undefined
  return { path: resolved, size: info.size, mtimeMs: info.mtimeMs }
}

export async function readGuiFiles(
  directory: string,
): Promise<{ readonly files: Array<{ readonly path: string; readonly content: string }> } | { readonly error: string }> {
  const walked = await walkGuiFiles(directory)
  if ("error" in walked) return walked
  const out: Array<{ readonly path: string; readonly content: string }> = []
  let totalBytes = 0
  for (const entry of walked.entries) {
    if (entry.size > MAX_GUI_FILE_BYTES) {
      return { error: `plugin file exceeds ${MAX_GUI_FILE_BYTES / (1024 * 1024)} MiB limit` }
    }
    const bytes = await readFile(entry.path).catch(() => undefined)
    if (!bytes) continue
    if (bytes.byteLength > MAX_GUI_FILE_BYTES) {
      return { error: `plugin file exceeds ${MAX_GUI_FILE_BYTES / (1024 * 1024)} MiB limit` }
    }
    const content = decodeUtf8(bytes)
    if (content === undefined) continue
    totalBytes += bytes.byteLength
    if (totalBytes > MAX_GUI_TOTAL_BYTES) {
      return { error: `plugin folder exceeds ${MAX_GUI_TOTAL_BYTES / (1024 * 1024)} MiB total size limit` }
    }
    out.push({ path: entry.rel, content })
  }
  return { files: out }
}
