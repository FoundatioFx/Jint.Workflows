// What a workflow script can call in this playground. The first three come with
// Jint.Workflows; the rest are host steps: C# functions the host registers with
// RegisterStepFunction. Here they're simulated, and each one logs when it runs.

/** Suspends the run until the time has passed. "250ms", "10m", "3d", "1h30m", or milliseconds. */
declare function sleep(duration: string | number): Promise<void>;

/**
 * Suspends the run until the host raises the event (RaiseEventAsync). With a list of names,
 * resolves to `{ name, payload }`; with one name, to the payload. With a timeout, rejects with
 * an error named "TimeoutError" when it passes.
 */
declare function waitForEvent<T = any>(name: string, options?: { timeout?: string | number }): Promise<T>;
declare function waitForEvent<T = any>(names: string[], options?: { timeout?: string | number }): Promise<{ name: string; payload: T }>;

/** Ends this run and starts a fresh one (empty journal) with these arguments. */
declare function continueAsNew(...args: any[]): never;

declare const console: {
    log(...args: any[]): void;
    info(...args: any[]): void;
    warn(...args: any[]): void;
    error(...args: any[]): void;
    debug(...args: any[]): void;
};

// ---- Simulated host steps ----

/** A canned language model. Real hosts call their LLM SDK here. */
declare function askLLM(prompt: string, system?: string): Promise<string>;
/** Picks one of the labels for the text. */
declare function classify<L extends string>(text: string, labels: L[]): Promise<L>;
/** Grades a draft out of 10. Revised drafts score higher. */
declare function scoreDraft(draft: string): Promise<{ score: number; feedback: string }>;
declare function sendEmail(to: string, subject: string, body: string): Promise<{ id: string; to: string }>;
declare function notifySlack(channel: string, text: string): Promise<{ ok: boolean; channel: string }>;
declare function getUser(userId: string): Promise<{ id: string; name: string; email: string; plan: string }>;
/** True for user ids that contain "active". */
declare function hasLoggedInSince(userId: string, isoDate: string): Promise<boolean>;
declare function lookupOrder(orderId: string): Promise<{ id: string; status: string; carrier: string; etaDays: number }>;
declare function fetchHeadlines(topic: string): Promise<{ title: string; url: string }[]>;
declare function refundOrder(orderId: string, amountCents: number): Promise<{ refundId: string; amountCents: number }>;
/** Fails twice with a durable retry (5 then 10 minutes later), then succeeds. */
declare function chargeCard(customerId: string, amountCents: number): Promise<{ chargeId: string; attempt: number }>;
