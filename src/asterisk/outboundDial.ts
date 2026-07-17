import type { OutboundConfig } from "../config/schema.js";
import { AppError } from "../util/errors.js";

/** Keeps digits, *, and #; strips spaces, dashes, parens, leading +. */
export function sanitizeDialNumber(raw: string): string {
  return raw.trim().replace(/^\+/, "").replace(/[^\d*#]/g, "");
}

/** Validates and builds the ARI endpoint from outbound config. */
export function buildOutboundEndpoint(
  rawNumber: string,
  outbound: OutboundConfig,
): { number: string; endpoint: string } {
  const number = sanitizeDialNumber(rawNumber);
  if (!number) {
    throw new AppError("Phone number is empty after removing formatting");
  }
  if (number.length > outbound.maxNumberLength) {
    throw new AppError(
      `Phone number is too long (max ${outbound.maxNumberLength} digits)`,
    );
  }
  let endpoint = outbound.endpointTemplate.replaceAll("${number}", number);
  // Local channel optimization removes Local/;1 from the media path once the
  // far end answers, which breaks our external-media bridge (one-way audio).
  // `/n` disables that optimization.
  if (/^Local\//i.test(endpoint) && !/\/[nNjJ]+$/.test(endpoint)) {
    endpoint = `${endpoint}/n`;
  }
  return { number, endpoint };
}
