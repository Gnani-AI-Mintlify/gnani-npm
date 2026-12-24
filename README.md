# @gnani.ai/models-sdk

Official Node.js SDK for [Gnani.ai](https://gnani.ai)'s speech and language APIs for Indian
languages: Speech-to-Text, Text-to-Speech and LLM chat completions.

- [Installation](#installation) · [Authentication](#authentication)
- [Speech-to-Text](#speech-to-text): [clips](#transcribe-a-clip) · [live audio](#transcribe-live-audio) · [long recordings](#transcribe-long-recordings-batch) · [options](#transcription-options)
- [Text-to-Speech](#text-to-speech): [file](#one-file) · [streaming](#streaming) · [voice agents](#voice-agents-websocket) · [options](#speech-options) · [voice cloning](#voice-cloning)
- [LLM](#llm) · [Errors](#errors) · [Client options](#client-options)

## Installation

```bash
npm install @gnani.ai/models-sdk
npm install openai # only for @gnani.ai/models-sdk/llm
```

Needs Node.js 22 or later. TypeScript types are included, and both `import` and `require` work.

**Use it on a server only.** In a browser, your API key would be visible to everyone.

## Authentication

Create a key in the [Gnani dashboard](https://app.gnani.ai/voice) and set it as an environment
variable:

```bash
export GNANI_API_KEY="your-api-key"
```

Or pass it: `new GnaniSTTClient({ apiKey: "..." })`.

## Speech-to-Text

| Client | Use it for |
| --- | --- |
| `GnaniSTTClient` | One clip of up to 30 seconds |
| `GnaniSTTStreamClient` | Live audio, up to 15 minutes per session |
| `GnaniSTTBatchClient` | Long recordings, or many at once |

Languages: `bn-IN`, `en-IN` (default), `gu-IN`, `hi-IN`, `kn-IN`, `ml-IN`, `mr-IN`, `pa-IN`,
`ta-IN`, `te-IN`.

### Transcribe a clip

```ts
import { GnaniSTTClient } from "@gnani.ai/models-sdk";

const client = new GnaniSTTClient();
const result = await client.transcribe("audio.wav", { languageCode: "hi-IN" });
console.log(result.transcript);
```

The audio can be a file path, a `Buffer`/`Uint8Array`, a `Blob` or a `Readable` stream, as WAV,
MP3, FLAC, OGG, M4A or AAC. For anything but a path, give `filename` if it is not a WAV.

### Transcribe live audio

Send mono, 16-bit little-endian PCM at 8,000, 16,000 (default), 44,100 or 48,000 Hz.

```ts
import { GnaniSTTStreamClient } from "@gnani.ai/models-sdk";

const stream = new GnaniSTTStreamClient({ languageCode: "hi-IN", sampleRate: 16000 });
await stream.connect();

microphone.on("data", (pcm) => stream.sendAudio(pcm).catch(console.error));
microphone.on("end", () => stream.finish().catch(console.error));

for await (const event of stream) {
  if (event.type === "transcript") console.log(event.text);
  if (event.type === "error") console.error(event.message);
}
```

- `finish()` transcribes the speech still in progress, then closes. `close()` drops it.
- `commit()` transcribes what was said so far without waiting for silence.
- `updateSettings({ languageCode, format, ... })` changes settings during the session.

To send a whole PCM source at the speed of speech, use `streamAudio`:

```ts
const transcripts = await stream.streamAudio(fs.createReadStream("audio.pcm"), {
  onTranscript: (event) => console.log(event.text),
});
```

Voice detection can be tuned with `vadThreshold` (0-1), `minSilenceMs` (100-2000),
`minSpeechMs` (50-2000), `minSegmentMs` (100-1000), `maxSpeechS` (5-120) and `idleTimeoutS`
(5-900). The most useful is `minSilenceMs`: lower answers sooner, higher cuts sentences less.

### Transcribe long recordings (batch)

```ts
import { GnaniSTTBatchClient } from "@gnani.ai/models-sdk";

const client = new GnaniSTTBatchClient();
const files = await client.transcribe(["call1.wav", "call2.mp3"], {
  languageCode: "hi-IN,en-IN", // or one code, or "auto"
  speakers: 2,
});

for (const file of files) {
  if (!file.ok) {
    console.error(file.name, file.error);
    continue;
  }
  for (const { start, speaker, text } of await file.segments()) {
    console.log(`[${start}s] speaker ${speaker}: ${text}`);
  }
}
```

Pass paths, directories, bytes (`{ name, data }`) or public `https://` URLs, up to 100 per job.
Local files can be up to 10 MB each (a ZIP 50 MB). **For larger files, pass URLs.** URLs and local
files cannot be mixed in one job.

To not wait in the same process, keep the job's ID:

```ts
const job = await client.createJob("https://example.com/call.mp3", {
  callbackUrl: "https://example.com/webhook", // optional
});
console.log(job.id);

// Later, anywhere:
const same = await client.getJob(jobId);
await same.wait({ onProgress: (job) => console.log(`${job.percent}%`) });
await saveTranscripts(await same.files(), "./transcripts", { textFiles: true });
```

There are also `job.cancel()` and `client.listJobs()`. Other options: `diarization`, `denoise`,
`multiChannel`.

### Transcription options

These work on all three clients unless noted.

| Option | Meaning |
| --- | --- |
| `model` | `prisma-v2.5` (default) or `prisma-v3.0` |
| `format` | `verbatim`: as spoken. `transcribe`: numbers, dates and currency in written form. `codemix`, `transliterate`: `prisma-v3.0` only (`transliterate` not in batch) |
| `substitutions` | Find and replace: `[{ patterns: ["h d f c"], replacement: "HDFC" }]` |
| `biasWords`, `biasScore` | Words to favour, and how much: `0`, `0.5`, `1`, `1.5` or `2` |
| `keyterms`, `topic`, `speakerNames` | `prisma-v3.0`: names and terms, subject, and speakers to expect |
| `previousText` | `prisma-v3.0`, not in batch: the text just before this audio |
| `languageCandidates` | `prisma-v3.0`, not in batch: 2-4 likely languages, with `indic-auto` |

`prisma-v3.0` can identify the language itself:

```ts
const result = await client.transcribe("audio.wav", {
  model: "prisma-v3.0",
  languageCode: "indic-auto",
  languageCandidates: ["hi-IN", "en-IN"], // optional
  keyterms: ["Gnani", "Vachana"],
});
console.log(result.detectedLanguageCode, result.transcript);
```

`GnaniSTTClient` uses `verbatim` when `format` is left out. The other two let the service decide: it
writes numbers in written form for Hindi and English.

## Text-to-Speech

| Client | Use it for |
| --- | --- |
| `GnaniTTSClient` | A whole file at once |
| `GnaniTTSStreamClient` | Playing audio while it is generated |
| `GnaniTTSRealtimeClient` | Many short texts with the lowest delay, e.g. voice agents |

### One file

```ts
import { GnaniTTSClient } from "@gnani.ai/models-sdk";

const client = new GnaniTTSClient();
const audio = await client.synthesize("नमस्ते, आप कैसे हैं?", {
  voice: "Nalini",
  outputFile: "hello.wav", // optional
});
```

### Streaming

```ts
import { GnaniTTSStreamClient } from "@gnani.ai/models-sdk";

const client = new GnaniTTSStreamClient();
for await (const chunk of client.synthesizeStream("Hello from Gnani!")) {
  speaker.write(chunk);
}
```

With the default `wav` format, chunks are bare PCM samples without a WAV header.
`client.synthesize()` returns a complete file instead.

### Voice agents (WebSocket)

```ts
import { GnaniTTSRealtimeClient } from "@gnani.ai/models-sdk";

const client = new GnaniTTSRealtimeClient();
await client.connect(); // optional: saves the set-up time on the first text

for (const sentence of sentences) {
  for await (const chunk of client.synthesize(sentence)) speaker.write(chunk);
}
await client.close();
```

The connection is kept between texts and reopened when needed. Texts on one client are spoken one
after another. To interrupt, leave the loop with `break` or abort the `signal` option. An open
connection keeps the Node process running, so call `close()` at the end.

### Speech options

| Option | Meaning |
| --- | --- |
| `model` | `timbre-v2.5` (default) or `timbre-v3.0` |
| `voice` | Default `Pranav` (v2.5) or `Avinash` (v3.0). Each model has its own voices |
| `language` | One of the ten codes above, or `auto` |
| `speed` | v2.5: 0.85-1.15. v3.0: 0.8-1.2, rounded by the service to 0.8, 1.0 or 1.2 |
| `audioConfig` | Output format, see below |

```ts
GnaniTTSClient.supportedVoices("timbre-v3.0"); // ["Avinash", "Shivani", ...]
```

| `audioConfig` | Values |
| --- | --- |
| `container` | `wav` (default), `mp3`, `ogg`, `raw`, `mulaw`, `alaw` |
| `sampleRate` | 8000, 16000, 22050, 24000, 44100, 48000 (default). `mulaw` and `alaw`: 8000 |
| `bitrate` | `mp3` only: `32k`, `64k`, `96k`, `128k`, `192k` |

For telephony: `audioConfig: { container: "mulaw", sampleRate: 8000 }`.

### Voice cloning

```ts
const speakerEmbedding = await client.createSpeakerEmbedding("reference.wav");
await client.synthesize("Hello!", { speakerEmbedding, outputFile: "cloned.wav" });
```

Only clone the voice of someone who has agreed to it.

## LLM

`GnaniLLMClient` is the official [`openai`](https://www.npmjs.com/package/openai) client set up for
Gnani, so you use it the same way. The model is `evon-v3.5`. Your key needs access to the LLM API;
without it, requests fail with `403 SCOPE_NOT_ALLOWED`.

```ts
import { GnaniLLMClient } from "@gnani.ai/models-sdk/llm";

const client = new GnaniLLMClient();

const reply = await client.chat.completions.create({
  messages: [{ role: "user", content: "Say hello in Hindi." }],
});
console.log(reply.choices[0]?.message.content);

const stream = await client.chat.completions.create({
  messages: [{ role: "user", content: "Count to 3." }],
  stream: true,
});
for await (const chunk of stream) {
  process.stdout.write(chunk.choices[0]?.delta.content ?? "");
}
```

- The API keeps no history: send the whole conversation every time.
- The model thinks before it answers. Its thinking is in `message.reasoning` and counts toward
  `max_tokens`. Turn it off with `enable_thinking: false`.
- `tools: [{ type: "web_search" }]` lets the model search the web; sources are in
  `message.web_search`.
- Also accepted: `reasoning_budget`, `top_k`, `min_p`, `typical_p`, `repetition_penalty` and
  `no_repeat_ngram_size`.

## Errors

```ts
import { APIError, GnaniError } from "@gnani.ai/models-sdk";

try {
  await client.transcribe("audio.wav");
} catch (error) {
  if (error instanceof APIError) {
    console.error(error.statusCode, error.errorCode, error.requestId);
  } else if (error instanceof GnaniError) {
    console.error(error.message);
  } else throw error;
}
```

| Error | When |
| --- | --- |
| `AuthenticationError` | No API key was given |
| `ValidationError`, `InvalidAudioError` | An option or the audio is not valid. Nothing was sent |
| `APIError` | The API refused the request. `errorCode` is e.g. `INVALID_API_KEY` (401) or `RATE_LIMITED` (429) |
| `APIConnectionError`, `APITimeoutError` | The API could not be reached, or took too long |
| `StreamConnectionError` | A WebSocket could not be opened |
| `StreamError`, `StreamClosedError` | A stream failed, or was already closed |
| `BatchJobFailedError`, `BatchTimeoutError` | A batch job failed, or `timeoutMs` passed while waiting |

All extend `GnaniError`. The LLM client throws the `openai` package's errors instead, except for a
missing key.

The batch client retries rate limits (429), and failed reads, by itself. The LLM client retries as
`openai` does. The others do not retry.

## Client options

| Option | Default | |
| --- | --- | --- |
| `apiKey` | `GNANI_API_KEY` | |
| `baseUrl` (LLM: `baseURL`) | `https://api.vachana.ai` | |
| `timeoutMs` (LLM: `timeout`) | 60,000 (LLM: 120,000) | Not on `GnaniSTTStreamClient` |
| `logger` | none | e.g. `console`. Never receives keys, audio or transcripts |
| `fetch` | global `fetch` | HTTP clients only |

Most calls also take a `signal` to cancel them and a `requestId`, which our support can look up.

## Support

[Documentation](https://docs.gnani.ai/) · [support@gnani.ai](mailto:support@gnani.ai) ·
[Issues](https://github.com/Gnani-AI-Mintlify/gnani-npm/issues)

## Development

```bash
npm install
npm test            # runs against local stand-ins; needs no API key
npm run check       # lint and formatting (npm run format fixes them)
npm run typecheck
npm run build
```

To release: update `version` in `package.json` and `CHANGELOG.md`, merge, then push a tag such as
`v0.1.0`. The workflow in `.github/workflows/publish.yml` publishes it.

## License

[MIT](LICENSE)
