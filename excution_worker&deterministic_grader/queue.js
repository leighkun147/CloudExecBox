import { Queue } from "bullmq";

const redisPort = Number(process.env.REDIS_PORT ?? 6379);
if (!Number.isInteger(redisPort) || redisPort < 1 || redisPort > 65535) {
  throw new Error("REDIS_PORT must be an integer between 1 and 65535.");
}

export const submissionQueueName =
  process.env.CLOUDEXEC_QUEUE_NAME || "cloudexec-submissions";
const redisOptions = {
  host: process.env.REDIS_HOST || "127.0.0.1",
  port: redisPort,
  ...(process.env.REDIS_PASSWORD
    ? { password: process.env.REDIS_PASSWORD }
    : {}),
};
export const redisConnection = {
  ...redisOptions,
  maxRetriesPerRequest: null,
};

export function createSubmissionQueue() {
  return new Queue(submissionQueueName, {
    connection: {
      ...redisOptions,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
    },
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: "exponential", delay: 1000 },
      removeOnComplete: { age: 3600, count: 1000 },
      removeOnFail: { age: 7 * 24 * 3600 },
    },
  });
}
