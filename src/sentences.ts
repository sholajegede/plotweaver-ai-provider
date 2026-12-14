const SENTENCE_END = /[.!?…。]["'”’)\]]*\s+/g;
const MAX_CHARS = 280;

/**
 * Cuts streamed text into sentences, so each can be spoken as soon as it is complete.
 * Plotweaver recommends one sentence per speech request for live audio.
 */
export class SentenceSplitter {
  #buffer = '';

  push(text: string): string[] {
    this.#buffer += text;
    const out: string[] = [];
    let start = 0;
    SENTENCE_END.lastIndex = 0;
    for (let m = SENTENCE_END.exec(this.#buffer); m; m = SENTENCE_END.exec(this.#buffer)) {
      const end = m.index + m[0].length;
      out.push(this.#buffer.slice(start, end));
      start = end;
    }
    this.#buffer = this.#buffer.slice(start);
    const newline = this.#buffer.lastIndexOf('\n');
    if (newline >= 0) {
      out.push(...this.#buffer.slice(0, newline + 1).split('\n'));
      this.#buffer = this.#buffer.slice(newline + 1);
    }
    while (this.#buffer.length > MAX_CHARS) {
      const cut = this.#buffer.lastIndexOf(' ', MAX_CHARS);
      const at = cut > 0 ? cut + 1 : MAX_CHARS;
      out.push(this.#buffer.slice(0, at));
      this.#buffer = this.#buffer.slice(at);
    }
    return out.map((s) => s.trim()).filter(Boolean);
  }

  flush(): string[] {
    const rest = this.#buffer.trim();
    this.#buffer = '';
    return rest ? [rest] : [];
  }
}
