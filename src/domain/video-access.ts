// Muse makes clips only for an account whose Muse agent belongs to a region where video generation is offered. Meta binds that region
// to the agent itself (it is fixed when the agent boots or is reset, see resetMuseOnPage), not to the IP of each prompt: once an
// account's agent is bound to a region without video, a clip sent through a US proxy is still answered with «video generation isn't
// available for your account in your country or region». Such an answer marks the account (videoUnavailableAt); a marked account
// is skipped for clips and listed with videoAvailable false, so Deti routes clips to another source. The mark lifts by itself after
// VIDEO_UNAVAILABLE_TTL_MS, when the account makes a clip again, when its proxy changes, or after a reset through a proxy.
import type { AccountRecord } from "./types.js";

/** How long Muse's refusal keeps an account out of clips before it is tried again. */
export const VIDEO_UNAVAILABLE_TTL_MS = 6 * 60 * 60_000;

const REFUSALS: RegExp[] = [
  // "Video generation isn't available for your account in your country or region"
  /video[^.\n]{0,60}\b(?:isn['’]t|is not|not)\s+(?:yet\s+)?available[^.\n]{0,80}\b(?:country|region)/i,
  // the same answer in Vietnamese ("video generation is not available for the account in your region")
  /video[^.\n]{0,80}\b(?:không|chưa)\s+(?:khả dụng|được hỗ trợ|hỗ trợ|có sẵn)[^.\n]{0,80}(?:khu vực|quốc gia|vùng)/i,
];

/** Muse's reply (or a job error) says video generation is not offered to this account's region. */
export function isVideoRegionRefusal(text: string | undefined | null): boolean {
  if (!text) return false;
  return REFUSALS.some((pattern) => pattern.test(text));
}

/** The account is marked as refused for clips and the mark has not lifted yet. */
export function isVideoUnavailable(account: Pick<AccountRecord, "videoUnavailableAt">, now = Date.now()): boolean {
  if (!account.videoUnavailableAt) return false;
  const at = Date.parse(account.videoUnavailableAt);
  return Number.isFinite(at) && now - at < VIDEO_UNAVAILABLE_TTL_MS;
}
