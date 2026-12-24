# Changelog

All notable changes to this package are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-12-24

First release.

### Added

- Speech-to-Text: `GnaniSTTClient` (REST), `GnaniSTTStreamClient` (WebSocket) and
  `GnaniSTTBatchClient` (long recordings), with `prisma-v2.5` and `prisma-v3.0`.
- Text-to-Speech: `GnaniTTSClient` (REST), `GnaniTTSStreamClient` (server-sent events) and
  `GnaniTTSRealtimeClient` (WebSocket, one connection reused between requests), with
  `timbre-v2.5` and `timbre-v3.0`, and voice cloning.
- LLM: `GnaniLLMClient` in `@gnani.ai/models-sdk/llm`, built on the `openai` package.
- ES module and CommonJS builds, with TypeScript types.
