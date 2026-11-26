import logger from 'logger';
import browser from 'webextension-polyfill';

const API_ORIGIN = 'https://api.nnn.ed.nico';
export const MONTH_PLAYBACK_STATE_KEY = 'monthPlaybackState';
export const MONTH_PLAYBACK_SCOPE_KEY = 'monthPlaybackScope';
let tabOwnerId: string | undefined;
let ownerInitialization: Promise<void> | undefined;
const STATE_SCHEMA_VERSION = 1;
const MIN_REQUEST_INTERVAL = 300;
const REQUEST_TIMEOUT = 15_000;
const MONTH_CACHE_TTL = 10 * 60 * 1000;
const CHAPTER_CACHE_TTL = 2 * 60 * 1000;
const CHAPTER_PROGRESS_RETRY_DELAYS = [500, 1000, 1500];

const RUNNING_STATUSES: MonthPlaybackStatus[] = [
  'searching',
  'navigating',
  'playing',
];

export interface MonthScope {
  year: number;
  month: number;
  service: 'basic';
}

export interface ScopedChapter {
  courseId: number;
  chapterId: number;
  subjectTitle: string;
  chapterTitle: string;
  deadline: string;
  order: number;
}

type BlockedReason = 'human-task' | 'locked' | 'unknown';

export interface BlockedChapter extends ScopedChapter {
  reason: BlockedReason;
  taskTitle: string;
}

export interface MovieTarget {
  courseId: number;
  chapterId: number;
  movieId: number;
}

export type MonthPlaybackStatus =
  | 'searching'
  | 'navigating'
  | 'playing'
  | 'waiting-human'
  | 'completed-month'
  | 'paused'
  | 'error';

export interface MonthPlaybackState {
  schemaVersion: 1;
  ownerId: string;
  // Optional only for states saved by older versions of the extension.
  runId?: string;
  scope: MonthScope;
  chapters: ScopedChapter[];
  chapterCursor: number;
  activeChapterKey?: string;
  activeMovieId?: number;
  blocked: BlockedChapter[];
  status: MonthPlaybackStatus;
  startedAt: number;
  updatedAt: number;
}

export type MonthPlaybackResult =
  | { type: 'cancelled' }
  | { type: 'navigating'; target: MovieTarget }
  | { type: 'waiting-human'; blocked: BlockedChapter[] }
  | { type: 'completed-month'; scope: MonthScope }
  | { type: 'paused'; message: string }
  | { type: 'error'; message: string };

interface MonthlyApiChapter {
  courseId: number;
  chapterId: number;
  subjectTitle: string;
  chapterTitle: string;
  totalCount: number;
  passedCount: number;
  exempted: boolean;
}

interface MonthlyDeadlineGroup {
  deadline: string;
  chapters: MonthlyApiChapter[];
  sourceOrder: number;
}

interface MonthlyReport {
  year: number;
  month: number;
  service: string;
  deadlineGroups: MonthlyDeadlineGroup[];
}

interface ChapterSection {
  resourceType: string;
  materialType: string;
  id: number;
  title: string;
  passed: boolean;
}

interface ChapterDetail {
  openSectionIndex: number;
  sections: ChapterSection[];
}

type ChapterInspection =
  | { type: 'completed' }
  | { type: 'movie'; movieId: number }
  | {
      type: 'blocked';
      reason: BlockedReason;
      taskTitle: string;
    };

interface CacheEntry<T> {
  expiresAt: number;
  value: T;
}

class ApiError extends Error {
  readonly status: number | undefined;

  constructor(message: string, status?: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

const monthCache = new Map<string, CacheEntry<MonthlyReport>>();
const chapterCache = new Map<string, CacheEntry<ChapterDetail>>();
let lastApiRequestAt = 0;
let operationGeneration = 0;
let activeOperation: PlaybackOperation | undefined;
let schedulerBusy = false;
const activeApiControllers = new Set<AbortController>();
let storageMutation = Promise.resolve();

interface PlaybackOperation {
  generation: number;
  runId: string;
  location: string;
}

class PlaybackCancelled extends Error {}
class PlaybackUnavailable extends Error {}

function locationKey(): string {
  return `${window.location.pathname}${window.location.search}`;
}

function stateRunId(state: MonthPlaybackState): string {
  return state.runId ?? `${state.ownerId}:${state.startedAt}`;
}

// Web Locks serialize acquisition and conditional writes across tabs. The
// promise queue also serializes this document on browsers without Web Locks.
function mutateState<T>(mutation: () => Promise<T>): Promise<T> {
  const result = storageMutation.then(() => {
    if (navigator.locks) {
      return navigator.locks.request(
        'classroom-month-playback-state',
        mutation,
      );
    }
    return mutation();
  });
  storageMutation = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function assertLocalOperation(operation: PlaybackOperation): void {
  if (
    operation.generation !== operationGeneration ||
    activeOperation !== operation ||
    operation.location !== locationKey()
  ) {
    throw new PlaybackCancelled(
      'Month playback was stopped or the page changed.',
    );
  }
}

async function assertOperation(operation: PlaybackOperation): Promise<void> {
  assertLocalOperation(operation);
  const state = await getMonthPlaybackState();
  const settings = await browser.storage.local.get('enabled');
  assertLocalOperation(operation);
  if (
    !state ||
    stateRunId(state) !== operation.runId ||
    !isMonthPlaybackOwnedByThisTab(state) ||
    !isMonthPlaybackRunning(state) ||
    settings.enabled === false
  ) {
    throw new PlaybackCancelled('Month playback is no longer active.');
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readInteger(value: unknown, fieldName: string, minimum = 0): number {
  if (
    !Number.isInteger(value) ||
    typeof value !== 'number' ||
    value < minimum
  ) {
    throw new ApiError(`Invalid API field: ${fieldName}`);
  }
  return value;
}

function readString(value: unknown, fieldName: string): string {
  if (typeof value !== 'string') {
    throw new ApiError(`Invalid API field: ${fieldName}`);
  }
  return value;
}

function readBoolean(value: unknown, fieldName: string): boolean {
  if (typeof value !== 'boolean') {
    throw new ApiError(`Invalid API field: ${fieldName}`);
  }
  return value;
}

function readOptionalString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, milliseconds);
  });
}

async function waitForRequestSlot(): Promise<void> {
  const wait = MIN_REQUEST_INTERVAL - (Date.now() - lastApiRequestAt);
  if (wait > 0) {
    await delay(wait);
  }
  lastApiRequestAt = Date.now();
}

function isAllowedApiPath(path: string): boolean {
  return (
    /^\/v2\/dashboard\/report_progresses\/monthly\/\d{4}\/\d{1,2}\?service=basic$/.test(
      path,
    ) || /^\/v2\/material\/courses\/\d+\/chapters\/\d+$/.test(path)
  );
}

async function getApiJson(
  path: string,
  retry = true,
  operation?: PlaybackOperation,
): Promise<unknown> {
  if (!isAllowedApiPath(path)) {
    throw new ApiError('Blocked an API request outside the selected scope.');
  }

  if (operation) await assertOperation(operation);
  await waitForRequestSlot();
  if (operation) await assertOperation(operation);

  const controller = new AbortController();
  activeApiControllers.add(controller);
  const timeout = window.setTimeout(() => {
    controller.abort();
  }, REQUEST_TIMEOUT);

  try {
    const response = await fetch(`${API_ORIGIN}${path}`, {
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
      headers: { accept: 'application/json' },
      signal: controller.signal,
    });

    if (operation) await assertOperation(operation);
    if (response.status === 429) {
      throw new ApiError(
        'The server requested fewer requests. Month playback was paused.',
        429,
      );
    }

    if (response.status >= 500 && retry) {
      await delay(1000);
      return getApiJson(path, false, operation);
    }

    if (!response.ok) {
      throw new ApiError(
        `Failed to read report data (HTTP ${response.status}).`,
        response.status,
      );
    }

    const value: unknown = await response.json();
    if (operation) await assertOperation(operation);
    return value;
  } catch (error) {
    if (error instanceof PlaybackCancelled || error instanceof ApiError) {
      throw error;
    }
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new ApiError('Timed out while reading report data.');
    }
    throw new ApiError(`Failed to read report data: ${String(error)}`);
  } finally {
    activeApiControllers.delete(controller);
    window.clearTimeout(timeout);
  }
}

function parseMonthlyChapter(value: unknown): MonthlyApiChapter {
  if (!isRecord(value)) {
    throw new ApiError('Invalid chapter data in the monthly report.');
  }

  return {
    courseId: readInteger(value.course_id, 'course_id', 1),
    chapterId: readInteger(value.chapter_id, 'chapter_id', 1),
    subjectTitle: readOptionalString(value.subject_category_title),
    chapterTitle: readOptionalString(value.chapter_title),
    totalCount: readInteger(value.total_count, 'total_count'),
    passedCount: readInteger(value.passed_count, 'passed_count'),
    exempted: readBoolean(value.exempted, 'exempted'),
  };
}

function parseMonthlyReport(value: unknown): MonthlyReport {
  if (!isRecord(value) || !Array.isArray(value.deadline_groups)) {
    throw new ApiError('Invalid monthly report response.');
  }

  const deadlineGroups = value.deadline_groups.map((group, sourceOrder) => {
    if (!isRecord(group) || !Array.isArray(group.chapters)) {
      throw new ApiError('Invalid deadline group in the monthly report.');
    }

    const deadline = readString(group.deadline, 'deadline');
    if (!Number.isFinite(Date.parse(deadline))) {
      throw new ApiError('Invalid deadline in the monthly report.');
    }

    return {
      deadline,
      chapters: group.chapters.map(parseMonthlyChapter),
      sourceOrder,
    };
  });

  return {
    year: readInteger(value.year, 'year', 2000),
    month: readInteger(value.month, 'month', 1),
    service: readString(value.service, 'service'),
    deadlineGroups,
  };
}

function parseChapterDetail(value: unknown): ChapterDetail {
  if (!isRecord(value) || !isRecord(value.chapter)) {
    throw new ApiError('Invalid chapter response.');
  }

  const chapter = value.chapter;
  if (!Array.isArray(chapter.sections)) {
    throw new ApiError('Invalid sections in the chapter response.');
  }

  return {
    openSectionIndex: readInteger(
      chapter.open_section_index,
      'open_section_index',
    ),
    sections: chapter.sections.map((section) => {
      if (!isRecord(section)) {
        throw new ApiError('Invalid section in the chapter response.');
      }
      return {
        resourceType: readString(section.resource_type, 'resource_type'),
        materialType: readString(section.material_type, 'material_type'),
        id: readInteger(section.id, 'section.id', 1),
        title: readOptionalString(section.title),
        passed: readBoolean(section.passed, 'section.passed'),
      };
    }),
  };
}

async function fetchMonthlyReport(
  scope: MonthScope,
  forceRefresh = false,
  operation?: PlaybackOperation,
): Promise<MonthlyReport> {
  const cacheKey = `${scope.year}:${scope.month}`;
  const cached = monthCache.get(cacheKey);
  if (!forceRefresh && cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }

  const value = parseMonthlyReport(
    await getApiJson(
      `/v2/dashboard/report_progresses/monthly/${scope.year}/${scope.month}?service=basic`,
      true,
      operation,
    ),
  );

  if (
    value.year !== scope.year ||
    value.month !== scope.month ||
    value.service !== scope.service
  ) {
    throw new ApiError('The monthly report did not match the selected month.');
  }

  monthCache.set(cacheKey, {
    expiresAt: Date.now() + MONTH_CACHE_TTL,
    value,
  });
  return value;
}

async function fetchChapter(
  chapter: ScopedChapter,
  forceRefresh = false,
  operation?: PlaybackOperation,
): Promise<ChapterDetail> {
  const cacheKey = chapterKey(chapter.courseId, chapter.chapterId);
  const cached = chapterCache.get(cacheKey);
  if (!forceRefresh && cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }

  const value = parseChapterDetail(
    await getApiJson(
      `/v2/material/courses/${chapter.courseId}/chapters/${chapter.chapterId}`,
      true,
      operation,
    ),
  );
  chapterCache.set(cacheKey, {
    expiresAt: Date.now() + CHAPTER_CACHE_TTL,
    value,
  });
  return value;
}

function createScopedChapters(report: MonthlyReport): ScopedChapter[] {
  const groups = [...report.deadlineGroups].sort((left, right) => {
    const deadlineOrder =
      Date.parse(left.deadline) - Date.parse(right.deadline);
    return deadlineOrder === 0
      ? left.sourceOrder - right.sourceOrder
      : deadlineOrder;
  });
  const seen = new Set<string>();
  const chapters: ScopedChapter[] = [];

  for (const group of groups) {
    for (const chapter of group.chapters) {
      const key = chapterKey(chapter.courseId, chapter.chapterId);
      if (
        seen.has(key) ||
        chapter.exempted ||
        chapter.passedCount >= chapter.totalCount
      ) {
        continue;
      }
      seen.add(key);
      chapters.push({
        courseId: chapter.courseId,
        chapterId: chapter.chapterId,
        subjectTitle: chapter.subjectTitle,
        chapterTitle: chapter.chapterTitle,
        deadline: group.deadline,
        order: chapters.length,
      });
    }
  }

  return chapters;
}

function inspectChapter(chapter: ChapterDetail): ChapterInspection {
  const nextRequired = chapter.sections
    .map((section, index) => ({ index, section }))
    .find(({ section }) => section.materialType === 'main' && !section.passed);

  if (!nextRequired) {
    return { type: 'completed' };
  }

  if (nextRequired.section.resourceType !== 'movie') {
    return {
      type: 'blocked',
      reason: 'human-task',
      taskTitle: nextRequired.section.title,
    };
  }

  if (nextRequired.index >= chapter.openSectionIndex) {
    return {
      type: 'blocked',
      reason: 'locked',
      taskTitle: nextRequired.section.title,
    };
  }

  return { type: 'movie', movieId: nextRequired.section.id };
}

function chapterKey(courseId: number, chapterId: number): string {
  return `${courseId}:${chapterId}`;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function isMonthScope(value: unknown): value is MonthScope {
  return (
    isRecord(value) &&
    isPositiveInteger(value.year) &&
    value.year >= 2000 &&
    value.year <= 9999 &&
    isPositiveInteger(value.month) &&
    value.month <= 12 &&
    value.service === 'basic'
  );
}

function isScopedChapter(value: unknown): value is ScopedChapter {
  return (
    isRecord(value) &&
    isPositiveInteger(value.courseId) &&
    isPositiveInteger(value.chapterId) &&
    typeof value.subjectTitle === 'string' &&
    typeof value.chapterTitle === 'string' &&
    typeof value.deadline === 'string' &&
    Number.isFinite(Date.parse(value.deadline)) &&
    typeof value.order === 'number' &&
    Number.isInteger(value.order) &&
    value.order >= 0
  );
}

function isBlockedChapter(value: unknown): value is BlockedChapter {
  if (!isScopedChapter(value)) return false;
  const candidate = value as ScopedChapter & Record<string, unknown>;
  return (
    ['human-task', 'locked', 'unknown'].includes(String(candidate.reason)) &&
    typeof candidate.taskTitle === 'string'
  );
}

function isMonthPlaybackStatus(value: unknown): value is MonthPlaybackStatus {
  return [
    'searching',
    'navigating',
    'playing',
    'waiting-human',
    'completed-month',
    'paused',
    'error',
  ].includes(String(value));
}

function isMonthPlaybackState(value: unknown): value is MonthPlaybackState {
  if (!isRecord(value)) return false;
  return (
    value.schemaVersion === STATE_SCHEMA_VERSION &&
    typeof value.ownerId === 'string' &&
    value.ownerId.length > 0 &&
    (value.runId === undefined ||
      (typeof value.runId === 'string' && value.runId.length > 0)) &&
    isMonthScope(value.scope) &&
    Array.isArray(value.chapters) &&
    value.chapters.every(isScopedChapter) &&
    typeof value.chapterCursor === 'number' &&
    Number.isInteger(value.chapterCursor) &&
    value.chapterCursor >= 0 &&
    value.chapterCursor <= value.chapters.length &&
    (value.activeChapterKey === undefined ||
      typeof value.activeChapterKey === 'string') &&
    (value.activeMovieId === undefined ||
      isPositiveInteger(value.activeMovieId)) &&
    Array.isArray(value.blocked) &&
    value.blocked.every(isBlockedChapter) &&
    isMonthPlaybackStatus(value.status) &&
    typeof value.startedAt === 'number' &&
    typeof value.updatedAt === 'number'
  );
}

export async function initializeMonthPlaybackOwner(): Promise<void> {
  if (!ownerInitialization) {
    ownerInitialization = (async () => {
      const response: unknown = await browser.runtime.sendMessage({
        type: 'classroom:get-tab-id',
      });
      if (
        !isRecord(response) ||
        typeof response.ownerId !== 'string' ||
        !/^tab:\d+$/.test(response.ownerId)
      ) {
        throw new ApiError(
          'Could not identify the playback tab. Reload the extension.',
        );
      }
      tabOwnerId = response.ownerId;
    })().catch((error: unknown) => {
      ownerInitialization = undefined;
      throw error;
    });
  }
  await ownerInitialization;
}

function getOwnerId(): string {
  if (!tabOwnerId) throw new ApiError('Playback tab is not initialized.');
  return tabOwnerId;
}

async function saveState(
  state: MonthPlaybackState,
  operation: PlaybackOperation,
): Promise<void> {
  await mutateState(async () => {
    await assertOperation(operation);
    state.updatedAt = Date.now();
    await browser.storage.local.set({ [MONTH_PLAYBACK_STATE_KEY]: state });
    // A local pause invalidates synchronously, even while storage is writing.
    assertLocalOperation(operation);
  });
}

function createOperation(state: MonthPlaybackState): PlaybackOperation {
  const operation = {
    generation: ++operationGeneration,
    runId: stateRunId(state),
    location: locationKey(),
  };
  activeOperation = operation;
  return operation;
}

function cancelledResult(): MonthPlaybackResult {
  return { type: 'cancelled' };
}

function addBlockedChapter(
  state: MonthPlaybackState,
  chapter: ScopedChapter,
  reason: BlockedReason,
  taskTitle: string,
): void {
  const key = chapterKey(chapter.courseId, chapter.chapterId);
  const existing = state.blocked.find(
    (blocked) => chapterKey(blocked.courseId, blocked.chapterId) === key,
  );
  if (existing) {
    existing.reason = reason;
    existing.taskTitle = taskTitle;
    return;
  }
  state.blocked.push({ ...chapter, reason, taskTitle });
}

function removeBlockedChapter(
  state: MonthPlaybackState,
  chapter: ScopedChapter,
): void {
  const key = chapterKey(chapter.courseId, chapter.chapterId);
  state.blocked = state.blocked.filter(
    (blocked) => chapterKey(blocked.courseId, blocked.chapterId) !== key,
  );
}

function isTargetAllowed(
  state: MonthPlaybackState,
  target: MovieTarget,
): boolean {
  return state.chapters.some(
    (chapter) =>
      chapter.courseId === target.courseId &&
      chapter.chapterId === target.chapterId,
  );
}

async function navigateToTarget(
  state: MonthPlaybackState,
  target: MovieTarget,
  operation: PlaybackOperation,
): Promise<void> {
  await assertOperation(operation);
  if (
    !isTargetAllowed(state, target) ||
    !isPositiveInteger(target.courseId) ||
    !isPositiveInteger(target.chapterId) ||
    !isPositiveInteger(target.movieId)
  ) {
    throw new ApiError('Blocked navigation outside the selected month.');
  }
  assertLocalOperation(operation);
  window.location.href =
    `/courses/${target.courseId}/chapters/${target.chapterId}` +
    `/movie/${target.movieId}`;
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 401) return 'Please sign in again and retry.';
    if (error.status === 403) return 'This report could not be accessed.';
    return error.message;
  }
  return String(error);
}

export function getMonthScopeFromLocation(): MonthScope | null {
  const match = window.location.pathname.match(
    /^\/study_plans\/month\/(\d{4})\/(\d{1,2})\/?$/,
  );
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const service = new URL(window.location.href).searchParams.get('service');
  if (
    !Number.isInteger(year) ||
    year < 2000 ||
    year > 9999 ||
    !Number.isInteger(month) ||
    month < 1 ||
    month > 12 ||
    (service !== null && service !== 'basic')
  ) {
    return null;
  }
  return { year, month, service: 'basic' };
}

export async function getMonthPlaybackState(): Promise<
  MonthPlaybackState | undefined
> {
  await initializeMonthPlaybackOwner();
  const data = await browser.storage.local.get(MONTH_PLAYBACK_STATE_KEY);
  const value = data[MONTH_PLAYBACK_STATE_KEY] as unknown;
  if (value === undefined) return undefined;
  if (!isMonthPlaybackState(value)) {
    logger.warn('Ignored invalid saved month playback state.');
    return undefined;
  }
  return value;
}

export async function getRememberedMonthScope(): Promise<
  MonthScope | undefined
> {
  const data = await browser.storage.local.get(MONTH_PLAYBACK_SCOPE_KEY);
  const value = data[MONTH_PLAYBACK_SCOPE_KEY] as unknown;
  return isMonthScope(value) ? value : undefined;
}

export async function rememberMonthScope(scope: MonthScope): Promise<void> {
  if (!isMonthScope(scope)) return;
  await browser.storage.local.set({ [MONTH_PLAYBACK_SCOPE_KEY]: scope });
}

export function isMonthPlaybackOwnedByThisTab(
  state: MonthPlaybackState,
): boolean {
  return state.ownerId === getOwnerId();
}

export function isMonthPlaybackRunning(state: MonthPlaybackState): boolean {
  return RUNNING_STATUSES.includes(state.status);
}

export async function startMonthPlayback(
  scope: MonthScope,
): Promise<MonthPlaybackResult> {
  if (!isMonthScope(scope)) {
    return { type: 'error', message: 'Invalid month was selected.' };
  }
  if (schedulerBusy) return cancelledResult();
  schedulerBusy = true;
  const operation: PlaybackOperation = {
    generation: ++operationGeneration,
    runId: crypto.randomUUID(),
    location: locationKey(),
  };
  activeOperation = operation;
  let state: MonthPlaybackState | undefined;
  try {
    await initializeMonthPlaybackOwner();
    assertLocalOperation(operation);
    const now = Date.now();
    state = {
      schemaVersion: 1,
      runId: operation.runId,
      ownerId: getOwnerId(),
      scope,
      chapters: [],
      chapterCursor: 0,
      blocked: [],
      status: 'searching',
      startedAt: now,
      updatedAt: now,
    };
    const reserved = state;
    await mutateState(async () => {
      const existing = await getMonthPlaybackState();
      const settings = await browser.storage.local.get('enabled');
      assertLocalOperation(operation);
      if (settings.enabled === false) {
        throw new PlaybackCancelled('The extension is disabled.');
      }
      if (
        existing &&
        !isMonthPlaybackOwnedByThisTab(existing) &&
        isMonthPlaybackRunning(existing)
      ) {
        const owner: unknown = await browser.runtime.sendMessage({
          type: 'classroom:is-tab-open',
          ownerId: existing.ownerId,
        });
        assertLocalOperation(operation);
        if (!isRecord(owner) || owner.open !== false) {
          throw new PlaybackUnavailable(
            '月別再生は別のタブで実行中です。そのタブで停止してから再開してください。',
          );
        }
      }
      await browser.storage.local.set({ [MONTH_PLAYBACK_STATE_KEY]: reserved });
      assertLocalOperation(operation);
    });
    await assertOperation(operation);
    await rememberMonthScope(scope);
    monthCache.delete(`${scope.year}:${scope.month}`);
    chapterCache.clear();
    const report = await fetchMonthlyReport(scope, true, operation);
    state.chapters = createScopedChapters(report);
    await saveState(state, operation);
    return await advanceState(state, operation);
  } catch (error) {
    if (error instanceof PlaybackCancelled) return cancelledResult();
    if (error instanceof PlaybackUnavailable)
      return { type: 'paused', message: error.message };
    if (state) {
      state.status = 'error';
      try {
        await saveState(state, operation);
      } catch (saveError) {
        if (saveError instanceof PlaybackCancelled) return cancelledResult();
        logger.error(saveError);
      }
    }
    return { type: 'error', message: errorMessage(error) };
  } finally {
    if (activeOperation === operation) activeOperation = undefined;
    schedulerBusy = false;
  }
}

interface AdvanceOptions {
  completedMovieId?: number;
}

function locationMatchesTarget(state: MonthPlaybackState): boolean {
  const match = window.location.pathname.match(
    /^\/courses\/(\d+)\/chapters\/(\d+)\/movie\/(\d+)\/?$/,
  );
  if (!match) return false;
  const courseId = Number(match[1]);
  const chapterId = Number(match[2]);
  const movieId = Number(match[3]);
  return (
    isPositiveInteger(movieId) &&
    state.activeChapterKey === chapterKey(courseId, chapterId) &&
    state.activeMovieId === movieId &&
    isTargetAllowed(state, { courseId, chapterId, movieId })
  );
}

export async function advanceWithinSelectedMonth(
  options?: AdvanceOptions,
): Promise<MonthPlaybackResult> {
  if (schedulerBusy) return cancelledResult();
  schedulerBusy = true;
  let operation: PlaybackOperation | undefined;
  const generation = operationGeneration;
  const location = locationKey();
  try {
    const state = await getMonthPlaybackState();
    if (
      generation !== operationGeneration ||
      location !== locationKey() ||
      !state ||
      !isMonthPlaybackOwnedByThisTab(state) ||
      !isMonthPlaybackRunning(state)
    )
      return cancelledResult();

    // An end event must belong to the exact movie the scheduler selected.
    // Never infer completion from a stale DOM list or a route without an ID.
    if (
      !locationMatchesTarget(state) ||
      options?.completedMovieId === undefined ||
      options.completedMovieId !== state.activeMovieId
    ) {
      await pauseMonthPlayback();
      return {
        type: 'paused',
        message:
          '再生中の動画を確認できなかったため、一時停止しました。月のボタンから再開してください。',
      };
    }
    operation = createOperation(state);
    await assertOperation(operation);
    return await advanceState(state, operation, options);
  } catch (error) {
    if (error instanceof PlaybackCancelled) return cancelledResult();
    return { type: 'error', message: errorMessage(error) };
  } finally {
    if (activeOperation === operation) activeOperation = undefined;
    schedulerBusy = false;
  }
}

async function advanceState(
  state: MonthPlaybackState,
  operation: PlaybackOperation,
  options?: AdvanceOptions,
): Promise<MonthPlaybackResult> {
  try {
    await assertOperation(operation);
    // Chapters blocked during this pass were just inspected and must not be
    // immediately requested again.
    const recheckableBlockedKeys = new Set(
      state.blocked.map((chapter) =>
        chapterKey(chapter.courseId, chapter.chapterId),
      ),
    );
    const inspectedChapterKeys = new Set<string>();
    const previousActiveChapterKey = state.activeChapterKey;
    if (previousActiveChapterKey) {
      const activeChapterIndex = state.chapters.findIndex(
        (chapter) =>
          chapterKey(chapter.courseId, chapter.chapterId) ===
          previousActiveChapterKey,
      );
      if (activeChapterIndex >= 0) {
        state.chapterCursor = activeChapterIndex;
      }
    }

    // Keep the active target while checking progress. A paused scan must not
    // lose the movie/chapter whose completion still needs confirmation.
    state.status = 'searching';
    await saveState(state, operation);

    for (
      let index = state.chapterCursor;
      index < state.chapters.length;
      index += 1
    ) {
      const scopedChapter = state.chapters[index];
      state.chapterCursor = index;
      const currentChapterKey = chapterKey(
        scopedChapter.courseId,
        scopedChapter.chapterId,
      );
      inspectedChapterKeys.add(currentChapterKey);
      await assertOperation(operation);
      const shouldRefreshActiveChapter =
        currentChapterKey === previousActiveChapterKey;
      let inspection = inspectChapter(
        await fetchChapter(
          scopedChapter,
          shouldRefreshActiveChapter ||
            recheckableBlockedKeys.has(currentChapterKey),
          operation,
        ),
      );
      await assertOperation(operation);

      if (
        shouldRefreshActiveChapter &&
        options?.completedMovieId !== undefined
      ) {
        for (const retryDelay of CHAPTER_PROGRESS_RETRY_DELAYS) {
          // Completion and unlocking the next movie may be reflected in
          // separate responses. Give both a bounded chance to catch up.
          const progressPending =
            (inspection.type === 'movie' &&
              inspection.movieId === options.completedMovieId) ||
            (inspection.type === 'blocked' && inspection.reason === 'locked');
          if (!progressPending) break;
          await delay(retryDelay);
          await assertOperation(operation);
          inspection = inspectChapter(
            await fetchChapter(scopedChapter, true, operation),
          );
          await assertOperation(operation);
        }

        if (
          inspection.type === 'movie' &&
          inspection.movieId === options.completedMovieId
        ) {
          state.status = 'paused';
          await saveState(state, operation);
          return {
            type: 'paused',
            message:
              '動画の完了状態がまだ反映されていません。少し待ってから再開してください。',
          };
        }
      }

      if (inspection.type === 'completed') {
        removeBlockedChapter(state, scopedChapter);
        state.chapterCursor = index + 1;
        await saveState(state, operation);
        continue;
      }

      if (inspection.type === 'blocked') {
        addBlockedChapter(
          state,
          scopedChapter,
          inspection.reason,
          inspection.taskTitle,
        );
        state.chapterCursor = index + 1;
        await saveState(state, operation);
        continue;
      }

      const target: MovieTarget = {
        courseId: scopedChapter.courseId,
        chapterId: scopedChapter.chapterId,
        movieId: inspection.movieId,
      };
      if (!isTargetAllowed(state, target)) {
        throw new ApiError('Blocked a target outside the selected month.');
      }

      removeBlockedChapter(state, scopedChapter);
      state.chapterCursor = index;
      state.activeChapterKey = chapterKey(
        scopedChapter.courseId,
        scopedChapter.chapterId,
      );
      state.activeMovieId = target.movieId;
      state.status = 'navigating';
      await saveState(state, operation);
      await navigateToTarget(state, target, operation);
      return { type: 'navigating', target };
    }

    state.activeChapterKey = undefined;
    state.activeMovieId = undefined;
    // No known movie remains. Refresh chapters that were already blocked once
    // and resume only if one of them now exposes a playable movie.
    for (const blockedChapter of [...state.blocked].sort(
      (left, right) => left.order - right.order,
    )) {
      const key = chapterKey(blockedChapter.courseId, blockedChapter.chapterId);
      if (!recheckableBlockedKeys.has(key) || inspectedChapterKeys.has(key))
        continue;
      inspectedChapterKeys.add(key);
      await assertOperation(operation);

      const chapterIndex = state.chapters.findIndex(
        (chapter) => chapterKey(chapter.courseId, chapter.chapterId) === key,
      );
      if (chapterIndex < 0) {
        removeBlockedChapter(state, blockedChapter);
        continue;
      }

      const scopedChapter = state.chapters[chapterIndex];
      const inspection = inspectChapter(
        await fetchChapter(scopedChapter, true, operation),
      );
      await assertOperation(operation);
      if (inspection.type === 'completed') {
        removeBlockedChapter(state, scopedChapter);
        continue;
      }
      if (inspection.type === 'blocked') {
        addBlockedChapter(
          state,
          scopedChapter,
          inspection.reason,
          inspection.taskTitle,
        );
        continue;
      }

      const target: MovieTarget = {
        courseId: scopedChapter.courseId,
        chapterId: scopedChapter.chapterId,
        movieId: inspection.movieId,
      };
      if (!isTargetAllowed(state, target)) {
        throw new ApiError('Blocked a target outside the selected month.');
      }

      removeBlockedChapter(state, scopedChapter);
      state.chapterCursor = chapterIndex;
      state.activeChapterKey = key;
      state.activeMovieId = target.movieId;
      state.status = 'navigating';
      await saveState(state, operation);
      await navigateToTarget(state, target, operation);
      return { type: 'navigating', target };
    }

    if (state.blocked.length > 0) {
      state.status = 'waiting-human';
      await saveState(state, operation);
      return { type: 'waiting-human', blocked: state.blocked };
    }

    state.status = 'completed-month';
    await saveState(state, operation);
    return { type: 'completed-month', scope: state.scope };
  } catch (error) {
    if (error instanceof PlaybackCancelled) return cancelledResult();
    state.status = 'error';
    try {
      await saveState(state, operation);
    } catch (saveError) {
      if (saveError instanceof PlaybackCancelled) return cancelledResult();
      logger.error(saveError);
    }
    return { type: 'error', message: errorMessage(error) };
  }
}

export async function pauseMonthPlayback(): Promise<void> {
  // Invalidate before the first await so even an in-flight write cannot lead
  // to navigation. The serialized pause write follows that write.
  const generation = ++operationGeneration;
  activeOperation = undefined;
  for (const controller of activeApiControllers) controller.abort();
  await mutateState(async () => {
    const state = await getMonthPlaybackState();
    if (
      generation !== operationGeneration ||
      !state ||
      !isMonthPlaybackOwnedByThisTab(state) ||
      !isMonthPlaybackRunning(state)
    )
      return;
    state.status = 'paused';
    state.updatedAt = Date.now();
    await browser.storage.local.set({ [MONTH_PLAYBACK_STATE_KEY]: state });
  });
}

export async function stopMonthPlayback(): Promise<void> {
  // Retain the scope/state so stopping does not silently switch back to the
  // legacy chapter auto-advance on the next ended event.
  await pauseMonthPlayback();
}

export async function synchronizeMonthPlaybackWithLocation(): Promise<void> {
  const location = locationKey();
  const state = await getMonthPlaybackState();
  if (
    location !== locationKey() ||
    !state ||
    !isMonthPlaybackOwnedByThisTab(state) ||
    !isMonthPlaybackRunning(state)
  )
    return;

  // Searching is valid only while an operation in this document is running.
  // Reloading halfway through a scan must not leave an orphaned ON state.
  if (
    activeOperation &&
    stateRunId(state) === activeOperation.runId &&
    location === activeOperation.location
  )
    return;

  if (!locationMatchesTarget(state) || state.status === 'searching') {
    await pauseMonthPlayback();
    return;
  }
  if (state.status === 'playing') return;

  await mutateState(async () => {
    const current = await getMonthPlaybackState();
    if (
      location !== locationKey() ||
      !current ||
      stateRunId(current) !== stateRunId(state) ||
      !isMonthPlaybackOwnedByThisTab(current) ||
      current.status !== 'navigating' ||
      !locationMatchesTarget(current)
    )
      return;
    current.status = 'playing';
    current.updatedAt = Date.now();
    await browser.storage.local.set({ [MONTH_PLAYBACK_STATE_KEY]: current });
  });
}
