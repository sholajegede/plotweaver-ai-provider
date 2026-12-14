# plotweaver-ai-provider

[![npm](https://img.shields.io/npm/v/plotweaver-ai-provider)](https://www.npmjs.com/package/plotweaver-ai-provider)
[![Node](https://img.shields.io/node/v/plotweaver-ai-provider)](https://www.npmjs.com/package/plotweaver-ai-provider)
[![CI](https://github.com/sholajegede/plotweaver-ai-provider/actions/workflows/ci.yml/badge.svg)](https://github.com/sholajegede/plotweaver-ai-provider/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](https://github.com/sholajegede/plotweaver-ai-provider/blob/main/LICENSE)

[Plotweaver](https://www.plotweaver.app) speech and transcription for the [Vercel AI SDK](https://ai-sdk.dev).

With it, the AI SDK's `transcribe`, `streamTranscription`, `generateSpeech` and `streamSpeech` work in Yoruba, Hausa, Igbo, Nigerian Pidgin and Nigerian English, including speech that switches between them mid-sentence. Recordings can also be transcribed in 20 more African languages, among them Swahili, Zulu, Amharic and Wolof, and speech covers 86 languages. It runs on Plotweaver's STORM models: STORM ASR for listening and STORM v1.5 / Gust for speaking.

An app built on the AI SDK can swap one language model for another by changing a line, and the same goes for speech. But most speech models treat African languages and code-switching as edge cases, so a voice note that mixes Yoruba and English comes back as a broken transcript, and the reply is read by a voice that can't pronounce it. This provider puts Plotweaver behind the AI SDK's own speech and transcription interfaces, live as well as batch, so that one-line change gives an app a voice its Nigerian users recognise.

> Community provider. Not maintained by Vercel or Plotweaver.

## How it fits

![How the provider fits into AI SDK code: audio from your app goes to plotweaver.transcription(), through transcribe or streamTranscription, which calls Plotweaver's transcription endpoints; the transcript goes to any AI SDK language model; the reply goes to plotweaver.speech(), through generateSpeech or streamSpeech, which calls Plotweaver's speech endpoints and returns the audio to your app.](https://raw.githubusercontent.com/sholajegede/plotweaver-ai-provider/main/docs/architecture.png)

- **`plotweaver.transcription()`** works with `transcribe` for recordings and `streamTranscription` for live audio. Live audio goes to Plotweaver's real-time endpoint in 40 ms frames, and each finished sentence comes back with the language it was in. If the stream drops, the provider reconnects and resends the audio after the last finished sentence.
- **`plotweaver.speech()`** works with `generateSpeech` for a whole file and `streamSpeech` for text that is still being written, such as a language model's reply. `streamSpeech` sends each sentence to Plotweaver as soon as it is complete, so the first sentence is playing while the model writes the next. In the five Nigerian languages the audio streams as it is generated, with the first audio in about a tenth of a second on STORM Gust.

## Install

```bash
npm install ai plotweaver-ai-provider
```

Needs Node.js 22 or later and AI SDK 7. Create an API key in the [Plotweaver app](https://app.plotweaver.app) under API keys and set it:

```bash
export PLOTWEAVER_API_KEY=pw_live_...
```

Call Plotweaver from your server: a route handler, a server action, a worker or a job. Plotweaver's docs ask that keys are never shipped in a browser or mobile bundle.

## Transcribe

```ts
import { readFile } from 'node:fs/promises';
import { transcribe } from 'ai';
import { plotweaver } from 'plotweaver-ai-provider';

const result = await transcribe({
  model: plotweaver.transcription(),
  audio: await readFile('voice-note.wav'),
});

result.text; // "Ẹ kú àárọ̀, I want to check my balance."
result.language; // "yo"
result.providerMetadata.plotweaver.languagesDetected; // ["yo", "en"]
```

Plotweaver detects Yoruba, Hausa, Igbo, Pidgin and Nigerian English itself. For the beta languages, set the language: `providerOptions: { plotweaver: { language: 'sw' } }`. Pass `timestampGranularities: ['segment']` for timed segments, each with its own language.

Live audio, such as a phone call or a microphone, goes through `streamTranscription`:

```ts
import { streamTranscription } from 'ai';

const result = streamTranscription({
  model: plotweaver.transcription(),
  audio: microphone, // ReadableStream of raw PCM chunks
  inputAudioFormat: { type: 'audio/pcm', rate: 16000 },
});

for await (const part of result.fullStream) {
  if (part.type === 'transcript-partial') showLive(part.text);
  if (part.type === 'transcript-final') answer(part.text);
}
```

It takes 16-bit PCM (`audio/pcm`) or phone-line mu-law (`audio/pcmu`) at 8000 to 48000 Hz. When the audio stream ends, Plotweaver finishes the sentence in progress before the stream closes.

## Speak

```ts
import { generateSpeech } from 'ai';

const { audio } = await generateSpeech({
  model: plotweaver.speech(),
  text: 'Sannu, barka da zuwa.',
  language: 'ha',
  voice: 'maryam',
});
```

`audio` is a WAV file. Pass `outputFormat: 'pcm'` for raw 24 kHz PCM in the Nigerian languages.

To speak a reply while the model is still writing it, pass its text stream to `streamSpeech`:

```ts
import { experimental_streamSpeech as streamSpeech, streamText } from 'ai';

const { textStream } = streamText({ model, prompt });

const speech = streamSpeech({
  model: plotweaver.speech(),
  text: textStream,
  language: 'yo',
  voice: 'aderonke',
  outputFormat: { type: 'audio/pcm', rate: 8000 },
});

for await (const chunk of speech.audioStream) phoneLine.write(chunk);
```

The audio comes back as raw PCM, at 24 kHz unless you ask for another rate, as above for an 8 kHz phone line. A text part can name its own `voice`, so two speakers can share one stream.

Tell the model to write Yoruba with full tone marks and dotted letters, Igbo with its dotted letters and Hausa with its hooked letters (ɓ, ɗ, ƙ). The voice reads exactly what it is given.

[`examples/voice-note-reply.ts`](https://github.com/sholajegede/plotweaver-ai-provider/blob/main/examples/voice-note-reply.ts) answers a voice note in the language it was spoken in. [`examples/smoke-test.ts`](https://github.com/sholajegede/plotweaver-ai-provider/blob/main/examples/smoke-test.ts) checks your key: it speaks Yoruba, transcribes it from the file, then streams the same speech and transcribes it live.

## Options

Speech, as `providerOptions.plotweaver`:

| Option      | Default              | What it does                                                                                                       |
| ----------- | -------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `mode`      | Plotweaver's default | `'speed'` for the lowest latency, `'quality'` for the most natural voice. Nigerian languages only.                 |
| `normalize` | `true`               | Reads currency, numbers, units and dates as words (`₦5.75 million` becomes "five point seven five million naira"). |
| `fast`      | `false`              | Skip quality retries on whole-file languages for lower latency.                                                    |

Pin an engine with `plotweaver.speech('storm-gust')`, or `'storm-v1'`, `'storm-v3'` or `'storm-ensemble'`; see Plotweaver's [model list](https://app.plotweaver.app/docs#services-at-a-glance). Default voices: `aderonke` (Yoruba), `maryam` (Hausa), `chinwe` (Igbo), `ufuoma` (Pidgin), `bisola` (Nigerian English). The full list is at `GET https://api.plotweaver.app/v1/voices`.

Transcription, as `providerOptions.plotweaver`:

| Option       | Default   | What it does                                                                                                                  |
| ------------ | --------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `language`   | detected  | Needed only for the beta languages, such as `'sw'`.                                                                           |
| `domain`     | none      | `'medical'` adds drug names, Nigerian brands, lab tests and prescription short forms.                                         |
| `format`     | `'smart'` | `'smart'` writes numbers, money, dates and phone numbers as digits (`₦20,000`, `250 mg`). `'verbatim'` writes them as said.   |
| `keyterms`   | none      | Words the audio may contain. Add how a term is said with `'Lonart\|lo nat'` or `{ term: 'Lonart', sounds_like: ['lo nat'] }`. |
| `endpointMs` | `700`     | Streaming only. The pause that ends a sentence, 200 to 5000 ms. Lower answers faster; higher lets slow speakers pause.        |

With `keyterms` or smart formatting, `providerMetadata.plotweaver` also carries `rawText` (the words as said), `keytermsFound` and `changes`, so a person can check each correction.

## Provider settings

```ts
import { createPlotweaver } from 'plotweaver-ai-provider';

const plotweaver = createPlotweaver({
  apiKey: process.env.PLOTWEAVER_API_KEY,
});
```

| Setting     | What it does                                                                                                                                                                          |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apiKey`    | Defaults to `PLOTWEAVER_API_KEY`. Can be a function, to read it per request.                                                                                                          |
| `baseURL`   | Defaults to `https://api.plotweaver.app/v1`.                                                                                                                                          |
| `headers`   | Extra headers on every request.                                                                                                                                                       |
| `fetch`     | A custom `fetch`, for example for testing.                                                                                                                                            |
| `webSocket` | The WebSocket for streaming transcription. Defaults to the `ws` package, because Plotweaver authenticates the stream with a header and a runtime's built-in WebSocket can't send one. |

## What to know before production

- **Limits.** One account holds up to 8 real-time transcription streams and 12 speech streams at once. Requests per minute depend on your plan. Over a limit, Plotweaver answers 429 with `Retry-After`; the AI SDK retries `transcribe` and `generateSpeech` for you, and a live transcription stream waits for `retry_after_s` and reconnects.
- **Billing.** Transcription is billed per second of audio. Streaming speech bills each sentence once its audio has started, even if the listener interrupts.
- **Long streams.** A live transcription stream carries up to 30 minutes of audio and closes after 30 seconds with no audio. The provider reconnects in both cases, and after a dropped connection, resending the audio since the last finished sentence.
- **Real-time languages.** Live transcription covers the five Nigerian languages. Speech in other languages arrives as one file per sentence, so the first audio takes longer.

## Development

```bash
npm install
npm test
npm run lint
npm run typecheck
npm run build
```

The tests drive the AI SDK's own functions against a local fake of the Plotweaver API, so they need no key. CI runs the same checks on Node.js 22 and 24. Changes are listed in [CHANGELOG.md](https://github.com/sholajegede/plotweaver-ai-provider/blob/main/CHANGELOG.md).

## License

Apache-2.0
