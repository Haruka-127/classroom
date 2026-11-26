import logger from 'logger';
import browser from 'webextension-polyfill';

// Use the browser's tab ID: sessionStorage is copied when a tab is duplicated.
browser.runtime.onMessage.addListener(
  (message: unknown, sender: browser.Runtime.MessageSender) => {
    if (typeof message !== 'object' || message === null) return undefined;
    const request = message as { type?: unknown; ownerId?: unknown };
    if (request.type === 'classroom:get-tab-id') {
      if (sender.tab?.id === undefined) return undefined;
      return Promise.resolve({ ownerId: `tab:${sender.tab.id}` });
    }
    if (request.type === 'classroom:is-tab-open') {
      const match =
        typeof request.ownerId === 'string'
          ? /^tab:(\d+)$/.exec(request.ownerId)
          : null;
      if (!match) return Promise.resolve({ open: false });
      // A tab can still exist after navigating away from ZEN Study. Probe its
      // content script rather than treating tabs.get() success as a live owner.
      return browser.tabs
        .sendMessage(Number(match[1]), { type: 'classroom:month-owner-alive' })
        .then(
          (response: unknown) => ({
            open:
              typeof response === 'object' &&
              response !== null &&
              'open' in response &&
              response.open === true,
          }),
          () => ({ open: false }),
        );
    }
    return undefined;
  },
);

browser.runtime.onInstalled.addListener(() => {
  void browser.storage.local.get('enabled').then(() => {
    // Create the parent menu item
    browser.contextMenus.create({
      id: 'classroom',
      title: 'Classroom',
      contexts: ['all'],
    });

    // Create the toggle submenu items under Classroom
    browser.contextMenus.create({
      id: 'toggle',
      parentId: 'classroom',
      title: 'Toggle enabled',
      contexts: ['all'],
    });

    browser.contextMenus.create({
      id: 'returnToChapter',
      parentId: 'classroom',
      title: 'Return to chapter on completion',
      contexts: ['all'],
    });

    browser.contextMenus.create({
      id: 'hideUI',
      parentId: 'classroom',
      title: 'Hide UI buttons',
      contexts: ['all'],
    });
  });
});

browser.contextMenus.onClicked.addListener((info) => {
  try {
    if (info.menuItemId === 'toggle') {
      void browser.storage.local.get('enabled').then((data) => {
        const enabled = data.enabled !== true; // Toggle the enabled state
        void browser.storage.local.set({ enabled });
        logger.info(`Extension is now ${enabled ? 'enabled' : 'disabled'}`);
      });
    } else if (info.menuItemId === 'returnToChapter') {
      void browser.storage.local.get('returnToChapter').then((data) => {
        const returnToChapter = data.returnToChapter !== true; // Toggle the return to chapter state
        void browser.storage.local.set({ returnToChapter });
        logger.info(
          `Return to chapter is now ${returnToChapter ? 'enabled' : 'disabled'}`,
        );
      });
    } else if (info.menuItemId === 'hideUI') {
      void browser.storage.local.get('hideUI').then((data) => {
        const hideUI = data.hideUI !== true; // Toggle the hideUI state
        void browser.storage.local.set({ hideUI });
        logger.info(`UI buttons are now ${hideUI ? 'hidden' : 'visible'}`);
      });
    }
  } catch (error) {
    logger.error(error);
  }
});
