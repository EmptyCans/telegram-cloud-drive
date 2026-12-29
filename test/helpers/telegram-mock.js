const TELEGRAM_ORIGIN = "https://api.telegram.org";

function toUint8Array(content) {
  if (content instanceof Uint8Array) return content;
  if (content instanceof ArrayBuffer) return new Uint8Array(content);
  if (ArrayBuffer.isView(content)) {
    return new Uint8Array(content.buffer, content.byteOffset, content.byteLength);
  }
  return new TextEncoder().encode(String(content ?? ""));
}

function jsonResponse(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders
    }
  });
}

async function parseFormParams(body) {
  if (!body) return new URLSearchParams();
  if (body instanceof URLSearchParams) return body;
  if (typeof body === "string") return new URLSearchParams(body);
  const text = await new Response(body).text();
  return new URLSearchParams(text);
}

export class TelegramMockController {
  constructor() {
    this.generation = 0;
    this.reset();
  }

  reset() {
    this.generation += 1;
    this.enabled = true;
    this.nextMessageNumber = 1000;
    this.nextFileNumber = 1;
    this.sentMessages = [];
    this.deletedMessages = [];
    this.requests = [];
    this.filesById = new Map();
    this.filesByPath = new Map();
    this.faultQueues = new Map();
  }

  setEnabled(enabled) {
    this.enabled = Boolean(enabled);
  }

  /**
   * Enqueue a one-shot or multi-shot fault for a specific target:
   * target can be "sendDocument", "getFile", "deleteMessage", "deleteMessages", "download", or "*".
   */
  failNext(target, { status = 500, retryAfter = null, description = "Simulated fault", networkError = false, times = 1 } = {}) {
    const queue = this.faultQueues.get(target) ?? [];
    for (let i = 0; i < times; i += 1) {
      queue.push({ status, retryAfter, description, networkError });
    }
    this.faultQueues.set(target, queue);
  }

  consumeFault(target) {
    for (const key of [target, "*"]) {
      const queue = this.faultQueues.get(key);
      if (queue?.length) return queue.shift();
    }
    return null;
  }

  /**
   * Pre-populate a file in the mock Telegram storage so seeded D1 rows can be downloaded.
   */
  putFile({
    fileId = null,
    filePath = null,
    chatId = "-1009876543210",
    messageId = null,
    fileName = "seeded.bin",
    mimeType = "application/octet-stream",
    content = "seeded-content"
  } = {}) {
    const seq = this.nextFileNumber++;
    const resolvedMsgId = messageId !== null ? Number(messageId) : ++this.nextMessageNumber;
    const resolvedFileId = fileId ?? `tg_file_${this.generation}_${seq}`;
    const safeMockLeaf = String(fileName || "seeded.bin").replace(/[^A-Za-z0-9._-]/g, "_");
    const resolvedPath = filePath ?? `documents/gen_${this.generation}_file_${seq}_${safeMockLeaf}`;
    const bytes = toUint8Array(content);
    const record = {
      fileId: resolvedFileId,
      filePath: resolvedPath,
      chatId: String(chatId),
      messageId: String(resolvedMsgId),
      fileName,
      mimeType,
      bytes,
      size: bytes.byteLength
    };
    this.filesById.set(resolvedFileId, record);
    this.filesByPath.set(resolvedPath, record);
    return record;
  }

  /**
   * Rotate a file's underlying download path to test Worker filePathCache invalidation & retry.
   */
  rotateFilePath(fileId, newFilePath = null) {
    const record = this.filesById.get(fileId);
    if (!record) throw new Error(`Unknown mocked Telegram fileId: ${fileId}`);
    this.filesByPath.delete(record.filePath);
    record.filePath = newFilePath ?? `${record.filePath}_rotated_${Date.now()}`;
    this.filesByPath.set(record.filePath, record);
    return record.filePath;
  }

  buildFaultResponse(fault) {
    if (fault.networkError) {
      throw new TypeError(fault.description || "Simulated Telegram network failure");
    }
    if (fault.status === 429) {
      const retryAfter = fault.retryAfter ?? 5;
      return jsonResponse(
        {
          ok: false,
          error_code: 429,
          description: `Too Many Requests: retry after ${retryAfter}`,
          parameters: { retry_after: retryAfter }
        },
        429,
        { "Retry-After": String(retryAfter) }
      );
    }
    return jsonResponse(
      {
        ok: false,
        error_code: fault.status,
        description: fault.description
      },
      fault.status
    );
  }

  async handleFetch(input, init = {}) {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== TELEGRAM_ORIGIN || !this.enabled) {
      throw new Error(`Blocked unmocked outbound fetch in test: ${request.method} ${url.href}`);
    }

    const botMethodMatch = url.pathname.match(/^\/bot([^/]+)\/([A-Za-z0-9_]+)$/);
    if (botMethodMatch) {
      const [, botToken, apiMethod] = botMethodMatch;
      this.requests.push({ kind: "api", method: request.method, apiMethod, botToken, url: url.href });

      const fault = this.consumeFault(apiMethod);
      if (fault) return this.buildFaultResponse(fault);

      if (apiMethod === "sendDocument") {
        const formData = await request.formData();
        const chatId = String(formData.get("chat_id") ?? "");
        const doc = formData.get("document");
        if (!(doc instanceof Blob)) {
          return jsonResponse({ ok: false, error_code: 400, description: "Bad Request: missing document" }, 400);
        }
        const bytes = new Uint8Array(await doc.arrayBuffer());
        const fileName = typeof doc.name === "string" && doc.name ? doc.name : "document.bin";
        const mimeType = doc.type || "application/octet-stream";
        const record = this.putFile({
          chatId,
          fileName,
          mimeType,
          content: bytes
        });
        const thumbPart = formData.get("thumbnail");
        let thumbResult = undefined;
        if (thumbPart instanceof Blob) {
          const thumbBytes = new Uint8Array(await thumbPart.arrayBuffer());
          const thumbRecord = this.putFile({
            chatId,
            fileName: "thumb.jpg",
            mimeType: thumbPart.type || "image/jpeg",
            content: thumbBytes
          });
          record.thumbFileId = thumbRecord.fileId;
          record.thumbBytes = thumbBytes;
          thumbResult = {
            file_id: thumbRecord.fileId,
            file_unique_id: `uniq_${thumbRecord.fileId}`,
            width: 320,
            height: 180,
            file_size: thumbRecord.size
          };
        }
        this.sentMessages.push(record);
        return jsonResponse({
          ok: true,
          result: {
            message_id: Number(record.messageId),
            chat: { id: Number(chatId) || chatId },
            document: {
              file_id: record.fileId,
              file_unique_id: `uniq_${record.fileId}`,
              file_name: record.fileName,
              mime_type: record.mimeType,
              file_size: record.size,
              ...(thumbResult ? { thumbnail: thumbResult } : {})
            }
          }
        });
      }

      if (apiMethod === "getFile") {
        const params = await parseFormParams(init.body ?? (request.body ? await request.text() : ""));
        const fileId = params.get("file_id") ?? "";
        const record = this.filesById.get(fileId);
        if (!record) {
          return jsonResponse({ ok: false, error_code: 400, description: "Bad Request: invalid file_id" }, 400);
        }
        return jsonResponse({
          ok: true,
          result: {
            file_id: record.fileId,
            file_unique_id: `uniq_${record.fileId}`,
            file_size: record.size,
            file_path: record.filePath
          }
        });
      }

      if (apiMethod === "deleteMessage") {
        const params = await parseFormParams(init.body ?? (request.body ? await request.text() : ""));
        const chatId = String(params.get("chat_id") ?? "");
        const messageId = String(params.get("message_id") ?? "");
        this.deletedMessages.push({ chatId, messageId, apiMethod: "deleteMessage" });
        return jsonResponse({ ok: true, result: true });
      }

      if (apiMethod === "deleteMessages") {
        const params = await parseFormParams(init.body ?? (request.body ? await request.text() : ""));
        const chatId = String(params.get("chat_id") ?? "");
        let ids = [];
        try {
          ids = JSON.parse(params.get("message_ids") ?? "[]");
        } catch {
          return jsonResponse({ ok: false, error_code: 400, description: "Bad Request: invalid message_ids" }, 400);
        }
        for (const id of ids) {
          this.deletedMessages.push({ chatId, messageId: String(id), apiMethod: "deleteMessages" });
        }
        return jsonResponse({ ok: true, result: true });
      }

      return jsonResponse({ ok: false, error_code: 404, description: `Unsupported mocked method: ${apiMethod}` }, 404);
    }

    const fileDownloadMatch = url.pathname.match(/^\/file\/bot([^/]+)\/(.+)$/);
    if (fileDownloadMatch) {
      const [, botToken, rawFilePath] = fileDownloadMatch;
      const filePath = decodeURIComponent(rawFilePath);
      const rangeHeader = request.headers.get("Range");
      this.requests.push({ kind: "download", method: request.method, botToken, filePath, range: rangeHeader, url: url.href });

      const fault = this.consumeFault("download");
      if (fault) return this.buildFaultResponse(fault);

      const record = this.filesByPath.get(filePath);
      if (!record) {
        return new Response("Not Found", { status: 404 });
      }

      const total = record.size;
      if (rangeHeader) {
        const match = rangeHeader.match(/^bytes=(\d*)-(\d*)$/);
        if (!match || (match[1] === "" && match[2] === "")) {
          return new Response("Requested Range Not Satisfiable", {
            status: 416,
            headers: { "Content-Range": `bytes */${total}` }
          });
        }
        let start;
        let end;
        if (match[1] === "") {
          const suffixLen = Number(match[2]);
          if (!Number.isSafeInteger(suffixLen) || suffixLen <= 0 || total === 0) {
            return new Response("Requested Range Not Satisfiable", {
              status: 416,
              headers: { "Content-Range": `bytes */${total}` }
            });
          }
          start = Math.max(0, total - suffixLen);
          end = total - 1;
        } else {
          start = Number(match[1]);
          end = match[2] === "" ? total - 1 : Math.min(total - 1, Number(match[2]));
          if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= total) {
            return new Response("Requested Range Not Satisfiable", {
              status: 416,
              headers: { "Content-Range": `bytes */${total}` }
            });
          }
        }
        const slice = record.bytes.slice(start, end + 1);
        return new Response(slice, {
          status: 206,
          headers: {
            "Content-Type": record.mimeType,
            "Content-Length": String(slice.byteLength),
            "Content-Range": `bytes ${start}-${end}/${total}`,
            "Accept-Ranges": "bytes"
          }
        });
      }

      return new Response(record.bytes, {
        status: 200,
        headers: {
          "Content-Type": record.mimeType,
          "Content-Length": String(total),
          "Accept-Ranges": "bytes"
        }
      });
    }

    throw new Error(`Unhandled Telegram URL path in test mock: ${request.method} ${url.href}`);
  }
}

export const telegramMock = new TelegramMockController();
