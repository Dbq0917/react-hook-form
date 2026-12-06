import type { NetworkEventSource } from './retryCoordinator';

export interface NetworkController extends NetworkEventSource {
  isOnline(): boolean;
  /** 调试 / 测试用：切换在线状态并派发 online/offline 事件。 */
  setOnline(online: boolean): void;
  /** 清除模拟覆盖，回到浏览器真实 navigator.onLine。 */
  reset(): void;
}

/**
 * 浏览器网络状态：优先读取 navigator.onLine，
 * 调试面板可以用 setOnline 模拟外勤断网 / 恢复，并派发对应事件。
 */
export function createBrowserNetworkController(): NetworkController {
  let overrideOnline: boolean | null = null;
  const target: NetworkEventSource | null =
    typeof window !== 'undefined'
      ? (window as unknown as NetworkEventSource)
      : null;

  return {
    isOnline() {
      if (overrideOnline !== null) {
        return overrideOnline;
      }
      if (
        typeof navigator !== 'undefined' &&
        typeof navigator.onLine === 'boolean'
      ) {
        return navigator.onLine;
      }
      return true;
    },
    addEventListener(type, listener) {
      target?.addEventListener(type, listener);
    },
    removeEventListener(type, listener) {
      target?.removeEventListener(type, listener);
    },
    setOnline(online) {
      overrideOnline = online;
      if (
        typeof window !== 'undefined' &&
        typeof window.dispatchEvent === 'function'
      ) {
        window.dispatchEvent(new Event(online ? 'online' : 'offline'));
      }
    },
    reset() {
      overrideOnline = null;
    },
  };
}

/** 测试用的事件源 + 可控在线状态。 */
export class FakeNetworkController implements NetworkController {
  private readonly target = new EventTarget();
  private online: boolean;

  constructor(online = true) {
    this.online = online;
  }

  isOnline(): boolean {
    return this.online;
  }

  addEventListener(type: string, listener: EventListener): void {
    this.target.addEventListener(type, listener);
  }

  removeEventListener(type: string, listener: EventListener): void {
    this.target.removeEventListener(type, listener);
  }

  setOnline(online: boolean): void {
    this.online = online;
    this.target.dispatchEvent(new Event(online ? 'online' : 'offline'));
  }

  /** 测试辅助：只派发事件而不改状态。 */
  emitOnline(): void {
    this.target.dispatchEvent(new Event('online'));
  }

  reset(): void {
    this.online = true;
  }
}
