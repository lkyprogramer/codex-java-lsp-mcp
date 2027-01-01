// input: Committed workspace snapshot generations.
// output: The monotonic generation used to invalidate static router caches.

export class GenerationClock {
  private value = 1;

  current(): number {
    return this.value;
  }

  rebaseAtLeast(value: number): number {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new Error(`invalid generation rebase: ${value}`);
    }
    this.value = Math.max(this.value, value);
    return this.value;
  }
}
