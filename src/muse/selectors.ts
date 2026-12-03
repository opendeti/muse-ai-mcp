export const MUSE_SELECTORS = {
  composerRoot: "[data-hatch-composer-root]",
  editor:
    '[data-lexical-editor="true"], [data-hatch-composer-root] [contenteditable="true"], [data-hatch-composer-root] textarea, [data-hatch-composer-prehydration-input]',
  hydratedEditor:
    '[data-lexical-editor="true"], [data-hatch-composer-root] [contenteditable="true"], [data-hatch-composer-root] textarea:not([data-hatch-composer-prehydration-input])',
  stopButton: '[data-testid="hatch-composer-stop-button"]',
  actionSlot: "[data-hatch-composer-action-slot]",
  fileInput: '[data-hatch-composer-root] input[type="file"]',
  attachButton: '[data-hatch-composer-root] button[aria-label="Attach file"]',
  chatColumn: "[data-hatch-chat-column]",
  chatSwitcherTrigger: '[data-testid="hatch-chat-switcher-trigger"]',
  message: "[data-message-item]",
  assistantMessage: '[data-message-item][data-message-role="assistant"]',
  userMessage: '[data-message-item][data-message-role="user"]',
  threadRow: '[data-testid="hatch-thread-row"]',
  errorNotice: '[data-testid="assistant-response-error-notice"]',
  approvalStack: "[data-hatch-composer-approval-stack]",
  settingsButton: '[data-testid="hatch-dock-more"], button[aria-label="Cài đặt"], button[aria-label="Settings"]',
  dialog: '[role="dialog"], [role="alertdialog"]',
} as const;
