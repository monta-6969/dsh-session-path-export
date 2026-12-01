/**
 * Host half of the Session "export as file path" bundle.
 *
 * The browser cannot write arbitrary files, so the Client half reads the
 * existing `/api/session.markdown` transcript (the shipped Markdown export)
 * and hands the text back here; this route materializes a self-contained
 * directory under `~/.dsh/exports`:
 *
 *   <session>/transcript.md     the shipped Markdown transcript, with every
 *                               image label rewritten to a relative link
 *   <session>/media/<id>.<ext>  the referenced image bytes, read from the
 *                               attachment store
 *
 * It answers with the absolute directory path that the Client copies to the
 * clipboard, so another agent can open the directory and see the images.
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

/** Plugin row name. */
export const name = 'session-path-export'

/** The route needs Connection to register an authenticated browser route. */
export const inject = ['connection']

/** Absolute registration path of the write-and-reveal route. */
const EXPORT_FILE_PATH = '/api/session.export-file'

/** Hard ceiling for one transcript body (bytes) to keep the route bounded. */
const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024

/** Default lifetime of one exported directory before it is pruned. */
const DEFAULT_RETENTION_DAYS = 3

/** Milliseconds in one day. */
const DAY_MS = 24 * 60 * 60 * 1000

/** File extension per accepted raster media type (mirrors the shipped zip export). */
const MEDIA_TYPE_EXTENSIONS = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

/** Filename of the transcript inside one export directory. */
const TRANSCRIPT_NAME = 'transcript.md'

/** Append-only request log inside the export root (never blocks an export). */
const EXPORT_LOG_NAME = '.export-log.jsonl'

/** Coerce whatever the attachment store hands back into writable bytes. */
function toBytes(value) {
  if (value instanceof ArrayBuffer) return Buffer.from(value)
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  return value
}

/** Record one export attempt so a client-side failure can be diagnosed later. */
async function appendExportLog(outDir, entry) {
  try {
    await fs.mkdir(outDir, { recursive: true })
    await fs.appendFile(path.join(outDir, EXPORT_LOG_NAME), `${JSON.stringify(entry)}\n`, 'utf8')
  } catch {
    /* diagnostics must never fail the export */
  }
}

/** Session id characters kept verbatim in the filename. */
function safeFileStem(sessionId) {
  return String(sessionId).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || 'session'
}

/** JSON response helper. */
function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/** The label the shipped Markdown formatter prints for one image reference. */
function labelName(name) {
  const normalized = name?.replace(/\s+/gu, ' ').replace(/\]/gu, '\\]').trim() ?? ''
  return normalized === '' ? 'attachment' : normalized
}

/** Exactly the string `formatSessionMarkdown` writes for one image block. */
function imageLabel(ref) {
  return `[Image: ${labelName(ref.name)} (${String(ref.width)}×${String(ref.height)}, ${String(ref.bytes)} bytes)]`
}

/**
 * Collect every image attachment reference one committed event stream names,
 * in the order the transcript renders them.
 *
 * A deep walk is deliberate: image blocks hide inside message content, tool
 * results, summaries and stream chunks, and any of those carriers may appear
 * in future log versions.
 * @param events - the Session's logical events in seq order.
 * @returns the image references, duplicates included (one per occurrence).
 */
function collectImageRefs(events) {
  const refs = []
  const visit = (node) => {
    if (node === null || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (const item of node) visit(item)
      return
    }
    if (node.type === 'image') {
      const ref = node.attachment
      if (typeof ref === 'object' && ref !== null && typeof ref.attachmentId === 'string') refs.push(ref)
      return
    }
    for (const value of Object.values(node)) visit(value)
  }
  for (const event of events) visit(event)
  return refs
}

/**
 * Rewrite each image label into a relative Markdown link.
 *
 * Replacement is by exact label text, one occurrence at a time, so an export
 * never depends on the transcript's segment ordering staying stable: a label
 * the transcript does not contain is simply left alone.
 *
 * The queue holds **one slot per occurrence**, and a slot may be `null` when
 * that particular attachment could not be read. The label text itself cannot
 * tell two images apart — two files with the same name, size and dimensions
 * render to the same string — so dropping a failed one would shift every later
 * occurrence onto the wrong file and silently link the missing image to a
 * different picture. A `null` slot therefore leaves the label as plain text:
 * a visible "no image here" beats a wrong picture.
 *
 * @param markdown - the shipped transcript text.
 * @param links - label text to the queue of relative media paths (or `null`).
 * @returns the rewritten transcript.
 */
function rewriteImageLabels(markdown, links) {
  if (links.size === 0) return markdown
  const labels = [...links.keys()]
  let out = ''
  let rest = markdown
  while (rest.length > 0) {
    let at = -1
    let matched = ''
    for (const label of labels) {
      const found = rest.indexOf(label)
      if (found >= 0 && (at < 0 || found < at)) {
        at = found
        matched = label
      }
    }
    if (at < 0) {
      out += rest
      break
    }
    const queue = links.get(matched)
    // One slot per occurrence; the last slot is reused if the transcript holds
    // more copies of the label than the event stream accounted for.
    const relative = queue.length > 1 ? queue.shift() : queue[0]
    if (typeof relative === 'string') {
      const alt = matched.slice('[Image: '.length, matched.lastIndexOf(' (')).replace(/\\\]/gu, ']')
      out += `${rest.slice(0, at)}![${alt}](${relative})`
    } else {
      out += `${rest.slice(0, at)}${matched}`
    }
    rest = rest.slice(at + matched.length)
  }
  return out
}

/**
 * Delete exported sessions older than the retention window.
 *
 * Only *this plugin's own* exports are candidates, and that is narrower than "an
 * entry in the folder": the README promises a custom `outDir` never loses
 * unrelated entries, and a bare mtime sweep breaks that promise the moment
 * someone points `outDir` at a folder they also use for something else — a
 * four-day-old note sitting beside the exports would simply vanish at startup.
 *
 * So an entry qualifies only when it is a **directory** that contains this
 * plugin's own `transcript.md`. A stray file, an unrelated folder, and a
 * half-written export that never produced a transcript are all left alone.
 *
 * @param outDir - export root.
 * @param retentionDays - days to keep; non-positive disables pruning.
 * @param keep - absolute path of the fresh export.
 * @returns how many entries were removed.
 */
async function pruneOldExports(outDir, retentionDays, keep = '') {
  if (!(retentionDays > 0)) return 0
  let entries
  try {
    entries = await fs.readdir(outDir, { withFileTypes: true })
  } catch {
    return 0
  }
  const cutoff = Date.now() - retentionDays * DAY_MS
  let removed = 0
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const target = path.join(outDir, entry.name)
    if (target === keep) continue
    try {
      // The transcript is what makes this directory an export of ours.
      const transcript = await fs.stat(path.join(target, TRANSCRIPT_NAME))
      if (!transcript.isFile()) continue
      const stat = await fs.stat(target)
      if (stat.mtimeMs > cutoff) continue
      await fs.rm(target, { recursive: true, force: true })
      removed += 1
    } catch {
      /* not an export of ours, or it vanished mid-scan — either way, leave it */
    }
  }
  return removed
}

/**
 * Copy every referenced image into `<dir>/media` and report the label mapping.
 * Best-effort: a missing service or an unreadable attachment never fails the
 * export, it only leaves that label as text.
 * @returns number of images written and the label-to-link map.
 */
async function materializeImages({ ctx, sessionId, dir, signal }) {
  const links = new Map()
  const failures = []
  const sessionQuery = ctx.get('sessionQuery')
  const attachments = ctx.get('attachments')
  if (sessionQuery === undefined || attachments === undefined) {
    failures.push('sessionQuery/attachments service unavailable')
    return { links, written: 0, failures }
  }
  let refs
  try {
    const snapshot = await sessionQuery.readSession(sessionId)
    refs = collectImageRefs(snapshot.events)
  } catch (error) {
    failures.push(`readSession: ${error instanceof Error ? error.message : String(error)}`)
    return { links, written: 0, failures }
  }

  const copied = new Map()
  let written = 0
  const mediaDir = path.join(dir, 'media')
  for (const ref of refs) {
    const id = String(ref.attachmentId)
    let relative = copied.get(id)
    if (relative === undefined) {
      const extension = MEDIA_TYPE_EXTENSIONS[ref.mediaType]
      if (extension === undefined) {
        if (failures.length < 5) failures.push(`${id}: unsupported mediaType ${String(ref.mediaType)}`)
        relative = null
      } else {
        const file = `${safeFileStem(id)}.${extension}`
        try {
          const stored = await attachments.readImage(ref, signal)
          const bytes = stored?.data
          if (bytes === undefined) throw new Error('readImage returned no data')
          await fs.mkdir(mediaDir, { recursive: true })
          await fs.writeFile(path.join(mediaDir, file), toBytes(bytes))
          relative = `media/${file}`
          written += 1
        } catch (error) {
          if (failures.length < 5) failures.push(`${id}: ${error instanceof Error ? error.message : String(error)}`)
          relative = null
        }
      }
      // Cached even when the read failed: retrying the same attachment once per
      // occurrence would multiply the failure report and change nothing.
      copied.set(id, relative)
    }
    const label = imageLabel(ref)
    const queue = links.get(label)
    // One slot per occurrence, in transcript order. Pushing the failure itself
    // is what keeps the *next* occurrence pointing at its own file: the label
    // text cannot distinguish two same-named, same-sized images, so only the
    // position in this queue can.
    if (queue === undefined) links.set(label, [relative])
    else queue.push(relative)
  }
  return { links, written, failures }
}

/**
 * Register the export-to-directory route.
 * @param ctx - Host context carrying Connection, Session query and Attachments.
 * @param config - optional row configuration (`outDir`, `retentionDays`).
 */
export function apply(ctx, config = {}) {
  const configured = typeof config?.outDir === 'string' ? config.outDir.trim() : ''
  const outDir = configured === '' ? path.join(os.homedir(), '.dsh', 'exports') : path.resolve(configured)
  const retentionDays =
    typeof config?.retentionDays === 'number' && Number.isFinite(config.retentionDays)
      ? config.retentionDays
      : DEFAULT_RETENTION_DAYS

  /* Drop whatever aged out while the app was closed. */
  void pruneOldExports(outDir, retentionDays)

  /** Write one export directory and answer with its absolute path. */
  async function exportFile(request) {
    let body
    try {
      body = await request.json()
    } catch {
      return jsonResponse({ error: 'invalid JSON body' }, 400)
    }
    const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : ''
    const markdown = typeof body?.markdown === 'string' ? body.markdown : ''
    if (sessionId === '') return jsonResponse({ error: 'missing sessionId' }, 400)
    if (markdown === '') return jsonResponse({ error: 'missing markdown transcript' }, 400)
    const bytes = Buffer.byteLength(markdown, 'utf8')
    if (bytes > MAX_TRANSCRIPT_BYTES) return jsonResponse({ error: 'transcript too large' }, 413)

    const dir = path.join(outDir, safeFileStem(sessionId))
    const transcript = path.join(dir, TRANSCRIPT_NAME)
    const started = Date.now()
    let media = { links: new Map(), written: 0, failures: [] }
    try {
      await fs.mkdir(dir, { recursive: true })
      media = await materializeImages({ ctx, sessionId, dir, signal: request.signal })
      const text = rewriteImageLabels(markdown, media.links)
      const temporary = `${transcript}.${process.pid}.tmp`
      await fs.writeFile(temporary, text, 'utf8')
      await fs.rename(temporary, transcript)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      await appendExportLog(outDir, {
        at: new Date().toISOString(),
        sessionId,
        markdownBytes: bytes,
        media: media.written,
        mediaFailures: media.failures,
        ms: Date.now() - started,
        error: message,
      })
      return jsonResponse({ error: `cannot write export: ${message}` }, 500)
    }
    /* Every export sweeps the folder, so stale transcripts never pile up. */
    const pruned = await pruneOldExports(outDir, retentionDays, dir)
    const elapsed = Date.now() - started
    await appendExportLog(outDir, {
      at: new Date().toISOString(),
      sessionId,
      markdownBytes: bytes,
      media: media.written,
      mediaFailures: media.failures,
      pruned,
      ms: elapsed,
      path: dir,
    })
    return jsonResponse({
      path: dir,
      transcript,
      media: media.written,
      mediaFailures: media.failures.length,
      bytes,
      pruned,
      retentionDays,
      ms: elapsed,
    })
  }

  const connection = Reflect.get(ctx, 'connection')
  if (connection === undefined) throw new Error('session-path-export requires the connection service')
  connection.fetch.register({
    path: EXPORT_FILE_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: exportFile,
  })
}
