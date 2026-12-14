/**
 * Answers a voice note in the language it was spoken in: Plotweaver transcribes it, an LLM
 * writes the reply, and Plotweaver speaks the reply to reply.wav.
 *
 * Needs PLOTWEAVER_API_KEY and OPENAI_API_KEY.
 * Run: npm run voice-note -- path/to/voice-note.wav
 */
import 'dotenv/config';
import { readFile, writeFile } from 'node:fs/promises';
import { openai } from '@ai-sdk/openai';
import { generateSpeech, generateText, transcribe } from 'ai';
import { plotweaver } from '../src/index.js';

const VOICES: Record<string, string> = {
  yo: 'aderonke',
  ha: 'maryam',
  ig: 'chinwe',
  pcm: 'ufuoma',
  en: 'bisola',
};
const NAMES: Record<string, string> = {
  yo: 'Yoruba, with full tone marks and dotted letters',
  ha: 'Hausa, with its hooked letters (ɓ, ɗ, ƙ)',
  ig: 'Igbo, with its dotted letters',
  pcm: 'Nigerian Pidgin',
  en: 'Nigerian English',
};

const file = process.argv[2] ?? 'smoke-test.wav';
const note = await transcribe({
  model: plotweaver.transcription(),
  audio: await readFile(file),
});
const language = note.language && VOICES[note.language] ? note.language : 'en';
console.log(`heard (${language}): ${note.text}`);

const { text: reply } = await generateText({
  model: openai('gpt-4.1-mini'),
  system: `You reply to voice notes for a small shop. Answer in ${NAMES[language]}, in one or two short sentences, because your reply is read aloud.`,
  prompt: note.text,
});
console.log(`reply: ${reply}`);

const speech = await generateSpeech({
  model: plotweaver.speech(),
  text: reply,
  language,
  voice: VOICES[language],
});
await writeFile('reply.wav', speech.audio.uint8Array);
console.log('spoke the reply to reply.wav');
