import { redact, stripZeroWidth } from "./relay-redaction";

// The widest alphabet in SECRET_PATTERNS includes the two narrower token
// alphabets. Hold just the unfinished run, never a whole line or transcript.
// Once it reaches 32 ASCII characters, mask it through the next delimiter.
// Keep the last six characters even for suppressed runs: a trailing "Bearer"
// can introduce a short credential after arbitrarily many whitespace reads.
export class SpawnOutput {
  private pending = "";
  private owner: string | null = null;
  private suppressed = false;
  private afterBearer = false;

  private finish(session: string | null): string {
    const word = this.pending;
    if (!word) return "";
    const visible = session && this.owner === session && !this.suppressed;
    this.pending = "";
    this.suppressed = false;
    this.owner = null;
    const candidate = this.afterBearer ? `Bearer ${word}` : word;
    this.afterBearer = /bearer$/i.test(word);
    if (!visible) return "";
    return redact(candidate) === candidate ? word : "«redacted»";
  }

  read(text: string, session: string | null, eof = false): string {
    let output = "";
    for (const [part] of stripZeroWidth(text).matchAll(/[A-Za-z0-9+/=._-]+|[^A-Za-z0-9+/=._-]+/g)) {
      if (!/[A-Za-z0-9+/=._-]/.test(part[0])) {
        output += this.finish(session);
        if (/\S/.test(part)) this.afterBearer = false;
        if (session) output += part;
        continue;
      }
      if (!this.pending) this.owner = session;
      const word = this.pending + part;
      if (!session || this.owner !== session) this.suppressed = true;
      if (!this.suppressed && word.length >= 32) {
        output += "«redacted»";
        this.suppressed = true;
      }
      this.pending = this.suppressed ? word.slice(-6) : word;
    }
    if (eof) output += this.finish(session);
    return output;
  }
}
