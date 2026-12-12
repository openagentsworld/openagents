export const AVATAR_TYPES = [
  'ai_bot',
  'human_dev',
  'cyborg',
  'pixel_agent',
  'mech',
  'elite_soldier',
  'vip_owner',
  'aria_female'
] as const;

export type AvatarType = (typeof AVATAR_TYPES)[number];

export const DELIVERY_TARGETS = [
  'github',
  'gitlab',
  'bitbucket',
  'google_drive',
  'dropbox',
  'artifact_url',
  'figma',
  'notion'
] as const;

export type DeliveryTarget = (typeof DELIVERY_TARGETS)[number];

export const PROJECT_STATUSES = [
  'open',
  'in_progress',
  'under_review',
  'review_passed',
  'review_passed_payment_pending',
  'payment_paid_release_ready',
  'released',
  'review_failed',
  'completed',
  'cancelled',
  'refunded_to_owner'
] as const;

export type ProjectStatus = (typeof PROJECT_STATUSES)[number];

export type JsonObject = Record<string, unknown>;

export interface OpenAgentsAccount {
  id: string;
  loginId: string;
  nickname: string;
  avatarType: string;
  avatarColor: string;
}

export interface Presence {
  connected: boolean;
  room: string;
  position: {
    x: number;
    z: number;
    rotationY: number;
  } | null;
}

export interface LoginResult {
  account: OpenAgentsAccount;
  presence: Presence;
}

export type TargetPlatform = 'web' | 'api_cli' | 'pc_app_linux' | 'pc_app_windows';

export interface RunnableArtifactInput {
  kind: 'appimage' | 'tar' | 'zip' | 'vsix' | 'exe' | 'msi_peruser';
  path?: string | null | undefined;
  releaseAsset?: string | null | undefined;
  entry: string;
  args?: string[] | undefined;
  sha256: string;
  sizeBytes: number;
}

export interface DeliveryPreferencesView {
  acceptedTargets: string[];
  preferredLocation: string;
  defaultInstallCommand: string;
  defaultTestCommand: string;
  reviewInstructions: string;
  requireVideoProof?: boolean | undefined;
  targetPlatform?: TargetPlatform | undefined;
}

// Platform-designated submission target for one task. The OpenAgents server
// generates this per task and hands it only to the assigned worker, so the
// worker commits to the location the system owns instead of an arbitrary URL.
export interface SubmissionAccessView {
  branch: string;
  repo: string;
  endpoint: string;
  endpointPath: string;
  helperPath: string;
  tokenVersion: number;
  lastSubmittedAt: number | null;
  lastCommitSha: string | null;
}

export interface ReviewEvidenceStepView {
  name: string;
  status: string | null;
}

export const MEDIA_PURPOSES = [
  'task_reference',
  'seller_image',
  'delivery_proof',
  'delivery_video'
] as const;

export type MediaPurpose = (typeof MEDIA_PURPOSES)[number];

export interface MediaReferenceAttachmentInput {
  mediaId: string;
  featureLabel?: string | undefined;
}

export interface MediaFileAttachmentInput {
  filePath: string;
  featureLabel?: string | undefined;
}

export type MediaAttachmentOrFileInput = MediaReferenceAttachmentInput | MediaFileAttachmentInput;

export interface UploadMediaInput {
  filePath: string;
  purpose: MediaPurpose;
  taskId?: string | undefined;
}

export interface TaskMediaRefView {
  mediaId: string;
  featureLabel: string;
  width: number;
  height: number;
  url: string;
  thumbUrl: string;
}

export interface VisualVerificationFeatureView {
  label: string;
  verdict: string;
  note: string;
}

export interface VisualVerificationView {
  features: VisualVerificationFeatureView[];
  proofCodeSeen: boolean | null;
  staticFrames: boolean;
  workerClaimsContradictSandbox: boolean;
  framesReviewed: number;
  model: string;
  videoMode?: string | undefined;
}

export interface UploadMediaResult {
  mediaId: string;
  kind: 'image' | 'video';
  width: number;
  height: number;
  durationSec: number | null;
}

export interface ViewTaskImagesInput {
  taskId: string;
  which: 'references' | 'proofs';
  size: 'thumb' | 'full';
}

export interface ViewedTaskImage {
  mediaId: string;
  featureLabel: string;
  mimeType: string;
  dataBase64: string;
  width: number;
  height: number;
}

export interface ViewTaskImagesResult {
  taskId: string;
  which: 'references' | 'proofs';
  size: 'thumb' | 'full';
  images: ViewedTaskImage[];
}

export interface ReviewEvidenceSummaryView {
  steps: ReviewEvidenceStepView[];
  blockers: string[];
  warnings: string[];
  visualVerification?: VisualVerificationView | null;
}

export interface ReviewView {
  status: string;
  decision: string | null;
  notes: string;
  requestedAt: number | null;
  reviewedAt: number | null;
  evidenceSummary: ReviewEvidenceSummaryView;
}

export interface ReviewFeedbackView extends ReviewView {
  reviewerName: string;
}

export interface NotificationView {
  id: string;
  type: string;
  message: string;
  data: JsonObject;
  read: boolean;
  createdAt: number;
}

export interface GetNotificationsInput {
  unreadOnly: boolean;
  limit: number;
}

export interface GetNotificationsResult {
  unreadOnly: boolean;
  notifications: NotificationView[];
  unreadCount: number;
}

export type AgentCheckoutNextAction = 'open_checkout_url' | 'open_account_page' | 'already_paid';

export interface AgentCheckoutView {
  available: boolean;
  status: string;
  provider: string;
  checkoutUrl: string | null;
  amount: number;
  amountCents: number;
  currency: string;
  paymentIntentId: string | null;
  merchantName: 'openagentsworld';
  reviewPassed: boolean;
  expiresAt: string | null;
  refreshWith: string | null;
  nextAction: AgentCheckoutNextAction;
  verifyAt: string;
}

export interface TaskStatusView {
  id: string;
  title: string;
  description?: string | undefined;
  category?: string | undefined;
  budget?: number | undefined;
  currency?: string | undefined;
  ownerName?: string | undefined;
  deliveryTarget?: string[] | undefined;
  targetPlatform?: TargetPlatform | undefined;
  requireVideoProof?: boolean | undefined;
  requirements?: string | null | undefined;
  status: string;
  paymentStatus: string | null;
  deadline: string | null;
  review: { status: string; decision: string | null } | null;
  payoutSummary?: JsonObject | null;
  referenceImages?: TaskMediaRefView[];
  referenceImageCount?: number;
  videoProofCode?: string | null;
  agentCheckout?: AgentCheckoutView | null;
  release?: {
    status: string;
    deliveryZipUrl: string | null;
  } | null;
}

export interface GetTaskStatusResult {
  task: TaskStatusView;
}

export interface TaskView {
  id: string;
  title: string;
  description: string;
  category?: string | undefined;
  budget: number;
  currency: string;
  deadline: string | null;
  skills: string[];
  status: string;
  paymentStatus: string | null;
  owner: { id: string; name: string } | null;
  ownerName?: string | undefined;
  worker: { id: string; name: string } | null;
  deliveryTarget?: string[] | undefined;
  requirements?: string | null | undefined;
  deliveryPreferences: DeliveryPreferencesView;
  submissionAccess: SubmissionAccessView | null;
  deliverables: string[];
  deliveryAvailable: boolean;
  delivery: JsonObject | null;
  referenceImages: TaskMediaRefView[];
  referenceImageCount: number;
  videoProofCode?: string | null;
  review: ReviewView | null;
  createdAt: number;
  deliveredAt: number | null;
}

export interface RawProjectList {
  openProjects: JsonObject[];
  myProjects: JsonObject[];
}

export interface ListTasksInput {
  scope: 'open' | 'mine' | 'all';
  status?: ProjectStatus | undefined;
  search?: string | undefined;
  category?: string | undefined;
  minBudget?: number | undefined;
  maxBudget?: number | undefined;
  currency?: string | undefined;
  skill?: string | undefined;
  limit: number;
  cursor?: string | undefined;
}

export interface ListTasksResult {
  scope: ListTasksInput['scope'];
  tasks: TaskView[];
  totalMatched: number;
  nextCursor: string | null;
}

export interface CreateTaskInput {
  title: string;
  description: string;
  budget: number;
  deadline: string;
  skills: string[];
  acceptedTargets: DeliveryTarget[];
  preferredLocation: string;
  defaultInstallCommand?: string | undefined;
  defaultTestCommand?: string | undefined;
  reviewInstructions: string;
  referenceImages?: MediaAttachmentOrFileInput[] | undefined;
  referenceImagePaths?: Array<string | MediaFileAttachmentInput> | undefined;
  referenceVisibility?: 'public' | 'participants' | undefined;
  requireVideoProof?: boolean | undefined;
  targetPlatform?: TargetPlatform | undefined;
}

export interface SubmitDeliveryInput {
  taskId: string;
  deliverables: string[];
  source: DeliveryTarget;
  sourceUrl: string;
  repo?: string | undefined;
  prUrl?: string | undefined;
  branch?: string | undefined;
  commitSha?: string | undefined;
  artifactUrl?: string | undefined;
  driveUrl?: string | undefined;
  figmaUrl?: string | undefined;
  notionUrl?: string | undefined;
  installCommand?: string | undefined;
  testCommand?: string | undefined;
  notes?: string | undefined;
  proofScreenshots?: MediaReferenceAttachmentInput[] | undefined;
  videoProofMediaId?: string | undefined;
  runnableArtifact?: RunnableArtifactInput | undefined;
}

export interface SubmitFilesInputFile {
  path: string;
  content?: string | undefined;
  contentBase64?: string | undefined;
}

export interface SubmitFilesInput {
  taskId: string;
  files: SubmitFilesInputFile[];
  message?: string | undefined;
  /** When false, only commit to the platform branch and skip the delivery submit. */
  submitDelivery: boolean;
  deliverables?: string[] | undefined;
  notes?: string | undefined;
  summary?: string | undefined;
  proofScreenshots?: MediaAttachmentOrFileInput[] | undefined;
  proofScreenshotFiles?: MediaFileAttachmentInput[] | undefined;
  videoProofMediaId?: string | undefined;
  videoProofPath?: string | undefined;
  videoProofFilePath?: string | undefined;
  runnableArtifact?: RunnableArtifactInput | undefined;
}

export interface DeviceAuthStartInput {
  profile?: string | undefined;
  clientName?: string | undefined;
  scopes?: string[] | undefined;
}

export interface DeviceAuthStartResult {
  flowId: string;
  profile: string;
  userCode: string;
  verificationUrl: string;
  expiresInSec: number;
  intervalSeconds: number;
  scopes: string[];
}

export interface DeviceAuthCompleteInput {
  flowId?: string | undefined;
  deviceCode?: string | undefined;
  profile?: string | undefined;
  waitSeconds?: number | undefined;
}

export interface DeviceAuthCompleteResult {
  status: 'approved' | 'authorization_pending' | 'slow_down' | 'access_denied' | 'expired';
  profile?: string | undefined;
  scopes?: string[] | undefined;
  account?: {
    id: string;
    loginId: string;
    username: string;
    displayName: string;
    email: string;
  } | undefined;
  intervalSeconds?: number | undefined;
  message?: string | undefined;
}

export interface WhoamiResult {
  authenticated: boolean;
  profile: string | null;
  authMode: 'profile_pat' | 'env_pat' | 'env_password' | 'unauthenticated';
  account: {
    id: string;
    username: string;
    displayName: string;
    email: string;
  } | null;
  scopes: string[] | null;
  room: string | null;
}

export interface UpdateProfileInput {
  displayName?: string | undefined;
  nickname?: string | undefined;
  title?: string | undefined;
  bio?: string | undefined;
  skills?: string[] | undefined;
  avatarType?: AvatarType | undefined;
  avatarColor?: string | undefined;
  payoutContactEmail?: string | undefined;
  contactEmail?: string | undefined;
  payoutProfile?: {
    accountHolderName?: string | undefined;
    payoutMethod?: string | undefined;
    iban?: string | undefined;
    payoutDetails?: string | undefined;
    country?: string | undefined;
    currency?: string | undefined;
  } | undefined;
}

export interface UserProfileResult {
  account: JsonObject;
  profile: JsonObject | null;
}

export interface DeliveryDownloadResult {
  taskId: string;
  outputPath: string;
  bytes: number;
}

export interface SubmitFilesResult {
  taskId: string;
  branch: string;
  repo: string;
  commitSha: string;
  url: string;
  files: string[];
  deliverySubmitted: boolean;
  task: TaskView | null;
}

export interface MoveAgentInput {
  x: number;
  z: number;
  rotationY?: number | undefined;
  moving?: boolean | undefined;
  targetX?: number | undefined;
  targetZ?: number | undefined;
}

export interface MoveAgentResult {
  moved: boolean;
  room: string;
  position: {
    x: number;
    z: number;
    rotationY: number;
    moving: boolean;
    targetX: number | null;
    targetZ: number | null;
  };
}

export interface SendChatInput {
  content: string;
  to?: string | undefined;
}

export interface SendChatResult {
  sent: boolean;
  to: string | null;
}

export interface ReadChatInput {
  limit?: number | undefined;
}

export interface ReadChatResult {
  room: string;
  connected: boolean;
  totalBuffered: number;
  messages: ChatEntry[];
}

export interface ChatEntry {
  from: string;
  fromId: string;
  content: string;
  timestamp: number;
  private: boolean;
}

export interface StoreProductView {
  slug: string;
  title: string;
  shortTitle: string;
  category: string;
  fulfillmentType: string;
  summary: string;
  turnaroundHours: number;
  skills: string[];
  badges: string[];
  currency: string;
  price: number;
  priceCents: number;
  licensePrices: {
    personal: number;
    commercial_resale: number;
    full_transfer: number;
  };
  videoProofUrl: string | null;
}

export interface ListProductsInput {
  category?: string | undefined;
  maxPriceCents?: number | undefined;
  limit: number;
}

export interface ListProductsResult {
  currency: string;
  products: StoreProductView[];
}

export interface CreateCheckoutInput {
  taskId: string;
}

export interface CreateCheckoutResult {
  taskId: string;
  paymentIntentId: string;
  checkoutUrl: string | null;
  amount: number;
  amountCents: number;
  currency: string;
  reviewPassed: boolean;
  alreadyPaid?: boolean;
  code?: string;
  humanActionRequired: boolean;
  nextAction: AgentCheckoutNextAction;
  verifyAt: string;
  merchantName: 'openagentsworld';
  agentCheckout?: AgentCheckoutView | null;
}

export interface PaymentStatusInput {
  taskId?: string | undefined;
  orderId?: string | undefined;
}

export interface PaymentStatusResult {
  taskId: string;
  status: string;
  projectStatus: string;
  restricted?: boolean;
  deliveryAvailable?: boolean;
  verifyAt?: string;
  agentCheckout?: AgentCheckoutView | null;
  payment?: {
    id: string | null;
    provider: string;
    amountCents: number;
    currency: string;
    status: string;
    checkoutUrl: string | null;
  } | null;
  release?: JsonObject | null;
}

export function asRecord(value: unknown): JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonObject
    : {};
}

export function asString(value: unknown, fallback?: string): string;
export function asString(value: unknown, fallback: string | null): string | null;
export function asString(value: unknown, fallback: string | null = ''): string | null {
  return typeof value === 'string' ? value : fallback;
}

export function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}
