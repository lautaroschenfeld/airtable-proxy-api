import { AppError } from "../utils/errors";
import { sleep } from "../utils/sleep";

interface QueueTask {
  run: () => Promise<any>;
  resolve: (value: any) => void;
  reject: (reason?: unknown) => void;
}

class BaseQueue {
  private readonly tasks: QueueTask[] = [];
  private processing = false;

  constructor(
    private readonly paceMs: number,
    private readonly maxSize: number,
  ) {}

  get size(): number {
    return this.tasks.length;
  }

  enqueue<T>(run: () => Promise<T>): Promise<T> {
    if (this.tasks.length >= this.maxSize) {
      throw new AppError(
        503,
        "QUEUE_OVERLOADED",
        "Base queue is overloaded, try again later",
      );
    }

    return new Promise<T>((resolve, reject) => {
      this.tasks.push({ run, resolve, reject });
      void this.process();
    });
  }

  private async process(): Promise<void> {
    if (this.processing) {
      return;
    }

    this.processing = true;

    try {
      while (this.tasks.length > 0) {
        const task = this.tasks.shift();
        if (!task) {
          break;
        }

        try {
          const result = await task.run();
          task.resolve(result);
        } catch (error) {
          task.reject(error);
        }

        if (this.paceMs > 0 && this.tasks.length > 0) {
          await sleep(this.paceMs);
        }
      }
    } finally {
      this.processing = false;
    }
  }
}

export class RateLimitQueueManager {
  private readonly queues = new Map<string, BaseQueue>();

  constructor(
    private readonly paceMs: number,
    private readonly maxSize: number,
  ) {}

  enqueue<T>(baseId: string, run: () => Promise<T>): Promise<T> {
    const queue = this.getOrCreateQueue(baseId);
    return queue.enqueue(run);
  }

  getQueueSize(baseId: string): number {
    return this.getOrCreateQueue(baseId).size;
  }

  private getOrCreateQueue(baseId: string): BaseQueue {
    const existing = this.queues.get(baseId);
    if (existing) {
      return existing;
    }

    const created = new BaseQueue(this.paceMs, this.maxSize);
    this.queues.set(baseId, created);
    return created;
  }
}
