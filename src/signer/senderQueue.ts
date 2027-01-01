/**
 * One serialized sender per source address.
 *
 * Every broadcast reads chain state to pick a nonce (EVM) / sequence (XRP) /
 * UTXOs (BTC) and then signs + relays. Two concurrent sends from the SAME
 * address can pick the same nonce or the same UTXOs, so one of them is
 * rejected (or worse, a replacement tx silently cancels the other). The pool
 * hot wallet and shared sweep addresses are the hottest sources, and several
 * job queues can broadcast from them at once.
 *
 * This queue runs tasks for the same key (network + source address) strictly
 * one after another, while different addresses still send in parallel.
 * It is in-process: the signer is the single key-holding broadcaster, so this
 * is the choke point all sends pass through. Keys are released when the task
 * settles (success or failure), so one failed send never wedges the address.
 */
export class KeyedSerialQueue {
  private tails = new Map<string, Promise<void>>();

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const tail = prev.then(() => gate);
    this.tails.set(key, tail);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }

  /** Number of keys with a send in flight or waiting (observability/tests). */
  get activeKeys(): number {
    return this.tails.size;
  }
}

/** Signer-wide queue: keyed by `${network}:${sourceAddress}`. */
export const senderQueue = new KeyedSerialQueue();

export function senderKey(network: string, sourceAddress: string): string {
  return network + ':' + sourceAddress;
}
