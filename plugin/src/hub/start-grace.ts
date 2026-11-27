import type { Timers } from "../shared/timers.ts";

// One reconnect deadline shared by all results recovered at hub startup.
export class StartGrace {
  private until = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private callbacks: (() => void)[] = [];

  constructor(private timers: Timers) {}

  start(ms: number, callback: () => void): void {
    this.callbacks.push(callback);
    if (this.timer !== undefined) return;
    this.until = this.timers.now() + ms;
    this.timer = this.timers.setTimer(() => {
      this.timer = undefined;
      for (const fn of this.callbacks.splice(0)) fn();
    }, ms);
  }

  active(): boolean {
    return this.timers.now() < this.until;
  }

  stop(): void {
    if (this.timer !== undefined) this.timers.clearTimer(this.timer);
    this.timer = undefined;
    this.callbacks = [];
  }
}
