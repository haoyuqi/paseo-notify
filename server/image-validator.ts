import { Worker } from "node:worker_threads";
import { maxAttachmentBytes } from "./event-input.ts";
import { imageCodecs } from "./image-codecs.generated.ts";
import { imageWorkerMain, type ImageMime } from "./image-worker.ts";

const source = `
const { parentPort } = require("node:worker_threads");
const codecs = {};
(function(exports) { ${imageCodecs} })(codecs);
(${imageWorkerMain.toString()})(parentPort, codecs, require("node:zlib"), ${maxAttachmentBytes});
`;

export class ImageQueueFullError extends Error {}

interface Options {
  deadlineMs?: number;
  idleMs?: number;
  maxQueueLength?: number;
  createWorker?: () => Worker;
}

function startWorker() {
  return new Worker(source, { eval: true, resourceLimits: { maxOldGenerationSizeMb: 256 } });
}

export function createImageValidator(options: Options = {}) {
  let worker: Worker | undefined;
  let idle: NodeJS.Timeout | undefined;
  let closed = false;
  let pending = 0;
  let tail = Promise.resolve();
  let abort: (() => void) | undefined;

  function stop() {
    clearTimeout(idle);
    const target = worker;
    worker = undefined;
    return target?.terminate().catch(() => undefined);
  }

  function run(mime: ImageMime, bytes: Uint8Array): Promise<void> {
    if (closed) throw new Error("Image validator closed");
    clearTimeout(idle);
    if (!worker) {
      const created = (options.createWorker ?? startWorker)();
      const failed = () => {
        if (worker !== created) return;
        if (abort) abort();
        else void stop();
      };
      created.on("error", failed);
      created.on("exit", failed);
      worker = created;
    }
    const target = worker;
    return new Promise((resolve, reject) => {
      function finish(valid: boolean) {
        clearTimeout(timer);
        abort = undefined;
        idle = setTimeout(stop, options.idleMs ?? 60_000);
        idle.unref();
        target.unref();
        if (valid === true) resolve();
        else reject(new Error("Invalid image"));
      }
      abort = () => {
        target.off("message", finish);
        finish(false);
        void stop();
      };
      const timer = setTimeout(abort, options.deadlineMs ?? 5_000);
      target.once("message", finish);
      target.ref();
      try {
        target.postMessage({ mime, bytes });
      } catch {
        abort();
      }
    });
  }

  return {
    async validate(mime: ImageMime, bytes: Uint8Array): Promise<void> {
      if (closed) throw new Error("Image validator closed");
      if (!bytes.length || bytes.length > maxAttachmentBytes) throw new Error("Invalid image");
      if (pending >= 1 + (options.maxQueueLength ?? 16)) throw new ImageQueueFullError();
      pending++;
      const job = tail.then(() => run(mime, bytes));
      tail = job.then(() => {}, () => {});
      try {
        return await job;
      } finally {
        pending--;
      }
    },
    async close() {
      closed = true;
      const stopping = stop();
      abort?.();
      await Promise.all([stopping, tail]);
    },
  };
}
