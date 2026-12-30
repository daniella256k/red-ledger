/** Runs tasks one after another, in the order they were added. A failed task doesn't stop the next. */
export class SerialQueue {
  private tail: Promise<unknown> = Promise.resolve()

  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(task)
    this.tail = result.catch(() => {})
    return result
  }

  /** Resolves once everything added so far has finished, whether it worked or not. */
  async idle(): Promise<void> {
    await this.tail
  }
}
