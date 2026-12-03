export type AccountConnectionStatus = "connected" | "needs_login" | "unverified";
export type BrowserMode = "extension" | "managed" | "attach_cdp";

export interface TransferredCookie {
  name: string;
  value: string;
  domain: string;
  path?: string;
  hostOnly?: boolean;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: "no_restriction" | "lax" | "strict" | "unspecified";
  expirationDate?: number;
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

export interface AccountRecord {
  id: string;
  label: string;
  createdAt: string;
  browserMode: BrowserMode;
  connectionStatus?: AccountConnectionStatus;
  lastVerifiedAt?: string;
  lastLoginUrl?: string;
  viewerId?: string;
  headlessAfterLogin?: boolean;
  cdpUrl?: string;
  browserExecutablePath?: string;
  proxy?: string;
  videoProxy?: string;
}

export interface AccountsFile {
  version: 1;
  defaultAccountId?: string;
  accounts: AccountRecord[];
}

export interface AccountOptions {
  browserMode?: BrowserMode;
  cdpUrl?: string;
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
  count?: number;
  outputDirectory: string;
  download: boolean;
  fileName?: string;
  proxy?: string;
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
  count?: number;
  referenceFiles: string[];
  outputDirectory: string;
  download: boolean;
  fileName?: string;
  reply?: string;
  mediaUrls: string[];
  downloadedFiles: string[];
  mediaProbe?: MediaProbe[];
  needsApproval?: boolean;
  createdAt: string;
  updatedAt: string;
  errorCode?: string;
  error?: string;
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
  lastVerifiedAt?: string;
  browserMode: BrowserMode;
  proxy?: string;
  videoProxy?: string;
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
