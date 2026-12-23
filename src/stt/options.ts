import { ValidationError } from "../core/errors.js";

/** The multilingual model. */
export const PRISMA_V3_MODEL = "prisma-v3.0";
export const PRISMA_V25_MODEL = "prisma-v2.5";
/** `languageCode` that lets `prisma-v3.0` identify the language. */
export const INDIC_AUTO_LANGUAGE_CODE = "indic-auto";

/** STT language codes and their names. */
export const SUPPORTED_LANGUAGES = {
  "bn-IN": "Bengali",
  "en-IN": "English (India)",
  "gu-IN": "Gujarati",
  "hi-IN": "Hindi",
  "kn-IN": "Kannada",
  "ml-IN": "Malayalam",
  "mr-IN": "Marathi",
  "pa-IN": "Punjabi",
  "ta-IN": "Tamil",
  "te-IN": "Telugu",
} as const;

export type LanguageCode = keyof typeof SUPPORTED_LANGUAGES;
/** A known name (completed by editors) or any other string. */
export type Suggest<T extends string> = T | (string & {});
export type STTModel = Suggest<"prisma-v2.5" | "prisma-v3.0">;
export type TranscriptFormat = "verbatim" | "transcribe" | "codemix" | "transliterate";
export type BiasScore = 0 | 0.5 | 1 | 1.5 | 2;

/** One find-and-replace rule: whole words, case-insensitive. */
export interface Substitution {
  /** What to look for, e.g. `["h d f c", "hdfc"]`. */
  patterns: string | string[];
  /** What to write instead, e.g. `"HDFC"`. */
  replacement: string;
}

/** Options about what is being said, shared by REST, streaming and batch. */
export interface VocabularyOptions {
  /** `prisma-v3.0` only. Up to 200 words or short phrases to favour (names, brands). */
  keyterms?: string[] | undefined;
  /** `prisma-v3.0` only. What the audio is about, up to 1,600 characters. */
  topic?: string | undefined;
  /** `prisma-v3.0` only. 1-4 names that may be spoken. */
  speakerNames?: string[] | undefined;
  /** Find-and-replace applied to the transcript: up to 10 rules. */
  substitutions?: Substitution[] | undefined;
  /** Up to 100 words to boost. `prisma-v3.0` treats them as `keyterms`. */
  biasWords?: string[] | undefined;
  /** Boost strength for `biasWords`. */
  biasScore?: BiasScore | undefined;
}

const MAX_KEYTERMS = 200;
const MAX_TOPIC_CHARS = 1600;
const MAX_SPEAKER_NAMES = 4;
/** The service uses only the last 600 characters of `previous_text`. */
const PREVIOUS_TEXT_CHARS = 600;
const MAX_BIAS_WORDS = 100;
const BIAS_SCORES: readonly number[] = [0, 0.5, 1, 1.5, 2];
const MAX_RULES = 10;
const MAX_PATTERN_CHARS = 200;

export function isPrismaV3(model: string | undefined): boolean {
  return model === PRISMA_V3_MODEL;
}

/** Trim the name and use the canonical spelling of `prisma-v3.0`. */
export function normalizeModel(model: string | undefined): string | undefined {
  const name = model?.trim();
  if (!name) return undefined;
  return name.toLowerCase() === PRISMA_V3_MODEL ? PRISMA_V3_MODEL : name;
}

export function isLanguage(code: string): code is LanguageCode {
  return Object.hasOwn(SUPPORTED_LANGUAGES, code);
}

export function languageList(): string {
  return Object.keys(SUPPORTED_LANGUAGES).join(", ");
}

/** Refuse options that only `prisma-v3.0` reads: other models would silently ignore them. */
export function requirePrismaV3(
  model: string | undefined,
  options: Record<string, string | string[] | undefined>,
): void {
  if (isPrismaV3(model)) return;
  const sent = Object.keys(options).filter((name) => options[name]?.length);
  if (sent.length > 0) {
    throw new ValidationError(
      `${sent.join(", ")} ${sent.length === 1 ? "is" : "are"} only supported with ` +
        `model "${PRISMA_V3_MODEL}" (got ${model ? `"${model}"` : "no model"})`,
    );
  }
}

export function checkFormat(
  format: string,
  model: string | undefined,
  v3Only: readonly string[] = ["codemix", "transliterate"],
): void {
  const allowed = ["verbatim", "transcribe", ...(isPrismaV3(model) ? v3Only : [])];
  if (allowed.includes(format)) return;
  const hint = v3Only.includes(format) ? ` ("${format}" needs model "${PRISMA_V3_MODEL}")` : "";
  throw new ValidationError(`format must be one of ${allowed.join(", ")}, got "${format}"${hint}`);
}

/** Check one language code (or `indic-auto`, with `prisma-v3.0`). */
export function checkLanguage(code: string, model: string | undefined): void {
  if (isLanguage(code)) return;
  if (code === INDIC_AUTO_LANGUAGE_CODE) {
    if (isPrismaV3(model)) return;
    throw new ValidationError(
      `languageCode "${INDIC_AUTO_LANGUAGE_CODE}" needs model "${PRISMA_V3_MODEL}"`,
    );
  }
  const auto = isPrismaV3(model) ? `, ${INDIC_AUTO_LANGUAGE_CODE}` : "";
  throw new ValidationError(
    `Unsupported languageCode "${code}". Choose from: ${languageList()}${auto}`,
  );
}

/** 2-4 likely languages: `prisma-v3.0` with `indic-auto` only. */
export function checkCandidates(
  candidates: string[] | undefined,
  languageCode: string,
  model: string | undefined,
): string[] {
  const codes = cleanList("languageCandidates", candidates);
  if (codes.length === 0) return [];
  requirePrismaV3(model, { languageCandidates: codes });
  if (languageCode !== INDIC_AUTO_LANGUAGE_CODE) {
    throw new ValidationError(
      `languageCandidates only apply with languageCode "${INDIC_AUTO_LANGUAGE_CODE}" (got "${languageCode}")`,
    );
  }
  const bad = codes.filter((code) => !isLanguage(code));
  if (bad.length > 0) {
    throw new ValidationError(
      `Unsupported languageCandidates ${bad.join(", ")}. Choose from: ${languageList()}`,
    );
  }
  if (codes.length < 2 || codes.length > 4) {
    throw new ValidationError(
      `languageCandidates takes 2-4 distinct languages, got ${codes.length}. ` +
        "For one language, pass it as languageCode instead.",
    );
  }
  return codes;
}

export interface Vocabulary {
  keyterms: string[];
  topic: string | undefined;
  previousText: string | undefined;
  speakerNames: string[];
  substitutions: { patterns: string[]; replacement: string }[];
  biasWords: string[];
  biasScore: number | undefined;
}

/** Validate the vocabulary options, whichever API they are for. */
export function checkVocabulary(
  options: VocabularyOptions & { previousText?: string | undefined },
  model: string | undefined,
): Vocabulary {
  const keyterms = cleanList("keyterms", options.keyterms);
  const speakerNames = cleanList("speakerNames", options.speakerNames);
  const topic = options.topic?.trim() || undefined;
  const previousText = options.previousText?.trim() || undefined;
  requirePrismaV3(model, { keyterms, topic, previousText, speakerNames });

  const tagged = { keyterms, topic: [topic], previousText: [previousText], speakerNames };
  for (const [name, values] of Object.entries(tagged)) {
    if (values.some((value) => value?.includes("<|") || value?.includes("|>"))) {
      throw new ValidationError(`${name} must not contain "<|" or "|>"`);
    }
  }
  atMost("keyterms", keyterms, MAX_KEYTERMS);
  atMost("speakerNames", speakerNames, MAX_SPEAKER_NAMES);
  if (speakerNames.some((name) => /[\r\n]/.test(name))) {
    throw new ValidationError("speakerNames must each be a single line");
  }
  // Counted in characters, as the service does, not in UTF-16 units.
  if (topic && [...topic].length > MAX_TOPIC_CHARS) {
    throw new ValidationError(`topic must be at most ${MAX_TOPIC_CHARS} characters`);
  }

  const biasWords = cleanList("biasWords", options.biasWords);
  const { biasScore } = options;
  atMost("biasWords", biasWords, MAX_BIAS_WORDS);
  if (biasScore !== undefined) {
    if (!BIAS_SCORES.includes(biasScore)) {
      throw new ValidationError(
        `biasScore must be one of ${BIAS_SCORES.join(", ")}, got ${biasScore}`,
      );
    }
    if (biasWords.length === 0) throw new ValidationError("biasScore needs biasWords");
  }

  return {
    keyterms,
    topic,
    previousText: previousText && [...previousText].slice(-PREVIOUS_TEXT_CHARS).join(""),
    speakerNames,
    substitutions: checkSubstitutions(options.substitutions),
    biasWords,
    biasScore,
  };
}

export function checkSubstitutions(
  rules: Substitution[] = [],
): { patterns: string[]; replacement: string }[] {
  if (!Array.isArray(rules)) throw new ValidationError("substitutions must be an array of rules");
  atMost("substitutions", rules, MAX_RULES);
  const seen = new Map<string, string>();
  return rules.map((rule) => {
    if (typeof rule?.replacement !== "string") {
      throw new ValidationError("each substitution needs patterns and a replacement string");
    }
    const { replacement } = rule;
    const patterns = cleanList("substitution patterns", [rule.patterns].flat());
    if (patterns.length === 0) {
      throw new ValidationError("each substitution needs at least one non-empty pattern");
    }
    for (const pattern of patterns) {
      if ([...pattern].length > MAX_PATTERN_CHARS) {
        throw new ValidationError(
          `a substitution pattern is at most ${MAX_PATTERN_CHARS} characters`,
        );
      }
      const key = pattern.toLowerCase();
      if ((seen.get(key) ?? replacement) !== replacement) {
        throw new ValidationError(
          `pattern "${pattern}" appears in two rules with different replacements`,
        );
      }
      seen.set(key, replacement);
    }
    return { patterns, replacement };
  });
}

/** Trimmed, without empty items or duplicates. */
export function cleanList(name: string, values: readonly string[] | undefined): string[] {
  if (values === undefined) return [];
  if (!Array.isArray(values) || values.some((value) => typeof value !== "string")) {
    throw new ValidationError(`${name} must be an array of strings`);
  }
  return [...new Set(values.map((value: string) => value.trim()).filter(Boolean))];
}

function atMost(name: string, values: readonly unknown[], max: number): void {
  if (values.length > max) {
    throw new ValidationError(`${name} takes at most ${max} items, got ${values.length}`);
  }
}
