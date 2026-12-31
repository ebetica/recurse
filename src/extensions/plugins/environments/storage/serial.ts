// Each write sees the result of earlier writes, including unsuccessful ones.
export class AsyncMutex {
  #tail = Promise.resolve();
  get idle() {
    return this.#tail;
  }
  run<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#tail.then(work);
    this.#tail = next.then(
      () => {},
      () => {},
    );
    return next;
  }
}
