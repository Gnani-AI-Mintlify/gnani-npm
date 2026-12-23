import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, extname } from "node:path";
import { Readable } from "node:stream";
import { InvalidAudioError } from "./errors.js";

/** A file path, the audio itself, or a stream of it. */
export type AudioInput = string | Uint8Array | ArrayBuffer | Blob | Readable;

export interface AudioFile {
  name: string;
  data: Blob;
}

const MIME_TYPES: Record<string, string> = {
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".mp4": "audio/mp4",
  ".m4a": "audio/mp4",
  ".flac": "audio/flac",
  ".ogg": "audio/ogg",
  ".opus": "audio/ogg",
  ".aac": "audio/aac",
  ".webm": "audio/webm",
  ".amr": "audio/amr",
  ".zip": "application/zip",
};

/** Lower-case extension of `name`, with the dot. */
export function extensionOf(name: string): string {
  return extname(name).toLowerCase();
}

/** Read any accepted input into a named blob. */
export async function readAudio(input: AudioInput, filename?: string): Promise<AudioFile> {
  let data: Blob | Uint8Array | ArrayBuffer;
  let name = filename;
  if (typeof input === "string") {
    name ??= input;
    try {
      data = await readFile(input);
    } catch (cause) {
      const missing = (cause as NodeJS.ErrnoException).code === "ENOENT";
      throw new InvalidAudioError(
        missing ? `Audio file not found: ${input}` : `Cannot read audio file: ${input}`,
        { cause },
      );
    }
  } else if (input instanceof Blob) {
    name ??= input instanceof File ? input.name : undefined;
    data = input;
  } else if (input instanceof Readable) {
    const path = (input as { path?: unknown }).path; // set by fs.createReadStream
    name ??= typeof path === "string" ? path : undefined;
    const chunks: Buffer[] = [];
    for await (const chunk of input) chunks.push(Buffer.from(chunk));
    data = Buffer.concat(chunks);
  } else if (input instanceof Uint8Array || input instanceof ArrayBuffer) {
    data = input;
  } else {
    throw new InvalidAudioError("audio must be a file path, bytes, a Blob or a Readable stream");
  }
  // Only the last part of a path: a "../" in a multipart filename is blocked at the API's edge.
  name = basename((name ?? "audio.wav").replaceAll("\\", "/")) || "audio.wav";
  const type = MIME_TYPES[extensionOf(name)] ?? "application/octet-stream";
  return { name, data: new Blob([data as Blob | Uint8Array<ArrayBuffer>], { type }) };
}

/** Write audio to a file, creating its directory. */
export async function saveAudio(path: string, audio: Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, audio);
}
