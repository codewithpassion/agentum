// The slice of the Chrome extension API this extension uses, typed by hand so
// the package needs no @types/chrome. Each entry point declares
// `chrome` with this type.

export interface Debuggee {
  /** A child target attached through flat auto-attach (Chrome 125 and later). */
  sessionId?: string;
  tabId?: number;
}

export interface ChromeEvent<Listener> {
  addListener: (listener: Listener) => void;
  removeListener: (listener: Listener) => void;
}

export interface NativePort {
  disconnect: () => void;
  onDisconnect: ChromeEvent<() => void>;
  onMessage: ChromeEvent<(message: unknown) => void>;
  postMessage: (message: unknown) => void;
}

export interface ChromeTab {
  id?: number;
  status?: string;
  url?: string;
  windowId: number;
}

export interface DebuggerApi {
  attach: (target: Debuggee, version: string) => Promise<void>;
  detach: (target: Debuggee) => Promise<void>;
  onDetach: ChromeEvent<(source: Debuggee, reason: string) => void>;
  onEvent: ChromeEvent<
    (source: Debuggee, method: string, params?: object) => void
  >;
  sendCommand: (
    target: Debuggee,
    method: string,
    params?: object
  ) => Promise<object | undefined>;
}

export interface ChromeApi {
  action: {
    setBadgeBackgroundColor: (details: { color: string }) => Promise<void>;
    setBadgeText: (details: { text: string }) => Promise<void>;
  };
  debugger: DebuggerApi;
  runtime: {
    connectNative: (name: string) => NativePort;
    lastError?: { message?: string };
    onMessage: ChromeEvent<
      (
        message: unknown,
        sender: unknown,
        sendResponse: (response: unknown) => void
      ) => boolean | undefined
    >;
    sendMessage: (message: unknown) => Promise<unknown>;
  };
  storage: {
    local: {
      get: (keys: string[]) => Promise<Record<string, unknown>>;
      set: (items: Record<string, unknown>) => Promise<void>;
    };
  };
  tabs: {
    get: (tabId: number) => Promise<ChromeTab>;
    onRemoved: ChromeEvent<(tabId: number) => void>;
    onReplaced: ChromeEvent<(addedTabId: number, removedTabId: number) => void>;
    query: (query: {
      active?: boolean;
      currentWindow?: boolean;
    }) => Promise<ChromeTab[]>;
  };
}
