import type { WireAudioConfig } from "./options.js";

const HEADER_BYTES = 44;

/** Whether the service streams this format as WAV pieces, i.e. PCM with WAV headers in it. */
export function isWav(config: WireAudioConfig): boolean {
  return config.container === "wav" && ["linear_pcm", "pcm_s16le"].includes(config.encoding);
}

/** Decode a base64 chunk; a WAV header at its start is dropped. */
export function decodeChunk(base64: string): Uint8Array {
  const data = Buffer.from(base64, "base64");
  const hasHeader =
    data.length >= HEADER_BYTES &&
    data.toString("latin1", 0, 4) === "RIFF" &&
    data.toString("latin1", 8, 12) === "WAVE";
  return hasHeader ? data.subarray(HEADER_BYTES) : data;
}

/** Join streamed chunks into one playable file. */
export function joinChunks(chunks: Uint8Array[], config: WireAudioConfig): Uint8Array {
  const audio = Buffer.concat(chunks);
  return isWav(config) ? Buffer.concat([wavHeader(audio.length, config), audio]) : audio;
}

function wavHeader(dataBytes: number, config: WireAudioConfig): Buffer {
  const { sample_rate, num_channels, sample_width } = config;
  const header = Buffer.alloc(HEADER_BYTES);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16); // size of the format block
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(num_channels, 22);
  header.writeUInt32LE(sample_rate, 24);
  header.writeUInt32LE(sample_rate * num_channels * sample_width, 28);
  header.writeUInt16LE(num_channels * sample_width, 32);
  header.writeUInt16LE(sample_width * 8, 34);
  header.write("data", 36);
  header.writeUInt32LE(dataBytes, 40);
  return header;
}
