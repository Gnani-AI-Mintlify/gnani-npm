import { type AudioInput, extensionOf, readAudio } from "../core/audio.js";
import { HttpClient, type RequestOptions, resolveRequestId } from "../core/client.js";
import { InvalidAudioError, ValidationError } from "../core/errors.js";
import {
  checkCandidates,
  checkFormat,
  checkLanguage,
  checkVocabulary,
  type INDIC_AUTO_LANGUAGE_CODE,
  isLanguage,
  isPrismaV3,
  type LanguageCode,
  languageList,
  normalizeModel,
  type STTModel,
  SUPPORTED_LANGUAGES,
  type Suggest,
  type TranscriptFormat,
  type VocabularyOptions,
} from "./options.js";

const STT_ENDPOINT = "/stt/v3";
const EXTENSIONS = [".aac", ".flac", ".m4a", ".mp3", ".ogg", ".wav"];

export interface TranscribeOptions extends VocabularyOptions, RequestOptions {
  /**
   * Language of the audio. Defaults to `en-IN`. `indic-auto` (with `prisma-v3.0`) lets the
   * model identify it. Other models also take several codes separated by commas.
   */
  languageCode?: Suggest<LanguageCode | typeof INDIC_AUTO_LANGUAGE_CODE> | undefined;
  /** Omit for the service's default model, `prisma-v2.5`. */
  model?: STTModel | undefined;
  /**
   * `verbatim` (default): as spoken. `transcribe`: numbers, dates and currency in written
   * form. `codemix` and `transliterate` need `prisma-v3.0`.
   */
  format?: TranscriptFormat | undefined;
  /** With `transcribe`, write digits in the language's own script. Not for `prisma-v3.0`. */
  itnNativeNumerals?: boolean | undefined;
  /** `prisma-v3.0` with `indic-auto`: 2-4 likely languages. A hint, not a limit. */
  languageCandidates?: LanguageCode[] | undefined;
  /** `prisma-v3.0` only. Transcript of the clip before this one. */
  previousText?: string | undefined;
  /** Name of the audio when it is not a file path. Its extension tells the format. */
  filename?: string | undefined;
}

export interface TranscriptionResult {
  transcript: string;
  requestId: string;
  /** `prisma-v3.0` only: the language heard, judged from the transcript's script. */
  detectedLanguageCode: string | undefined;
  /** The model had to cut the transcript short. */
  truncated: boolean;
  /** The API's whole response. */
  raw: Record<string, unknown>;
}

/**
 * Transcribes clips of up to 30 seconds over REST.
 *
 * @example
 * const client = new GnaniSTTClient();
 * const { transcript } = await client.transcribe("audio.wav", { languageCode: "hi-IN" });
 */
export class GnaniSTTClient extends HttpClient {
  async transcribe(
    audio: AudioInput,
    options: TranscribeOptions = {},
  ): Promise<TranscriptionResult> {
    const fields = buildForm(options);
    const file = await readAudio(audio, options.filename);
    if (!EXTENSIONS.includes(extensionOf(file.name))) {
      throw new InvalidAudioError(
        `Unsupported audio format "${extensionOf(file.name)}". Supported: ${EXTENSIONS.join(", ")}`,
      );
    }
    const form = new FormData();
    for (const [name, value] of Object.entries(fields)) form.append(name, value);
    form.append("audio_file", file.data, file.name);

    const requestId = resolveRequestId(options.requestId);
    this.log.info(`[STT REST] transcribe start | request_id=${requestId}`);
    const raw = await this.send(
      STT_ENDPOINT,
      { body: form, requestId, signal: options.signal },
      async (response) => (await response.json()) as Record<string, unknown>,
    );
    this.log.info(`[STT REST] transcribe complete | request_id=${requestId}`);
    return {
      transcript: String(raw.transcript ?? ""),
      requestId: String(raw.request_id ?? requestId),
      detectedLanguageCode:
        typeof raw.detected_language_code === "string" ? raw.detected_language_code : undefined,
      truncated: raw.truncated === true,
      raw,
    };
  }

  /** Supported language codes and their names. */
  static supportedLanguages(): Record<LanguageCode, string> {
    return { ...SUPPORTED_LANGUAGES };
  }
}

function buildForm(options: TranscribeOptions): Record<string, string> {
  const model = normalizeModel(options.model);
  const { languageCode = "en-IN", format = "verbatim" } = options;
  const several = !isPrismaV3(model) && languageCode.includes(",");
  const languages = several ? splitLanguages(languageCode) : languageCode;
  if (!several) checkLanguage(languageCode, model);
  checkFormat(format, model);
  const candidates = checkCandidates(options.languageCandidates, languageCode, model);
  const words = checkVocabulary(options, model);

  // Lists go as JSON arrays, so that an item may contain a comma.
  const form: Record<string, string> = { language_code: languages, format };
  if (model) form.model = model;
  if (options.itnNativeNumerals) form.itn_native_numerals = "true";
  if (several) form.multi_lang_codes = languages;
  if (candidates.length > 0) form.multi_lang_codes = candidates.join(",");
  if (words.keyterms.length > 0) form.keyterms = JSON.stringify(words.keyterms);
  if (words.topic) form.topic = words.topic;
  if (words.previousText) form.previous_text = words.previousText;
  if (words.speakerNames.length > 0) form.speaker_names = JSON.stringify(words.speakerNames);
  if (words.substitutions.length > 0) {
    form.enable_substitution = "true";
    form.substitution_map = JSON.stringify(words.substitutions);
  }
  if (words.biasWords.length > 0) form.bias_list = JSON.stringify(words.biasWords);
  if (words.biasScore !== undefined) form.bias_score = String(words.biasScore);
  return form;
}

function splitLanguages(languageCode: string): string {
  const codes = languageCode
    .split(",")
    .map((code) => code.trim())
    .filter(Boolean);
  if (codes.length < 2 || new Set(codes).size !== codes.length || !codes.every(isLanguage)) {
    throw new ValidationError(
      `languageCode takes 2 or more distinct supported codes separated by commas ` +
        `(got "${languageCode}"). Choose from: ${languageList()}`,
    );
  }
  return codes.join(",");
}
