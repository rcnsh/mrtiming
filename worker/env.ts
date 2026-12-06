// The slice of the Workers runtime this Worker touches, typed by hand so the
// repo keeps one tsconfig (Node types) instead of pulling in workers-types.

export interface Env {
  TIMETABLE: R2Bucket;
  LTA_ACCOUNT_KEY: string;
}

export interface R2Bucket {
  get(key: string): Promise<R2ObjectBody | null>;
  head(key: string): Promise<R2Object | null>;
  put(key: string, value: Uint8Array, options?: { customMetadata?: Record<string, string> }): Promise<R2Object>;
}

export interface R2Object {
  etag: string;
  uploaded: Date;
  customMetadata?: Record<string, string>;
}

export interface R2ObjectBody extends R2Object {
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

export interface ScheduledController {
  scheduledTime: number;
  cron: string;
}
