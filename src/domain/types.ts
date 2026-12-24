import type { MuseQuotaInfo } from "../muse/quota-parser.js";

export type AccountConnectionStatus = "connected" | "needs_login" | "unverified";
export type BrowserMode = "extension" | "managed" | "attach_cdp";

export interface TransferredCookie {
  name: string;
  value: string;
  domain: string;
  path?: string | undefined;
  hostOnly?: boolean | undefined;
  secure?: boolean | undefined;
  httpOnly?: boolean | undefined;
  sameSite?: "no_restriction" | "lax" | "strict" | "unspecified" | undefined;
  expirationDate?: number | undefined;
}

export interface TransferredBrowserSession {
  cookies: TransferredCookie[];
  accountId?: string;
  browser?: string;
  profile?: string;
  receivedAt: string;
}

export interface PendingBridgeAccount {
  accountId: string;
  label?: string;
  requestedAt: string;
}

export interface BridgeStatus {
  running: boolean;
  port?: number;
  pluginId: string;
  pluginTitle: string;
  domains: readonly string[];
  waitingForBrowser: boolean;
  queuedSession: boolean;
  connectionRequestedAt?: string;
  pendingAccountIds?: string[];
  pendingAccounts?: PendingBridgeAccount[];
}

export interface AccountInviteInfo {
  code: string;
  state?: string | null;
  useCount?: number | null;
  maxUses?: number | null;
  usesLeft?: number | null;
  hasRedeemedInviteCode?: boolean | null;
  inviteLink?: string | null;
  checkedAt?: number;
}

export interface AccountRecord {
  id: string;
  label: string;
  createdAt: string;
  browserMode: BrowserMode;
  connectionStatus?: AccountConnectionStatus;
  lastVerifiedAt?: string;
  lastLoginUrl?: string;
  viewerId?: string;
  inviteCode?: string;
  invite?: AccountInviteInfo;
  quota?: MuseQuotaInfo | null;
  headlessAfterLogin?: boolean;
  cdpUrl?: string;
  gpmProfile?: string;
  browserExecutablePath?: string;
  proxy?: string;
  videoProxy?: string;
  /** when Muse last answered a clip on this account with "video generation isn't available … in your region" (ISO), see video-access.ts */
  videoUnavailableAt?: string;
  /**
   * when Deti last reset this account's Muse agent by itself after Muse refused a clip sent through the video proxy (ISO): one reset
   * per refusal episode — the episode ends when the account makes a clip again (muse-service.ts autoResetAfterRefusal)
   */
  videoAutoResetAt?: string;
}

export interface AccountsFile {
  version: 1;
  defaultAccountId?: string;
  accounts: AccountRecord[];
}

export interface AccountOptions {
  browserMode?: BrowserMode;
  cdpUrl?: string;
  gpmProfile?: string;
  browserExecutablePath?: string;
  proxy?: string;
  videoProxy?: string;
}

export type JobKind = "chat" | "image" | "video";
export type MediaType = "image" | "video";

export type JobStatus =
  | "created"
  | "submitting"
  | "running"
  | "downloading"
  | "completed"
  | "failed"
  | "needs_approval";

export type PublicJobStatus = "queued" | "running" | "done" | "failed";

export interface MediaProbe {
  mime: string;
  sizeBytes: number;
  sha256: string;
  ffprobeAvailable: boolean;
  format?: string;
  width?: number;
  height?: number;
  durationSeconds?: number;
  codec?: string;
}

export interface MuseChatSummary {
  index: number;
  title: string;
  active: boolean;
  threadId?: string;
  threadUrl?: string;
}

export interface MuseMessageItem {
  role: "user" | "assistant" | "unknown";
  text: string;
  mediaUrls: string[];
}

export interface MuseJobRequest {
  accountId?: string;
  kind: JobKind;
  prompt: string;
  chatTarget?: string;
  newThread?: boolean;
  referenceFiles: string[];
  aspectRatio?: string;
  durationSeconds?: number;
  count?: number;
  outputDirectory: string;
  download: boolean;
  fileName?: string;
  proxy?: string;
  /** the caller's key for this request (Deti: its item): the same key again returns this job instead of making another */
  clientRequestId?: string;
}

export interface MuseJob {
  id: string;
  accountId: string;
  kind: JobKind;
  status: JobStatus;
  progress: number;
  prompt: string;
  chatTarget?: string;
  newThread?: boolean;
  threadUrl?: string;
  aspectRatio?: string;
  durationSeconds?: number;
  count?: number;
  referenceFiles: string[];
  outputDirectory: string;
  download: boolean;
  fileName?: string;
  clientRequestId?: string;
  reply?: string;
  mediaUrls: string[];
  downloadedFiles: string[];
  mediaProbe?: MediaProbe[];
  needsApproval?: boolean;
  createdAt: string;
  updatedAt: string;
  errorCode?: string;
  error?: string;
  /** a clip: the proxy (its cache key, never the URL) the page the prompt was sent from was on — the proof a refusal came through it */
  sentViaProxy?: string;
  /** a clip: when Muse first answered in words without the clip yet (ISO); the job keeps waiting for the clip */
  clipPendingSince?: string;
  /** a clip: Deti already reset the account's Muse agent once for this job after a refusal through the proxy */
  autoReset?: boolean;
  /** times its prompt was sent again on a new chat because no chat of Muse held it (it never reached Muse) */
  resends?: number;
  /** when its prompt was last sent again on a new chat (ISO) */
  resentAt?: string;
}

export interface JobSummary {
  id: string;
  accountId: string;
  kind: JobKind;
  status: JobStatus;
  promptPreview: string;
  threadUrl?: string;
  downloadedFilesCount: number;
  createdAt: string;
  updatedAt: string;
  error?: string;
}

export interface DoctorReport {
  ok: boolean;
  server: string;
  version: string;
  museUrl: string;
  nodeVersion: string;
  node: {
    version: string;
    supported: boolean;
  };
  platform: NodeJS.Platform;
  dataDir: string;
  dataDirSource: string;
  browserDetected: boolean;
  browserExecutable?: string;
  browser: {
    detected: boolean;
    executablePath?: string;
  };
  ffprobeAvailable: boolean;
  extensionDirectory: string;
  extensionPresent: boolean;
  proxyConfigured: boolean;
  proxy?: string;
  videoProxy?: string;
  bridge?: BridgeStatus;
  session: {
    hasAccount: boolean;
    defaultAccountId?: string;
    connectionStatus: AccountConnectionStatus;
    ready: boolean;
  };
  readyForUse: boolean;
  issues: string[];
}

export interface AccountSummaryItem {
  id: string;
  label: string;
  connectionStatus: AccountConnectionStatus;
  isDefault: boolean;
  busy: boolean;
  pendingLogin: boolean;
  viewerId?: string;
  inviteCode?: string;
  invite?: AccountInviteInfo;
  lastVerifiedAt?: string;
  browserMode: BrowserMode;
  gpmProfile?: string;
  proxy?: string;
  videoProxy?: string;
  /** false: Muse refused clips for this account's region lately (videoUnavailableAt); absent: not known to be refused */
  videoAvailable?: boolean;
  videoUnavailableAt?: string;
}

export interface AccountStatusReport {
  status: "connected" | "needs_login";
  authenticated: boolean;
  ready: boolean;
  defaultAccountId?: string;
  connectedCount: number;
  busyAccountIds: string[];
  accounts: AccountSummaryItem[];
  bridge?: BridgeStatus;
  message: string;
}

export interface AccountListResult {
  defaultAccountId?: string;
  totalAccounts: number;
  connectedCount: number;
  busyAccountIds: string[];
  accounts: AccountSummaryItem[];
  message: string;
}

export interface SetDefaultAccountResult {
  accountId: string;
  label: string;
  connectionStatus: AccountConnectionStatus;
  previousDefaultAccountId?: string;
  message: string;
}

export interface AccountLoginResult {
  status: "connected" | "waiting_for_login";
  accountId: string;
  loginUrl?: string;
  bridgePort?: number;
  extensionDirectory?: string;
  proxy?: string;
  pendingAccountIds?: string[];
  message: string;
}

export interface AccountProxyResult {
  accountId: string;
  proxy?: string;
  envProxy?: string;
  effectiveProxy?: string;
  videoProxy?: string;
  envVideoProxy?: string;
  effectiveVideoProxy?: string;
  cleared: boolean;
  message: string;
}

export interface ResetMuseResult {
  accountId: string;
  reset: boolean;
  dryRun: boolean;
  agentName: string;
  proxyUsed?: string;
  url: string;
  controlsFound?: string[];
  message: string;
}

export interface ResetMuseBulkItem {
  accountId: string;
  ok: boolean;
  reset: boolean;
  dryRun: boolean;
  agentName?: string;
  proxyUsed?: string;
  message?: string;
  error?: string;
}

export interface ResetMuseBulkResult {
  total: number;
  reset: number;
  failed: number;
  results: ResetMuseBulkItem[];
  message: string;
}

export interface AccountQuotaLimitBucket {
  label?: string | null;
  percentUsed?: number | null;
  remaining?: number | null;
  total?: number | null;
  used?: number | null;
  unit?: string | null;
  resetAt?: string | null;
  status?: "available" | "low" | "exhausted" | "unlimited" | "unknown" | "auth_error" | "check_failed" | null;
  rawText?: string | null;
}

export interface AccountQuotaBulkItem {
  accountId: string;
  ok: boolean;
  status: "available" | "low" | "exhausted" | "unlimited" | "unknown" | "auth_error" | "check_failed";
  remaining: number | null;
  total: number | null;
  used: number | null;
  unit?: string | null;
  plan?: string | null;
  resetAt?: string | null;
  checkedAt: number;
  source: "api" | "dom" | "runtime_limit" | "auth_check";
  rawSummary?: string | null;
  error?: string | null;
  weeklyLimit?: AccountQuotaLimitBucket | null;
  temporaryLimit?: AccountQuotaLimitBucket | null;
  weeklyVideoLimit?: AccountQuotaLimitBucket | null;
  totalTokens?: AccountQuotaLimitBucket | null;
  inviteCode?: string | null;
  invite?: AccountInviteInfo | null;
}

export interface AccountQuotaBulkResult {
  checked: number;
  available: number;
  low: number;
  exhausted: number;
  authError: number;
  failed: number;
  results: AccountQuotaBulkItem[];
  message: string;
}

export type AccountExportFormat = "json" | "jsonl" | "txt";

export interface AccountExportEntry {
  accountId: string;
  label: string;
  enabled: boolean;
  status: AccountConnectionStatus;
  browserMode: BrowserMode;
  proxy?: string;
  videoProxy?: string;
  gpmProfile?: string;
  cdpUrl?: string;
  viewerId?: string;
  inviteCode?: string;
  lastVerifiedAt?: string;
  cookies?: TransferredCookie[];
}

export interface AccountsExportBundle {
  format: "deti-muse-accounts.v1";
  version: 1;
  provider: "muse-ai";
  exportedAt: string;
  defaultAccountId?: string;
  count: number;
  accounts: AccountExportEntry[];
}

export interface AccountsExportResult {
  format: AccountExportFormat;
  outputPath?: string;
  total: number;
  cookiesExported: number;
  cookiesMissing: number;
  accountIds: string[];
  accounts?: AccountExportEntry[];
  message: string;
}

export interface AccountImportInputItem {
  accountId?: string | undefined;
  label?: string | undefined;
  cookies?: TransferredCookie[] | string | undefined;
  proxy?: string | undefined;
  videoProxy?: string | undefined;
  gpmProfile?: string | undefined;
  cdpUrl?: string | undefined;
  viewerId?: string | undefined;
  inviteCode?: string | undefined;
  browserMode?: BrowserMode | undefined;
  status?: AccountConnectionStatus | undefined;
}

export interface AccountsImportItemResult {
  index: number;
  accountId?: string;
  label?: string;
  action: "added" | "updated" | "skipped" | "failed";
  cookieCount?: number;
  error?: string;
}

export interface AccountsImportResult {
  total: number;
  added: number;
  updated: number;
  skipped: number;
  failed: number;
  dryRun: boolean;
  results: AccountsImportItemResult[];
  message: string;
}
