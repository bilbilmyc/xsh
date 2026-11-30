type Input = string | number[];
interface PendingWrite {
  data: Input;
  resolve: () => void;
  reject: (error: unknown) => void;
}

// Tauri schedules asynchronous invokes independently. Give each connection its
// own FIFO; the first invoke starts synchronously, and later ones wait only for
// local transport acceptance (not for a remote echo).
export class TerminalInputWriter {
  private closed = false;
  private active = false;
  private readonly pending: PendingWrite[] = [];

  constructor(readonly connectionId: string, private readonly deliver: (data: Input) => Promise<void>) {}

  get busy() { return this.active; }

  write(data: Input): Promise<void> {
    if (this.closed) return Promise.reject(new Error("原终端连接已结束。"));
    return new Promise((resolve, reject) => {
      const job = { data, resolve, reject };
      if (this.active) this.pending.push(job);
      else void this.drain(job);
    });
  }

  close() {
    this.closed = true;
    this.discardPending(new Error("原终端连接已结束。"));
  }

  private discardPending(error: unknown) {
    for (const job of this.pending) job.reject(error);
    this.pending.length = 0;
  }

  private async drain(first: PendingWrite) {
    this.active = true;
    let job: PendingWrite | undefined = first;
    while (job) {
      try {
        await this.deliver(job.data);
        job.resolve();
      } catch (error) {
        job.reject(error);
        // A queued suffix or Enter must not execute after a rejected prefix.
        this.discardPending(error);
      }
      job = this.pending.shift();
    }
    this.active = false;
  }
}
