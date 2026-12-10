type BackgroundWrite = (parsed: () => void) => void;

// xterm parses on the UI thread. Admit one background write per pane and
// at most two overall, yielding to input between admissions. Return credit
// from the parser callback, not when terminal.write merely enqueues data.
export class BackgroundOutputScheduler {
  private readonly waiting = new Set<BackgroundWrite>();
  private readonly active = new Map<BackgroundWrite, symbol>();
  private inputPriorityUntil = -Infinity;
  private posted = false;
  private readonly postTurn: (run: () => void) => void;

  constructor(postTurn: (run: () => void) => void) {
    this.postTurn = postTurn;
  }

  noteForegroundInput() {
    // Leave the next frame or two available for remote echo. A continuously
    // typing user still leaves one parser slot for background output.
    this.inputPriorityUntil = performance.now() + 24;
  }

  get foregroundInputPending() {
    return performance.now() < this.inputPriorityUntil;
  }

  schedule(write: BackgroundWrite) {
    this.waiting.add(write);
    this.wake();
  }

  cancel(write: BackgroundWrite) {
    this.waiting.delete(write);
  }

  disposePane(write: BackgroundWrite) {
    this.cancel(write);
    // A disposed xterm can discard its parser callback.
    this.active.delete(write);
    this.wake();
  }

  private next() {
    if (this.active.size >= (this.foregroundInputPending ? 1 : 2)) return;
    for (const write of this.waiting) if (!this.active.has(write)) return write;
  }

  private wake() {
    if (this.posted || !this.next()) return;
    this.posted = true;
    this.postTurn(this.admit);
  }

  private readonly admit = () => {
    this.posted = false;
    const write = this.next();
    if (!write) return;
    this.waiting.delete(write);
    const ticket = Symbol();
    this.active.set(write, ticket);
    const parsed = () => {
      if (this.active.get(write) !== ticket) return;
      this.active.delete(write);
      this.wake();
    };
    try {
      write(parsed);
    } catch (error) {
      parsed();
      throw error;
    }
    this.wake();
  };
}

// A message gives the browser a task boundary without chaining nested timers.
let channel: MessageChannel | undefined;
export const backgroundTerminalOutput = new BackgroundOutputScheduler(run => {
  if (!channel) {
    channel = new MessageChannel();
    channel.port1.onmessage = run;
  }
  channel.port2.postMessage(null);
});
