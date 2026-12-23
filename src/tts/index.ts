export type { AudioInput } from "../core/audio.js";
export type {
  ClientOptions,
  HttpClientOptions,
  Logger,
  RequestOptions,
} from "../core/client.js";
export { DEFAULT_BASE_URL } from "../core/client.js";
export * from "../core/errors.js";
export { GnaniTTSClient, GnaniTTSStreamClient } from "./client.js";
export {
  type AudioConfig,
  type CollectOptions,
  DEFAULT_TTS_MODEL,
  type SpeakerEmbedding,
  type SynthesizeOptions,
  TIMBRE_V25_VOICES,
  TIMBRE_V30_VOICES,
  TTS_BITRATES,
  TTS_CONTAINERS,
  TTS_ENCODINGS,
  TTS_LANGUAGES,
  TTS_SAMPLE_RATES,
  type TTSModel,
  type Voice,
} from "./options.js";
export {
  GnaniTTSRealtimeClient,
  type RealtimeSynthesizeOptions,
  type TTSRealtimeOptions,
} from "./realtime.js";
