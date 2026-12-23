import type { RequestOptions } from "../core/client.js";
import { ValidationError } from "../core/errors.js";

export type TTSModel = "timbre-v2.5" | "timbre-v3.0";
/** Used automatically, and only, with a `speakerEmbedding`. */
export const VOICE_CLONE_MODEL = "vachana-vc-v1";
export const DEFAULT_TTS_MODEL: TTSModel = "timbre-v2.5";

/** `timbre-v2.5` voices, by the language each is made for. */
export const TIMBRE_V25_VOICES = [
  // Hindi
  "Nalini",
  "Bhavna",
  "Yashvi",
  "Urmila",
  "Jwala",
  "Chitra",
  "Ambuja",
  "Deepak",
  "Roopesh",
  "Vikrant",
  "Hemraj",
  "Jalaj",
  "Omkar",
  // English
  "Kaveri",
  "Trupti",
  "Devika",
  "Pranav",
  "Shlok",
  "Girish",
  // Tamil
  "Asmita",
  "Trisha",
  "Brinda",
  "Vedika",
  "Noopur",
  // Telugu
  "Suhana",
  "Lehara",
  "Lavanya",
  "Yukti",
  "Varuni",
  // Kannada
  "Saanvi",
  "Kavin",
  // Malayalam
  "Reshma",
  "Riyaan",
  // Marathi
  "Zahira",
  "Ishaan",
  // Bengali
  "Kirra",
  "Dhruva",
  // Gujarati
  "Falak",
  "Veera",
  // Punjabi
  "Mehuli",
  "Zayan",
  // Hinglish
  "Poorvi",
] as const;

/** `timbre-v3.0` voices. Each speaks all ten languages. */
export const TIMBRE_V30_VOICES = [
  "Avinash",
  "Shivani",
  "Lakshmi",
  "Kalpana",
  "Shubham",
  "Prakash",
  "Devansh",
  "Yashraj",
  "Chetana",
  "Vasudha",
  "Riyaa",
  "Tarika",
  "Harshad",
  "Anitasingh",
  "Lakshmidevi",
  "Priyasharm",
  "Rahulmehta",
  "Vikramdasu",
  "Sohini",
  "Arko",
  "Sunaina",
  "Rajeev",
  "Rajni",
  "Mahendra",
  "Neelam",
  "Rakesh",
  "Shruthi",
  "Manjunath",
  "Rekha",
  "Vinod",
  "Santosh",
  "Sneha",
  "Nitin",
  "Swathi",
] as const;

export type Voice = (typeof TIMBRE_V25_VOICES)[number] | (typeof TIMBRE_V30_VOICES)[number];

interface ModelRules {
  voices: readonly Voice[];
  defaultVoice: Voice;
  /** Allowed speeds, lowest and highest. */
  speed: readonly [number, number];
  /** Sent when no speed is given. Without one, the voice's own speed applies. */
  defaultSpeed?: number;
}

const MODELS: Record<TTSModel, ModelRules> = {
  "timbre-v2.5": {
    voices: TIMBRE_V25_VOICES,
    defaultVoice: "Pranav",
    speed: [0.85, 1.15],
    defaultSpeed: 1,
  },
  "timbre-v3.0": { voices: TIMBRE_V30_VOICES, defaultVoice: "Avinash", speed: [0.8, 1.2] },
};

export const TTS_LANGUAGES = [
  "auto",
  "bn-IN",
  "en-IN",
  "gu-IN",
  "hi-IN",
  "kn-IN",
  "ml-IN",
  "mr-IN",
  "pa-IN",
  "ta-IN",
  "te-IN",
] as const;
export const TTS_SAMPLE_RATES = [8000, 16000, 22050, 24000, 44100, 48000] as const;
export const TTS_ENCODINGS = [
  "linear_pcm",
  "pcm_s16le",
  "oggopus",
  "pcm_mulaw",
  "pcm_alaw",
] as const;
export const TTS_CONTAINERS = ["wav", "mp3", "ogg", "raw", "mulaw", "alaw"] as const;
export const TTS_BITRATES = ["32k", "64k", "96k", "128k", "192k"] as const;

export interface AudioConfig {
  /** Defaults to 48000. `mulaw` and `alaw` need 8000. */
  sampleRate?: (typeof TTS_SAMPLE_RATES)[number] | undefined;
  /** Defaults to `wav`. */
  container?: (typeof TTS_CONTAINERS)[number] | undefined;
  /** Defaults to `linear_pcm`, or `oggopus` with the `ogg` container. */
  encoding?: (typeof TTS_ENCODINGS)[number] | undefined;
  /** Defaults to 1. */
  numChannels?: number | undefined;
  /** Bytes per sample. Defaults to 2. */
  sampleWidth?: number | undefined;
  /** For `mp3` only. */
  bitrate?: (typeof TTS_BITRATES)[number] | undefined;
}

/** A cloned voice, from `GnaniTTSClient.createSpeakerEmbedding()`. */
export interface SpeakerEmbedding {
  embedding: string;
  shape: number[];
  dtype: string;
}

export interface SynthesizeOptions extends RequestOptions {
  /** Defaults to `timbre-v2.5`. */
  model?: TTSModel | undefined;
  /** Case-sensitive. Defaults to `Pranav` (`timbre-v2.5`) or `Avinash` (`timbre-v3.0`). */
  voice?: Voice | undefined;
  /** Language of the text, or `auto`. */
  language?: (typeof TTS_LANGUAGES)[number] | undefined;
  /**
   * Speaking rate. `timbre-v2.5`: 0.85-1.15. `timbre-v3.0`: 0.8-1.2, rounded by the service
   * to 0.8, 1.0 or 1.2; omitted, the voice's own speed.
   */
  speed?: number | undefined;
  audioConfig?: AudioConfig | undefined;
  /** Speak with a cloned voice. Replaces `voice`, `model`, `language` and `speed`. */
  speakerEmbedding?: SpeakerEmbedding | undefined;
}

export interface CollectOptions extends SynthesizeOptions {
  /** Also write the audio to this file. */
  outputFile?: string | undefined;
}

export interface WireAudioConfig {
  sample_rate: number;
  encoding: string;
  num_channels: number;
  sample_width: number;
  container: string;
  bitrate?: string;
}

export interface TTSRequestBody {
  text: string;
  model: string;
  audio_config: WireAudioConfig;
  voice?: string;
  speaker_embedding?: SpeakerEmbedding;
  language?: string;
  speed?: number;
}

/** Validate the options and build the request body all three TTS endpoints take. */
export function buildBody(text: string, options: SynthesizeOptions): TTSRequestBody {
  if (typeof text !== "string" || !text.trim()) throw new ValidationError("text is required");
  const audio_config = buildAudioConfig(options.audioConfig);

  const { speakerEmbedding, model = DEFAULT_TTS_MODEL, language, speed } = options;
  if (speakerEmbedding) {
    for (const name of ["model", "voice", "language", "speed"] as const) {
      if (options[name] !== undefined) {
        throw new ValidationError(`${name} cannot be combined with speakerEmbedding`);
      }
    }
    const { embedding, shape, dtype } = speakerEmbedding;
    const speaker_embedding = { embedding, shape, dtype };
    return { text, model: VOICE_CLONE_MODEL, audio_config, speaker_embedding };
  }

  oneOf("model", model, Object.keys(MODELS));
  const rules = MODELS[model];
  const { voice = rules.defaultVoice } = options;
  if (!rules.voices.includes(voice)) {
    throw new ValidationError(
      `Unsupported voice "${voice}" for ${model}. Choose from: ${rules.voices.join(", ")}`,
    );
  }
  const body: TTSRequestBody = { text, model, audio_config, voice };
  if (language !== undefined) {
    oneOf("language", language, TTS_LANGUAGES);
    body.language = language;
  }
  const rate = speed ?? rules.defaultSpeed;
  if (rate !== undefined) {
    const [low, high] = rules.speed;
    if (!(rate >= low && rate <= high)) {
      throw new ValidationError(`speed for ${model} must be from ${low} to ${high}, got ${rate}`);
    }
    body.speed = rate;
  }
  return body;
}

export function voicesFor(model: TTSModel = DEFAULT_TTS_MODEL): Voice[] {
  oneOf("model", model, Object.keys(MODELS));
  return [...MODELS[model].voices];
}

function buildAudioConfig(config: AudioConfig = {}): WireAudioConfig {
  const { sampleRate = 48000, container = "wav", bitrate } = config;
  const encoding = config.encoding ?? (container === "ogg" ? "oggopus" : "linear_pcm");
  oneOf("sampleRate", sampleRate, TTS_SAMPLE_RATES);
  oneOf("container", container, TTS_CONTAINERS);
  oneOf("encoding", encoding, TTS_ENCODINGS);
  if (bitrate !== undefined) oneOf("bitrate", bitrate, TTS_BITRATES);
  return {
    sample_rate: sampleRate,
    encoding,
    num_channels: config.numChannels ?? 1,
    sample_width: config.sampleWidth ?? 2,
    container,
    ...(bitrate && { bitrate }),
  };
}

function oneOf<T>(name: string, value: T, allowed: readonly T[]): void {
  if (!allowed.includes(value)) {
    throw new ValidationError(`Unsupported ${name} "${value}". Choose from: ${allowed.join(", ")}`);
  }
}
