// Keep terminal logging useful without allowing every open tab to retain an
// unbounded transcript in addition to xterm's independently bounded scrollback.
export const DEFAULT_SESSION_LOG_MAX_BYTES = 4 * 1024 * 1024;
const LOG_BLOCK_BYTES = 4 * 1024;

export const SESSION_LOG_TRUNCATION_MARKER =
  "\n[XSH] Earlier terminal output was truncated to limit in-memory log usage.\n";

interface LogChunk {
  text: string;
  bytes: number;
}

export class BoundedSessionLogBuffer {
  private readonly maxBytes: number;
  private readonly markerBytes = utf8ByteLength(SESSION_LOG_TRUNCATION_MARKER);
  private header = "";
  private headerBytes = 0;
  private chunks: Array<LogChunk | undefined> = [];
  private fragments: string[] = [];
  private fragmentBytes = 0;
  private chunkHead = 0;
  private outputBytes = 0;
  private trimmed = false;

  constructor(maxBytes = DEFAULT_SESSION_LOG_MAX_BYTES) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= this.markerBytes) {
      throw new RangeError("session log byte limit is too small");
    }
    this.maxBytes = maxBytes;
  }

  reset(header: string): void {
    const headerBytes = utf8ByteLength(header);
    if (headerBytes + this.markerBytes > this.maxBytes) {
      throw new RangeError("session log header exceeds the byte limit");
    }
    this.header = header;
    this.headerBytes = headerBytes;
    this.chunks = [];
    this.fragments = [];
    this.fragmentBytes = 0;
    this.chunkHead = 0;
    this.outputBytes = 0;
    this.trimmed = false;
  }

  append(output: string): void {
    if (!output) return;
    // TextDecoder normally emits complete code points. Other string callers
    // may split a pair across writes. Rejoin that boundary before accounting
    // and trimming so the pair costs four bytes and can only be evicted whole.
    const first = output.charCodeAt(0);
    if (first >= 0xdc00 && first <= 0xdfff) {
      const fragment = this.fragments[this.fragments.length - 1];
      const previous = fragment ?? this.chunks[this.chunks.length - 1]?.text;
      if (previous && /[\ud800-\udbff]$/.test(previous)) {
        const previousBytes = utf8ByteLength(previous);
        if (fragment !== undefined) {
          this.fragments.pop();
          this.fragmentBytes -= previousBytes;
        } else {
          this.chunks.pop();
        }
        this.outputBytes -= previousBytes;
        output = previous + output;
      }
    }
    const bytes = utf8ByteLength(output);
    // A busy PTY can deliver individual characters. Seal small writes into
    // blocks so a 4 MiB log cannot retain millions of chunk objects.
    if (this.fragmentBytes + bytes > LOG_BLOCK_BYTES) this.sealFragments();
    if (bytes >= LOG_BLOCK_BYTES) {
      this.chunks.push({ text: output, bytes });
    } else {
      this.fragments.push(output);
      this.fragmentBytes += bytes;
    }
    this.outputBytes += bytes;

    const untrimmedCapacity = this.maxBytes - this.headerBytes;
    if (!this.trimmed && this.outputBytes <= untrimmedCapacity) return;

    this.trimmed = true;
    const capacity = this.maxBytes - this.headerBytes - this.markerBytes;
    if (this.fragmentBytes > capacity) this.sealFragments();
    this.trimOutputTo(capacity);
  }

  toString(): string {
    const output = this.chunks
      .slice(this.chunkHead)
      .filter((chunk): chunk is LogChunk => chunk !== undefined)
      .map((chunk) => chunk.text)
      .join("");
    return `${this.header}${this.trimmed ? SESSION_LOG_TRUNCATION_MARKER : ""}${output}${this.fragments.join("")}`;
  }

  get byteLength(): number {
    return this.headerBytes + (this.trimmed ? this.markerBytes : 0) + this.outputBytes;
  }

  get wasTrimmed(): boolean {
    return this.trimmed;
  }

  private sealFragments(): void {
    if (this.fragmentBytes === 0) return;
    this.chunks.push({ text: this.fragments.join(""), bytes: this.fragmentBytes });
    this.fragments = [];
    this.fragmentBytes = 0;
  }

  private trimOutputTo(capacity: number): void {
    while (this.outputBytes > capacity && this.chunkHead < this.chunks.length) {
      const first = this.chunks[this.chunkHead];
      if (!first) {
        this.chunkHead += 1;
        continue;
      }

      const excess = this.outputBytes - capacity;
      if (first.bytes <= excess) {
        this.outputBytes -= first.bytes;
        this.chunks[this.chunkHead] = undefined;
        this.chunkHead += 1;
        continue;
      }

      const retained = trimUtf8Prefix(first.text, first.bytes, excess);
      this.outputBytes += retained.bytes - first.bytes;
      if (retained.text) {
        this.chunks[this.chunkHead] = retained;
      } else {
        this.chunks[this.chunkHead] = undefined;
        this.chunkHead += 1;
      }
    }

    if (this.chunkHead >= 64 && this.chunkHead * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.chunkHead);
      this.chunkHead = 0;
    }
  }
}

function utf8ByteLength(value: string): number {
  if (!/[^\x00-\x7f]/.test(value)) return value.length;
  let bytes = 0;
  for (let index = 0; index < value.length;) {
    const codeUnit = value.charCodeAt(index);
    const width = utf16CodePointWidth(value, index);
    bytes += utf8SequenceByteLength(codeUnit, width);
    index += width;
  }
  return bytes;
}

function trimUtf8Prefix(value: string, totalBytes: number, minimumBytes: number): LogChunk {
  let end = 0;
  let removedBytes = 0;

  while (end < value.length && removedBytes < minimumBytes) {
    const codeUnit = value.charCodeAt(end);
    const width = utf16CodePointWidth(value, end);
    removedBytes += utf8SequenceByteLength(codeUnit, width);
    end += width;
  }

  return { text: value.slice(end), bytes: totalBytes - removedBytes };
}

function utf8SequenceByteLength(codeUnit: number, width: 1 | 2): number {
  if (width === 2) return 4;
  if (codeUnit <= 0x7f) return 1;
  if (codeUnit <= 0x7ff) return 2;
  // TextEncoder replaces unpaired surrogates with U+FFFD, which is 3 bytes.
  return 3;
}

function utf16CodePointWidth(value: string, index: number): 1 | 2 {
  const codeUnit = value.charCodeAt(index);
  const nextCodeUnit = index + 1 < value.length ? value.charCodeAt(index + 1) : 0;
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff
    && nextCodeUnit >= 0xdc00 && nextCodeUnit <= 0xdfff
    ? 2
    : 1;
}
