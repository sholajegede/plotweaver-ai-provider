/**
 * Checks your key against the real API, through the AI SDK: speaks a Yoruba sentence to a WAV
 * file and transcribes it back, then streams two sentences of speech and transcribes them live.
 *
 * Needs PLOTWEAVER_API_KEY. Run: npm run smoke
 */
import 'dotenv/config';
import { writeFile } from 'node:fs/promises';
import {
  experimental_streamSpeech as streamSpeech,
  generateSpeech,
  streamTranscription,
  transcribe,
} from 'ai';
import { plotweaver } from '../src/index.js';

const TEXT = 'Ẹ kú àárọ̀. Owó tí ẹ san jẹ́ ẹgbẹ̀rún méjì náírà.';
const RATE = 16_000;

const speech = await generateSpeech({
  model: plotweaver.speech(),
  text: TEXT,
  language: 'yo',
  voice: 'aderonke',
});
await writeFile('smoke-test.wav', speech.audio.uint8Array);
console.log(`spoke ${speech.audio.uint8Array.length} bytes of Yoruba to smoke-test.wav`);

const batch = await transcribe({
  model: plotweaver.transcription(),
  audio: speech.audio.uint8Array,
});
console.log(`heard (${batch.language}): ${batch.text}`);

const live = streamSpeech({
  model: plotweaver.speech(),
  text: TEXT,
  language: 'yo',
  voice: 'aderonke',
  outputFormat: { type: 'audio/pcm', rate: RATE },
});
const chunks: Uint8Array[] = [];
for await (const chunk of live.audioStream) chunks.push(chunk);
chunks.push(new Uint8Array(RATE * 2 * 1.5));

let at = 0;
const microphone = new ReadableStream<Uint8Array>({
  async pull(controller) {
    const chunk = chunks[at++];
    if (!chunk) return controller.close();
    for (let i = 0; i < chunk.length; i += RATE * 0.02 * 2) {
      controller.enqueue(chunk.subarray(i, i + RATE * 0.02 * 2));
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  },
});
const result = streamTranscription({
  model: plotweaver.transcription(),
  audio: microphone,
  inputAudioFormat: { type: 'audio/pcm', rate: RATE },
});
for await (const part of result.fullStream) {
  if (part.type === 'transcript-final') console.log(`live (${part.startSecond}s): ${part.text}`);
}
