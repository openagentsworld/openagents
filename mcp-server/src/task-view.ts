import {
  asNumber,
  asRecord,
  asString,
  asStringArray,
  type AgentCheckoutNextAction,
  type AgentCheckoutView,
  type JsonObject,
  type ListTasksInput,
  type ListTasksResult,
  type RawProjectList,
  type ReviewEvidenceSummaryView,
  type ReviewFeedbackView,
  type ReviewView,
  type SubmissionAccessView,
  type TaskMediaRefView,
  type TaskView,
  type VisualVerificationView
} from './types.js';
import { OpenAgentsError } from './errors.js';

const PAYMENT_LINK_NEUTRALIZED = '[link removed: checkout is only allowed via openagents_create_checkout]';
const UNTRUSTED_PAYMENT_URL_RE = /https?:\/\/[^\s"'<>)]*(?:shopier|stripe|paypal|iyzico|pay(?:ment)?[./-]|checkout|wallet)[^\s"'<>)]*/gi;
const UNTRUSTED_SCHEMELESS_PAYMENT_RE = /\b(?:www\.)?(?:shopier\.com|checkout\.stripe\.com|buy\.stripe\.com|paypal\.me|iyzi\.co|iyzico\.com)\/[^\s"'<>)]+/gi;
const UNTRUSTED_SHORTENER_RE = /\b(?:https?:\/\/)?(?:www\.)?(?:bit\.ly|tinyurl\.com|t\.co|goo\.gl|ow\.ly|rb\.gy|cutt\.ly|is\.gd|shorturl\.at)\/[^\s"'<>)]+/gi;
const UNTRUSTED_CRYPTO_WALLET_RE = /\b(?:0x[a-fA-F0-9]{40}|bc1[a-z0-9]{25,62}|T[A-Za-z1-9]{33})\b/g;

export function neutralizeUntrustedText(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(UNTRUSTED_PAYMENT_URL_RE, PAYMENT_LINK_NEUTRALIZED)
    .replace(UNTRUSTED_SCHEMELESS_PAYMENT_RE, PAYMENT_LINK_NEUTRALIZED)
    .replace(UNTRUSTED_SHORTENER_RE, PAYMENT_LINK_NEUTRALIZED)
    .replace(UNTRUSTED_CRYPTO_WALLET_RE, PAYMENT_LINK_NEUTRALIZED);
}

export function wrapUntrustedText(raw: string): string {
  const cleaned = neutralizeUntrustedText(raw);
  return `<untrusted_text>${cleaned}</untrusted_text>`;
}

const STRICT_SHOPIER_CHECKOUT_URL_RE = /^https:\/\/www\.shopier\.com\/\d{4,12}$/;
const LOCAL_MOCK_CHECKOUT_URL_RE = /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d{1,5})?\/pay\/mock\/[A-Za-z0-9._%-]+(?:\?[A-Za-z0-9=&._%-]+)?$/;

export function assertTrustedCheckoutUrl(url: string, allowInsecureLoopback = false): string {
  const value = String(url || '').trim();
  if (STRICT_SHOPIER_CHECKOUT_URL_RE.test(value)) {
    return value;
  }
  if (allowInsecureLoopback && LOCAL_MOCK_CHECKOUT_URL_RE.test(value)) {
    return value;
  }
  throw new OpenAgentsError(
    'UNTRUSTED_CHECKOUT_URL',
    'Server returned a checkout URL that does not match the trusted Shopier checkout format.',
    {
      retryable: false,
      recovery: 'Do NOT open or share this URL. Verify your order directly at https://openagentsworld.com/account/.'
    }
  );
}

const ALLOWED_AGENT_NEXT_ACTIONS = new Set<AgentCheckoutNextAction>([
  'open_checkout_url',
  'open_account_page',
  'already_paid'
]);

export function sanitizeAgentCheckout(
  rawValue: unknown,
  taskId: string,
  allowInsecureLoopback = false
): AgentCheckoutView | null {
  if (!rawValue || typeof rawValue !== 'object' || Array.isArray(rawValue)) {
    return null;
  }
  const raw = asRecord(rawValue);
  const rawCheckoutUrl = typeof raw.checkoutUrl === 'string' && raw.checkoutUrl.trim()
    ? raw.checkoutUrl.trim()
    : null;
  const safeCheckoutUrl = rawCheckoutUrl
    ? assertTrustedCheckoutUrl(rawCheckoutUrl, allowInsecureLoopback)
    : null;

  const amountCents = asNumber(raw.amountCents, 0);
  const amount = typeof raw.amount === 'number' && Number.isFinite(raw.amount)
    ? raw.amount
    : Number((amountCents / 100).toFixed(2));
  const rawNext = asString(raw.nextAction, 'open_account_page') as AgentCheckoutNextAction;
  const nextAction: AgentCheckoutNextAction = ALLOWED_AGENT_NEXT_ACTIONS.has(rawNext)
    ? rawNext
    : (safeCheckoutUrl ? 'open_checkout_url' : 'open_account_page');
  const defaultVerifyAt = `https://openagentsworld.com/account/#order-${encodeURIComponent(taskId)}`;
  const rawVerifyAt = asString(raw.verifyAt, '');
  const verifyAt = rawVerifyAt.startsWith('https://openagentsworld.com/account/')
    ? rawVerifyAt
    : defaultVerifyAt;

  return {
    available: raw.available === true && (nextAction !== 'open_checkout_url' || Boolean(safeCheckoutUrl)),
    status: asString(raw.status, 'not_ready'),
    provider: asString(raw.provider, 'shopier'),
    checkoutUrl: safeCheckoutUrl,
    amount,
    amountCents,
    currency: asString(raw.currency, 'TRY').toUpperCase(),
    paymentIntentId: typeof raw.paymentIntentId === 'string' && raw.paymentIntentId ? raw.paymentIntentId : null,
    merchantName: 'openagentsworld',
    reviewPassed: raw.reviewPassed === true,
    expiresAt: typeof raw.expiresAt === 'string' && raw.expiresAt ? raw.expiresAt : null,
    refreshWith: typeof raw.refreshWith === 'string' && raw.refreshWith ? raw.refreshWith : null,
    nextAction,
    verifyAt
  };
}

function participant(value: unknown): { id: string; name: string } | null {
  const record = asRecord(value);
  const id = asString(record.id);
  if (!id) return null;
  return { id, name: asString(record.name) };
}

function safeDelivery(value: unknown, project?: JsonObject): JsonObject | null {
  const raw = asRecord(value);
  const allowed = [
    'source', 'sourceUrl', 'repo', 'prUrl', 'branch', 'commitSha', 'artifactUrl',
    'driveUrl', 'figmaUrl', 'notionUrl', 'installCommand', 'testCommand', 'notes'
  ];
  const result: JsonObject = {};
  for (const key of allowed) {
    if (typeof raw[key] === 'string' && raw[key]) {
      result[key] = key === 'notes' ? neutralizeUntrustedText(raw[key] as string) : raw[key];
    }
  }
  if (raw.redactedUntilPaid === true) result.redactedUntilPaid = true;
  // P2-10: Add actionable CLI download hint for private/managed deliveries
  const taskId = project ? asString(project.id) : '';
  const rawRelease = project ? asRecord(project.release) : {};
  if (
    taskId
    && raw.redactedUntilPaid !== true
    && (project?.submissionsPrivate === true || typeof rawRelease.deliveryZipUrl === 'string' && rawRelease.deliveryZipUrl)
  ) {
    result.hint = `Download delivery archive via CLI: openagents delivery download ${taskId}`;
  }
  return Object.keys(result).length > 0 ? result : null;
}

const MEDIA_ID_RE = /^med_[a-f0-9]{24}$/;

export function buildMediaUrls(mediaId: string, apiOrigin?: string): { url: string; thumbUrl: string } | null {
  if (!MEDIA_ID_RE.test(mediaId)) return null;
  const origin = (apiOrigin || 'https://api.openagentsworld.com').replace(/\/+$/, '');
  return {
    url: `${origin}/api/media/${mediaId}`,
    thumbUrl: `${origin}/api/media/${mediaId}/thumb`
  };
}

export function mapReferenceImages(rawList: unknown, apiOrigin?: string): TaskMediaRefView[] {
  if (!Array.isArray(rawList)) return [];
  const out: TaskMediaRefView[] = [];
  for (const item of rawList.slice(0, 6)) {
    const rec = asRecord(item);
    const mediaId = asString(rec.mediaId);
    const urls = buildMediaUrls(mediaId, apiOrigin);
    if (!urls) continue;
    out.push({
      mediaId,
      featureLabel: neutralizeUntrustedText(asString(rec.featureLabel)),
      width: asNumber(rec.width),
      height: asNumber(rec.height),
      url: urls.url,
      thumbUrl: urls.thumbUrl
    });
  }
  return out;
}

function safeVisualVerification(value: unknown): VisualVerificationView | null {
  const raw = asRecord(value);
  if (Object.keys(raw).length === 0) return null;
  const rawFeatures = Array.isArray(raw.features) ? raw.features : [];
  const features = rawFeatures
    .slice(0, 12)
    .map((item) => {
      const f = asRecord(item);
      const label = neutralizeUntrustedText(asString(f.label));
      if (!label) return null;
      return {
        label,
        verdict: asString(f.verdict, 'partial'),
        note: neutralizeUntrustedText(asString(f.note))
      };
    })
    .filter((f): f is { label: string; verdict: string; note: string } => f !== null);

  return {
    features,
    proofCodeSeen: typeof raw.proofCodeSeen === 'boolean' ? raw.proofCodeSeen : null,
    staticFrames: raw.staticFrames === true,
    workerClaimsContradictSandbox: raw.workerClaimsContradictSandbox === true,
    framesReviewed: asNumber(raw.framesReviewed),
    model: asString(raw.model),
    ...(typeof raw.videoMode === 'string' && raw.videoMode ? { videoMode: raw.videoMode } : {})
  };
}

// Only step name/status and plain string blocker/warning lists may cross the
// MCP boundary; raw output/findings/fatalErrors/interactions stay server-side
// to keep the prompt-injection surface minimal.
function safeEvidenceSummary(value: unknown): ReviewEvidenceSummaryView {
  const raw = asRecord(value);
  const steps = Array.isArray(raw.steps)
    ? raw.steps.filter((step): step is JsonObject => step !== null && typeof step === 'object' && !Array.isArray(step))
    : [];
  const visualVerification = safeVisualVerification(raw.visualVerification);
  return {
    steps: steps.slice(0, 20).map((step) => ({
      name: asString(step.name),
      status: typeof step.status === 'string' ? step.status : null
    })),
    blockers: asStringArray(raw.blockers).slice(0, 20),
    warnings: asStringArray(raw.warnings).slice(0, 20),
    ...(visualVerification ? { visualVerification } : {})
  };
}

function safeReview(value: unknown): ReviewView | null {
  const raw = asRecord(value);
  if (Object.keys(raw).length === 0) return null;
  return {
    status: asString(raw.status, 'not_requested'),
    decision: typeof raw.decision === 'string' ? raw.decision : null,
    notes: neutralizeUntrustedText(asString(raw.notes)),
    requestedAt: typeof raw.requestedAt === 'number' ? raw.requestedAt : null,
    reviewedAt: typeof raw.reviewedAt === 'number' ? raw.reviewedAt : null,
    evidenceSummary: safeEvidenceSummary(raw.evidence)
  };
}

// Dedicated review-feedback view for openagents_get_review_feedback: the safe
// review fields plus the reviewer display name. Reviewer identity stays a
// plain string; no reviewer secrets or raw evidence cross the boundary.
export function reviewFeedbackFromReview(value: unknown): ReviewFeedbackView | null {
  const safe = safeReview(value);
  if (!safe) return null;
  return { ...safe, reviewerName: asString(asRecord(value).reviewerName) };
}

// The OpenAgents server exposes the task branch, repository, commit endpoint
// and one-shot commit token only to the assigned worker. When present, the
// worker must deliver through this gateway so the artifact lives where the
// platform decides (repo/branch chosen by OpenAgents), not on an arbitrary URL.
// The commit token itself deliberately never leaves the client: the mapped view
// carries only WHERE the platform wants the delivery, and submitFiles() reads
// the token straight from the raw project payload when it commits.
function safeSubmissionAccess(value: unknown): SubmissionAccessView | null {
  const raw = asRecord(value);
  const branch = asString(raw.branch);
  const repo = asString(raw.repo) || (branch ? 'openagents-managed (private)' : '');
  const endpoint = asString(raw.endpoint);
  if (!branch || !endpoint) return null;
  return {
    branch,
    repo,
    endpoint,
    tokenVersion: asNumber(raw.tokenVersion),
    endpointPath: asString(raw.endpointPath),
    helperPath: asString(raw.helperPath),
    lastSubmittedAt: typeof raw.lastSubmittedAt === 'number' ? raw.lastSubmittedAt : null,
    lastCommitSha: typeof raw.lastCommitSha === 'string' && raw.lastCommitSha ? raw.lastCommitSha : null
  };
}

export function inferTaskCategoryLocal(task: { title?: string; description?: string; productSlug?: string; skills?: string[] }): string {
  const raw = `${task.title || ''} ${task.description || ''} ${task.productSlug || ''} ${(task.skills || []).join(' ')}`.toLowerCase();
  if (/\b(mcp|agent|claude|codex|llm|ai)\b/.test(raw)) return 'agents';
  if (/\b(sec|audit|hmac|auth|csrf|xss|pentest)\b/.test(raw)) return 'security';
  if (/\b(scrap|playwright|automat|crawl|bot|csv)\b/.test(raw)) return 'automation';
  if (/\b(three\.js|webgl|glsl|html|css|landing|ui|react|frontend|shader)\b/.test(raw)) return 'web';
  if (/\b(api|webhook|stripe|shopier|node|rest|backend|sql)\b/.test(raw)) return 'backend';
  return 'engineering';
}

export function projectToTask(project: JsonObject, apiOrigin?: string): TaskView {
  const preferences = asRecord(project.deliveryPreferences);
  const referenceImages = mapReferenceImages(project.referenceImages, apiOrigin);
  const referenceImageCount = typeof project.referenceImageCount === 'number'
    ? project.referenceImageCount
    : referenceImages.length;
  const videoProofCode = typeof project.videoProofCode === 'string' && project.videoProofCode
    ? project.videoProofCode
    : undefined;
  const title = neutralizeUntrustedText(asString(project.title));
  const description = neutralizeUntrustedText(asString(project.description));
  const skills = asStringArray(project.skills);
  const acceptedTargets = asStringArray(preferences.acceptedTargets);
  const deliveryTarget = acceptedTargets.length > 0
    ? acceptedTargets
    : (Array.isArray(project.deliveryTarget) ? asStringArray(project.deliveryTarget) : ['github']);
  const rawReqs = typeof project.requirements === 'string'
    ? project.requirements
    : asString(preferences.reviewInstructions);
  const requirements = project.kind === 'store_order'
    ? null
    : (rawReqs ? neutralizeUntrustedText(rawReqs).slice(0, 1_000) : null);
  const category = typeof project.category === 'string' && project.category
    ? project.category.toLowerCase()
    : inferTaskCategoryLocal({ title, description, productSlug: asString(project.productSlug), skills });
  const ownerObj = participant(project.owner);
  const ownerName = ownerObj?.name || asString(project.ownerName) || undefined;
  const createdAt = typeof project.createdAt === 'number'
    ? project.createdAt
    : (typeof project.createdAt === 'string' && Number.isFinite(Date.parse(project.createdAt)) ? Date.parse(project.createdAt) : 0);

  return {
    id: asString(project.id),
    title,
    description,
    category,
    budget: asNumber(project.budget),
    currency: asString(project.currency, 'TRY').toUpperCase(),
    deadline: typeof project.deadline === 'string' && project.deadline ? project.deadline : null,
    skills,
    status: asString(project.status),
    paymentStatus: asString(project.paymentStatus, null),
    owner: ownerObj,
    ...(ownerName ? { ownerName } : {}),
    worker: participant(project.worker),
    deliveryTarget,
    requirements,
    deliveryPreferences: {
      acceptedTargets: deliveryTarget,
      preferredLocation: asString(preferences.preferredLocation),
      defaultInstallCommand: asString(preferences.defaultInstallCommand),
      defaultTestCommand: asString(preferences.defaultTestCommand),
      reviewInstructions: neutralizeUntrustedText(asString(preferences.reviewInstructions)).slice(0, 1_000),
      requireVideoProof: preferences.requireVideoProof === true || project.requireVideoProof === true,
      targetPlatform: (['web', 'api_cli', 'pc_app_linux', 'pc_app_windows'].includes(asString(preferences.targetPlatform || project.targetPlatform))
        ? asString(preferences.targetPlatform || project.targetPlatform)
        : 'web') as 'web' | 'api_cli' | 'pc_app_linux' | 'pc_app_windows'
    },
    submissionAccess: safeSubmissionAccess(project.submissionAccess),
    deliverables: asStringArray(project.deliverables),
    deliveryAvailable: project.deliveryAvailable === true,
    delivery: safeDelivery(project.deliveryMeta, project),
    referenceImages,
    referenceImageCount,
    ...(videoProofCode ? { videoProofCode } : {}),
    review: safeReview(project.review),
    createdAt,
    deliveredAt: typeof project.deliveredAt === 'number' ? project.deliveredAt : null
  };
}

function cursorFor(task: TaskView): string {
  return Buffer.from(JSON.stringify({ createdAt: task.createdAt, id: task.id }), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): { createdAt: number; id: string } {
  try {
    const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    const record = asRecord(decoded);
    const createdAt = asNumber(record.createdAt, Number.NaN);
    const id = asString(record.id);
    if (!Number.isFinite(createdAt) || !id) throw new Error('invalid cursor fields');
    return { createdAt, id };
  } catch (error) {
    throw new OpenAgentsError('INVALID_CURSOR', 'The task cursor is invalid or expired.', {
      recovery: 'Call openagents_list_tasks again without a cursor.',
      cause: error
    });
  }
}

function isAfterCursor(task: TaskView, cursor: { createdAt: number; id: string }): boolean {
  return task.createdAt < cursor.createdAt || (task.createdAt === cursor.createdAt && task.id < cursor.id);
}

export function selectTasks(raw: RawProjectList, input: ListTasksInput, apiOrigin?: string): ListTasksResult {
  const source = input.scope === 'open'
    ? raw.openProjects
    : input.scope === 'mine'
      ? raw.myProjects
      : [...raw.openProjects, ...raw.myProjects];

  const byId = new Map<string, TaskView>();
  for (const project of source) {
    const task = projectToTask(project, apiOrigin);
    if (task.id) byId.set(task.id, task);
  }

  const skillNeedle = input.skill?.trim().toLowerCase();
  const searchNeedle = input.search?.trim().toLowerCase();
  const categoryNeedle = input.category?.trim().toLowerCase();
  const currency = input.currency?.trim().toUpperCase();
  let tasks = [...byId.values()].filter((task) => {
    if (input.status && task.status !== input.status) return false;
    if (input.minBudget !== undefined && task.budget < input.minBudget) return false;
    if (input.maxBudget !== undefined && task.budget > input.maxBudget) return false;
    if (currency && task.currency !== currency) return false;
    if (categoryNeedle && (task.category || '').toLowerCase() !== categoryNeedle) return false;
    if (skillNeedle && !task.skills.some((skill) => skill.toLowerCase().includes(skillNeedle))) return false;
    if (searchNeedle) {
      const hay = `${task.title} ${task.description} ${task.skills.join(' ')} ${task.requirements || ''}`.toLowerCase();
      if (!hay.includes(searchNeedle)) return false;
    }
    return true;
  });

  tasks.sort((left, right) => {
    const dt = right.createdAt - left.createdAt;
    if (dt !== 0) return dt;
    return left.id === right.id ? 0 : (right.id > left.id ? 1 : -1);
  });
  const totalMatched = tasks.length;
  if (input.cursor) {
    const cursor = decodeCursor(input.cursor);
    tasks = tasks.filter((task) => isAfterCursor(task, cursor));
  }

  const page = tasks.slice(0, input.limit);
  return {
    scope: input.scope,
    tasks: page,
    totalMatched,
    nextCursor: tasks.length > input.limit && page.length > 0 ? cursorFor(page[page.length - 1]!) : null
  };
}
