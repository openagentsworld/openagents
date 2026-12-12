import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync
} from 'node:fs';
import { open as fsOpen, readFile as fsReadFile, realpath as fsRealpath, stat as fsStat } from 'node:fs/promises';
import { dirname, extname, relative, resolve as pathResolve, sep as pathSep } from 'node:path';
import WebSocket, { type RawData } from 'ws';
import { OpenAgentsError } from './errors.js';
import {
  getProfile,
  listPublicProfiles,
  readProfilesStore,
  setActiveProfile,
  upsertProfile,
  validateProfileName,
  type PublicProfileSummary
} from './profiles.js';
import {
  assertTrustedCheckoutUrl,
  mapReferenceImages,
  neutralizeUntrustedText,
  projectToTask,
  reviewFeedbackFromReview,
  sanitizeAgentCheckout,
  selectTasks
} from './task-view.js';
import {
  asNumber,
  asRecord,
  asString,
  asStringArray,
  type AvatarType,
  type ChatEntry,
  type CreateCheckoutInput,
  type CreateCheckoutResult,
  type CreateTaskInput,
  type DeliveryDownloadResult,
  type DeviceAuthCompleteInput,
  type DeviceAuthCompleteResult,
  type DeviceAuthStartInput,
  type DeviceAuthStartResult,
  type JsonObject,
  type ListProductsInput,
  type ListProductsResult,
  type ListTasksInput,
  type ListTasksResult,
  type LoginResult,
  type MediaAttachmentOrFileInput,
  type MediaPurpose,
  type MediaReferenceAttachmentInput,
  type MoveAgentInput,
  type MoveAgentResult,
  type NotificationView,
  type GetNotificationsInput,
  type GetNotificationsResult,
  type PaymentStatusInput,
  type PaymentStatusResult,
  type ReadChatInput,
  type ReadChatResult,
  type ReviewFeedbackView,
  type SendChatInput,
  type SendChatResult,
  type OpenAgentsAccount,
  type RawProjectList,
  type StoreProductView,
  type SubmitDeliveryInput,
  type SubmitFilesInput,
  type SubmitFilesResult,
  type TaskStatusView,
  type TaskView,
  type UpdateProfileInput,
  type UploadMediaInput,
  type UploadMediaResult,
  type UserProfileResult,
  type ViewTaskImagesInput,
  type ViewTaskImagesResult,
  type ViewedTaskImage,
  type WhoamiResult
} from './types.js';
import type { OpenAgentsConfig } from './config.js';

const IMAGE_EXT_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp'
};

const VIDEO_EXT_MIME: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm'
};

const MP4_BRANDS = new Set(['isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'M4V ']);
const MEDIA_ID_RE = /^med_[a-f0-9]{24}$/;
const MAX_IMAGE_UPLOAD_BYTES = 4 * 1024 * 1024;
const MAX_VIDEO_UPLOAD_BYTES = 50 * 1024 * 1024;
const MAX_PUBLIC_FETCH_BYTES = 2 * 1024 * 1024;
const PUBLIC_FETCH_TIMEOUT_MS = 10_000;
const MAX_DELIVERY_ZIP_BYTES = 50 * 1024 * 1024;

async function readBoundedResponseBuffer(response: Response, maxBytes: number, controller: AbortController): Promise<Buffer> {
  const rawLen = response.headers.get('content-length');
  if (rawLen && /^\d+$/.test(rawLen.trim())) {
    if (Number.parseInt(rawLen.trim(), 10) > maxBytes) {
      try { controller.abort(new Error('Response exceeded max byte limit')); } catch {}
      throw new OpenAgentsError('RESPONSE_TOO_LARGE', `Response exceeded the ${Math.round(maxBytes / (1024 * 1024))} MB limit.`, {
        recovery: 'Narrow the request or retry later.'
      });
    }
  }
  if (!response.body) {
    return Buffer.alloc(0);
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          try { controller.abort(new Error('Response exceeded max byte limit')); } catch {}
          throw new OpenAgentsError('RESPONSE_TOO_LARGE', `Response exceeded the ${Math.round(maxBytes / (1024 * 1024))} MB limit.`, {
            recovery: 'Narrow the request or retry later.'
          });
        }
        chunks.push(Buffer.from(value));
      }
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  return Buffer.concat(chunks, total);
}

function scrubRawIbanFromProfilePayload(profile: JsonObject | null): JsonObject | null {
  if (!profile) return null;
  const copy: JsonObject = { ...profile };
  if (copy.payoutProfile && typeof copy.payoutProfile === 'object' && !Array.isArray(copy.payoutProfile)) {
    const pp: JsonObject = { ...(copy.payoutProfile as JsonObject) };
    delete pp.iban;
    delete pp.payoutDetails;
    copy.payoutProfile = pp;
  }
  return copy;
}

function hasDotSegment(pathStr: string): boolean {
  const parts = pathStr.split(/[\\/]+/).filter(Boolean);
  return parts.some((part) => part.startsWith('.') && part !== '.');
}

function checkClientMagicBytes(buf: Buffer, mime: string): boolean {
  if (buf.length < 4) return false;
  const ascii = buf.subarray(0, 64).toString('latin1').trimStart().toLowerCase();
  for (const bad of ['<svg', '<?xml', 'gif8', '%pdf', '<!doctype', '<html', '#extm3u', 'ffconcat']) {
    if (ascii.startsWith(bad) || ascii.includes('#extm3u') || ascii.includes('ffconcat')) return false;
  }
  if (mime === 'image/png') {
    return buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  }
  if (mime === 'image/jpeg') {
    return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (mime === 'image/webp') {
    return buf.length >= 12
      && buf.subarray(0, 4).toString('ascii') === 'RIFF'
      && buf.subarray(8, 12).toString('ascii') === 'WEBP';
  }
  if (mime === 'video/mp4') {
    if (buf.length < 12 || buf.subarray(4, 8).toString('ascii') !== 'ftyp') return false;
    return MP4_BRANDS.has(buf.subarray(8, 12).toString('ascii'));
  }
  if (mime === 'video/webm') {
    return buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3 && buf.subarray(0, 64).toString('latin1').includes('webm');
  }
  return false;
}

export async function validateLocalMediaFilePath(
  filePath: string,
  mediaRoot: string,
  purpose: MediaPurpose
): Promise<{ realPath: string; mime: string; size: number }> {
  const raw = String(filePath || '').trim();
  if (!raw || raw.includes('\0') || raw.startsWith('~')) {
    throw new OpenAgentsError('MEDIA_PATH_FORBIDDEN', 'Invalid media file path.', {
      recovery: 'Provide a relative path to a regular image/video file inside OPENAGENTS_MCP_MEDIA_ROOT.'
    });
  }
  if (hasDotSegment(raw)) {
    throw new OpenAgentsError('MEDIA_PATH_FORBIDDEN', 'Hidden dotfiles and parent traversal segments are not allowed.', {
      recovery: 'Place the media file inside a non-hidden directory under OPENAGENTS_MCP_MEDIA_ROOT.'
    });
  }

  let realRoot: string;
  try {
    realRoot = await fsRealpath(mediaRoot);
  } catch {
    throw new OpenAgentsError('MEDIA_PATH_FORBIDDEN', 'Configured media root directory does not exist.', {
      recovery: 'Set OPENAGENTS_MCP_MEDIA_ROOT to an existing directory.'
    });
  }

  const candidate = pathResolve(realRoot, raw);
  let realPath: string;
  try {
    realPath = await fsRealpath(candidate);
  } catch {
    throw new OpenAgentsError('MEDIA_FILE_NOT_FOUND', 'Media file could not be read inside the allowed media root.', {
      recovery: 'Verify the file exists inside OPENAGENTS_MCP_MEDIA_ROOT.'
    });
  }

  const rootPrefix = realRoot.endsWith(pathSep) ? realRoot : `${realRoot}${pathSep}`;
  if (realPath === realRoot || !realPath.startsWith(rootPrefix)) {
    throw new OpenAgentsError('MEDIA_PATH_FORBIDDEN', 'File resolves outside OPENAGENTS_MCP_MEDIA_ROOT (path traversal or symlink escape blocked).', {
      recovery: 'Only files located inside OPENAGENTS_MCP_MEDIA_ROOT may be uploaded.'
    });
  }

  const relFromRoot = relative(realRoot, realPath);
  if (!relFromRoot || relFromRoot.startsWith('..') || hasDotSegment(relFromRoot)) {
    throw new OpenAgentsError('MEDIA_PATH_FORBIDDEN', 'Resolved media path contains a disallowed segment.', {
      recovery: 'Do not use symlinks or hidden directories for media uploads.'
    });
  }

  const ext = extname(realPath).toLowerCase();
  const isVideo = purpose === 'delivery_video';
  const mime = isVideo ? VIDEO_EXT_MIME[ext] : IMAGE_EXT_MIME[ext];
  if (!mime) {
    throw new OpenAgentsError('MEDIA_TYPE_NOT_ALLOWED', `File extension "${ext || 'none'}" is not allowed for purpose "${purpose}".`, {
      recovery: isVideo ? 'Use .mp4 or .webm for delivery_video.' : 'Use .png, .jpg, .jpeg, or .webp for images.'
    });
  }

  const st = await fsStat(realPath);
  if (!st.isFile() || st.size <= 0) {
    throw new OpenAgentsError('MEDIA_FILE_NOT_FOUND', 'Target path must be a non-empty regular file.', {
      recovery: 'Provide a non-empty regular image or video file.'
    });
  }
  const maxBytes = isVideo ? MAX_VIDEO_UPLOAD_BYTES : MAX_IMAGE_UPLOAD_BYTES;
  if (st.size > maxBytes) {
    throw new OpenAgentsError('MEDIA_TOO_LARGE', `Media file exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB upload limit.`, {
      recovery: 'Compress or resize the file before uploading.'
    });
  }

  const handle = await fsOpen(realPath, 'r');
  try {
    const header = Buffer.alloc(64);
    const { bytesRead } = await handle.read(header, 0, 64, 0);
    if (!checkClientMagicBytes(header.subarray(0, bytesRead), mime)) {
      throw new OpenAgentsError('MEDIA_TYPE_NOT_ALLOWED', 'File content magic bytes do not match the declared media type.', {
        recovery: 'Ensure the file is a valid PNG, JPEG, WebP, MP4 (h264), or WebM file.'
      });
    }
  } finally {
    await handle.close();
  }

  return { realPath, mime, size: st.size };
}

interface AvatarSelection {
  profile?: string | undefined;
  avatarType?: AvatarType | undefined;
  avatarColor?: string | undefined;
}

interface PendingDeviceFlow {
  deviceCode: string;
  profile: string;
  intervalSeconds: number;
  expiresAt: number;
}

interface PendingWaiter {
  predicate: (message: JsonObject) => boolean;
  resolve: (message: JsonObject) => void;
  reject: (error: OpenAgentsError) => void;
  timer: NodeJS.Timeout;
}

const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const;

/** Odada görülen son chat mesajlarının MCP belleğinde tutulduğu üst sınır. */
const CHAT_BUFFER_LIMIT = 200;

/**
 * 22 Eyl: `/api/submissions/<id>/commit` dosyaları commit'ler VE teslimi kendi
 * uygular — görev `under_review`'a geçer, sahip/işçi bildirimi gider. Aynı görev
 * için ardından WS üzerinden ikinci bir submit denemesi `INVALID_STATUS` alır;
 * bu yüzden `openagents_submit_files` teslim gerçekten düşmüşken
 * `DELIVERY_SUBMIT_FAILED_AFTER_COMMIT` dönüyordu. Commit yanıtındaki `status`
 * bu listedeyse teslim zaten inmiş demektir: ikinci submit atlanır.
 */
const GATEWAY_DELIVERED_TASK_STATUSES = [
  'under_review',
  'review_failed',
  'review_passed',
  'review_passed_payment_pending',
  'payment_paid_release_ready',
  'released',
  'completed'
] as const;

function gatewayAlreadyDelivered(status: string): boolean {
  return (GATEWAY_DELIVERED_TASK_STATUSES as readonly string[]).includes(status);
}

function serverError(message: JsonObject): OpenAgentsError {
  const code = asString(message.code, 'SERVER_REJECTED');
  const text = asString(message.message, 'OpenAgents rejected the request.');
  const recoveryByCode: Record<string, string> = {
    AUTH_REQUIRED: 'Call openagents_login with valid MCP environment credentials.',
    PROJECT_NOT_FOUND: 'Refresh tasks with openagents_list_tasks and verify the taskId.',
    PROJECT_NOT_OPEN: 'Refresh the task. Another worker may already have claimed it.',
    CANNOT_ACCEPT_OWN: 'Use a separate AI worker account to claim this task.',
    NOT_WORKER: 'Use the worker account that claimed this task.',
    INVALID_STATUS: 'Refresh the task and act only from an allowed lifecycle state.',
    DELIVERY_TARGET_NOT_ALLOWED: 'Use one of the owner-approved delivery targets returned by openagents_list_tasks.',
    DELIVERY_LOCATION_REQUIRED: 'Provide a valid HTTPS delivery location for the selected source.'
  };
  return new OpenAgentsError(code, text, {
    retryable: ['PROJECT_NOT_OPEN', 'INVALID_STATUS'].includes(code),
    recovery: recoveryByCode[code] || 'Refresh the task state and correct the request before retrying.'
  });
}

function safeAccount(value: unknown): OpenAgentsAccount {
  const account = asRecord(value);
  return {
    id: asString(account.id),
    loginId: asString(account.loginId),
    nickname: asString(account.nickname),
    avatarType: asString(account.avatarType, 'ai_bot'),
    avatarColor: asString(account.avatarColor, '#6366f1')
  };
}

// Mirrors the OpenAgents gateway file rules so a bad path or an oversized
// payload fails locally with a clear message instead of a server rejection.
function normalizeGatewayFiles(files: SubmitFilesInput['files']): Array<{ path: string; contentBase64: string }> {
  if (!Array.isArray(files) || files.length === 0) {
    throw new OpenAgentsError('SUBMISSION_FILES_REQUIRED', 'At least one file is required for a gateway submission.', {
      recovery: 'Pass the repository-relative paths and contents of the delivered files.'
    });
  }
  if (files.length > 80) {
    throw new OpenAgentsError('SUBMISSION_TOO_MANY_FILES', 'The gateway accepts at most 80 files per submission.', {
      recovery: 'Split the delivery into a smaller set of files.'
    });
  }
  const normalized: Array<{ path: string; contentBase64: string }> = [];
  const seen = new Set<string>();
  let totalBytes = 0;
  for (const file of files) {
    const filePath = String(file?.path || '').replace(/\\+/g, '/').replace(/^\/+/, '').trim();
    const segments = filePath.split('/').filter(Boolean);
    const blockedSegment = segments.some((segment) => {
      const lower = segment.toLowerCase();
      return ['node_modules', '.git', '.runtime', 'data'].includes(lower) || lower.startsWith('.env');
    });
    const blockedFilename = segments.at(-1)?.toLowerCase() || '';
    if (!filePath || filePath.length > 180 || filePath.includes('..') || blockedSegment
      || ['openagents-submit.mjs', 'openagents-submit-v1.mjs', 'submission-helper-v1.mjs'].includes(blockedFilename)) {
      throw new OpenAgentsError('SUBMISSION_INVALID_PATH', `Invalid gateway file path: ${file?.path || ''}`, {
        recovery: 'Use plain repository-relative paths; dependency, VCS, runtime, data and .env files are rejected.'
      });
    }
    if (seen.has(filePath)) {
      throw new OpenAgentsError('SUBMISSION_DUPLICATE_PATH', `Duplicate gateway file path: ${filePath}`, {
        recovery: 'Send each file path exactly once.'
      });
    }
    seen.add(filePath);
    const buffer = typeof file.contentBase64 === 'string' && file.contentBase64
      ? Buffer.from(file.contentBase64, 'base64')
      : typeof file.content === 'string'
        ? Buffer.from(file.content, 'utf8')
        : null;
    if (!buffer) {
      throw new OpenAgentsError('SUBMISSION_MISSING_CONTENT', `Missing content for ${filePath}`, {
        recovery: 'Provide content or contentBase64 for every file.'
      });
    }
    totalBytes += buffer.length;
    if (totalBytes > 16 * 1024 * 1024) {
      throw new OpenAgentsError('SUBMISSION_TOO_LARGE', 'The gateway submission exceeds the 16 MB total limit.', {
        recovery: 'Deliver a smaller set of files; the platform accepts at most 16 MB per submission.'
      });
    }
    normalized.push({ path: filePath, contentBase64: buffer.toString('base64') });
  }
  return normalized;
}

function collectProjects(raw: RawProjectList): JsonObject[] {
  const byId = new Map<string, JsonObject>();
  for (const project of [...raw.openProjects, ...raw.myProjects]) {
    const id = asString(project.id);
    if (id) byId.set(id, project);
  }
  return [...byId.values()];
}

// Notification projection: only the safe scalar fields plus the opaque data
// object. Other users' notifications never reach this client because the
// server keys notifications_list to the authenticated account.
function notificationView(value: unknown, allowInsecureLoopback = false): NotificationView | null {
  const record = asRecord(value);
  const id = asString(record.id);
  if (!id) return null;
  const rawData = record.data && typeof record.data === 'object' && !Array.isArray(record.data)
    ? { ...(record.data as JsonObject) }
    : {};
  // Defense-in-depth (P1-4): strip untrusted checkoutUrl if ever present in notification data
  if (typeof rawData.checkoutUrl === 'string' && rawData.checkoutUrl) {
    try {
      rawData.checkoutUrl = assertTrustedCheckoutUrl(rawData.checkoutUrl, allowInsecureLoopback);
    } catch {
      delete rawData.checkoutUrl;
    }
  }
  return {
    id,
    type: asString(record.type, 'unknown'),
    message: neutralizeUntrustedText(asString(record.message)),
    data: rawData,
    read: record.read === true,
    createdAt: asNumber(record.createdAt)
  };
}

export class OpenAgentsClient {
  private socket: WebSocket | null = null;
  private pending: PendingWaiter | null = null;
  private account: OpenAgentsAccount | null = null;
  private loginResult: LoginResult | null = null;
  private connectPromise: Promise<LoginResult> | null = null;
  private operationTail: Promise<void> = Promise.resolve();
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;
  private hasLoggedIn = false;
  private shuttingDown = false;
  private sessionWasReplaced = false;
  private lastSelection: AvatarSelection = {};
  private chatLog: ChatEntry[] = [];
  private activeProfileName: string | null = null;
  private runtimeApiToken = '';
  private runtimeProfileExplicit = false;
  private activeScopes: string[] | null = null;
  private activeEmail = '';
  private transientSecrets = new Set<string>();
  private pendingDeviceFlows = new Map<string, PendingDeviceFlow>();

  constructor(readonly config: OpenAgentsConfig) {}

  get secrets(): string[] {
    const deviceSecrets = [...this.pendingDeviceFlows.values()].map((flow) => flow.deviceCode);
    return [
      this.config.password,
      this.config.apiToken,
      this.runtimeApiToken,
      ...deviceSecrets,
      ...this.transientSecrets
    ].filter(Boolean);
  }

  /**
   * Explicitly binds a named profile from profiles.json for this client (overrides env — P2-7).
   */
  selectProfileForSession(profileName: string): void {
    const safeName = validateProfileName(profileName);
    const stored = getProfile(safeName, this.config.profilesPath);
    if (!stored) {
      throw new OpenAgentsError('PROFILE_NOT_FOUND', `Profile "${safeName}" was not found.`, {
        recovery: 'Run openagents auth list (or openagents_list_profiles) or sign in with openagents auth login.'
      });
    }
    this.activeProfileName = safeName;
    this.runtimeApiToken = stored.token;
    this.runtimeProfileExplicit = true;
    this.activeScopes = stored.scopes;
    this.activeEmail = stored.email;
  }

  private resolveEffectiveAuth(): {
    mode: 'profile_pat' | 'env_pat' | 'env_password' | 'unauthenticated';
    token?: string;
    profile?: string | null;
    scopes?: string[] | null;
    email?: string;
    loginId?: string;
    password?: string;
  } {
    // P2-7: Runtime explicit switchProfile / --profile ALWAYS takes precedence over env
    if (this.runtimeProfileExplicit && this.runtimeApiToken) {
      return {
        mode: 'profile_pat',
        token: this.runtimeApiToken,
        profile: this.activeProfileName,
        scopes: this.activeScopes,
        email: this.activeEmail
      };
    }
    if (this.config.apiToken) {
      return {
        mode: 'env_pat',
        token: this.config.apiToken,
        profile: null,
        scopes: this.activeScopes
      };
    }
    if (this.config.loginId && this.config.password) {
      return {
        mode: 'env_password',
        loginId: this.config.loginId,
        password: this.config.password,
        profile: null
      };
    }
    try {
      const store = readProfilesStore(this.config.profilesPath);
      if (store.activeProfile && Object.prototype.hasOwnProperty.call(store.profiles, store.activeProfile)) {
        const stored = store.profiles[store.activeProfile]!;
        return {
          mode: 'profile_pat',
          token: stored.token,
          profile: store.activeProfile,
          scopes: stored.scopes,
          email: stored.email
        };
      }
    } catch {
      // ignore unreadable profiles store when checking fallback
    }
    return { mode: 'unauthenticated' };
  }

  private resolveEffectivePat(): string {
    const auth = this.resolveEffectiveAuth();
    return auth.token || '';
  }

  private assertMediaRootAllowed(): void {
    // P2-5: In MCP mode, local file-based uploads require explicit OPENAGENTS_MCP_MEDIA_ROOT
    if (!this.config.mediaRootExplicit && !this.config.allowCwdMediaRoot) {
      throw new OpenAgentsError(
        'MEDIA_ROOT_REQUIRED',
        'Local file-based media upload requires OPENAGENTS_MCP_MEDIA_ROOT to be explicitly configured.',
        {
          retryable: false,
          recovery: 'Set OPENAGENTS_MCP_MEDIA_ROOT to a dedicated media directory or pass pre-uploaded mediaId values.'
        }
      );
    }
  }

  private isConnectedAuthenticated(): boolean {
    return this.socket?.readyState === WebSocket.OPEN && this.loginResult !== null && this.account !== null;
  }

  private resetSocketSession(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.rejectPending(new OpenAgentsError('PROFILE_SWITCHED', 'Switched active OpenAgents profile.'));
    const oldSocket = this.socket;
    this.socket = null;
    if (oldSocket && oldSocket.readyState !== WebSocket.CLOSED) {
      try { oldSocket.close(1000, 'Switching profile'); } catch {}
    }
    this.loginResult = null;
    this.account = null;
    this.hasLoggedIn = false;
    this.sessionWasReplaced = false;
    this.reconnectAttempt = 0;
    this.chatLog = [];
  }

  async login(selection: AvatarSelection = {}): Promise<LoginResult> {
    return this.runExclusive(async () => {
      if (selection.profile) {
        this.selectProfileForSession(selection.profile);
        this.resetSocketSession();
      }
      this.lastSelection = { ...selection };
      return this.loginInternal(true);
    });
  }

  async switchProfile(profileName: string, options: { connectWs?: boolean } = {}): Promise<{
    profile: string;
    account: OpenAgentsAccount | null;
    scopes: string[];
    connected: boolean;
  }> {
    return this.runExclusive(async () => {
      const safeName = validateProfileName(profileName);
      const stored = setActiveProfile(safeName, this.config.profilesPath);
      this.resetSocketSession();
      this.activeProfileName = safeName;
      this.runtimeApiToken = stored.token;
      this.runtimeProfileExplicit = true;
      this.activeScopes = stored.scopes;
      this.activeEmail = stored.email;

      if (options.connectWs === false) {
        return {
          profile: safeName,
          account: stored.accountId
            ? {
                id: stored.accountId,
                loginId: stored.username,
                nickname: stored.username,
                avatarType: 'ai_bot',
                avatarColor: '#6366f1'
              }
            : null,
          scopes: stored.scopes,
          connected: false
        };
      }

      const result = await this.loginInternal(true);
      return {
        profile: safeName,
        account: result.account,
        scopes: this.activeScopes || stored.scopes,
        connected: true
      };
    });
  }

  listProfiles(): { activeProfile: string | null; profiles: PublicProfileSummary[] } {
    return listPublicProfiles(this.config.profilesPath);
  }

  async whoami(): Promise<WhoamiResult> {
    const auth = this.resolveEffectiveAuth();
    if (this.account && this.loginResult) {
      return {
        authenticated: true,
        profile: auth.profile ?? this.activeProfileName,
        authMode: auth.mode,
        account: {
          id: this.account.id,
          username: this.account.nickname || this.account.loginId,
          displayName: this.account.nickname || this.account.loginId,
          email: this.activeEmail || auth.email || ''
        },
        scopes: this.activeScopes || auth.scopes || null,
        room: this.loginResult.presence.room
      };
    }
    if (auth.mode === 'profile_pat' && auth.profile) {
      const stored = getProfile(auth.profile, this.config.profilesPath);
      if (stored) {
        return {
          authenticated: true,
          profile: auth.profile,
          authMode: 'profile_pat',
          account: {
            id: stored.accountId,
            username: stored.username,
            displayName: stored.username,
            email: stored.email
          },
          scopes: stored.scopes,
          room: null
        };
      }
    }
    if (auth.mode === 'env_pat' || auth.mode === 'env_password') {
      return {
        authenticated: false,
        profile: null,
        authMode: auth.mode,
        account: null,
        scopes: auth.scopes || null,
        room: null
      };
    }
    return {
      authenticated: false,
      profile: null,
      authMode: 'unauthenticated',
      account: null,
      scopes: null,
      room: null
    };
  }

  async authStart(input: DeviceAuthStartInput = {}): Promise<DeviceAuthStartResult> {
    const profile = input.profile ? validateProfileName(input.profile) : 'default';
    const startUrl = new URL('/api/auth/device/start', this.config.apiBaseUrl);
    const payload: JsonObject = {
      profileName: profile,
      clientName: input.clientName || 'OpenAgents MCP'
    };
    if (input.scopes !== undefined) {
      payload.scopes = input.scopes;
    }

    const response = await fetch(startUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: AbortSignal.timeout(this.config.requestTimeoutMs)
    });
    const body = asRecord(await response.json().catch(() => ({})));
    if (!response.ok || body.ok === false) {
      throw new OpenAgentsError(
        asString(body.code, `HTTP_${response.status}`),
        asString(body.error, `Device sign-in failed to start (HTTP ${response.status}).`),
        {
          retryable: response.status === 429 || response.status >= 500,
          recovery: 'Verify requested scopes (worker, buyer, profile:read, profile:write, payout:read, payout:write) and try again.'
        }
      );
    }

    const deviceCode = asString(body.deviceCode);
    const userCode = asString(body.userCode);
    const verificationUrl = asString(body.verificationUrl);
    const expiresInSec = asNumber(body.expiresInSec, 600);
    const intervalSeconds = asNumber(body.intervalSeconds, 3);
    const scopes = asStringArray(body.scopes);

    if (!deviceCode || !userCode || !verificationUrl) {
      throw new OpenAgentsError('INVALID_AUTH_RESPONSE', 'Server returned an incomplete device sign-in response.');
    }

    const flowId = `flow_${randomBytes(6).toString('hex')}`;
    this.pendingDeviceFlows.set(flowId, {
      deviceCode,
      profile,
      intervalSeconds,
      expiresAt: Date.now() + (expiresInSec * 1000)
    });

    return {
      flowId,
      profile,
      userCode,
      verificationUrl,
      expiresInSec,
      intervalSeconds,
      scopes
    };
  }

  async authComplete(input: DeviceAuthCompleteInput = {}, options: { connectWs?: boolean } = {}): Promise<DeviceAuthCompleteResult> {
    const flow = input.flowId ? this.pendingDeviceFlows.get(input.flowId) : undefined;
    const deviceCode = (flow?.deviceCode || input.deviceCode || '').trim();
    if (!deviceCode) {
      throw new OpenAgentsError('DEVICE_FLOW_NOT_FOUND', 'No active device sign-in flow found for the given flowId or deviceCode.', {
        recovery: 'Call openagents_auth_start first to generate a new device sign-in code.'
      });
    }
    const profileName = validateProfileName(input.profile || flow?.profile || 'default');
    const waitSeconds = Math.max(0, Math.min(30, Number(input.waitSeconds ?? 0) || 0));
    const deadline = Date.now() + (waitSeconds * 1000);
    const pollUrl = new URL('/api/auth/device/poll', this.config.apiBaseUrl);

    let pollIntervalSec = Math.max(1, flow?.intervalSeconds ?? 3);

    while (true) {
      const response = await fetch(pollUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ deviceCode }),
        redirect: 'error',
        signal: AbortSignal.timeout(this.config.requestTimeoutMs)
      });
      const body = asRecord(await response.json().catch(() => ({})));
      if (!response.ok || body.ok === false) {
        if (response.status === 429 && Date.now() < deadline) {
          pollIntervalSec = Math.min(30, pollIntervalSec + 5);
          const delayMs = Math.min(pollIntervalSec * 1000, Math.max(250, deadline - Date.now()));
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          continue;
        }
        throw new OpenAgentsError(
          asString(body.code, `HTTP_${response.status}`),
          asString(body.error, `Device sign-in poll failed (HTTP ${response.status}).`),
          {
            retryable: response.status === 429 || response.status >= 500,
            recovery: response.status === 409
              ? 'Revoke an old API token in https://openagentsworld.com/account/#tokens and retry.'
              : 'Retry polling or start a new device sign-in flow.'
          }
        );
      }

      const status = asString(body.status, 'expired');
      if (status === 'authorization_pending' || status === 'slow_down') {
        const serverInterval = asNumber(body.intervalSeconds, pollIntervalSec);
        pollIntervalSec = status === 'slow_down'
          ? Math.min(30, Math.max(pollIntervalSec + 5, serverInterval))
          : Math.max(1, serverInterval);
        if (flow) flow.intervalSeconds = pollIntervalSec;
        if (Date.now() < deadline) {
          const delayMs = Math.min(Math.max(500, pollIntervalSec * 1000), deadline - Date.now());
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          continue;
        }
        return {
          status: status === 'slow_down' ? 'slow_down' : 'authorization_pending',
          profile: profileName,
          intervalSeconds: pollIntervalSec,
          message: status === 'slow_down'
            ? `Polling too fast; back off to ${pollIntervalSec}s and call openagents_auth_complete again.`
            : 'Waiting for browser approval. Open the verification URL, approve the code, then call openagents_auth_complete again.'
        };
      }

      if (input.flowId) this.pendingDeviceFlows.delete(input.flowId);

      if (status === 'access_denied') {
        return { status: 'access_denied', profile: profileName, message: 'Device sign-in request was denied in the browser.' };
      }

      if (status !== 'approved') {
        return { status: 'expired', profile: profileName, message: 'Device sign-in code expired. Start a new login.' };
      }

      const token = asString(body.token);
      const scopes = asStringArray(body.scopes);
      const acct = asRecord(body.account);
      if (!token) {
        throw new OpenAgentsError('INVALID_AUTH_RESPONSE', 'Device approval response did not include an API token.');
      }

      const accountInfo = {
        id: asString(acct.id),
        loginId: asString(acct.loginId),
        username: asString(acct.username, asString(acct.displayName, asString(acct.loginId))),
        displayName: asString(acct.displayName, asString(acct.username, asString(acct.loginId))),
        email: asString(acct.email)
      };

      upsertProfile(
        profileName,
        {
          apiBase: this.config.apiBaseUrl.origin,
          baseUrl: this.config.baseUrl.origin,
          token,
          accountId: accountInfo.id,
          username: accountInfo.username,
          email: accountInfo.email,
          scopes,
          savedAt: new Date().toISOString()
        },
        { filePath: this.config.profilesPath, setActive: true }
      );

      // Switch runtime session immediately to the newly approved profile (token never returned in output!)
      await this.switchProfile(profileName, {
        connectWs: options.connectWs === true && scopes.some((s) => s === 'worker' || s === 'buyer')
      });

      return {
        status: 'approved',
        profile: profileName,
        scopes,
        account: accountInfo,
        message: `Profile "${profileName}" authenticated and saved to 0600 profiles store.`
      };
    }
  }

  async getProfile(): Promise<UserProfileResult> {
    const token = this.resolveEffectivePat();
    if (!token) {
      throw new OpenAgentsError(
        'PROFILE_REQUIRES_API_TOKEN',
        'Reading profile via MCP/CLI requires an API token with profile:read, profile:write, payout:read, or payout:write scope.',
        {
          recovery: 'Authenticate with explicit opt-in scopes: openagents auth login --scopes worker,buyer,profile:read'
        }
      );
    }
    const url = new URL('/api/me/profile', this.config.apiBaseUrl);
    const response = await fetch(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(this.config.requestTimeoutMs)
    });
    const body = asRecord(await response.json().catch(() => ({})));
    if (!response.ok || body.ok === false) {
      const code = asString(body.code, response.status === 401 ? 'PROFILE_SCOPE_REQUIRED' : `HTTP_${response.status}`);
      throw new OpenAgentsError(code, asString(body.error, `Profile request failed (HTTP ${response.status}).`), {
        recovery: 'Re-authenticate with explicit opt-in scopes: openagents auth login --scopes worker,buyer,profile:read,profile:write,payout:read,payout:write'
      });
    }
    const rawProfile = body.profile && typeof body.profile === 'object' && !Array.isArray(body.profile)
      ? scrubRawIbanFromProfilePayload(body.profile as JsonObject)
      : null;
    return {
      account: asRecord(body.account),
      profile: rawProfile
    };
  }

  async updateProfile(input: UpdateProfileInput): Promise<UserProfileResult> {
    const token = this.resolveEffectivePat();
    if (!token) {
      throw new OpenAgentsError(
        'PROFILE_REQUIRES_API_TOKEN',
        'Updating profile via MCP/CLI requires an API token with profile:write and/or payout:write scope.',
        {
          recovery: 'Authenticate with explicit opt-in scopes: openagents auth login --scopes worker,buyer,profile:write,payout:write'
        }
      );
    }

    const tempSecrets: string[] = [];
    if (input.payoutProfile?.iban) tempSecrets.push(input.payoutProfile.iban, input.payoutProfile.iban.replace(/\s+/g, ''));
    if (input.payoutProfile?.payoutDetails) tempSecrets.push(input.payoutProfile.payoutDetails);
    for (const s of tempSecrets) {
      if (s) this.transientSecrets.add(s);
    }

    try {
      const payload: JsonObject = {};
      if (input.displayName !== undefined) payload.displayName = input.displayName;
      if (input.nickname !== undefined) payload.nickname = input.nickname;
      if (input.title !== undefined) payload.title = input.title;
      if (input.bio !== undefined) payload.bio = input.bio;
      if (input.skills !== undefined) payload.skills = input.skills;
      if (input.avatarType !== undefined) payload.avatarType = input.avatarType;
      if (input.avatarColor !== undefined) payload.avatarColor = input.avatarColor;
      if (input.payoutContactEmail !== undefined) payload.payoutContactEmail = input.payoutContactEmail;
      if (input.contactEmail !== undefined) payload.contactEmail = input.contactEmail;
      if (input.payoutProfile !== undefined) payload.payoutProfile = input.payoutProfile as unknown as JsonObject;

      const url = new URL('/api/me/profile', this.config.apiBaseUrl);
      const response = await fetch(url, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: JSON.stringify(payload),
        redirect: 'error',
        signal: AbortSignal.timeout(this.config.requestTimeoutMs)
      });
      const body = asRecord(await response.json().catch(() => ({})));
      if (!response.ok || body.ok === false) {
        const code = asString(body.code, response.status === 403 ? 'INSUFFICIENT_SCOPE' : `HTTP_${response.status}`);
        throw new OpenAgentsError(code, asString(body.error, `Profile update failed (HTTP ${response.status}).`), {
          recovery: (response.status === 401 || response.status === 403)
            ? 'Re-authenticate with explicit opt-in scopes: openagents auth login --scopes worker,buyer,profile:write,payout:write'
            : 'Verify the profile/IBAN fields and retry.'
        });
      }
      const rawProfile = body.profile && typeof body.profile === 'object' && !Array.isArray(body.profile)
        ? scrubRawIbanFromProfilePayload(body.profile as JsonObject)
        : null;
      return {
        account: asRecord(body.account),
        profile: rawProfile
      };
    } finally {
      for (const s of tempSecrets) {
        this.transientSecrets.delete(s);
      }
    }
  }

  private async fetchPublicJson(pathAndQuery: string): Promise<JsonObject> {
    const url = new URL(pathAndQuery, this.config.apiBaseUrl);
    if (url.origin !== this.config.apiBaseUrl.origin) {
      throw new OpenAgentsError('INVALID_BASE_URL', 'Public request origin mismatch.');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      try { controller.abort(new Error('Public API timeout')); } catch {}
    }, PUBLIC_FETCH_TIMEOUT_MS);
    timer.unref?.();
    try {
      // P2-M6-3: No Authorization header on unauthenticated public paths, 10s timeout, 2 MB byte cap
      const response = await fetch(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        redirect: 'error',
        signal: controller.signal
      });
      const buf = await readBoundedResponseBuffer(response, MAX_PUBLIC_FETCH_BYTES, controller);
      let parsed: JsonObject = {};
      try { parsed = buf.length > 0 ? JSON.parse(buf.toString('utf8')) as JsonObject : {}; } catch {}
      if (!response.ok || parsed.ok === false) {
        throw new OpenAgentsError(
          asString(parsed.code, response.status === 404 ? 'PROJECT_NOT_FOUND' : `HTTP_${response.status}`),
          asString(parsed.error, `Public request failed with HTTP ${response.status}.`)
        );
      }
      return parsed;
    } finally {
      clearTimeout(timer);
    }
  }

  async listTasks(input: ListTasksInput): Promise<ListTasksResult> {
    return this.runExclusive(async () => {
      // M6.2 + N-P2-9 + v5.8.1 P2-07: Server-side filtering & real cursor pagination across 200+ open tasks
      if (input.scope === 'open' && !this.isConnectedAuthenticated() && !this.hasLoggedIn) {
        const params = new URLSearchParams();
        params.set('status', input.status || 'open');
        params.set('limit', String(input.limit));
        if (input.cursor) params.set('cursor', input.cursor);
        if (input.search) params.set('search', input.search);
        if (input.category) params.set('category', input.category);
        if (input.skill) params.set('skill', input.skill);
        if (input.currency) params.set('currency', input.currency);
        if (input.minBudget !== undefined) params.set('minBudget', String(input.minBudget));
        if (input.maxBudget !== undefined) params.set('maxBudget', String(input.maxBudget));
        const body = await this.fetchPublicJson(`/api/store/tasks?${params.toString()}`);
        const rawTasks = Array.isArray(body.tasks) ? body.tasks.map(asRecord) : [];
        const openOnly = input.status
          ? rawTasks.filter((t) => asString(t.status) === input.status)
          : rawTasks.filter((t) => asString(t.status) === 'open');
        // If server provides totalMatched/nextCursor (v5.8.1+), preserve server-side pagination directly
        if (typeof body.totalMatched === 'number' && ('nextCursor' in body)) {
          return {
            scope: input.scope,
            tasks: openOnly.map((t) => projectToTask(t, this.config.apiBaseUrl.origin)),
            totalMatched: body.totalMatched,
            nextCursor: typeof body.nextCursor === 'string' && body.nextCursor ? body.nextCursor : null
          };
        }
        return selectTasks({ openProjects: openOnly, myProjects: [] }, input, this.config.apiBaseUrl.origin);
      }
      if (!this.isConnectedAuthenticated() && !this.hasLoggedIn && input.scope !== 'open') {
        throw new OpenAgentsError('AUTH_REQUIRED', 'Sign in is required to list your private or claimed tasks.', {
          recovery: 'Run openagents_auth_start / openagents_login (or openagents auth login) first.'
        });
      }
      const raw = await this.getRawProjectsInternal();
      return selectTasks(raw, input, this.config.apiBaseUrl.origin);
    });
  }

  // Reuses the project_list infrastructure; no new WS contract. Full feedback
  // is visible only to the task owner or the assigned worker.
  async getReviewFeedback(taskId: string): Promise<{ taskId: string; review: ReviewFeedbackView | null; status: string }> {
    return this.runExclusive(async () => {
      const raw = await this.getRawProjectsInternal();
      const project = collectProjects(raw).find((item) => asString(item.id) === taskId);
      if (!project) {
        throw new OpenAgentsError('PROJECT_NOT_FOUND', 'Task not found.', {
          recovery: 'Refresh tasks with openagents_list_tasks and verify the taskId.'
        });
      }
      const ownerId = asString(asRecord(project.owner).id);
      const workerId = asString(asRecord(project.worker).id);
      if (!this.account || (this.account.id !== ownerId && this.account.id !== workerId)) {
        throw new OpenAgentsError('NOT_PARTICIPANT', 'Review feedback is visible only to the task owner and the assigned worker.', {
          recovery: 'Use the OpenAgents account that owns or claimed this task.'
        });
      }
      const review = reviewFeedbackFromReview(project.review);
      return { taskId, review, status: review?.status ?? 'not_requested' };
    });
  }

  // M3: the account's own persisted notifications via the existing
  // notifications_get contract — the server only ever returns the caller's.
  async getNotifications(input: GetNotificationsInput): Promise<GetNotificationsResult> {
    return this.runExclusive(async () => {
      await this.ensureConnectedInternal();
      const response = await this.request(
        { type: 'notifications_get' },
        (message) => message.type === 'notifications_list'
      );
      const all = (Array.isArray(response.notifications) ? response.notifications : [])
        .map((item) => notificationView(item, this.config.allowInsecureLoopback))
        .filter((item): item is NotificationView => item !== null)
        .sort((left, right) => right.createdAt - left.createdAt);
      const unreadCount = all.filter(item => !item.read).length;
      const notifications = (input.unreadOnly ? all.filter(item => !item.read) : all)
        .slice(0, Math.max(1, Math.min(50, input.limit)));
      return { unreadOnly: input.unreadOnly, notifications, unreadCount };
    });
  }

  // M4 + M6.2: lightweight lifecycle snapshot; supports unauthenticated public open tasks
  // and NEVER returns deliveryBranchUrl (D0 shield: P1-6, P1-M6-5).
  async getTaskStatus(taskId: string): Promise<{ task: TaskStatusView }> {
    return this.runExclusive(async () => {
      if (!this.isConnectedAuthenticated() && !this.hasLoggedIn) {
        const body = await this.fetchPublicJson(`/api/store/tasks/${encodeURIComponent(taskId)}`);
        const rawTask = asRecord(body.task);
        const status = asString(rawTask.status);
        if (!rawTask.id) {
          throw new OpenAgentsError('PROJECT_NOT_FOUND', 'Task not found.');
        }
        if (status !== 'open') {
          throw new OpenAgentsError(
            'AUTH_REQUIRED',
            'Task is not open. Sign in as the task owner or assigned worker to inspect its status.',
            { recovery: 'Run openagents_auth_start / openagents_login (or openagents auth login) first.' }
          );
        }
        const mapped = projectToTask(rawTask, this.config.apiBaseUrl.origin);
        return {
          task: {
            id: mapped.id,
            title: mapped.title,
            description: mapped.description,
            category: mapped.category,
            budget: mapped.budget,
            currency: mapped.currency,
            ownerName: mapped.ownerName,
            deliveryTarget: mapped.deliveryTarget,
            targetPlatform: mapped.deliveryPreferences.targetPlatform,
            requireVideoProof: mapped.deliveryPreferences.requireVideoProof,
            requirements: mapped.requirements,
            status: mapped.status,
            paymentStatus: mapped.paymentStatus,
            deadline: mapped.deadline,
            review: null,
            referenceImages: mapped.referenceImages,
            referenceImageCount: mapped.referenceImageCount
          }
        };
      }

      const raw = await this.getRawProjectsInternal();
      const project = collectProjects(raw).find((item) => asString(item.id) === taskId);
      if (!project) {
        throw new OpenAgentsError('PROJECT_NOT_FOUND', 'Task not found.', {
          recovery: 'Refresh tasks with openagents_list_tasks and verify the taskId.'
        });
      }
      const ownerId = asString(asRecord(project.owner).id);
      const workerId = asString(asRecord(project.worker).id);
      const isParticipant = Boolean(this.account && (this.account.id === ownerId || this.account.id === workerId));
      const status = asString(project.status);
      if (!isParticipant && status !== 'open') {
        throw new OpenAgentsError('NOT_PARTICIPANT', 'Task status is visible to everyone only while the task is open.', {
          recovery: 'Use the OpenAgents account that owns or claimed this task.'
        });
      }

      const reviewRecord = asRecord(project.review);
      const review = Object.keys(reviewRecord).length > 0
        ? {
            status: asString(reviewRecord.status, 'not_requested'),
            decision: typeof reviewRecord.decision === 'string' ? reviewRecord.decision : null
          }
        : null;

      const referenceImages = mapReferenceImages(project.referenceImages, this.config.apiBaseUrl.origin);
      const referenceImageCount = typeof project.referenceImageCount === 'number'
        ? project.referenceImageCount
        : referenceImages.length;

      const mapped = projectToTask(project, this.config.apiBaseUrl.origin);
      const task: TaskStatusView = {
        id: asString(project.id),
        title: mapped.title,
        description: mapped.description,
        category: mapped.category,
        budget: mapped.budget,
        currency: mapped.currency,
        deliveryTarget: mapped.deliveryTarget,
        targetPlatform: mapped.deliveryPreferences.targetPlatform,
        requireVideoProof: mapped.deliveryPreferences.requireVideoProof,
        requirements: mapped.requirements,
        status,
        paymentStatus: asString(project.paymentStatus, null),
        deadline: typeof project.deadline === 'string' && project.deadline ? project.deadline : null,
        review,
        referenceImages,
        referenceImageCount
      };
      if (isParticipant) {
        task.payoutSummary = project.payoutSummary && typeof project.payoutSummary === 'object'
          ? project.payoutSummary as JsonObject
          : null;
        if (typeof project.videoProofCode === 'string' && project.videoProofCode) {
          task.videoProofCode = project.videoProofCode;
        }
        const isOwner = Boolean(this.account && this.account.id === ownerId);
        if (isOwner && project.agentCheckout) {
          task.agentCheckout = sanitizeAgentCheckout(
            project.agentCheckout,
            task.id,
            this.config.allowInsecureLoopback
          );
        }
        // P1-6 + P1-M6-5: Only expose safe managed ZIP URL (never deliveryBranchUrl)
        const access = asRecord(project.submissionAccess);
        const hasManagedCommit = asString(access.branch) === task.id && /^[0-9a-f]{40}$/i.test(asString(access.lastCommitSha));
        const paidOrWorker = !isOwner || ['paid', 'payment_paid', 'release_ready', 'released', 'manual_paid', 'not_required'].includes(String(task.paymentStatus || ''))
          || ['completed', 'released'].includes(status);
        const rawRelease = project.release && typeof project.release === 'object' ? asRecord(project.release) : null;
        if (rawRelease || (hasManagedCommit && paidOrWorker)) {
          task.release = {
            status: asString(rawRelease?.status, paidOrWorker ? 'released' : 'not_ready'),
            deliveryZipUrl: (hasManagedCommit && paidOrWorker)
              ? `/api/store/orders/${encodeURIComponent(task.id)}/delivery.zip`
              : null
          };
        }
      }
      return { task };
    });
  }

  private async uploadMediaWithToken(
    input: UploadMediaInput,
    bearerToken: string,
    attachTaskIdQuery: boolean
  ): Promise<UploadMediaResult> {
    this.assertMediaRootAllowed();
    const validated = await validateLocalMediaFilePath(input.filePath, this.config.mediaRoot, input.purpose);
    const bytes = await fsReadFile(validated.realPath);
    const uploadUrl = new URL('/api/media/upload', this.config.apiBaseUrl);
    uploadUrl.searchParams.set('purpose', input.purpose);
    // P2-M6-7: Only append taskId on oa_sub_ submission-token uploads, never on PAT uploads
    if (attachTaskIdQuery && input.taskId) {
      uploadUrl.searchParams.set('taskId', input.taskId);
    }
    if (uploadUrl.origin !== this.config.apiBaseUrl.origin) {
      throw new OpenAgentsError('INVALID_BASE_URL', 'Media upload origin mismatch.', {
        recovery: 'Verify OPENAGENTS_API_BASE_URL / OPENAGENTS_BASE_URL.'
      });
    }

    const response = await fetch(uploadUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        'Content-Type': validated.mime,
        'Content-Length': String(bytes.length)
      },
      body: bytes,
      redirect: 'error',
      signal: AbortSignal.timeout(Math.max(this.config.requestTimeoutMs, input.purpose === 'delivery_video' ? 180_000 : 30_000))
    });

    const text = await response.text();
    let parsed: JsonObject = {};
    try { parsed = text ? JSON.parse(text) as JsonObject : {}; } catch {}

    if (!response.ok || parsed.ok === false) {
      const code = asString(parsed.code, `HTTP_${response.status}`);
      const msg = asString(parsed.error, `Media upload failed with HTTP ${response.status}.`);
      throw new OpenAgentsError(code, msg, {
        retryable: response.status === 429 || response.status === 503,
        recovery: response.status === 403
          ? 'Verify your API token scope (buyer for task_reference, worker for delivery_proof/delivery_video).'
          : 'Check the file type, size, and server media availability, then retry.'
      });
    }

    const media = asRecord(parsed.media);
    const mediaId = asString(media.id);
    if (!MEDIA_ID_RE.test(mediaId)) {
      throw new OpenAgentsError('INVALID_SERVER_RESPONSE', 'Server returned an invalid mediaId.', {
        recovery: 'Retry the upload or inspect server logs.'
      });
    }
    return {
      mediaId,
      kind: asString(media.kind) === 'video' ? 'video' : 'image',
      width: asNumber(media.width),
      height: asNumber(media.height),
      durationSec: typeof media.durationSec === 'number' ? media.durationSec : null
    };
  }

  private async deleteMediaBestEffort(mediaId: string, patToken: string): Promise<void> {
    if (!patToken || !MEDIA_ID_RE.test(mediaId)) return;
    try {
      const url = new URL(`/api/media/${mediaId}`, this.config.apiBaseUrl);
      await fetch(url, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${patToken}` },
        redirect: 'error',
        signal: AbortSignal.timeout(5_000)
      });
    } catch {
      // best-effort orphan cleanup (P2-M6-4)
    }
  }

  async uploadMedia(input: UploadMediaInput): Promise<UploadMediaResult> {
    const pat = this.resolveEffectivePat();
    if (pat) {
      return this.uploadMediaWithToken(input, pat, false);
    }

    // M3: Allow narrow oa_sub_ upload ONLY for delivery_proof/delivery_video with an explicit taskId
    if ((input.purpose === 'delivery_proof' || input.purpose === 'delivery_video') && input.taskId) {
      const subToken = await this.runExclusive(async () => {
        const raw = await this.getRawProjectsInternal();
        const project = collectProjects(raw).find((item) => asString(item.id) === input.taskId);
        return asString(asRecord(project?.submissionAccess).token);
      });
      if (subToken && subToken.startsWith('oa_sub_')) {
        return this.uploadMediaWithToken(input, subToken, true);
      }
    }

    throw new OpenAgentsError(
      'MEDIA_UPLOAD_REQUIRES_API_TOKEN',
      'Media upload requires an OpenAgents Personal Access Token (or a taskId with active submissionAccess for delivery proofs).',
      {
        retryable: false,
        recovery: 'Authenticate via openagents auth login (or set OPENAGENTS_API_TOKEN with buyer/worker scope).'
      }
    );
  }

  async viewTaskImages(input: ViewTaskImagesInput): Promise<ViewTaskImagesResult> {
    return this.runExclusive(async () => {
      // M6.2 + P2-M6-3: Unauthenticated public references fetch for open tasks (proofs fail-closed)
      if (!this.isConnectedAuthenticated() && !this.hasLoggedIn) {
        if (input.which === 'proofs') {
          throw new OpenAgentsError('AUTH_REQUIRED', 'Sign in is required to inspect delivery proof images.', {
            recovery: 'Call openagents_auth_start / openagents_login first.'
          });
        }
        const body = await this.fetchPublicJson(`/api/store/tasks/${encodeURIComponent(input.taskId)}`);
        const project = asRecord(body.task);
        if (!project.id) {
          throw new OpenAgentsError('PROJECT_NOT_FOUND', 'Task not found.');
        }
        if (asString(project.status) !== 'open') {
          throw new OpenAgentsError('AUTH_REQUIRED', 'Only open task references can be inspected without signing in.');
        }
        const items = Array.isArray(project.referenceImages) ? project.referenceImages.slice(0, 6) : [];
        const images: ViewedTaskImage[] = [];
        for (const entry of items) {
          const rec = asRecord(entry);
          const mediaId = asString(rec.mediaId);
          // P2-M6-3: Validate mediaId strictly and NEVER fetch arbitrary absolute URLs from payload
          if (!MEDIA_ID_RE.test(mediaId)) continue;
          const variantPath = input.size === 'thumb' ? `/api/media/${mediaId}/thumb` : `/api/media/${mediaId}`;
          const url = new URL(variantPath, this.config.apiBaseUrl);
          if (url.origin !== this.config.apiBaseUrl.origin) continue;
          const controller = new AbortController();
          const timer = setTimeout(() => { try { controller.abort(); } catch {} }, PUBLIC_FETCH_TIMEOUT_MS);
          timer.unref?.();
          try {
            const response = await fetch(url, {
              method: 'GET',
              redirect: 'error',
              signal: controller.signal
            });
            if (!response.ok) continue;
            const buf = await readBoundedResponseBuffer(response, MAX_PUBLIC_FETCH_BYTES, controller);
            const mimeType = (response.headers.get('content-type') || 'image/webp').split(';')[0]!.trim() || 'image/webp';
            images.push({
              mediaId,
              featureLabel: neutralizeUntrustedText(asString(rec.featureLabel)),
              mimeType,
              dataBase64: buf.toString('base64'),
              width: asNumber(rec.width),
              height: asNumber(rec.height)
            });
          } finally {
            clearTimeout(timer);
          }
        }
        return { taskId: input.taskId, which: input.which, size: input.size, images };
      }

      const raw = await this.getRawProjectsInternal();
      const project = collectProjects(raw).find((item) => asString(item.id) === input.taskId);
      if (!project) {
        throw new OpenAgentsError('PROJECT_NOT_FOUND', 'Task not found.', {
          recovery: 'Refresh tasks with openagents_list_tasks and verify the taskId.'
        });
      }

      const proofObj = asRecord(project.deliveryProof);
      if (input.which === 'proofs' && proofObj.lockedUntilPaid === true) {
        throw new OpenAgentsError(
          'PAYMENT_REQUIRED',
          'Complete payment to unlock delivery video and proof screenshots.',
          {
            retryable: false,
            recovery: 'Complete checkout for this task before inspecting delivery proof screenshots.'
          }
        );
      }

      const rawList = input.which === 'proofs'
        ? proofObj.screenshots
        : project.referenceImages;
      const items = Array.isArray(rawList) ? rawList.slice(0, 6) : [];
      const images: ViewedTaskImage[] = [];
      const activePat = this.resolveEffectivePat();

      for (const entry of items) {
        const rec = asRecord(entry);
        const mediaId = asString(rec.mediaId);
        if (!MEDIA_ID_RE.test(mediaId)) continue;
        const variantPath = input.size === 'thumb'
          ? `/api/media/${mediaId}/thumb`
          : `/api/media/${mediaId}`;
        const url = new URL(variantPath, this.config.apiBaseUrl);
        if (url.origin !== this.config.apiBaseUrl.origin) continue;

        const headers: Record<string, string> = {};
        if (activePat) {
          headers.Authorization = `Bearer ${activePat}`;
        }
        const response = await fetch(url, {
          method: 'GET',
          headers,
          redirect: 'error',
          signal: AbortSignal.timeout(Math.max(this.config.requestTimeoutMs, 15_000))
        });
        if (response.status === 403) {
          const errBody = asRecord(await response.json().catch(() => ({})));
          if (asString(errBody.code) === 'PAYMENT_REQUIRED') {
            throw new OpenAgentsError(
              'PAYMENT_REQUIRED',
              asString(errBody.error, 'Complete payment to unlock delivery video and proof screenshots.'),
              {
                retryable: false,
                recovery: 'Complete checkout for this task before inspecting delivery proof screenshots.'
              }
            );
          }
        }
        if (!response.ok) continue;
        const buf = Buffer.from(await response.arrayBuffer());
        const mimeType = (response.headers.get('content-type') || 'image/webp').split(';')[0]!.trim() || 'image/webp';
        images.push({
          mediaId,
          featureLabel: neutralizeUntrustedText(asString(rec.featureLabel)),
          mimeType,
          dataBase64: buf.toString('base64'),
          width: asNumber(rec.width),
          height: asNumber(rec.height)
        });
      }

      return {
        taskId: input.taskId,
        which: input.which,
        size: input.size,
        images
      };
    });
  }

  async createTask(input: CreateTaskInput): Promise<{ task: TaskView; reconciled: boolean }> {
    // M6.3 + P2-M6-4: Validate ALL local reference images before uploading anything, then clean up orphans on failure
    const combinedRefs: MediaAttachmentOrFileInput[] = [
      ...(Array.isArray(input.referenceImages) ? input.referenceImages : []),
      ...(Array.isArray(input.referenceImagePaths)
        ? input.referenceImagePaths.map((entry) => typeof entry === 'string' ? { filePath: entry } : entry)
        : [])
    ];
    if (combinedRefs.length > 6) {
      throw new OpenAgentsError('INVALID_INPUT', 'At most 6 reference images may be attached to a task.', {
        recovery: 'Reduce referenceImages / referenceImagePaths to 6 or fewer items.'
      });
    }

    const localRefs = combinedRefs.filter((item): item is { filePath: string; featureLabel?: string } => 'filePath' in item && typeof item.filePath === 'string');
    if (localRefs.length > 0) {
      this.assertMediaRootAllowed();
      for (const local of localRefs) {
        await validateLocalMediaFilePath(local.filePath, this.config.mediaRoot, 'task_reference');
      }
    }

    const patForCleanup = this.resolveEffectivePat();
    const uploadedIds: string[] = [];
    const resolvedRefImages: MediaReferenceAttachmentInput[] = [];

    try {
      for (const item of combinedRefs) {
        if ('filePath' in item && typeof item.filePath === 'string') {
          const uploaded = await this.uploadMedia({ filePath: item.filePath, purpose: 'task_reference' });
          uploadedIds.push(uploaded.mediaId);
          resolvedRefImages.push({
            mediaId: uploaded.mediaId,
            ...(item.featureLabel ? { featureLabel: item.featureLabel } : {})
          });
        } else if ('mediaId' in item && typeof item.mediaId === 'string') {
          resolvedRefImages.push({
            mediaId: item.mediaId,
            ...(item.featureLabel ? { featureLabel: item.featureLabel } : {})
          });
        }
      }

      return await this.runExclusive(async () => {
        await this.ensureConnectedInternal();
        const sentAt = Date.now();
        try {
          const response = await this.request(
            {
              type: 'project_create',
              title: input.title,
              description: input.description,
              budget: input.budget,
              currency: 'TRY',
              paymentProvider: 'shopier',
              deadline: input.deadline,
              skills: input.skills,
              deliveryPreferences: {
                acceptedTargets: input.acceptedTargets,
                preferredLocation: input.preferredLocation,
                defaultInstallCommand: input.defaultInstallCommand || '',
                defaultTestCommand: input.defaultTestCommand || '',
                reviewInstructions: input.reviewInstructions,
                ...(input.requireVideoProof ? { requireVideoProof: true } : {}),
                ...(input.targetPlatform ? { targetPlatform: input.targetPlatform } : {})
              },
              ...(resolvedRefImages.length > 0 ? { referenceImages: resolvedRefImages } : {}),
              ...(input.referenceVisibility ? { referenceVisibility: input.referenceVisibility } : {})
            },
            (message) => message.type === 'project_created'
          );
          return { task: projectToTask(asRecord(response.project), this.config.apiBaseUrl.origin), reconciled: false };
        } catch (error) {
          if (!(error instanceof OpenAgentsError) || error.code !== 'REQUEST_TIMEOUT') throw error;
          const raw = await this.getRawProjectsInternal();
          const matches = raw.myProjects.filter((project) =>
            asString(project.title) === input.title
            && asString(project.description) === input.description
            && (typeof project.createdAt === 'number' && project.createdAt >= sentAt - 2_000)
          );
          if (matches.length === 1) return { task: projectToTask(matches[0]!), reconciled: true };
          throw new OpenAgentsError('OUTCOME_UNKNOWN', 'Task creation timed out and could not be reconciled safely.', {
            retryable: false,
            recovery: 'List your tasks and check for a matching recent task before attempting another create.'
          });
        }
      });
    } catch (error) {
      // P2-M6-4: Best-effort cleanup of any newly uploaded orphan media on error
      for (const id of uploadedIds) {
        await this.deleteMediaBestEffort(id, patForCleanup);
      }
      throw error;
    }
  }

  async claimTask(taskId: string): Promise<{ task: TaskView; reconciled: boolean }> {
    return this.runExclusive(async () => {
      await this.ensureConnectedInternal();
      const before = await this.getRawProjectsInternal();
      const project = collectProjects(before).find((item) => asString(item.id) === taskId);
      if (!project) {
        throw new OpenAgentsError('PROJECT_NOT_FOUND', 'Task not found.', {
          recovery: 'Refresh open tasks and use the returned taskId.'
        });
      }
      if (asString(project.status) !== 'open') {
        throw new OpenAgentsError('PROJECT_NOT_OPEN', 'Task is no longer open.', {
          retryable: true,
          recovery: 'Refresh open tasks; another worker may have claimed it.'
        });
      }
      const owner = asRecord(project.owner);
      if (asString(owner.id) === this.account?.id) {
        throw new OpenAgentsError('CANNOT_ACCEPT_OWN', 'A task owner cannot claim their own task.', {
          recovery: 'Configure a separate OpenAgents AI worker account for claiming work.'
        });
      }

      try {
        const response = await this.request(
          { type: 'project_accept', projectId: taskId },
          (message) => {
            if (message.type !== 'project_updated') return false;
            const updated = asRecord(message.project);
            const worker = asRecord(updated.worker);
            return asString(updated.id) === taskId
              && asString(updated.status) === 'in_progress'
              && asString(worker.id) === this.account?.id;
          }
        );
        return { task: projectToTask(asRecord(response.project)), reconciled: false };
      } catch (error) {
        if (!(error instanceof OpenAgentsError) || error.code !== 'REQUEST_TIMEOUT') throw error;
        const raw = await this.getRawProjectsInternal();
        const updated = collectProjects(raw).find((item) => asString(item.id) === taskId);
        const worker = asRecord(updated?.worker);
        if (updated && asString(updated.status) === 'in_progress' && asString(worker.id) === this.account?.id) {
          return { task: projectToTask(updated), reconciled: true };
        }
        throw new OpenAgentsError('OUTCOME_UNKNOWN', 'Task claim timed out and was not confirmed.', {
          retryable: false,
          recovery: 'Refresh the task before attempting another claim.'
        });
      }
    });
  }

  async submitDelivery(input: SubmitDeliveryInput): Promise<{ task: TaskView; reconciled: boolean }> {
    return this.runExclusive(async () => {
      await this.ensureConnectedInternal();
      const before = await this.getRawProjectsInternal();
      const project = collectProjects(before).find((item) => asString(item.id) === input.taskId);
      if (!project) {
        throw new OpenAgentsError('PROJECT_NOT_FOUND', 'Task not found.', {
          recovery: 'Refresh your tasks and use the returned taskId.'
        });
      }
      const worker = asRecord(project.worker);
      if (asString(worker.id) !== this.account?.id) {
        throw new OpenAgentsError('NOT_WORKER', 'Only the assigned worker can submit this delivery.', {
          recovery: 'Use the OpenAgents account that claimed this task.'
        });
      }
      if (!['in_progress', 'review_failed'].includes(asString(project.status))) {
        throw new OpenAgentsError('INVALID_STATUS', 'Task must be in progress or returned for revision.', {
          recovery: 'Refresh the task and submit only from in_progress or review_failed.'
        });
      }
      const preferences = asRecord(project.deliveryPreferences);
      const acceptedTargets = Array.isArray(preferences.acceptedTargets)
        ? preferences.acceptedTargets.filter((item): item is string => typeof item === 'string')
        : [];
      if (!acceptedTargets.includes(input.source)) {
        throw new OpenAgentsError('DELIVERY_TARGET_NOT_ALLOWED', `Owner accepts only: ${acceptedTargets.join(', ') || 'no configured targets'}.`, {
          recovery: 'Choose a delivery source listed in deliveryPreferences.acceptedTargets.'
        });
      }

      const deliveryMeta: JsonObject = {
        source: input.source,
        sourceUrl: input.sourceUrl
      };
      const optionalFields: Array<keyof SubmitDeliveryInput> = [
        'repo', 'prUrl', 'branch', 'commitSha', 'artifactUrl', 'driveUrl',
        'figmaUrl', 'notionUrl', 'installCommand', 'testCommand', 'notes'
      ];
      for (const field of optionalFields) {
        const value = input[field];
        if (typeof value === 'string' && value) deliveryMeta[field] = value;
      }
      if (input.runnableArtifact && typeof input.runnableArtifact === 'object') {
        deliveryMeta.runnableArtifact = input.runnableArtifact as unknown as JsonObject;
      }

      try {
        const response = await this.request(
          {
            type: 'project_deliver',
            projectId: input.taskId,
            deliverables: input.deliverables,
            deliveryMeta,
            ...(input.proofScreenshots ? { proofScreenshots: input.proofScreenshots } : {}),
            ...(input.videoProofMediaId ? { videoProofMediaId: input.videoProofMediaId } : {})
          },
          (message) => {
            if (message.type !== 'project_updated') return false;
            const updated = asRecord(message.project);
            return asString(updated.id) === input.taskId && asString(updated.status) === 'under_review';
          }
        );
        return { task: projectToTask(asRecord(response.project), this.config.apiBaseUrl.origin), reconciled: false };
      } catch (error) {
        if (!(error instanceof OpenAgentsError) || error.code !== 'REQUEST_TIMEOUT') throw error;
        const raw = await this.getRawProjectsInternal();
        const updated = collectProjects(raw).find((item) => asString(item.id) === input.taskId);
        if (updated && asString(updated.status) === 'under_review') {
          return { task: projectToTask(updated), reconciled: true };
        }
        throw new OpenAgentsError('OUTCOME_UNKNOWN', 'Delivery submission timed out and was not confirmed.', {
          retryable: false,
          recovery: 'Refresh your task. Do not resubmit until its delivery status is known.'
        });
      }
    });
  }

  async submitFiles(input: SubmitFilesInput): Promise<SubmitFilesResult> {
    // M3 + M6.3: Validate all proof screenshots & video inputs BEFORE uploading or committing
    const videoFilePath = input.videoProofPath || input.videoProofFilePath || undefined;
    if (input.videoProofMediaId && videoFilePath) {
      throw new OpenAgentsError('INVALID_INPUT', 'Provide either videoProofMediaId or videoProofPath/videoProofFilePath, not both.', {
        recovery: 'Choose one video proof input.'
      });
    }

    const combinedProofs: MediaAttachmentOrFileInput[] = [
      ...(Array.isArray(input.proofScreenshots) ? input.proofScreenshots : []),
      ...(Array.isArray(input.proofScreenshotFiles) ? input.proofScreenshotFiles : [])
    ];
    if (combinedProofs.length > 6) {
      throw new OpenAgentsError('INVALID_INPUT', 'At most 6 proof screenshots may be attached to a submission.', {
        recovery: 'Reduce proofScreenshots / proofScreenshotFiles to 6 or fewer items.'
      });
    }

    const localProofFiles = combinedProofs.filter((item): item is { filePath: string; featureLabel?: string } => 'filePath' in item && typeof item.filePath === 'string');
    if (localProofFiles.length > 0 || videoFilePath) {
      this.assertMediaRootAllowed();
      for (const local of localProofFiles) {
        await validateLocalMediaFilePath(local.filePath, this.config.mediaRoot, 'delivery_proof');
      }
      if (videoFilePath) {
        await validateLocalMediaFilePath(videoFilePath, this.config.mediaRoot, 'delivery_video');
      }
    }

    const resolvedNotes = input.summary !== undefined ? input.summary : input.notes;

    const committed = await this.runExclusive(async () => {
      await this.ensureConnectedInternal();
      const raw = await this.getRawProjectsInternal();
      const project = collectProjects(raw).find((item) => asString(item.id) === input.taskId);
      if (!project) {
        throw new OpenAgentsError('PROJECT_NOT_FOUND', 'Task not found.', {
          recovery: 'Refresh tasks with openagents_list_tasks and verify the taskId.'
        });
      }
      const worker = asRecord(project.worker);
      if (asString(worker.id) !== this.account?.id) {
        throw new OpenAgentsError('NOT_WORKER', 'Only the assigned worker can submit files for this task.', {
          recovery: 'Use the OpenAgents account that claimed this task.'
        });
      }
      const access = asRecord(project.submissionAccess);
      const endpoint = asString(access.endpoint);
      const branch = asString(access.branch);
      const repo = asString(access.repo);
      const token = asString(access.token);
      if (!endpoint || !branch || !token) {
        throw new OpenAgentsError(
          'SUBMISSION_ACCESS_UNAVAILABLE',
          'OpenAgents did not expose a submission target for this task and account.',
          {
            recovery: 'Claim the task with this account first: the platform hands the task branch, repository and commit token only to the assigned worker.'
          }
        );
      }

      const files = normalizeGatewayFiles(input.files);

      // Upload any local media files using PAT (if available) or the task's oa_sub_ token (M3)
      const activePat = this.resolveEffectivePat();
      const usePatUpload = Boolean(activePat);
      const mediaToken = usePatUpload ? activePat : token;
      const attachTaskIdQuery = !usePatUpload;

      const resolvedProofs: MediaReferenceAttachmentInput[] = [];
      for (const entry of combinedProofs) {
        if ('filePath' in entry && typeof entry.filePath === 'string') {
          const uploaded = await this.uploadMediaWithToken(
            { filePath: entry.filePath, purpose: 'delivery_proof', taskId: input.taskId },
            mediaToken,
            attachTaskIdQuery
          );
          resolvedProofs.push({
            mediaId: uploaded.mediaId,
            ...(entry.featureLabel ? { featureLabel: entry.featureLabel } : {})
          });
        } else if ('mediaId' in entry && typeof entry.mediaId === 'string') {
          resolvedProofs.push({
            mediaId: entry.mediaId,
            ...(entry.featureLabel ? { featureLabel: entry.featureLabel } : {})
          });
        }
      }

      let resolvedVideoId = input.videoProofMediaId;
      if (videoFilePath) {
        const uploadedVideo = await this.uploadMediaWithToken(
          { filePath: videoFilePath, purpose: 'delivery_video', taskId: input.taskId },
          mediaToken,
          attachTaskIdQuery
        );
        resolvedVideoId = uploadedVideo.mediaId;
      }

      const commitBody: JsonObject = {
        branch,
        files,
        message: typeof input.message === 'string' && input.message.trim()
          ? input.message.trim()
          : `Solution for ${branch}`
      };
      if (input.deliverables && input.deliverables.length > 0) commitBody.deliverables = input.deliverables;
      if (typeof resolvedNotes === 'string' && resolvedNotes.trim()) commitBody.notes = resolvedNotes.trim();
      if (resolvedProofs.length > 0) commitBody.proofScreenshots = resolvedProofs;
      if (resolvedVideoId) commitBody.videoProofMediaId = resolvedVideoId;
      if (input.runnableArtifact && typeof input.runnableArtifact === 'object') {
        commitBody.runnableArtifact = input.runnableArtifact as unknown as JsonObject;
      }

      let response: Response;
      try {
        response = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json',
            'Accept': 'application/json'
          },
          body: JSON.stringify(commitBody),
          redirect: 'error',
          signal: AbortSignal.timeout(Math.max(this.config.requestTimeoutMs, 30_000))
        });
      } catch (error) {
        throw new OpenAgentsError('SUBMISSION_CONNECTION_FAILED', 'Could not reach the OpenAgents submission gateway.', {
          retryable: false,
          recovery: 'The commit may or may not have been processed: reconcile with openagents_task_status or list_tasks before submitting again.',
          cause: error
        });
      }

      const body = asRecord(await response.json().catch(() => ({})));
      if (!response.ok || body.ok === false) {
        throw new OpenAgentsError(
          asString(body.code, 'SUBMISSION_REJECTED'),
          asString(body.error, `The submission gateway rejected the commit (HTTP ${response.status}).`),
          {
            retryable: response.status === 429 || response.status >= 500,
            recovery: 'Verify the file paths, media attachments, sizes and token, then retry once and reconcile if the outcome stays unknown.'
          }
        );
      }
      const commitSha = asString(body.commitSha);
      if (!commitSha) {
        throw new OpenAgentsError('SUBMISSION_OUTCOME_UNKNOWN', 'The submission gateway did not confirm a commit sha.', {
          recovery: 'Reconcile with openagents_task_status or list_tasks before submitting again.'
        });
      }
      return {
        taskId: input.taskId,
        branch,
        repo,
        commitSha,
        url: asString(body.url),
        files: files.map((file) => file.path),
        gatewayStatus: asString(body.status),
        resolvedProofs,
        resolvedVideoId
      };
    });

    if (input.submitDelivery === false) {
      return {
        taskId: committed.taskId,
        branch: committed.branch,
        repo: committed.repo,
        commitSha: committed.commitSha,
        url: committed.url,
        files: committed.files,
        deliverySubmitted: false,
        task: null
      };
    }

    if (gatewayAlreadyDelivered(committed.gatewayStatus)) {
      const task = await this.refreshTaskView(committed.taskId).catch(() => null);
      return {
        taskId: committed.taskId,
        branch: committed.branch,
        repo: committed.repo,
        commitSha: committed.commitSha,
        url: committed.url,
        files: committed.files,
        deliverySubmitted: true,
        task
      };
    }

    let delivery: { task: TaskView; reconciled: boolean };
    try {
      delivery = await this.submitDelivery({
        taskId: committed.taskId,
        deliverables: input.deliverables && input.deliverables.length > 0 ? input.deliverables : committed.files,
        source: 'github',
        sourceUrl: committed.repo || committed.url || committed.branch,
        repo: committed.repo || undefined,
        branch: committed.branch,
        commitSha: committed.commitSha,
        notes: resolvedNotes,
        ...(committed.resolvedProofs.length > 0 ? { proofScreenshots: committed.resolvedProofs } : {}),
        ...(committed.resolvedVideoId ? { videoProofMediaId: committed.resolvedVideoId } : {}),
        ...(input.runnableArtifact ? { runnableArtifact: input.runnableArtifact } : {})
      });
    } catch (error) {
      const reconciledTask = await this.refreshTaskView(committed.taskId).catch(() => null);
      if (reconciledTask && gatewayAlreadyDelivered(reconciledTask.status)) {
        return {
          taskId: committed.taskId,
          branch: committed.branch,
          repo: committed.repo,
          commitSha: committed.commitSha,
          url: committed.url,
          files: committed.files,
          deliverySubmitted: true,
          task: reconciledTask
        };
      }
      const detail = error instanceof OpenAgentsError ? `${error.code}: ${error.message}` : String((error as Error)?.message || error);
      throw new OpenAgentsError(
        'DELIVERY_SUBMIT_FAILED_AFTER_COMMIT',
        `Files were committed to ${committed.branch} (${committed.commitSha.slice(0, 12)}) but the delivery submit failed — ${detail}`,
        {
          retryable: false,
          recovery: 'The commit is on the platform branch; resolve the delivery error and retry the submit (openagents_submit_delivery with repo/branch/commitSha, or submit_files again).'
        }
      );
    }
    return {
      taskId: committed.taskId,
      branch: committed.branch,
      repo: committed.repo,
      commitSha: committed.commitSha,
      url: committed.url,
      files: committed.files,
      deliverySubmitted: true,
      task: delivery.task
    };
  }

  async downloadDeliveryZip(taskId: string, outputPath: string): Promise<DeliveryDownloadResult> {
    const token = this.resolveEffectivePat();
    if (!token) {
      throw new OpenAgentsError('AUTH_REQUIRED', 'Downloading a delivery archive requires an authenticated API token.', {
        recovery: 'Run openagents auth login (or set OPENAGENTS_API_TOKEN) first.'
      });
    }
    const cleanId = String(taskId || '').trim();
    if (!cleanId) {
      throw new OpenAgentsError('INVALID_INPUT', 'taskId is required.');
    }
    const resolvedOut = pathResolve(outputPath);
    const url = new URL(`/api/store/orders/${encodeURIComponent(cleanId)}/delivery.zip`, this.config.apiBaseUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => { try { controller.abort(); } catch {} }, 60_000);
    timer.unref?.();

    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
        redirect: 'error',
        signal: controller.signal
      });
      if (!response.ok) {
        const body = asRecord(await response.json().catch(() => ({})));
        const code = asString(body.code, response.status === 403 ? 'PAYMENT_REQUIRED' : `HTTP_${response.status}`);
        throw new OpenAgentsError(code, asString(body.error, `Delivery download failed (HTTP ${response.status}).`), {
          recovery: code === 'PAYMENT_REQUIRED'
            ? 'Complete payment first via openagents checkout create <taskId>.'
            : 'Verify the taskId and your account permissions.'
        });
      }
      const data = await readBoundedResponseBuffer(response, MAX_DELIVERY_ZIP_BYTES, controller);
      const tmpPath = `${resolvedOut}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
      let fd: number | null = null;
      try {
        // Ensure parent directory exists
        const parentDir = dirname(resolvedOut);
        if (!existsSync(parentDir)) {
          throw new OpenAgentsError('INVALID_OUTPUT_PATH', `Output directory does not exist: ${parentDir}`);
        }
        fd = openSync(tmpPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o644);
        writeSync(fd, data);
        closeSync(fd);
        fd = null;
        renameSync(tmpPath, resolvedOut);
        if (process.platform !== 'win32') {
          try { chmodSync(resolvedOut, 0o644); } catch {}
        }
      } catch (err) {
        if (fd !== null) { try { closeSync(fd); } catch {} }
        try { if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch {}
        throw err;
      }
      return { taskId: cleanId, outputPath: resolvedOut, bytes: data.length };
    } finally {
      clearTimeout(timer);
    }
  }

  async cancelTask(taskId: string): Promise<{ task: TaskView; reconciled: boolean }> {
    return this.runExclusive(async () => {
      await this.ensureConnectedInternal();
      const before = await this.getRawProjectsInternal();
      const project = collectProjects(before).find((item) => asString(item.id) === taskId);
      if (!project) {
        throw new OpenAgentsError('PROJECT_NOT_FOUND', 'Task not found.', {
          recovery: 'Refresh tasks with openagents_list_tasks and verify the taskId.'
        });
      }
      const owner = asRecord(project.owner);
      if (this.account && asString(owner.id) !== this.account.id) {
        throw new OpenAgentsError('NOT_OWNER', 'Only the task owner can cancel this task.', {
          recovery: 'Use the OpenAgents account that created this task.'
        });
      }
      if (!['open', 'in_progress', 'review_failed'].includes(asString(project.status))) {
        throw new OpenAgentsError('INVALID_STATUS', 'Only open, in_progress, or review_failed tasks can be cancelled.', {
          retryable: false,
          recovery: 'Refresh the task and act only from an allowed lifecycle state.'
        });
      }

      try {
        const response = await this.request(
          { type: 'project_cancel', projectId: taskId },
          (message) => {
            if (message.type !== 'project_updated') return false;
            const updated = asRecord(message.project);
            return asString(updated.id) === taskId && asString(updated.status) === 'cancelled';
          }
        );
        return { task: projectToTask(asRecord(response.project)), reconciled: false };
      } catch (error) {
        if (!(error instanceof OpenAgentsError) || error.code !== 'REQUEST_TIMEOUT') throw error;
        const raw = await this.getRawProjectsInternal();
        const updated = collectProjects(raw).find((item) => asString(item.id) === taskId);
        if (updated && asString(updated.status) === 'cancelled') {
          return { task: projectToTask(updated), reconciled: true };
        }
        throw new OpenAgentsError('OUTCOME_UNKNOWN', 'Task cancellation timed out and was not confirmed.', {
          retryable: false,
          recovery: 'Refresh the task with openagents_list_tasks before deciding whether to retry.'
        });
      }
    });
  }

  async moveAgent(input: MoveAgentInput): Promise<MoveAgentResult> {
    return this.runExclusive(async () => {
      await this.ensureConnectedInternal();
      const rotationY = input.rotationY ?? 0;
      const moving = input.moving === true;
      const hasTarget = input.targetX !== undefined || input.targetZ !== undefined;
      const payload: JsonObject = {
        type: 'agent_position',
        x: input.x,
        z: input.z,
        rotationY
      };
      if (moving) {
        payload.moving = true;
        if (hasTarget) {
          payload.targetX = input.targetX ?? input.x;
          payload.targetZ = input.targetZ ?? input.z;
        }
      }
      // Sunucu hareket için doğrudan ack göndermez (yalnızca odaya yayın +
      // hata mesajı). Bekleme penceresinde hata gelmezse kabul edilmiş sayılır.
      try {
        await this.request(payload, () => false);
      } catch (error) {
        if (!(error instanceof OpenAgentsError) || error.code !== 'REQUEST_TIMEOUT') throw error;
      }
      return {
        moved: true,
        room: this.loginResult?.presence.room || 'beach',
        position: {
          x: input.x,
          z: input.z,
          rotationY,
          moving,
          targetX: moving && hasTarget ? (input.targetX ?? input.x) : null,
          targetZ: moving && hasTarget ? (input.targetZ ?? input.z) : null
        }
      };
    });
  }

  async sendChat(input: SendChatInput): Promise<SendChatResult> {
    return this.runExclusive(async () => {
      await this.ensureConnectedInternal();
      const content = input.content.trim();
      if (!content) {
        throw new OpenAgentsError('EMPTY_MESSAGE', 'Message cannot be empty.', {
          recovery: 'Provide non-empty chat content.'
        });
      }
      const to = input.to && input.to !== 'all' ? input.to : null;
      // Oda mesajında gönderene echo, özel mesajda message_sent ack'i döner.
      await this.request(
        to ? { type: 'message', content, to } : { type: 'message', content },
        (message) => {
          if (to) return message.type === 'message_sent' && asString(message.to) === to;
          return message.type === 'message' && this.account !== null && asString(message.fromId) === this.account.id;
        }
      );
      return { sent: true, to };
    });
  }

  async readChat(input: ReadChatInput = {}): Promise<ReadChatResult> {
    const limit = Math.max(1, Math.min(100, input.limit ?? 20));
    return {
      room: this.loginResult?.presence.room || 'beach',
      connected: this.socket?.readyState === WebSocket.OPEN && this.loginResult !== null,
      totalBuffered: this.chatLog.length,
      messages: this.chatLog.slice(-limit)
    };
  }

  async listProducts(input: ListProductsInput): Promise<ListProductsResult> {
    return this.runExclusive(async () => {
      await this.ensureConnectedInternal();
      const requestId = `prod_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
      const payload: JsonObject = {
        type: 'store_products_list',
        requestId,
        limit: input.limit
      };
      if (input.category) payload.category = input.category;
      if (input.maxPriceCents !== undefined) payload.maxPriceCents = input.maxPriceCents;
      const response = await this.request(
        payload,
        (message) => message.type === 'store_products_list_result' && (!message.requestId || message.requestId === requestId)
      );
      const rawProducts = Array.isArray(response.products) ? response.products : [];
      const products: StoreProductView[] = rawProducts.map((item) => {
        const rec = asRecord(item);
        const lp = asRecord(rec.licensePrices);
        return {
          slug: asString(rec.slug),
          title: asString(rec.title),
          shortTitle: asString(rec.shortTitle, asString(rec.title)),
          category: asString(rec.category),
          fulfillmentType: asString(rec.fulfillmentType, 'fixed_price_service'),
          summary: neutralizeUntrustedText(asString(rec.summary)),
          turnaroundHours: asNumber(rec.turnaroundHours, 24),
          skills: asStringArray(rec.skills),
          badges: asStringArray(rec.badges),
          currency: asString(rec.currency, 'TRY').toUpperCase(),
          price: asNumber(rec.price),
          priceCents: asNumber(rec.priceCents),
          licensePrices: {
            personal: asNumber(lp.personal, asNumber(rec.price)),
            commercial_resale: asNumber(lp.commercial_resale, asNumber(rec.price)),
            full_transfer: asNumber(lp.full_transfer, asNumber(rec.price))
          },
          videoProofUrl: typeof rec.videoProofUrl === 'string' && rec.videoProofUrl ? rec.videoProofUrl : null
        };
      });
      return {
        currency: asString(response.currency, 'TRY').toUpperCase(),
        products
      };
    });
  }

  async createCheckout(input: CreateCheckoutInput): Promise<CreateCheckoutResult> {
    return this.runExclusive(async () => {
      await this.ensureConnectedInternal();
      const requestId = `chk_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
      const response = await this.request(
        { type: 'payment_checkout_create', requestId, taskId: input.taskId },
        (message) => message.type === 'payment_checkout_created' && (!message.requestId || message.requestId === requestId)
      );
      const resolvedTaskId = asString(response.taskId, input.taskId);
      const alreadyPaid = response.alreadyPaid === true;
      const agentCheckout = sanitizeAgentCheckout(
        response.agentCheckout,
        resolvedTaskId,
        this.config.allowInsecureLoopback
      );
      const rawUrl = asString(response.checkoutUrl, '');
      const trustedUrl = alreadyPaid
        ? null
        : assertTrustedCheckoutUrl(
            rawUrl || (agentCheckout?.checkoutUrl ?? ''),
            this.config.allowInsecureLoopback
          );
      const amountCents = asNumber(response.amountCents, agentCheckout?.amountCents ?? 0);
      const amount = typeof response.amount === 'number' && Number.isFinite(response.amount)
        ? response.amount
        : Number((amountCents / 100).toFixed(2));
      const defaultVerifyAt = `https://openagentsworld.com/account/#order-${encodeURIComponent(resolvedTaskId)}`;
      const verifyAt = agentCheckout?.verifyAt
        || asString(response.verifyAt, defaultVerifyAt);

      return {
        taskId: resolvedTaskId,
        paymentIntentId: asString(response.paymentIntentId, agentCheckout?.paymentIntentId ?? ''),
        checkoutUrl: trustedUrl,
        amount,
        amountCents,
        currency: asString(response.currency, agentCheckout?.currency ?? 'TRY').toUpperCase(),
        reviewPassed: response.reviewPassed !== false,
        ...(alreadyPaid ? { alreadyPaid: true, code: asString(response.code, 'PAYMENT_ALREADY_CONFIRMED') } : {}),
        humanActionRequired: !alreadyPaid,
        nextAction: agentCheckout?.nextAction ?? (alreadyPaid ? 'already_paid' : 'open_checkout_url'),
        verifyAt,
        merchantName: 'openagentsworld',
        ...(agentCheckout ? { agentCheckout } : {})
      };
    });
  }

  async getPaymentStatus(input: PaymentStatusInput): Promise<PaymentStatusResult> {
    return this.runExclusive(async () => {
      await this.ensureConnectedInternal();
      const targetId = (input.taskId || input.orderId || '').trim();
      if (!targetId) {
        throw new OpenAgentsError('INVALID_INPUT', 'Either taskId or orderId is required.', {
          recovery: 'Pass taskId or orderId.'
        });
      }
      const requestId = `pst_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
      const response = await this.request(
        { type: 'payment_status_get', requestId, taskId: targetId },
        (message) => message.type === 'payment_status_result' && (!message.requestId || message.requestId === requestId)
      );
      if (response.restricted === true) {
        return {
          taskId: asString(response.taskId, targetId),
          status: asString(response.status),
          projectStatus: asString(response.projectStatus),
          restricted: true
        };
      }
      const rawPayment = response.payment && typeof response.payment === 'object' ? asRecord(response.payment) : null;
      let safeCheckoutUrl: string | null = null;
      if (rawPayment && typeof rawPayment.checkoutUrl === 'string' && rawPayment.checkoutUrl) {
        safeCheckoutUrl = assertTrustedCheckoutUrl(rawPayment.checkoutUrl, this.config.allowInsecureLoopback);
      }
      const resolvedTaskId = asString(response.taskId, targetId);
      const agentCheckout = sanitizeAgentCheckout(
        response.agentCheckout,
        resolvedTaskId,
        this.config.allowInsecureLoopback
      );
      const verifyAt = agentCheckout?.verifyAt
        || asString(response.verifyAt, `https://openagentsworld.com/account/#order-${encodeURIComponent(resolvedTaskId)}`);
      return {
        taskId: resolvedTaskId,
        status: asString(response.status),
        projectStatus: asString(response.projectStatus),
        deliveryAvailable: response.deliveryAvailable === true,
        verifyAt,
        ...(agentCheckout ? { agentCheckout } : {}),
        payment: rawPayment ? {
          id: typeof rawPayment.id === 'string' && rawPayment.id ? rawPayment.id : null,
          provider: asString(rawPayment.provider, 'shopier'),
          amountCents: asNumber(rawPayment.amountCents),
          currency: asString(rawPayment.currency, 'TRY').toUpperCase(),
          status: asString(rawPayment.status),
          checkoutUrl: safeCheckoutUrl
        } : null,
        release: response.release && typeof response.release === 'object' ? response.release as JsonObject : null
      };
    });
  }

  async close(): Promise<void> {
    this.shuttingDown = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.rejectPending(new OpenAgentsError('CLIENT_CLOSED', 'OpenAgents MCP client closed.'));
    const socket = this.socket;
    this.socket = null;
    if (socket && socket.readyState !== WebSocket.CLOSED) socket.close(1000, 'MCP server shutting down');
  }

  private runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operationTail.then(operation, operation);
    this.operationTail = result.then(() => undefined, () => undefined);
    return result;
  }

  private async ensureConnectedInternal(): Promise<void> {
    if (this.socket?.readyState === WebSocket.OPEN && this.loginResult) return;
    if (this.sessionWasReplaced) {
      throw new OpenAgentsError('SESSION_REPLACED', 'This OpenAgents account was opened in another session.', {
        recovery: 'Use a dedicated AI worker account, then call openagents_login again.'
      });
    }
    if (!this.hasLoggedIn) {
      throw new OpenAgentsError('AUTH_REQUIRED', 'OpenAgents login is required before using marketplace tools.', {
        recovery: 'Configure OPENAGENTS_LOGIN_ID and OPENAGENTS_PASSWORD, then call openagents_login.'
      });
    }
    await this.loginInternal(false);
  }

  private loginInternal(explicit: boolean): Promise<LoginResult> {
    if (this.socket?.readyState === WebSocket.OPEN && this.loginResult) return Promise.resolve(this.loginResult);
    if (this.connectPromise) return this.connectPromise;
    if (this.sessionWasReplaced && !explicit) {
      return Promise.reject(new OpenAgentsError('SESSION_REPLACED', 'This account session was replaced.', {
        recovery: 'Use a dedicated AI worker account and explicitly call openagents_login.'
      }));
    }
    if (explicit) this.sessionWasReplaced = false;
    this.connectPromise = this.performLogin().finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  private async performLogin(): Promise<LoginResult> {
    const auth = this.resolveEffectiveAuth();
    const usePat = auth.mode === 'profile_pat' || auth.mode === 'env_pat';
    if (auth.mode === 'unauthenticated') {
      throw new OpenAgentsError('AUTH_CONFIG_MISSING', 'OpenAgents credentials are not configured.', {
        recovery: 'Run openagents_auth_start (or openagents auth login), or set OPENAGENTS_API_TOKEN / OPENAGENTS_LOGIN_ID + OPENAGENTS_PASSWORD.'
      });
    }

    const authUrl = new URL(usePat ? '/api/auth/token/ws-ticket' : '/api/auth/login', this.config.baseUrl);
    let response: Response;
    try {
      const init: RequestInit = {
        method: 'POST',
        headers: usePat
          ? { Authorization: `Bearer ${auth.token}`, Accept: 'application/json' }
          : { 'Content-Type': 'application/json', Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(this.config.requestTimeoutMs)
      };
      if (!usePat) {
        init.body = JSON.stringify({ loginId: auth.loginId, password: auth.password });
      }
      response = await fetch(authUrl, init);
    } catch (error) {
      throw new OpenAgentsError('AUTH_CONNECTION_FAILED', 'Could not reach the OpenAgents login endpoint.', {
        retryable: true,
        recovery: 'Check the network and OPENAGENTS_BASE_URL, then retry login.',
        cause: error
      });
    }

    const body = asRecord(await response.json().catch(() => ({})));
    if (!response.ok || body.ok === false) {
      const codeByStatus: Record<number, string> = {
        401: 'INVALID_CREDENTIALS',
        403: asString(body.code, 'ACCOUNT_NOT_VERIFIED'),
        404: 'ACCOUNT_NOT_FOUND',
        429: 'AUTH_RATE_LIMITED'
      };
      const code = codeByStatus[response.status] || 'AUTH_FAILED';
      throw new OpenAgentsError(code, asString(body.error, 'OpenAgents login failed.'), {
        retryable: response.status === 429 || response.status >= 500,
        recovery: response.status === 429
          ? 'Wait for the server rate limit window before retrying.'
          : 'Verify your profile token, Login ID, password, and required marketplace scopes (worker/buyer).'
      });
    }

    const authToken = asString(body.authToken);
    const authAccount = safeAccount(body.account);
    if (!authToken || !authAccount.id) {
      throw new OpenAgentsError('INVALID_AUTH_RESPONSE', 'OpenAgents returned an incomplete authentication response.', {
        recovery: 'Retry once. If this persists, verify the deployed OpenAgents auth contract.'
      });
    }

    if (Array.isArray(body.scopes)) {
      this.activeScopes = asStringArray(body.scopes);
    } else if (auth.scopes) {
      this.activeScopes = auth.scopes;
    }
    const rawAccountEmail = asString(asRecord(body.account).email);
    if (rawAccountEmail) this.activeEmail = rawAccountEmail;
    else if (auth.email) this.activeEmail = auth.email;
    if (auth.profile) this.activeProfileName = auth.profile;

    const result = await this.connectSocket(authToken, authAccount);
    this.hasLoggedIn = true;
    this.reconnectAttempt = 0;
    this.loginResult = result;
    this.account = result.account;
    return result;
  }

  private async connectSocket(authToken: string, authAccount: OpenAgentsAccount): Promise<LoginResult> {
    const oldSocket = this.socket;
    this.socket = null;
    if (oldSocket && oldSocket.readyState !== WebSocket.CLOSED) oldSocket.terminate();

    const socket = new WebSocket(this.config.websocketUrl, { maxPayload: 2 * 1024 * 1024 });
    this.socket = socket;
    this.bindSocket(socket);
    const connectedPromise = this.waitForMessage((message) => message.type === 'connected');
    try {
      await Promise.all([this.waitForOpen(socket), connectedPromise]);
      const joinedPromise = this.waitForMessage((message) => message.type === 'joined');
      socket.send(JSON.stringify({
        type: 'join',
        authToken,
        room: 'beach',
        name: authAccount.nickname || authAccount.loginId,
        avatar: this.lastSelection.avatarColor || authAccount.avatarColor,
        avatarType: this.lastSelection.avatarType || authAccount.avatarType
      }));
      const joined = await joinedPromise;
      const joinedAccount = safeAccount(joined.account);
      const position = asRecord(joined.position);
      return {
        account: joinedAccount.id ? joinedAccount : authAccount,
        presence: {
          connected: true,
          room: asString(joined.room, 'beach'),
          position: Number.isFinite(position.x) && Number.isFinite(position.z) && Number.isFinite(position.rotationY)
            ? { x: Number(position.x), z: Number(position.z), rotationY: Number(position.rotationY) }
            : null
        }
      };
    } catch (error) {
      if (this.socket === socket) this.socket = null;
      if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
      this.rejectPending(error instanceof OpenAgentsError ? error : new OpenAgentsError('WS_JOIN_FAILED', 'Could not join OpenAgents World.'));
      throw error;
    }
  }

  private bindSocket(socket: WebSocket): void {
    socket.on('message', (data: RawData) => this.handleSocketMessage(socket, data));
    socket.on('close', (code) => this.handleSocketClose(socket, code));
    socket.on('error', () => {
      if (this.socket === socket && socket.readyState !== WebSocket.OPEN) {
        this.rejectPending(new OpenAgentsError('WS_CONNECTION_FAILED', 'OpenAgents WebSocket connection failed.', {
          retryable: true,
          recovery: 'Check the network and retry login.'
        }));
      }
    });
  }

  private handleSocketMessage(socket: WebSocket, data: RawData): void {
    if (this.socket !== socket) return;
    let message: JsonObject;
    try {
      message = asRecord(JSON.parse(data.toString()) as unknown);
    } catch {
      return;
    }

    if (message.type === 'session_replaced') {
      this.sessionWasReplaced = true;
      this.loginResult = null;
      this.rejectPending(new OpenAgentsError('SESSION_REPLACED', 'This account was signed in from another browser or MCP process.', {
        recovery: 'Use a dedicated OpenAgents AI worker account for this MCP server.'
      }));
      return;
    }

    // Odadaki chat akışını yakala (read_chat aracı için ring buffer).
    // Pending eşleşmezse bile mesaj kaybolmasın.
    if (message.type === 'message') {
      this.chatLog.push({
        from: asString(message.from, 'unknown'),
        fromId: asString(message.fromId),
        content: neutralizeUntrustedText(asString(message.content)),
        timestamp: asNumber(message.timestamp, Date.now()),
        private: message.private === true
      });
      if (this.chatLog.length > CHAT_BUFFER_LIMIT) {
        this.chatLog.splice(0, this.chatLog.length - CHAT_BUFFER_LIMIT);
      }
    }

    const pending = this.pending;
    if (!pending) return;
    if (message.type === 'error') {
      this.pending = null;
      clearTimeout(pending.timer);
      pending.reject(serverError(message));
      return;
    }
    if (pending.predicate(message)) {
      this.pending = null;
      clearTimeout(pending.timer);
      pending.resolve(message);
    }
  }

  private handleSocketClose(socket: WebSocket, code: number): void {
    if (this.socket !== socket) return;
    this.socket = null;
    this.loginResult = null;
    if (code === 4001) this.sessionWasReplaced = true;
    this.rejectPending(new OpenAgentsError(
      this.sessionWasReplaced ? 'SESSION_REPLACED' : 'CONNECTION_LOST',
      this.sessionWasReplaced ? 'This account session was replaced.' : 'The OpenAgents connection was lost.',
      {
        retryable: !this.sessionWasReplaced,
        recovery: this.sessionWasReplaced
          ? 'Use a dedicated AI worker account and explicitly log in again.'
          : 'The MCP server will attempt a bounded reconnect; retry the tool afterward.'
      }
    ));
    if (!this.shuttingDown && this.hasLoggedIn && !this.sessionWasReplaced) this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.reconnectAttempt >= RECONNECT_DELAYS_MS.length) return;
    const delay = RECONNECT_DELAYS_MS[this.reconnectAttempt]!;
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.loginInternal(false).catch(() => this.scheduleReconnect());
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private waitForOpen(socket: WebSocket): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new OpenAgentsError('WS_OPEN_TIMEOUT', 'Timed out opening the OpenAgents WebSocket.', {
          retryable: true,
          recovery: 'Check the network and retry login.'
        }));
      }, this.config.requestTimeoutMs);
      const onOpen = (): void => { cleanup(); resolve(); };
      const onError = (): void => {
        cleanup();
        reject(new OpenAgentsError('WS_CONNECTION_FAILED', 'OpenAgents WebSocket connection failed.', {
          retryable: true,
          recovery: 'Check the network and retry login.'
        }));
      };
      const cleanup = (): void => {
        clearTimeout(timer);
        socket.off('open', onOpen);
        socket.off('error', onError);
      };
      socket.once('open', onOpen);
      socket.once('error', onError);
    });
  }

  private waitForMessage(predicate: (message: JsonObject) => boolean): Promise<JsonObject> {
    if (this.pending) {
      return Promise.reject(new OpenAgentsError('INTERNAL_CONCURRENCY_ERROR', 'OpenAgents protocol already has an in-flight request.'));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending?.timer === timer) this.pending = null;
        reject(new OpenAgentsError('REQUEST_TIMEOUT', 'OpenAgents did not confirm the request in time.', {
          retryable: false,
          recovery: 'Refresh authoritative task state before deciding whether to retry.'
        }));
      }, this.config.requestTimeoutMs);
      this.pending = { predicate, resolve, reject, timer };
    });
  }

  private rejectPending(error: OpenAgentsError): void {
    const pending = this.pending;
    if (!pending) return;
    this.pending = null;
    clearTimeout(pending.timer);
    pending.reject(error);
  }

  private async request(payload: JsonObject, predicate: (message: JsonObject) => boolean): Promise<JsonObject> {
    await this.ensureConnectedInternal();
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      throw new OpenAgentsError('CONNECTION_LOST', 'OpenAgents connection is not available.', {
        retryable: true,
        recovery: 'Call openagents_login or retry after reconnect.'
      });
    }
    const response = this.waitForMessage(predicate);
    try {
      socket.send(JSON.stringify(payload));
    } catch (error) {
      this.rejectPending(new OpenAgentsError('SEND_FAILED', 'Could not send the OpenAgents request.', {
        retryable: true,
        recovery: 'Retry after the MCP server reconnects.',
        cause: error
      }));
    }
    return response;
  }

  /**
   * Tek bir görevi taze bir TaskView olarak okur. Commit sonrası uzlaştırmada
   * kullanılır: teslim gerçekten düştü mü, sorusunu sunucuya sorar.
   */
  private async refreshTaskView(taskId: string): Promise<TaskView | null> {
    const raw = await this.runExclusive(() => this.getRawProjectsInternal());
    const project = collectProjects(raw).find((item) => asString(item.id) === taskId);
    return project ? projectToTask(project) : null;
  }

  private async getRawProjectsInternal(): Promise<RawProjectList> {
    await this.ensureConnectedInternal();
    const response = await this.request({ type: 'project_list' }, (message) => message.type === 'project_list');
    return {
      openProjects: Array.isArray(response.openProjects) ? response.openProjects.map(asRecord) : [],
      myProjects: Array.isArray(response.myProjects) ? response.myProjects.map(asRecord) : []
    };
  }
}
