import { useCallback, useEffect, useRef, useState } from 'react';
import { useForm, useWatch } from 'react-hook-form';

import { DraftStore } from './draftStore';
import {
  createBrowserNetworkController,
  type NetworkController,
} from './network';
import { defaultSubmitter, reimbursementApi } from './reimbursementApi';
import {
  RetryCoordinator,
  type RetryState,
  type SubmitProducer,
} from './retryCoordinator';
import {
  createBrowserLocalStorage,
  type KeyValueStorage,
  MemoryStorage,
  ResilientStorage,
  type StorageMode,
} from './storage';
import {
  createEmptyFormValues,
  isBlankReimbursement,
  normalizeFormValues,
  type ReimbursementFormValues,
  type SubmittedReimbursement,
} from './types';

export interface RestoreInfo {
  kind: 'restored' | 'cleaned';
  savedAt?: number;
  expiredRemoved?: number;
  corruptRemoved?: number;
}

export interface UseReimbursementFormOptions {
  /** 主存储；默认浏览器 localStorage。传 MemoryStorage / 抛错存储可测试。 */
  storage?: KeyValueStorage;
  /** 完全自定义草稿仓库（优先于 storage 构造）。 */
  draftStore?: DraftStore<ReimbursementFormValues>;
  /** 送审请求实现；默认走内存模拟后端。 */
  submitter?: SubmitProducer<ReimbursementFormValues, SubmittedReimbursement>;
  /** 网络状态 / 事件源；默认浏览器网络控制器。 */
  network?: NetworkController;
  now?: () => number;
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  offlinePollMs?: number;
  /** 输入防抖保存间隔，默认 400ms。 */
  autoSaveDelayMs?: number;
  restoreOnMount?: boolean;
}

export interface ReimbursementFormController {
  form: ReturnType<typeof useForm<ReimbursementFormValues>>;
  retryState: RetryState;
  storageMode: StorageMode;
  restoreInfo: RestoreInfo | null;
  result: SubmittedReimbursement | null;
  runSubmission: (
    values: ReimbursementFormValues,
  ) => Promise<SubmittedReimbursement | null>;
  discardDraft: () => void;
  storage: ResilientStorage;
  draftStore: DraftStore<ReimbursementFormValues>;
  coordinator: RetryCoordinator<
    ReimbursementFormValues,
    SubmittedReimbursement
  >;
  network: NetworkController;
}

export function useReimbursementForm(
  options: UseReimbursementFormOptions = {},
): ReimbursementFormController {
  const [storageMode, setStorageMode] = useState<StorageMode>('persistent');
  const [restoreInfo, setRestoreInfo] = useState<RestoreInfo | null>(null);
  const [result, setResult] = useState<SubmittedReimbursement | null>(null);
  const [retryState, setRetryState] = useState<RetryState | null>(null);

  const form = useForm<ReimbursementFormValues>({
    defaultValues: createEmptyFormValues(),
    mode: 'onSubmit',
    reValidateMode: 'onChange',
  });

  const storageRef = useRef<ResilientStorage | null>(null);
  if (storageRef.current === null) {
    storageRef.current = new ResilientStorage({
      primary:
        options.storage === undefined
          ? createBrowserLocalStorage()
          : options.storage,
      fallback: new MemoryStorage(),
      onModeChange: setStorageMode,
    });
  }

  const draftStoreRef = useRef<DraftStore<ReimbursementFormValues> | null>(
    null,
  );
  if (draftStoreRef.current === null) {
    draftStoreRef.current =
      options.draftStore ??
      new DraftStore<ReimbursementFormValues>({
        storage: storageRef.current,
        now: options.now,
      });
  }

  const networkRef = useRef<NetworkController | null>(null);
  if (networkRef.current === null) {
    networkRef.current = options.network ?? createBrowserNetworkController();
  }

  const submitterRef = useRef(options.submitter ?? defaultSubmitter);
  submitterRef.current = options.submitter ?? defaultSubmitter;

  const coordinatorRef = useRef<RetryCoordinator<
    ReimbursementFormValues,
    SubmittedReimbursement
  > | null>(null);
  if (coordinatorRef.current === null) {
    const network = networkRef.current;
    coordinatorRef.current = new RetryCoordinator<
      ReimbursementFormValues,
      SubmittedReimbursement
    >({
      producer: (values) => submitterRef.current(values, { attempt: 1 }),
      maxAttempts: options.maxAttempts,
      baseDelayMs: options.baseDelayMs,
      maxDelayMs: options.maxDelayMs,
      offlinePollMs: options.offlinePollMs,
      now: options.now,
      isOnline: () => network.isOnline(),
      events: network,
      onStateChange: setRetryState,
    });
  }

  // 同步一次初始存储模式（例如环境根本没有 localStorage）。
  useEffect(() => {
    setStorageMode(storageRef.current?.getMode() ?? 'persistent');
  }, []);

  // 重开浏览器：清扫过期草稿并恢复最近一份有效草稿。
  const hydratedRef = useRef(false);
  useEffect(() => {
    const store = draftStoreRef.current;
    if (store && options.restoreOnMount !== false) {
      const loaded = store.load();
      if (loaded.entry) {
        form.reset(normalizeFormValues(loaded.entry.values));
        setRestoreInfo({
          kind: 'restored',
          savedAt: loaded.entry.savedAt,
          expiredRemoved: loaded.expiredRemoved,
        });
      } else if (loaded.expiredRemoved > 0 || loaded.corruptRemoved > 0) {
        setRestoreInfo({
          kind: 'cleaned',
          expiredRemoved: loaded.expiredRemoved,
          corruptRemoved: loaded.corruptRemoved,
        });
      }
    }
    hydratedRef.current = true;
    // 只在挂载时恢复一次；form 实例稳定。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const watchedValues = useWatch({ control: form.control }) as
    | ReimbursementFormValues
    | undefined;
  const latestValuesRef = useRef<ReimbursementFormValues>(form.getValues());
  if (watchedValues && Array.isArray(watchedValues.items)) {
    latestValuesRef.current = watchedValues;
  }

  // 输入防抖自动保存；空白表单不产生草稿条目。
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoSaveDelayMs = options.autoSaveDelayMs ?? 400;
  useEffect(() => {
    if (!hydratedRef.current) {
      return;
    }
    if (saveTimerRef.current !== null) {
      clearTimeout(saveTimerRef.current);
    }
    saveTimerRef.current = setTimeout(() => {
      const values = latestValuesRef.current;
      if (values && !isBlankReimbursement(values)) {
        draftStoreRef.current?.save(normalizeFormValues(values));
      }
    }, autoSaveDelayMs);
    return () => {
      if (saveTimerRef.current !== null) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
    };
  }, [watchedValues, autoSaveDelayMs]);

  // 关闭 / 切后台前同步落一次，兜住防抖窗口内的最后输入。
  useEffect(() => {
    const flushDraft = (): void => {
      const values = latestValuesRef.current;
      if (values && !isBlankReimbursement(values)) {
        draftStoreRef.current?.save(normalizeFormValues(values));
      }
    };
    const handleVisibility = (): void => {
      if (
        typeof document !== 'undefined' &&
        document.visibilityState === 'hidden'
      ) {
        flushDraft();
      }
    };
    window.addEventListener('pagehide', flushDraft);
    window.addEventListener('beforeunload', flushDraft);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.removeEventListener('pagehide', flushDraft);
      window.removeEventListener('beforeunload', flushDraft);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, []);

  const runSubmission = useCallback(
    async (
      values: ReimbursementFormValues,
    ): Promise<SubmittedReimbursement | null> => {
      const store = draftStoreRef.current;
      const coordinator = coordinatorRef.current;
      if (!store || !coordinator) {
        return null;
      }
      setResult(null);
      const normalized = normalizeFormValues(values);
      // 送审前先持久化最新内容：之后无论网络失败还是配额异常，都不会退回空白。
      store.save(normalized);
      try {
        const submitted = await coordinator.submit(normalized);
        // 只有送审通过，才删除草稿并清空表单。
        store.discard();
        setResult(submitted);
        setRestoreInfo(null);
        form.reset(createEmptyFormValues());
        return submitted;
      } catch {
        // 送审失败：不 reset、不清空，表单值与草稿原样保留，
        // 重试状态由 coordinator 的 state 驱动提示与自动重试。
        return null;
      }
    },
    [form],
  );

  const discardDraft = useCallback((): void => {
    draftStoreRef.current?.clear();
    setRestoreInfo(null);
    setResult(null);
    form.reset(createEmptyFormValues());
  }, [form]);

  useEffect(() => {
    const debugHandle = {
      api: reimbursementApi,
      storage: storageRef.current,
      draftStore: draftStoreRef.current,
      coordinator: coordinatorRef.current,
      network: networkRef.current,
      resetDemo: (): void => {
        reimbursementApi.reset();
        draftStoreRef.current?.clear();
      },
    };
    (window as unknown as Record<string, unknown>).__REIMBURSEMENT__ =
      debugHandle;
    return () => {
      delete (window as unknown as Record<string, unknown>).__REIMBURSEMENT__;
    };
  }, []);

  useEffect(() => {
    const coordinator = coordinatorRef.current;
    return () => {
      coordinator?.destroy();
    };
  }, []);

  return {
    form,
    retryState: retryState ?? coordinatorRef.current.getState(),
    storageMode,
    restoreInfo,
    result,
    runSubmission,
    discardDraft,
    storage: storageRef.current,
    draftStore: draftStoreRef.current,
    coordinator: coordinatorRef.current,
    network: networkRef.current,
  };
}
