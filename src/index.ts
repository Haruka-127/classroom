import logger from 'logger';
import {
  MONTH_PLAYBACK_SCOPE_KEY,
  MONTH_PLAYBACK_STATE_KEY,
  type MonthPlaybackResult,
  advanceWithinSelectedMonth,
  getMonthPlaybackState,
  getMonthScopeFromLocation,
  getRememberedMonthScope,
  isMonthPlaybackOwnedByThisTab,
  isMonthPlaybackRunning,
  startMonthPlayback,
  stopMonthPlayback,
  synchronizeMonthPlaybackWithLocation,
} from 'monthPlayback';
import browser from 'webextension-polyfill';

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
let previousVideoPlayer = false;
let previousBackgroundAutoPlay = false;
let videoPlayer: HTMLMediaElement | null = null;
let completed = false;
let autoPlayEnabled = true;
let backgroundAutoPlay = false;
let returnToChapter = true;
let hideUI = false;
let userInteracted = false;
let monthPlaybackEnabled = false;
let monthAdvanceInProgress = false;
let monthButtonUpdateScheduled = false;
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
  }
  toggleExtension();
  updateButtons();
}

async function updateMonthPlaybackRuntimeState(): Promise<void> {
  const state = await getMonthPlaybackState();
  monthPlaybackEnabled =
    state !== undefined &&
    isMonthPlaybackOwnedByThisTab(state) &&
    isMonthPlaybackRunning(state);
  scheduleMonthPlaybackButtonUpdate(true);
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
  if (hideUI) return;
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
    case 'paused':
      logger.warn(result.message);
      return;
    case 'error':
      window.alert(`月別再生を停止しました。\n${result.message}`);
      logger.error(result.message);
  }
}

async function runMonthAdvance(options?: {
  blockedTaskTitle?: string;
  blockedReason?: 'human-task' | 'locked' | 'unknown';
  completedMovieId?: number;
}): Promise<void> {
  if (monthAdvanceInProgress) return;
  monthAdvanceInProgress = true;
  try {
    const result = await advanceWithinSelectedMonth(options);
    await handleMonthPlaybackResult(result);
  } finally {
    monthAdvanceInProgress = false;
  }
}

async function handleMonthPlaybackButtonClick(): Promise<void> {
  if (monthAdvanceInProgress) return;

  const pageScope = getMonthScopeFromLocation();
  const state = await getMonthPlaybackState();
  const rememberedScope = await getRememberedMonthScope();
  const owned = state !== undefined && isMonthPlaybackOwnedByThisTab(state);

  if (state && !owned && isMonthPlaybackRunning(state)) {
    window.alert('月別再生は別のタブで実行中です。');
    return;
  }

  if (state && owned && isMonthPlaybackRunning(state)) {
    if (pageScope && !monthScopeEquals(pageScope, state.scope)) {
      const replace = window.confirm(
        `${state.scope.month}月の再生を終了して、` +
          `${pageScope.month}月を開始しますか？`,
      );
      if (!replace) return;
      await stopMonthPlayback();
    } else {
      await stopMonthPlayback();
      await updateMonthPlaybackRuntimeState();
      return;
    }
  }

  const scope =
    pageScope ?? (owned ? state?.scope : undefined) ?? rememberedScope;
  if (!scope) {
    window.alert('月のレポート画面から開始してください。');
    return;
  }

  monthAdvanceInProgress = true;
  try {
    const result = await startMonthPlayback(scope);
    await handleMonthPlaybackResult(result);
  } finally {
    monthAdvanceInProgress = false;
  }
}

async function updateMonthPlaybackButton(): Promise<void> {
  const pageScope = getMonthScopeFromLocation();
  const state = await getMonthPlaybackState();
  const rememberedScope = await getRememberedMonthScope();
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
    existing.textContent = label;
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
  await synchronizeMonthPlaybackWithLocation();
  await updateMonthPlaybackRuntimeState();
  await createToggleButtons();
  await updateMonthPlaybackButton();
})().catch(logger.error);

browser.storage.onChanged.addListener((changes) => {
  if (changes.enabled !== undefined) {
    isEnabled =
      typeof changes.enabled.newValue === 'boolean'
        ? changes.enabled.newValue
        : isEnabled;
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

async function stopMonthPlaybackForMissingList(): Promise<void> {
  await stopMonthPlayback();
  await updateMonthPlaybackRuntimeState();
  window.alert(
    '教材一覧を確認できなかったため、月別再生を停止しました。ページを再読み込みしてから再開してください。',
  );
}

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
    userInteracted = true;
    video.play().catch(logger.error);
    button.remove();
  });

  document.body.appendChild(button);
}

function handleVideoEnd(): void {
  const now = Date.now();
  if (
    isEnabled &&
    now - lastExecutionTime >= COOL_TIME &&
    now - lastMovingVideoTime >= COOL_TIME // Prevent moving video too fast
  ) {
    lastExecutionTime = Date.now();
    if (document.hidden && !backgroundAutoPlay) {
      if (!previousBackgroundAutoPlay) {
        logger.info('Did not move because it was playing in the background');
      }
      previousBackgroundAutoPlay = true;
      return;
    }

    if (document.hidden && backgroundAutoPlay) {
      logger.info('Playback proceeds in the background');
    }

    previousBackgroundAutoPlay = false;
    logger.info('Video ended.');

    const completedMovieId = getMovieIdFromLocation();
    const list = getList();
    if (monthPlaybackEnabled && list.length === 0) {
      void stopMonthPlaybackForMissingList().catch(logger.error);
      return;
    }
    const index = findIndex(list);
    if (index !== -1) {
      const target = list[index];
      if (!monthPlaybackEnabled || target.resourceKind === 'movie') {
        moveElement(index + 1)
          .then(() => {
            logger.info('Moving to the next video.');
            lastMovingVideoTime = Date.now();
          })
          .catch(logger.error);
      } else {
        void runMonthAdvance({
          blockedTaskTitle: target.title,
          blockedReason:
            target.resourceKind === 'human-task' ? 'human-task' : 'unknown',
          completedMovieId,
        }).catch(logger.error);
      }
    } else if (monthPlaybackEnabled) {
      void runMonthAdvance({ completedMovieId }).catch(logger.error);
    } else if (!completed) {
      completed = true;
      window.alert('All videos have been completed.');
      logger.info('All videos have been completed.');

      if (returnToChapter) {
        logger.info(`Move to chapter after ${REDIRECT_TIME / 1000} seconds...`);
        setTimeout(() => {
          const url = new URL(window.location.href);
          const course = url.pathname.split('/')[2];
          const chapter = url.pathname.split('/')[4];
          window.location.href = `/courses/${course}/chapters/${chapter}`;
        }, REDIRECT_TIME);
      }
    }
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

let intervalId = setInterval(() => {
  if (getIsValidPath()) {
    videoPlayer = getVideoPlayer();
    if (videoPlayer !== null) {
      if (!previousVideoPlayer) logger.info('Video player found.');
      previousVideoPlayer = true;
      videoPlayer.setAttribute('playsinline', '');
      videoPlayer.setAttribute('muted', '');
      videoPlayer.setAttribute('autoplay', '');
      videoPlayer.setAttribute('controls', '');

      if (!previousVideoPlayer) {
        logger.info('Video player found.');
        createPlayButton(videoPlayer);
      }

      if (videoPlayer.ended) {
        handleVideoEnd();
      } else if (userInteracted && autoPlayEnabled && videoPlayer.paused) {
        videoPlayer.play().catch(logger.error);
      } else {
        videoPlayer.addEventListener('ended', handleVideoEnd);
      }
      clearInterval(intervalId); // Video player found, clear the interval
    } else if (Date.now() - lastVideoPlayerTime > COOL_TIME) {
      logger.info('Video player not found.');
      lastVideoPlayerTime = Date.now();
    }
  }
}, 500);

function getVideoPlayer(): HTMLMediaElement | null {
  try {
    if (videoPlayer === null) {
      const iframeElement = document.querySelector<HTMLIFrameElement>(
        'iframe[title="教材"]',
      );
      const iframeDocument =
        iframeElement?.contentDocument ??
        iframeElement?.contentWindow?.document;
      videoPlayer =
        iframeDocument?.querySelector<HTMLMediaElement>('video') ?? null;
    }
    return videoPlayer;
  } catch {
    return null;
  }
}

const observer = new MutationObserver(() => {
  scheduleMonthPlaybackButtonUpdate();
  videoPlayer = null;
  isValidPath = undefined;
  intervalId = setInterval(() => {
    // Restart the interval when DOM changes
    if (getIsValidPath()) {
      videoPlayer = getVideoPlayer();
      if (videoPlayer !== null) {
        if (!previousVideoPlayer) {
          logger.info('Video player found.');
          createPlayButton(videoPlayer);
        }
        previousVideoPlayer = true;

        videoPlayer.setAttribute('playsinline', '');
        videoPlayer.setAttribute('muted', '');
        videoPlayer.setAttribute('autoplay', '');
        videoPlayer.setAttribute('controls', '');

        if (videoPlayer.ended) {
          handleVideoEnd();
        } else if (userInteracted && autoPlayEnabled && videoPlayer.paused) {
          videoPlayer.play().catch(logger.error);
        } else {
          videoPlayer.addEventListener('ended', handleVideoEnd);
        }

        clearInterval(intervalId); // Video player found, clear the interval
      } else if (Date.now() - lastVideoPlayerTime > COOL_TIME) {
        logger.info('Video player not found.');
        lastVideoPlayerTime = Date.now();
      }
    }
  }, 500);
});

observer.observe(document.body, { childList: true, subtree: true });

interface ListItem {
  title: string;
  passed: boolean;
  type: string;
  resourceKind: 'movie' | 'human-task' | 'unknown';
}

function getResourceKind(iconType: string): 'movie' | 'human-task' | 'unknown' {
  if (iconType.startsWith('res-movie')) return 'movie';
  if (iconType === 'res-exercise') return 'human-task';
  return 'unknown';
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
    const resourceKind = getResourceKind(iconType);
    return { title, passed, type, resourceKind };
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
