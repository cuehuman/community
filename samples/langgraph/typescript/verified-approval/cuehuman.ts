/**
 * The CueHuman calls this sample needs: create a verified request, read it, check its signed
 * receipt, and check a webhook's signature.
 *
 * Reads CUEHUMAN_API_KEY, CUEHUMAN_WEBHOOK_NAME and CUEHUMAN_WEBHOOK_SECRET from the environment.
 */

import crypto from "node:crypto";

const API_URL = process.env.CUEHUMAN_API_URL ?? "https://api.cuehuman.ai";

/** The parts of a CueHuman request this sample reads. The receipt covers more of them. */
export interface CueHumanRequest extends Record<string, unknown> {
  request_id: string;
  status: string;
  result: { choice?: string; files?: Array<Record<string, unknown>> } | null;
  comment: string | null;
  attachments: Array<Record<string, unknown>>;
  verification: {
    status: string;
    method: string | null;
    verified_contact: { id: string; channel: string; value: string } | null;
    verified_at: string | null;
    verified_ip: string | null;
    verified_user_agent: string | null;
    facts: unknown;
  } | null;
  receipt_hash: string | null;
}

/** A signed receipt: the hash, and two signatures over it as a JWS (RFC 7515, General JSON Serialization). */
export interface CueHumanReceipt {
  request_id: string;
  version: number;
  hash: string;
  jws: { payload: string; signatures: Array<{ protected: string; signature: string }> };
}

export class CueHumanError extends Error {
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(`${status} ${code}: ${message}`);
    this.code = code;
  }
}

async function call<T = CueHumanRequest>(method: string, path: string, body?: unknown): Promise<T> {
  let response: Response | undefined;
  for (let attempt = 0; attempt < 3 && !response; attempt++) {
    try {
      response = await fetch(`${API_URL}${path}`, {
        method,
        headers: { Authorization: `Bearer ${process.env.CUEHUMAN_API_KEY}`, "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      // A dropped or timed-out connection. Both calls are safe to repeat.
      if (attempt === 2) throw err;
      await new Promise((resolve) => setTimeout(resolve, 2 ** attempt * 1000));
    }
  }
  if (response!.ok) return response!.json();
  const error = await response!.json().catch(() => ({}));
  throw new CueHumanError(response!.status, error.code ?? "unknown", error.error ?? response!.statusText);
}

/** Asks one human to pick one of the options. Safe to call again with the same externalTaskId. */
export async function createRequest(ask: {
  externalTaskId: string;
  email: string;
  prompt: string;
  options: string[];
}): Promise<CueHumanRequest> {
  const body: Record<string, unknown> = {
    external_task_id: ask.externalTaskId,
    human: { email: ask.email },
    type: "decision",
    prompt: ask.prompt,
    schema: { options: ask.options },
    allow_comment: true,
    verify_human: true, // The human must enter a code sent to their address before they can answer.
    webhook_name: process.env.CUEHUMAN_WEBHOOK_NAME, // The profile that points at your endpoint.
  };
  if (process.env.CUEHUMAN_EXPIRES_IN_SECONDS) {
    body.expires_in_seconds = Number(process.env.CUEHUMAN_EXPIRES_IN_SECONDS); // When not set, 10 days.
  }
  try {
    return await call("POST", "/v1/requests", body);
  } catch (err) {
    // The request for this task has already ended: read it instead of creating another.
    if (!(err instanceof CueHumanError) || err.code !== "external_task_id_conflict") throw err;
    return getRequest(ask.externalTaskId);
  }
}

/** Reads a request by its request ID or by your external_task_id. */
export function getRequest(requestId: string): Promise<CueHumanRequest> {
  return call("GET", `/v1/requests/${encodeURIComponent(requestId)}`);
}

/** Reads the signed receipt of an answered request. */
export function getReceipt(requestId: string): Promise<CueHumanReceipt> {
  return call("GET", `/v1/requests/${encodeURIComponent(requestId)}/receipt`);
}

const RECEIPT_KEYS = [
  "request_id", "organization_id", "agent_id", "external_task_id", "reissued_from", "is_test",
  "type", "prompt", "schema", "context", "config", "allow_comment", "webhook_name", "human",
  "created_at", "expires_at", "verify_human", "comment", "submitted_at", "submitted_ip",
  "submitted_user_agent",
]; // prettier-ignore

/**
 * Checks CueHuman's signed receipt: that the request and answer you hold are the ones CueHuman recorded.
 *
 * Returns the signatures that were checked, and an empty list when the receipt is not valid.
 */
export async function verifyReceipt(request: CueHumanRequest, receipt: CueHumanReceipt): Promise<string[]> {
  if (!request.receipt_hash || receipt.version !== 1) return []; // Not answered yet, or a version this code does not know.

  // The hash covers these 30 values, exactly as the request returns them, as RFC 8785 canonical JSON.
  const hash = crypto.createHash("sha512").update(canonicalize(receiptInput(request)), "utf8").digest("hex");
  if (hash !== request.receipt_hash || hash !== receipt.hash) return [];
  const { payload, signatures } = receipt.jws;
  if (payload !== Buffer.from(hash, "utf8").toString("base64url") || signatures.length !== 2) return [];

  // Two signatures over the hash, one RSA (PS512) and one ML-DSA-87, each made with a key the receipt names.
  const jwks = await fetch(`${API_URL}/.well-known/jwks.json`, { signal: AbortSignal.timeout(30_000) });
  const { keys } = (await jwks.json()) as { keys: Array<crypto.webcrypto.JsonWebKey & { kid: string; alg: string }> };
  const checked: string[] = [];
  const seen = new Set<string>();
  for (const { protected: header, signature } of signatures) {
    const fields = JSON.parse(Buffer.from(header, "base64url").toString("utf8")) as { alg: string; kid: string };
    if (Object.keys(fields).sort().join(",") !== "alg,kid" || seen.has(fields.alg)) return [];
    seen.add(fields.alg);
    const jwk = keys.find((key) => key.kid === fields.kid && key.alg === fields.alg);
    if (!jwk) return [];
    const signed = Buffer.from(`${header}.${payload}`, "ascii");
    const bytes = Buffer.from(signature, "base64url");
    if (fields.alg === "PS512") {
      const key = crypto.createPublicKey({ key: jwk, format: "jwk" });
      const pss = { key, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: 64 };
      if (!crypto.verify("sha512", signed, pss, bytes)) return [];
    } else if (fields.alg === "ML-DSA-87" && !CAN_CHECK_ML_DSA) {
      console.warn("The receipt's second signature (ML-DSA-87) was not checked: it needs Node.js 24 or later.");
      continue;
    } else if (fields.alg === "ML-DSA-87") {
      if (!crypto.verify(null, signed, crypto.createPublicKey({ key: jwk, format: "jwk" }), bytes)) return [];
    } else {
      return [];
    }
    checked.push(fields.alg);
  }
  // The RSA signature must be checked. The second is checked wherever Node.js can.
  return seen.has("PS512") && seen.has("ML-DSA-87") && checked.includes("PS512") ? checked : [];
}

/** Node.js checks ML-DSA signatures from version 24. */
const CAN_CHECK_ML_DSA = Number(process.versions.node.split(".")[0]) >= 24;

/** The 30 values of receipt version 1. Links that expire are not part of it. */
function receiptInput(request: CueHumanRequest): Record<string, unknown> {
  const verification = request.verification;
  const without = (value: Record<string, unknown>, ...keys: string[]) =>
    Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));
  const result = Array.isArray(request.result?.files)
    ? { ...request.result, files: request.result.files.map((file) => without(file, "download_url")) }
    : request.result;
  return {
    ...Object.fromEntries(RECEIPT_KEYS.map((key) => [key, request[key]])),
    receipt_version: 1,
    attachments: request.attachments.map((item) => without(item, "download_url", "upload_status")),
    verification_method: verification?.method ?? null,
    verified_contact: verification?.verified_contact ?? null,
    verified_at: verification?.verified_at ?? null,
    verified_ip: verification?.verified_ip ?? null,
    verified_user_agent: verification?.verified_user_agent ?? null,
    verification_facts: verification?.facts ?? null,
    result,
  };
}

/** Canonical JSON (RFC 8785) for the values a receipt holds: sorted keys, no spaces. */
function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  const entries = Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => (a < b ? -1 : 1));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalize(item)}`).join(",")}}`;
}

/** Checks the X-CueHuman-Signature header, `t=<unix seconds>,v1=<signature>`, against the raw body. */
export function verifyWebhook(rawBody: unknown, signatureHeader: string, toleranceSeconds = 300): boolean {
  const parts = Object.fromEntries(signatureHeader.split(",").map((part) => part.split("=")));
  const timestamp = Number(parts.t);
  if (!Buffer.isBuffer(rawBody) || !parts.v1 || !Number.isInteger(timestamp)) return false;
  if (Math.abs(Date.now() / 1000 - timestamp) > toleranceSeconds) return false;
  const expected = crypto
    .createHmac("sha256", process.env.CUEHUMAN_WEBHOOK_SECRET!)
    .update(`${parts.t}.`)
    .update(rawBody)
    .digest();
  const received = Buffer.from(parts.v1, "hex");
  return received.length === expected.length && crypto.timingSafeEqual(received, expected);
}
