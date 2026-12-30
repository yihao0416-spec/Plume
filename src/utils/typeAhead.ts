/**
 * Type-ahead prefix matcher with 800ms reset buffer and single-character cycling.
 * Pure logic class with injectable clock so it is fully unit-testable.
 */
export class TypeAheadMatcher {
  private buffer = "";
  private lastAt = 0;
  private lastKey = "";

  constructor(
    private readonly timeoutMs = 800,
    private readonly now: () => number = () => Date.now()
  ) {}

  reset(): void {
    this.buffer = "";
    this.lastAt = 0;
    this.lastKey = "";
  }

  getBuffer(): string {
    return this.buffer;
  }

  /**
   * Feed one typed character and return the matching index in `names` (or -1).
   */
  feed(key: string, names: string[], currentIndex = -1): number {
    if (!key || key.length !== 1 || key === " ") return -1;
    const ch = key.toLowerCase();
    const t = this.now();
    const expired = t - this.lastAt > this.timeoutMs;

    let cycleSameChar = false;
    if (expired || this.buffer.length === 0) {
      this.buffer = ch;
    } else if (this.lastKey === ch && this.buffer.split("").every((c) => c === ch)) {
      // Repeatedly pressing the same letter quickly cycles through items
      // whose names start with that letter.
      this.buffer = ch;
      cycleSameChar = true;
    } else {
      this.buffer += ch;
    }
    this.lastAt = t;
    this.lastKey = ch;

    const query = this.buffer;
    if (!query) return -1;

    const matches: number[] = [];
    for (let i = 0; i < names.length; i++) {
      if (names[i].toLowerCase().startsWith(query)) {
        matches.push(i);
      }
    }
    if (matches.length === 0) return -1;

    if (cycleSameChar && currentIndex >= 0) {
      const after = matches.find((idx) => idx > currentIndex);
      return after !== undefined ? after : matches[0];
    }
    return matches[0];
  }
}

export const typeAheadMatcher = new TypeAheadMatcher(800);
