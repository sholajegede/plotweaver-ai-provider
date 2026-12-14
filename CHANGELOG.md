# Changelog

## 0.1.0

First release, for AI SDK 7 (provider specification v4).

- `plotweaver.transcription()` with `transcribe`: uploads a recording and returns the text, the main language and every language heard, with optional timed segments, word lists with pronunciation hints, the medical domain and smart or verbatim formatting. Covers the five Nigerian languages and 20 more African languages in beta.
- `plotweaver.transcription()` with `streamTranscription`: live transcription over Plotweaver's WebSocket from 16-bit PCM or mu-law at 8 to 48 kHz, with partial and final transcripts. Reconnects when Plotweaver ends a stream, resends unfinished audio after a dropped connection, waits for `retry_after_s` when Plotweaver is busy, and finishes the sentence in progress when the audio ends.
- `plotweaver.speech()` with `generateSpeech`: WAV in any of Plotweaver's languages, or raw 24 kHz PCM in the Nigerian languages, with voice, engine, mode and number reading options.
- `plotweaver.speech()` with `streamSpeech`: speaks streamed text sentence by sentence as raw PCM at the rate asked for, with a voice per text part.
