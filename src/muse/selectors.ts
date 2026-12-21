export const MUSE_SELECTORS = {
  composerRoot: "[data-hatch-composer-root]",
  editor:
    '[data-lexical-editor="true"], [data-hatch-composer-root] [contenteditable="true"], [data-hatch-composer-root] textarea, [data-hatch-composer-prehydration-input], form [role="textbox"][contenteditable="true"], main [role="textbox"][contenteditable="true"], main textarea:not([readonly]):not([disabled])',
  hydratedEditor:
    '[data-lexical-editor="true"], [data-hatch-composer-root] [contenteditable="true"], [data-hatch-composer-root] textarea:not([data-hatch-composer-prehydration-input]), form [role="textbox"][contenteditable="true"], main [role="textbox"][contenteditable="true"], main textarea:not([readonly]):not([disabled]):not([data-hatch-composer-prehydration-input])',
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
  pageErrorAlerts:
    '[data-testid="assistant-response-error-notice"], [role="alert"], [data-sonner-toast], [data-testid*="limit"], [data-testid*="quota"], [data-testid*="error-notice"]',
  videoCard: '[data-testid="hatch-chat-attachment-presentation-video"]',
  videoWrapper: '[data-hatch-video-wrapper="true"]',
  mediaLightbox: '[role="dialog"][data-hatch-media-lightbox="true"]',
  avatarLayerVideo: 'video[data-hatch-media-owner="avatar-layer"]',
  approvalStack: "[data-hatch-composer-approval-stack]",
  settingsButton: '[data-testid="hatch-dock-more"], button[aria-label="Cài đặt"], button[aria-label="Settings"]',
  menuSurface:
    '[role="menu"], [data-radix-popper-content-wrapper], [data-slot="dropdown-menu-content"], [data-slot="popover-content"]',
  dialog: '[role="dialog"], [role="alertdialog"]',
} as const;
