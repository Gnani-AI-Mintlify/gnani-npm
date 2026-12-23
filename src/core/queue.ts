/** Hands items over in order. `next()` gives `undefined` once the queue has ended. */
export class AsyncQueue<T> {
  #items: T[] = [];
  #waiting: ((item: T | undefined) => void)[] = [];
  #ended = false;

  push(item: T): void {
    const waiter = this.#waiting.shift();
    if (waiter) waiter(item);
    else this.#items.push(item);
  }

  /** End the queue. Items already in it are still handed out. */
  end(): void {
    this.#ended = true;
    for (const waiter of this.#waiting.splice(0)) waiter(undefined);
  }

  next(): Promise<T | undefined> {
    if (this.#items.length > 0 || this.#ended) return Promise.resolve(this.#items.shift());
    return new Promise((resolve) => this.#waiting.push(resolve));
  }
}
