import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { EXT_TO_MEDIA_MIME, MEDIA_MIME_TO_EXT } from "../config/constants.js";
import type { MediaProbe, MediaType } from "../domain/types.js";

const execFileAsync = promisify(execFile);

export function mediaExtension(contentType: string, fallbackMediaType: MediaType = "image"): string {
  const normalized = contentType.toLowerCase().split(";", 1)[0]?.trim() ?? "";
  return MEDIA_MIME_TO_EXT[normalized] ?? (fallbackMediaType === "video" ? ".mp4" : ".png");
}

export function inferMimeFromPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return EXT_TO_MEDIA_MIME[ext] ?? "application/octet-stream";
}

function readImageDimensionsFromBuffer(buf: Buffer): { width: number; height: number } | undefined {
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }

  if (buf.length >= 30 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    const chunk = buf.toString("ascii", 12, 16);
    if (chunk === "VP8X" && buf.length >= 30) {
      const width = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16));
      const height = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16));
      return { width, height };
    }
    if (chunk === "VP8 " && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      return { width, height };
    }
    if (chunk === "VP8L" && buf.length >= 25 && buf[20] === 0x2f) {
      const b0 = buf[21]!;
      const b1 = buf[22]!;
      const b2 = buf[23]!;
      const b3 = buf[24]!;
      const width = 1 + (((b1 & 0x3f) << 8) | b0);
      const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
      return { width, height };
    }
  }

  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buf.length) {
      if (buf[offset] !== 0xff) break;
      const marker = buf[offset + 1]!;
      offset += 2;
      if (marker === 0xd9 || marker === 0xda) break;
      const length = buf.readUInt16BE(offset);
      if (length < 2 || offset + length > buf.length) break;
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        return {
          height: buf.readUInt16BE(offset + 3),
          width: buf.readUInt16BE(offset + 5),
        };
      }
      offset += length;
    }
  }

  return undefined;
}

async function readImageDimensions(filePath: string): Promise<{ width: number; height: number } | undefined> {
  let handle;
  try {
    handle = await open(filePath, "r");
    const buffer = Buffer.alloc(65_536);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return readImageDimensionsFromBuffer(buffer.subarray(0, bytesRead));
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

export async function detectFfprobeAvailable(): Promise<boolean> {
  try {
    await execFileAsync("ffprobe", ["-version"], { timeout: 5_000, maxBuffer: 256_000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

export async function probeMedia(filePath: string): Promise<MediaProbe> {
  const info = await stat(filePath);
  const mime = inferMimeFromPath(filePath);
  const base: MediaProbe = {
    mime,
    sizeBytes: info.size,
    sha256: await computeFileSha256(filePath),
    ffprobeAvailable: false,
  };

  try {
    const { stdout } = await execFileAsync(
      "ffprobe",
      ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", filePath],
      { timeout: 20_000, maxBuffer: 2_000_000, windowsHide: true },
    );
    const parsed = JSON.parse(stdout) as {
      format?: { format_name?: string; duration?: string };
      streams?: Array<{
        codec_type?: string;
        codec_name?: string;
        width?: number;
        height?: number;
        duration?: string;
      }>;
    };

    const videoStream = parsed.streams?.find((stream) => stream.codec_type === "video");
    const duration = Number(videoStream?.duration ?? parsed.format?.duration);
    const streamWidth = videoStream?.width && videoStream.width > 0 ? videoStream.width : undefined;
    const streamHeight = videoStream?.height && videoStream.height > 0 ? videoStream.height : undefined;
    const fallbackDims =
      (!streamWidth || !streamHeight) && mime.startsWith("image/") ? await readImageDimensions(filePath) : undefined;
    const width = streamWidth ?? fallbackDims?.width;
    const height = streamHeight ?? fallbackDims?.height;

    return {
      ...base,
      ffprobeAvailable: true,
      ...(parsed.format?.format_name ? { format: parsed.format.format_name } : {}),
      ...(Number.isFinite(duration) && mime.startsWith("video/") ? { durationSeconds: duration } : {}),
      ...(width ? { width } : {}),
      ...(height ? { height } : {}),
      ...(videoStream?.codec_name ? { codec: videoStream.codec_name } : {}),
    };
  } catch {
    const dims = mime.startsWith("image/") ? await readImageDimensions(filePath) : undefined;
    return {
      ...base,
      ...(dims ? { width: dims.width, height: dims.height } : {}),
    };
  }
}
