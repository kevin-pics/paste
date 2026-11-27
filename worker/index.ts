export interface Env {
  ASSETS: Fetcher;
  DB: D1Database;
  FILES: R2Bucket;
}

interface TextClip {
  id: string;
  content: string;
  updatedAt: number;
  starred?: boolean;
}

interface FileEntry {
  id: string;
  name: string;
  size: number;
  uploadedAt: number;
  starred?: boolean;
  hasThumb?: boolean;
}

type ItemType = "clip" | "file";

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
// Room IDs can't contain ".", so this prefix never collides with a room's file prefix.
const THUMB_PREFIX = ".thumbs/";
const MAX_THUMB_BYTES = 512 * 1024;

const thumbKey = (roomId: string, fileId: string) => `${THUMB_PREFIX}${roomId}/${fileId}`;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}

function safeFileName(name: string): string {
  return name.replace(/[^a-zA-Z0-9.\-_]/g, "_");
}

async function starredIds(env: Env, roomId: string, itemType: ItemType): Promise<Set<string>> {
  const { results } = await env.DB.prepare(
    "SELECT item_id FROM stars WHERE room_id = ? AND item_type = ?"
  ).bind(roomId, itemType).all<{ item_id: string }>();
  return new Set(results.map((r) => r.item_id));
}

async function listClips(env: Env, roomId: string): Promise<TextClip[]> {
  const [{ results }, stars] = await Promise.all([
    env.DB.prepare(
      "SELECT id, content, updated_at as updatedAt FROM clips WHERE room_id = ? ORDER BY updated_at ASC"
    ).bind(roomId).all<TextClip>(),
    starredIds(env, roomId, "clip"),
  ]);
  return results.map((c) => ({ ...c, starred: stars.has(c.id) }));
}

async function handleClipsGet(env: Env, roomId: string): Promise<Response> {
  return json(await listClips(env, roomId));
}

async function handleStarPut(
  env: Env,
  roomId: string,
  itemType: ItemType,
  itemId: string,
  req: Request
): Promise<Response> {
  const body = await req.json<{ starred?: boolean }>();
  if (typeof body.starred !== "boolean") return json({ error: "starred must be a boolean" }, 400);
  if (body.starred) {
    await env.DB.prepare(
      "INSERT OR IGNORE INTO stars (room_id, item_type, item_id) VALUES (?, ?, ?)"
    ).bind(roomId, itemType, itemId).run();
  } else {
    await unstar(env, roomId, itemType, itemId);
  }
  return json({ success: true, starred: body.starred });
}

function unstar(env: Env, roomId: string, itemType: ItemType, itemId: string) {
  return env.DB.prepare(
    "DELETE FROM stars WHERE room_id = ? AND item_type = ? AND item_id = ?"
  ).bind(roomId, itemType, itemId).run();
}

async function handleClipsPost(env: Env, roomId: string, req: Request): Promise<Response> {
  const body = await req.json<{ content?: string }>();
  const content = body.content?.trim();
  if (!content) return json({ error: "Content is required" }, 400);

  const existing = await env.DB.prepare(
    "SELECT id, content, updated_at as updatedAt FROM clips WHERE room_id = ? AND content = ?"
  ).bind(roomId, content).first<TextClip>();

  if (existing) {
    const updatedAt = Date.now();
    await env.DB.prepare(
      "UPDATE clips SET updated_at = ? WHERE id = ?"
    ).bind(updatedAt, existing.id).run();
    const starred = (await starredIds(env, roomId, "clip")).has(existing.id);
    return json({ ...existing, updatedAt, starred, isDuplicate: true });
  }

  const id = `clip-${Date.now()}-${crypto.randomUUID().slice(0, 7)}`;
  const updatedAt = Date.now();
  await env.DB.prepare(
    "INSERT INTO clips (id, room_id, content, updated_at) VALUES (?, ?, ?, ?)"
  ).bind(id, roomId, content, updatedAt).run();
  return json({ id, content, updatedAt });
}

async function handleClipsDelete(env: Env, roomId: string, clipId: string): Promise<Response> {
  const result = await env.DB.prepare(
    "DELETE FROM clips WHERE id = ? AND room_id = ?"
  ).bind(clipId, roomId).run();
  if (result.meta.changes === 0) return json({ error: "Clip not found" }, 404);
  await unstar(env, roomId, "clip", clipId);
  return json({ success: true });
}

async function handleFilesPost(env: Env, roomId: string, req: Request): Promise<Response> {
  const formData = await req.formData();
  const fileEntries = formData.getAll("file") as unknown as File[];
  if (fileEntries.length === 0) return json({ error: "No files uploaded" }, 400);

  const results: FileEntry[] = [];
  for (let i = 0; i < fileEntries.length; i++) {
    const file = fileEntries[i];
    const id = `${Date.now()}-${safeFileName(file.name)}`;
    const key = `${roomId}/${id}`;
    const buffer = await file.arrayBuffer();
    const thumb = formData.get(`thumb_${i}`) as unknown as File | null;
    const hasThumb = !!thumb && typeof thumb !== "string" && thumb.size > 0 && thumb.size <= MAX_THUMB_BYTES;
    if (hasThumb) {
      await env.FILES.put(thumbKey(roomId, id), await thumb.arrayBuffer(), {
        httpMetadata: { contentType: thumb.type || "image/jpeg" },
      });
    }
    await env.FILES.put(key, buffer, {
      httpMetadata: { contentType: file.type || "application/octet-stream" },
      customMetadata: hasThumb ? { name: file.name, thumb: "1" } : { name: file.name },
    });
    results.push({ id, name: file.name, size: buffer.byteLength, uploadedAt: Date.now(), hasThumb });
  }
  return json(results);
}

async function listFiles(env: Env, roomId: string): Promise<FileEntry[]> {
  const prefix = `${roomId}/`;
  const listAll = async () => {
    const objects: R2Object[] = [];
    let cursor: string | undefined;
    do {
      // `include` is a real R2 option that the bundled workers-types omit.
      const listed = await env.FILES.list({ prefix, cursor, include: ["customMetadata"] } as R2ListOptions);
      objects.push(...listed.objects);
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
    return objects;
  };
  const [objects, stars] = await Promise.all([listAll(), starredIds(env, roomId, "file")]);
  const files: FileEntry[] = objects.map((obj) => {
    const id = obj.key.slice(prefix.length);
    return {
      id,
      name: obj.customMetadata?.name ?? id.replace(/^\d+-/, ""),
      size: obj.size,
      uploadedAt: obj.uploaded.getTime(),
      starred: stars.has(id),
      hasThumb: obj.customMetadata?.thumb === "1",
    };
  });
  files.sort((a, b) => a.uploadedAt - b.uploadedAt);
  return files;
}

async function handleFilesGet(env: Env, roomId: string): Promise<Response> {
  return json(await listFiles(env, roomId));
}

async function handleItemsGet(env: Env, roomId: string): Promise<Response> {
  const [clips, files] = await Promise.all([listClips(env, roomId), listFiles(env, roomId)]);
  return json({ clips, files });
}

function parseRange(header: string | null): R2Range | null {
  if (!header?.startsWith("bytes=")) return null;
  const spec = header.slice(6).split(",")[0].trim();
  const i = spec.indexOf("-");
  if (i < 0) return null;
  const s = spec.slice(0, i).trim();
  const e = spec.slice(i + 1).trim();
  if (s === "") {
    const n = parseInt(e, 10);
    return isNaN(n) || n <= 0 ? null : { suffix: n };
  }
  const start = parseInt(s, 10);
  if (isNaN(start)) return null;
  if (e === "") return { offset: start };
  const end = parseInt(e, 10);
  if (isNaN(end) || end < start) return null;
  return { offset: start, length: end - start + 1 };
}

function buildDownloadHeaders(
  obj: R2Object | R2ObjectBody,
  originalName: string,
  total: number
): Headers {
  const encoded = encodeURIComponent(originalName);
  const headers = new Headers({
    "Content-Type": obj.httpMetadata?.contentType ?? "application/octet-stream",
    "Content-Disposition": `attachment; filename="${safeFileName(originalName)}"; filename*=UTF-8''${encoded}`,
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store, no-transform",
    "ETag": obj.httpEtag,
  });
  return headers;
}

async function handleFileDownload(
  env: Env,
  roomId: string,
  fileId: string,
  request: Request,
  isHead: boolean
): Promise<Response> {
  const key = `${roomId}/${fileId}`;

  if (isHead) {
    const head = await env.FILES.head(key);
    if (!head) return new Response(null, { status: 404 });
    const originalName = head.customMetadata?.name ?? fileId.replace(/^\d+-/, "");
    const headers = buildDownloadHeaders(head, originalName, head.size);
    headers.set("Content-Length", String(head.size));
    return new Response(null, { status: 200, headers });
  }

  const r2range = parseRange(request.headers.get("range"));
  const object = await env.FILES.get(key, r2range ? { range: r2range } : undefined);
  if (!object) return new Response("File not found", { status: 404 });

  const total = object.size;
  const originalName = object.customMetadata?.name ?? fileId.replace(/^\d+-/, "");
  const headers = buildDownloadHeaders(object, originalName, total);

  if (r2range && object.range) {
    let start: number, len: number;
    if ("suffix" in object.range) {
      len = (object.range as { suffix: number }).suffix;
      start = total - len;
    } else {
      const r = object.range as { offset?: number; length?: number };
      start = r.offset ?? 0;
      len = r.length ?? total - start;
    }
    headers.set("Content-Range", `bytes ${start}-${start + len - 1}/${total}`);
    headers.set("Content-Length", String(len));
    return new Response(object.body, { status: 206, headers });
  }

  headers.set("Content-Length", String(total));
  return new Response(object.body, { status: 200, headers });
}

async function handleThumbGet(env: Env, roomId: string, fileId: string): Promise<Response> {
  const object = await env.FILES.get(thumbKey(roomId, fileId));
  if (!object) return new Response("Thumbnail not found", { status: 404 });
  return new Response(object.body, {
    headers: {
      "Content-Type": object.httpMetadata?.contentType ?? "image/jpeg",
      // File IDs are never reused, so a thumbnail never changes.
      "Cache-Control": "public, max-age=31536000, immutable",
      "ETag": object.httpEtag,
    },
  });
}

async function handleFileDelete(env: Env, roomId: string, fileId: string): Promise<Response> {
  await env.FILES.delete([`${roomId}/${fileId}`, thumbKey(roomId, fileId)]);
  await unstar(env, roomId, "file", fileId);
  return json({ success: true });
}

async function handleClear(env: Env, roomId: string): Promise<Response> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM clips WHERE room_id = ?").bind(roomId),
    env.DB.prepare("DELETE FROM stars WHERE room_id = ?").bind(roomId),
  ]);

  for (const prefix of [`${roomId}/`, `${THUMB_PREFIX}${roomId}/`]) {
    let cursor: string | undefined;
    do {
      const listed = await env.FILES.list({ prefix, cursor });
      await Promise.all(listed.objects.map((obj) => env.FILES.delete(obj.key)));
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
  }

  return json({ success: true });
}

async function purgeExpired(env: Env, now = Date.now()): Promise<{ clips: number; files: number }> {
  const cutoff = now - RETENTION_MS;

  const clipResult = await env.DB.prepare(
    `DELETE FROM clips WHERE updated_at < ? AND NOT EXISTS (
       SELECT 1 FROM stars s WHERE s.item_type = 'clip' AND s.room_id = clips.room_id AND s.item_id = clips.id
     )`
  ).bind(cutoff).run();

  const { results } = await env.DB.prepare(
    "SELECT room_id, item_id FROM stars WHERE item_type = 'file'"
  ).all<{ room_id: string; item_id: string }>();
  const starredKeys = new Set(results.map((r) => `${r.room_id}/${r.item_id}`));

  let deletedFiles = 0;
  let cursor: string | undefined;
  do {
    const listed = await env.FILES.list({ cursor });
    const expired = listed.objects
      .filter((obj) => {
        const fileKey = obj.key.startsWith(THUMB_PREFIX) ? obj.key.slice(THUMB_PREFIX.length) : obj.key;
        return obj.uploaded.getTime() < cutoff && !starredKeys.has(fileKey);
      })
      .map((obj) => obj.key);
    if (expired.length > 0) {
      await env.FILES.delete(expired);
      deletedFiles += expired.length;
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);

  return { clips: clipResult.meta.changes ?? 0, files: deletedFiles };
}

export default {
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      purgeExpired(env).then((r) => console.log(`Purged ${r.clips} clip(s) and ${r.files} file(s)`))
    );
  },

  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (!path.startsWith("/api/")) {
      return env.ASSETS.fetch(request);
    }

    const segments = path.replace(/\/$/, "").split("/").filter(Boolean);
    const resource = segments[1];
    const param2 = segments[2];
    const param3 = segments[3];
    const param4 = segments[4];
    const method = request.method;

    try {
      if (resource === "health" && method === "GET") {
        return json({ status: "ok", time: Date.now() });
      }

      if (resource === "items" && param2 && !param2.startsWith(".") && !param3 && method === "GET") {
        return handleItemsGet(env, param2);
      }

      if (resource === "clips" && param2) {
        if (method === "GET" && !param3) return handleClipsGet(env, param2);
        if (method === "POST" && !param3) return handleClipsPost(env, param2, request);
        if (method === "DELETE" && param3 && !param4) return handleClipsDelete(env, param2, param3);
        if (method === "PUT" && param3 && param4 === "star") return handleStarPut(env, param2, "clip", param3, request);
      }

      if (resource === "files" && param2 && !param2.startsWith(".")) {
        if (method === "GET" && param3 && param4 === "thumb") return handleThumbGet(env, param2, param3);
        if (method === "POST" && !param3) return handleFilesPost(env, param2, request);
        if (method === "GET" && !param3) return handleFilesGet(env, param2);
        if ((method === "GET" || method === "HEAD") && param3) return handleFileDownload(env, param2, param3, request, method === "HEAD");
        if (method === "DELETE" && param3 && !param4) return handleFileDelete(env, param2, param3);
        if (method === "PUT" && param3 && param4 === "star") return handleStarPut(env, param2, "file", param3, request);
      }

      if (resource === "clear" && param2 && !param2.startsWith(".") && method === "DELETE") {
        return handleClear(env, param2);
      }

      return json({ error: "API route not found" }, 404);
    } catch (err) {
      console.error("Worker error:", err);
      return json({ error: "Internal server error" }, 500);
    }
  },
};
