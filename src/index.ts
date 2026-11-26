import logger from 'logger';
import {
  MONTH_PLAYBACK_SCOPE_KEY,
  MONTH_PLAYBACK_STATE_KEY,
  type MonthPlaybackResult,
  type MonthScope,
  advanceWithinSelectedMonth,
  getMonthPlaybackState,
  getMonthScopeFromLocation,
  getRememberedMonthScope,
  isMonthPlaybackOwnedByThisTab,
  isMonthPlaybackRunning,
  pauseMonthPlayback,
  startMonthPlayback,
  stopMonthPlayback,
  synchronizeMonthPlaybackWithLocation,
} from 'monthPlayback';
import browser from 'webextension-polyfill';

browser.runtime.onMessage.addListener((message: unknown) => {
  if (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === 'classroom:month-owner-alive'
  ) {
    return Promise.resolve({ open: true });
  }
  return undefined;
});

// Show in log when extension is loaded
logger.info('Extension loaded.');
logger.info(
  'Please star the repository if you like!\nhttps://github.com/minagishl/classroom',
);

// Flags and constants
let isEnabled = true;
let isValidPath: boolean | undefined;
let lastExecutionTime = 0;
let lastVideoPlayerTime = 0;
let lastMovingVideoTime = 0;
let previousBackgroundAutoPlay = false;
let videoPlayer: HTMLMediaElement | null = null;
let completed = false;
let autoPlayEnabled = true;
let backgroundAutoPlay = false;
let returnToChapter = true;
let hideUI = false;
let monthAdvanceInProgress = false;
let monthPlaybackOperation: Promise<void> | undefined;
let monthButtonClickInProgress = false;
let videoEndInProgress = false;
let videoMonitorReady = false;
let videoMonitorInProgress = false;
let videoLocation = '';
let videoSource = '';
let lastPageLocation = '';
let staleVideoPlayer: HTMLMediaElement | null = null;
let staleVideoSource = '';
let handledVideoEnd = false;
let monthButtonUpdateScheduled = false;
let monthButtonUpdateVersion = 0;
let lastMonthButtonLocation = '';

const HIDDEN_BACKGROUND_BUTTON: boolean = false;
const RGB_COLOR_GREEN = 'rgb(11, 183, 118)';
const TYPE_SUPPLEMENT_SUFFIX = '-plus';
const REDIRECT_TIME = 3000;
const COOL_TIME = 5000;
const MONTH_PLAYBACK_BUTTON_ID = 'monthPlaybackButton';
const BUTTON_STYLE = `
  position: fixed;
  z-index: 99999;
  padding: 10px;
  background-color: #007bff;
  color: white;
  border: none;
  border-radius: 5px;
  cursor: pointer;
  display: flex;
  justify-content: space-between;
  align-items: center;
`;

// Initialize extension state from storage
async function updateIsEnabled(): Promise<void> {
  const data = await browser.storage.local.get([
    'enabled',
    'autoPlayEnabled',
    'backgroundAutoPlay',
    'returnToChapter',
    'hideUI',
  ]);
  isEnabled =
    data.enabled !== undefined && typeof data.enabled === 'boolean'
      ? data.enabled
      : true;
  autoPlayEnabled =
    data.autoPlayEnabled !== undefined &&
    typeof data.autoPlayEnabled === 'boolean'
      ? data.autoPlayEnabled
      : true;
  backgroundAutoPlay =
    data.backgroundAutoPlay !== undefined &&
    typeof data.backgroundAutoPlay === 'boolean'
      ? data.backgroundAutoPlay
      : false;
  returnToChapter =
    data.returnToChapter !== undefined &&
    typeof data.returnToChapter === 'boolean'
      ? data.returnToChapter
      : true;
  hideUI =
    data.hideUI !== undefined && typeof data.hideUI === 'boolean'
      ? data.hideUI
      : false;
  if (isEnabled) {
    await browser.storage.local.set({ enabled: true });
  } else {
    await pauseMonthPlayback().catch(logger.error);
  }
  toggleExtension();
  updateButtons();
}

function updateMonthPlaybackRuntimeState(): Promise<void> {
  scheduleMonthPlaybackButtonUpdate(true);
  return Promise.resolve();
}

function toggleExtension(): void {
  logger.info(`Extension is ${isEnabled ? 'enabled' : 'disabled'}.`);
}

function getIsValidPath(): boolean {
  if (isValidPath === undefined) {
    const url = new URL(window.location.href);
    isValidPath = /\/courses\/\w+\/chapters\/\w+\/movie/.test(url.pathname);
  }
  return isValidPath;
}

// Create toggle buttons
function createToggleButton(
  id: string,
  text: string,
  bottom: number,
  value: boolean,
  handler: () => void,
  minWidth = 120,
  maxWidth = 200,
): void {
  if (hideUI || document.getElementById(id)) return;
  const button = document.createElement('button');
  button.id = id;
  button.style.cssText = BUTTON_STYLE;
  button.style.bottom = `${bottom}px`;
  button.style.right = '40px';
  button.style.minWidth = `${minWidth}px`;
  button.style.maxWidth = `${maxWidth}px`;
  button.innerHTML = `<span style="flex-grow: 1; text-align: left;">${text}:</span><span>${value ? 'ON' : 'OFF'}</span>`;
  button.addEventListener('click', handler);
  document.body.appendChild(button);
}

async function createToggleButtons(): Promise<void> {
  createToggleButton(
    'autoPlayToggleButton',
    'Automatic',
    HIDDEN_BACKGROUND_BUTTON ? 50 : 90,
    autoPlayEnabled,
    () => {
      autoPlayEnabled = !autoPlayEnabled;
      updateButton('autoPlayToggleButton', 'Automatic', autoPlayEnabled);
      browser.storage.local.set({ autoPlayEnabled }).catch(logger.error);
    },
  );

  createToggleButton(
    'extensionToggleButton',
    'Extension',
    HIDDEN_BACKGROUND_BUTTON ? 10 : 50,
    isEnabled,
    () => {
      isEnabled = !isEnabled;
      if (!isEnabled) void pauseMonthPlayback().catch(logger.error);
      updateButton('extensionToggleButton', 'Extension', isEnabled);
      browser.storage.local.set({ enabled: isEnabled }).catch(logger.error);
      toggleExtension();
    },
  );

  if (HIDDEN_BACKGROUND_BUTTON) {
    return;
  }

  createToggleButton(
    'backgroundAutoPlayToggleButton',
    'Background',
    10,
    backgroundAutoPlay,
    () => {
      backgroundAutoPlay = !backgroundAutoPlay;
      updateButton(
        'backgroundAutoPlayToggleButton',
        'Background',
        backgroundAutoPlay,
      );
      browser.storage.local.set({ backgroundAutoPlay }).catch(logger.error);
    },
    135,
    135,
  );
}

function monthScopeEquals(
  left: { year: number; month: number },
  right: { year: number; month: number },
): boolean {
  return left.year === right.year && left.month === right.month;
}

function monthPlaybackButtonLabel(
  month: number,
  status: 'start' | 'running' | 'rescan' | 'completed' | 'paused' | 'other-tab',
): string {
  switch (status) {
    case 'start':
      return `${month}月を再生`;
    case 'running':
      return `${month}月再生: ON`;
    case 'rescan':
      return `${month}月を再スキャン`;
    case 'completed':
      return `${month}月: 完了`;
    case 'paused':
      return `${month}月を再開`;
    case 'other-tab':
      return `${month}月: 他タブで実行中`;
  }
}

async function handleMonthPlaybackResult(
  result: MonthPlaybackResult,
): Promise<void> {
  await updateMonthPlaybackRuntimeState();
  switch (result.type) {
    case 'navigating':
      lastMovingVideoTime = Date.now();
      logger.info('Moving to a video in the selected month.');
      return;
    case 'waiting-human': {
      const tasks = result.blocked
        .slice(0, 5)
        .map((chapter) => {
          const subject = chapter.subjectTitle || chapter.chapterTitle;
          return `・${subject}: ${chapter.taskTitle || '確認が必要な教材'}`;
        })
        .join('\n');
      const remaining = Math.max(0, result.blocked.length - 5);
      const suffix = remaining > 0 ? `\nほか${remaining}件` : '';
      window.alert(
        `選択した月の現在再生可能な動画を再生しました。\n確認が必要な章: ${result.blocked.length}件\n\n${tasks}${suffix}\n\n確認テストなどを進めた後、再スキャンしてください。`,
      );
      return;
    }
    case 'completed-month':
      window.alert(`${result.scope.month}月の必修動画をすべて再生しました。`);
      return;
    case 'cancelled':
      return;
    case 'paused':
      window.alert(result.message);
      logger.warn(result.message);
      return;
    case 'error':
      window.alert(`月別再生を停止しました。\n${result.message}`);
      logger.error(result.message);
  }
}

async function runMonthOperation(
  operation: () => Promise<MonthPlaybackResult>,
): Promise<void> {
  monthAdvanceInProgress = true;
  const pending = operation().then(handleMonthPlaybackResult);
  monthPlaybackOperation = pending;
  try {
    await pending;
  } finally {
    if (monthPlaybackOperation === pending) {
      monthPlaybackOperation = undefined;
      monthAdvanceInProgress = false;
    }
  }
}

async function runMonthAdvance(options: {
  completedMovieId?: number;
}): Promise<void> {
  if (monthAdvanceInProgress) return;
  await runMonthOperation(() => advanceWithinSelectedMonth(options));
}

async function handleMonthPlaybackButtonClick(): Promise<void> {
  // Lock before the first await, but keep stop available during a long scan.
  if (monthButtonClickInProgress) return;
  monthButtonClickInProgress = true;
  const requestedLocation = window.location.href;
  let scopeToStart: MonthScope | undefined;
  try {
    const pageScope = getMonthScopeFromLocation();
    const state = await getMonthPlaybackState();
    const rememberedScope = await getRememberedMonthScope();
    const owned = state !== undefined && isMonthPlaybackOwnedByThisTab(state);

    if (state && owned && isMonthPlaybackRunning(state)) {
      if (pageScope && !monthScopeEquals(pageScope, state.scope)) {
        const replace = window.confirm(
          `${state.scope.month}月の再生を終了して、` +
            `${pageScope.month}月を開始しますか？`,
        );
        if (!replace) return;
        await stopMonthPlayback();
        // Wait for the cancelled request to settle before starting its successor.
        await monthPlaybackOperation;
      } else {
        await stopMonthPlayback();
        await updateMonthPlaybackRuntimeState();
        return;
      }
    }

    if (window.location.href !== requestedLocation || monthAdvanceInProgress) {
      return;
    }
    if (!isEnabled) {
      window.alert('拡張機能を有効にしてから月別再生を開始してください。');
      return;
    }
    scopeToStart =
      pageScope ?? (owned ? state?.scope : undefined) ?? rememberedScope;
    if (!scopeToStart) {
      window.alert('月のレポート画面から開始してください。');
      return;
    }
    monthAdvanceInProgress = true;
  } finally {
    monthButtonClickInProgress = false;
  }

  // The scheduler checks other-tab ownership and liveness before acquisition.
  const scope = scopeToStart;
  await runMonthOperation(() => startMonthPlayback(scope));
}

async function updateMonthPlaybackButton(): Promise<void> {
  const version = ++monthButtonUpdateVersion;
  const location = window.location.href;
  const pageScope = getMonthScopeFromLocation();
  const state = await getMonthPlaybackState();
  const rememberedScope = await getRememberedMonthScope();
  if (version !== monthButtonUpdateVersion) return;
  if (location !== window.location.href) {
    scheduleMonthPlaybackButtonUpdate(true);
    return;
  }
  const owned = state !== undefined && isMonthPlaybackOwnedByThisTab(state);
  const existing = document.getElementById(MONTH_PLAYBACK_BUTTON_ID);

  if (hideUI) {
    existing?.remove();
    return;
  }

  const displayScope =
    pageScope ??
    (owned ? state?.scope : undefined) ??
    rememberedScope ??
    state?.scope;
  const month = displayScope?.month;
  const buttonBottom = '130px';

  let label =
    month === undefined ? '月別再生' : monthPlaybackButtonLabel(month, 'start');
  if (state && !owned && isMonthPlaybackRunning(state)) {
    label = monthPlaybackButtonLabel(state.scope.month, 'other-tab');
  } else if (
    state &&
    owned &&
    (isMonthPlaybackRunning(state) ||
      pageScope === null ||
      monthScopeEquals(pageScope, state.scope))
  ) {
    switch (state.status) {
      case 'searching':
      case 'navigating':
      case 'playing':
        label = monthPlaybackButtonLabel(state.scope.month, 'running');
        break;
      case 'waiting-human':
      case 'error':
        label = monthPlaybackButtonLabel(state.scope.month, 'rescan');
        break;
      case 'completed-month':
        label = monthPlaybackButtonLabel(state.scope.month, 'completed');
        break;
      case 'paused':
        label = monthPlaybackButtonLabel(state.scope.month, 'paused');
        break;
    }
  }

  if (existing) {
    // Replacing identical text still triggers our subtree MutationObserver.
    if (existing.textContent !== label) existing.textContent = label;
    existing.style.bottom = buttonBottom;
    existing.style.minWidth = '';
    return;
  }

  const button = document.createElement('button');
  button.id = MONTH_PLAYBACK_BUTTON_ID;
  button.style.cssText = BUTTON_STYLE;
  button.style.bottom = buttonBottom;
  button.style.right = '40px';
  button.textContent = label;
  button.addEventListener('click', () => {
    void handleMonthPlaybackButtonClick().catch(logger.error);
  });
  document.body.appendChild(button);
}

function scheduleMonthPlaybackButtonUpdate(force = false): void {
  const locationKey = `${window.location.pathname}${window.location.search}`;
  const buttonNeedsRestoring =
    !hideUI && document.getElementById(MONTH_PLAYBACK_BUTTON_ID) === null;
  if (
    !force &&
    locationKey === lastMonthButtonLocation &&
    !buttonNeedsRestoring
  ) {
    return;
  }
  lastMonthButtonLocation = locationKey;
  if (monthButtonUpdateScheduled) return;
  monthButtonUpdateScheduled = true;
  window.setTimeout(() => {
    monthButtonUpdateScheduled = false;
    void updateMonthPlaybackButton().catch(logger.error);
  }, 0);
}

function updateButton(id: string, text: string, value: boolean): void {
  const button = document.getElementById(id);
  if (button !== null) {
    button.innerHTML = `<span style="flex-grow: 1; text-align: left;">${text}:</span><span>${value ? 'ON' : 'OFF'}</span>`;
  }
}

function updateButtons(): void {
  updateButton('autoPlayToggleButton', 'Automatic', autoPlayEnabled);
  updateButton('extensionToggleButton', 'Extension', isEnabled);
  updateButton(
    'backgroundAutoPlayToggleButton',
    'Background',
    backgroundAutoPlay,
  );
}

void (async () => {
  await updateIsEnabled();
  await createToggleButtons();
  scheduleMonthPlaybackButtonUpdate(true);
  videoMonitorReady = true;
  await monitorVideoPlayer();
})().catch(logger.error);

browser.storage.onChanged.addListener((changes) => {
  if (changes.enabled !== undefined) {
    isEnabled =
      typeof changes.enabled.newValue === 'boolean'
        ? changes.enabled.newValue
        : isEnabled;
    if (!isEnabled) {
      void pauseMonthPlayback().catch(logger.error);
    }
    logger.info(`Extension is now ${isEnabled ? 'enabled' : 'disabled'}`);
    window.alert(`Extension is now ${isEnabled ? 'enabled' : 'disabled'}`);
    updateButtons();
  }
  if (changes.autoPlayEnabled !== undefined) {
    autoPlayEnabled =
      typeof changes.autoPlayEnabled.newValue === 'boolean'
        ? changes.autoPlayEnabled.newValue
        : autoPlayEnabled;
    updateButtons();
  }
  if (changes.backgroundAutoPlay !== undefined) {
    backgroundAutoPlay =
      typeof changes.backgroundAutoPlay.newValue === 'boolean'
        ? changes.backgroundAutoPlay.newValue
        : backgroundAutoPlay;
    updateButtons();
  }
  if (changes.returnToChapter !== undefined) {
    returnToChapter =
      typeof changes.returnToChapter.newValue === 'boolean'
        ? changes.returnToChapter.newValue
        : returnToChapter;
    window.alert(
      `Return to chapter is now ${returnToChapter ? 'enabled' : 'disabled'}`,
    );
  }
  if (changes.hideUI !== undefined) {
    hideUI =
      typeof changes.hideUI.newValue === 'boolean'
        ? changes.hideUI.newValue
        : hideUI;
    window.alert(`UI buttons are now ${hideUI ? 'hidden' : 'visible'}`);

    // Remove existing buttons if UI is hidden
    if (hideUI) {
      for (const id of [
        'autoPlayToggleButton',
        'extensionToggleButton',
        'backgroundAutoPlayToggleButton',
        MONTH_PLAYBACK_BUTTON_ID,
        'videoPlayButton',
      ]) {
        const button = document.getElementById(id);
        if (button) button.remove();
      }
    } else {
      // Recreate buttons if UI is shown
      void createToggleButtons();
      scheduleMonthPlaybackButtonUpdate(true);
    }
  }
  if (changes[MONTH_PLAYBACK_STATE_KEY] !== undefined) {
    void updateMonthPlaybackRuntimeState().catch(logger.error);
  }
  if (changes[MONTH_PLAYBACK_SCOPE_KEY] !== undefined) {
    scheduleMonthPlaybackButtonUpdate(true);
  }
});

function createPlayButton(video: HTMLMediaElement): void {
  if (hideUI) return;

  const existingButton = document.getElementById('videoPlayButton');
  if (existingButton) return;

  const button = document.createElement('button');
  button.id = 'videoPlayButton';
  button.style.cssText = BUTTON_STYLE;
  button.style.bottom = '170px';
  button.style.right = '40px';
  button.innerHTML = '<span>Play Video</span>';

  button.addEventListener('click', () => {
    if (video !== videoPlayer || videoLocation !== window.location.pathname) {
      button.remove();
      return;
    }
    video
      .play()
      .then(() => button.remove())
      .catch(logger.error);
  });

  document.body.appendChild(button);
}

function handleVideoEnd(): void {
  void advanceAfterVideoEnd().catch(logger.error);
}

async function advanceAfterVideoEnd(): Promise<void> {
  const video = videoPlayer;
  const path = window.location.pathname;
  const source = video?.currentSrc ?? '';
  const now = Date.now();
  if (
    !video ||
    !video.ended ||
    videoLocation !== path ||
    handledVideoEnd ||
    videoEndInProgress ||
    monthAdvanceInProgress ||
    !isEnabled ||
    now - lastExecutionTime < COOL_TIME ||
    now - lastMovingVideoTime < COOL_TIME
  ) {
    return;
  }
  if (document.hidden && !backgroundAutoPlay) {
    if (!previousBackgroundAutoPlay) {
      logger.info('Did not move because it was playing in the background');
    }
    previousBackgroundAutoPlay = true;
    return;
  }

  previousBackgroundAutoPlay = false;
  videoEndInProgress = true;
  lastExecutionTime = now;
  try {
    const state = await getMonthPlaybackState();
    // A route or player can change while extension storage is being read.
    if (
      !isEnabled ||
      monthAdvanceInProgress ||
      video !== videoPlayer ||
      path !== window.location.pathname ||
      source !== video.currentSrc ||
      !video.ended ||
      (document.hidden && !backgroundAutoPlay)
    ) {
      return;
    }

    if (state) {
      // Never fall back to legacy chapter progression for a paused/error run,
      // or let a second tab advance independently of the month's scheduler.
      if (
        isMonthPlaybackOwnedByThisTab(state) &&
        isMonthPlaybackRunning(state)
      ) {
        await runMonthAdvance({ completedMovieId: getMovieIdFromLocation() });
        handledVideoEnd = video === videoPlayer && path === videoLocation;
      }
      return;
    }

    logger.info('Video ended.');
    const list = getList();
    if (list.length === 0) return; // Missing DOM is not chapter completion.
    const index = findIndex(list);
    if (index !== -1) {
      await moveElement(index + 1);
      lastMovingVideoTime = Date.now();
      handledVideoEnd = video === videoPlayer && path === videoLocation;
      logger.info('Moving to the next video.');
    } else if (!completed) {
      completed = true;
      handledVideoEnd = true;
      window.alert('All videos have been completed.');
      logger.info('All videos have been completed.');

      if (returnToChapter) {
        logger.info(`Move to chapter after ${REDIRECT_TIME / 1000} seconds...`);
        window.setTimeout(() => {
          void (async () => {
            const state = await getMonthPlaybackState();
            if (
              !isEnabled ||
              !returnToChapter ||
              window.location.pathname !== path ||
              state !== undefined
            ) {
              return;
            }
            const course = path.split('/')[2];
            const chapter = path.split('/')[4];
            window.location.href = `/courses/${course}/chapters/${chapter}`;
          })().catch(logger.error);
        }, REDIRECT_TIME);
      }
    }
  } finally {
    videoEndInProgress = false;
  }
}

function getMovieIdFromLocation(): number | undefined {
  const match = window.location.pathname.match(
    /^\/courses\/\d+\/chapters\/\d+\/movie\/(\d+)\/?$/,
  );
  if (!match) return undefined;
  const movieId = Number(match[1]);
  return Number.isInteger(movieId) && movieId > 0 ? movieId : undefined;
}

function getVideoPlayer(): HTMLMediaElement | null {
  try {
    const iframeElement = document.querySelector<HTMLIFrameElement>(
      'iframe[title="教材"]',
    );
    const iframeDocument =
      iframeElement?.contentDocument ?? iframeElement?.contentWindow?.document;
    return iframeDocument?.querySelector<HTMLMediaElement>('video') ?? null;
  } catch {
    return null;
  }
}

function detachVideoPlayer(): void {
  videoPlayer?.removeEventListener('ended', handleVideoEnd);
  videoPlayer?.removeEventListener('playing', handleVideoPlaying);
  videoPlayer = null;
  videoSource = '';
  videoLocation = '';
  handledVideoEnd = false;
  document.getElementById('videoPlayButton')?.remove();
}

function handleVideoPlaying(): void {
  handledVideoEnd = false;
  document.getElementById('videoPlayButton')?.remove();
}

async function monitorVideoPlayer(): Promise<void> {
  if (!videoMonitorReady || videoMonitorInProgress) return;
  videoMonitorInProgress = true;
  try {
    const pageLocation = `${window.location.pathname}${window.location.search}`;
    if (pageLocation !== lastPageLocation) {
      // SPA navigation may briefly leave the old, ended player in the iframe.
      // Do not treat it as the new route's video before its source changes.
      if (videoLocation && videoLocation !== window.location.pathname) {
        staleVideoPlayer = videoPlayer;
        staleVideoSource = videoSource;
      }
      detachVideoPlayer();
      isValidPath = undefined;
      completed = false;
      await synchronizeMonthPlaybackWithLocation();
      lastPageLocation = pageLocation;
      scheduleMonthPlaybackButtonUpdate(true);
      if (
        pageLocation !== `${window.location.pathname}${window.location.search}`
      ) {
        return;
      }
    }

    scheduleMonthPlaybackButtonUpdate();
    if (!getIsValidPath()) return;
    const video = getVideoPlayer();
    const source = video?.currentSrc || video?.getAttribute('src') || '';
    if (!video || (video === staleVideoPlayer && source === staleVideoSource)) {
      if (videoPlayer) detachVideoPlayer();
      if (Date.now() - lastVideoPlayerTime > COOL_TIME) {
        logger.info('Video player not found.');
        lastVideoPlayerTime = Date.now();
      }
      return;
    }
    staleVideoPlayer = null;
    if (video !== videoPlayer || source !== videoSource) {
      detachVideoPlayer();
      videoPlayer = video;
      videoSource = source;
      videoLocation = window.location.pathname;
      logger.info('Video player found.');
      // Always bind ended, including when play() is attempted or already ended.
      video.addEventListener('ended', handleVideoEnd);
      video.addEventListener('playing', handleVideoPlaying);
      video.setAttribute('playsinline', '');
      video.setAttribute('muted', '');
      video.setAttribute('controls', '');
      if (autoPlayEnabled && isEnabled) {
        video.setAttribute('autoplay', '');
        if (!video.ended && video.paused) {
          void video.play().catch(() => {
            if (video === videoPlayer && video.paused) createPlayButton(video);
          });
        }
      }
      if (!video.ended && video.paused) createPlayButton(video);
    }
    // Keep checking ended: hidden tabs, cooldowns and disabled extensions may
    // defer an ended event. Also detect replacements inside the iframe, whose
    // DOM is not observed by the parent document's MutationObserver.
    if (video.ended) handleVideoEnd();
  } finally {
    videoMonitorInProgress = false;
  }
}

// Exactly one monitor; DOM mutations must never allocate additional intervals.
window.setInterval(() => {
  void monitorVideoPlayer().catch(logger.error);
}, 500);
document.addEventListener('visibilitychange', () => {
  void monitorVideoPlayer().catch(logger.error);
});
const observer = new MutationObserver(() => {
  scheduleMonthPlaybackButtonUpdate();
});
observer.observe(document.body, { childList: true, subtree: true });

interface ListItem {
  title: string;
  passed: boolean;
  type: string;
}

function findIndex(data: ListItem[]): number {
  return data.findIndex((item) => item.type === 'main' && !item.passed);
}

function getList(): ListItem[] {
  let elements: NodeListOf<HTMLLIElement>;

  elements = document.querySelectorAll<HTMLLIElement>(
    'ul[aria-label="必修教材リスト"] > li',
  );

  if (elements.length === 0) {
    elements = document.querySelectorAll<HTMLLIElement>(
      'ul[aria-label="課外教材リスト"] > li',
    );

    if (elements.length === 0) {
      logger.error('No elements found.');
      return [];
    }
  }

  return Array.from(elements).map((element) => {
    const titleElement = element.querySelector<HTMLSpanElement>(
      'div div div span:nth-child(2)',
    );
    const title = titleElement?.textContent?.trim() ?? '';
    const iconElement = element.querySelector<HTMLElement>('div > svg');
    const iconColor = iconElement
      ? window.getComputedStyle(iconElement).color
      : '';
    const passed =
      (iconColor === RGB_COLOR_GREEN ||
        element.textContent?.includes('視聴済み') ||
        element.textContent?.includes('理解した')) ??
      false;
    const iconType = iconElement?.getAttribute('type') ?? '';
    const type = iconType.endsWith(TYPE_SUPPLEMENT_SUFFIX)
      ? 'supplement'
      : 'main';
    return { title, passed, type };
  });
}

async function moveElement(number: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let element: HTMLElement | null = null;

    element = document.querySelector<HTMLElement>(
      `ul[aria-label="必修教材リスト"] li:nth-child(${number}) div`,
    );

    if (element === null) {
      element = document.querySelector<HTMLElement>(
        `ul[aria-label="課外教材リスト"] li:nth-child(${number}) div`,
      );
    }

    if (element === null) {
      reject(
        new Error(`Error: cannot find an element with the number ${number}`),
      );
    } else {
      element.dispatchEvent(
        new MouseEvent('click', {
          bubbles: true,
          cancelable: true,
          view: window,
        }),
      );
      resolve();
    }
  });
}
