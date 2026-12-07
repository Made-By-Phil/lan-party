// Host clock as seen from this device (PRD-1 §5).
//
// Every `session` and `game.state` message carries the host's `serverNow`.
// Each one gives a sample `serverNow - Date.now()`, which is the true offset
// minus however long the message spent in flight. The least-delayed recent
// sample is the best estimate, so we take the maximum over a short window and
// ease toward it, which keeps countdowns from jittering with network noise
// while still following a device whose clock is actually adjusted.

const WINDOW = 16;
const EASE = 0.25;
/** Beyond this, the device clock jumped (sleep, manual change): resync at once. */
const JUMP_MS = 2000;

export class ClockOffset {
  private samples: number[] = [];
  private offset: number | null = null;

  /** Feed one `serverNow` from the wire, received at local time `localNow`. */
  sample(serverNow: number, localNow: number = Date.now()): void {
    if (!Number.isFinite(serverNow)) return;
    const s = serverNow - localNow;
    this.samples.push(s);
    if (this.samples.length > WINDOW) this.samples.shift();
    const best = Math.max(...this.samples);
    if (this.offset === null || Math.abs(best - this.offset) > JUMP_MS) {
      this.samples = [s];
      this.offset = s;
    } else {
      this.offset += (best - this.offset) * EASE;
    }
  }

  /** Host-minus-device milliseconds. 0 until the first sample. */
  get value(): number {
    return this.offset ?? 0;
  }

  /** The host's epoch-ms clock, from this device. */
  now(localNow: number = Date.now()): number {
    return localNow + this.value;
  }
}
