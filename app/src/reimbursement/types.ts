export const DRAFT_STORAGE_KEY = 'feedback.reimbursement.drafts.v1';
export const DRAFT_ACTIVE_KEY = 'feedback.reimbursement.draft-active.v1';

/** 草稿条目存活期：最后一次保存后 24 小时，过期自动消失。 */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

export const MAX_AUTO_ATTEMPTS = 5;
export const RETRY_BASE_DELAY_MS = 1000;
export const RETRY_MAX_DELAY_MS = 30_000;
export const OFFLINE_HEARTBEAT_MS = 5_000;

export type ExpenseCategory =
  | 'transport'
  | 'meal'
  | 'lodging'
  | 'office'
  | 'other';

export const CATEGORY_OPTIONS: ReadonlyArray<{
  value: Exclude<ExpenseCategory, ''>;
  label: string;
}> = [
  { value: 'transport', label: '交通费' },
  { value: 'meal', label: '餐饮费' },
  { value: 'lodging', label: '住宿费' },
  { value: 'office', label: '办公用品' },
  { value: 'other', label: '其他' },
];

export const DEPARTMENT_OPTIONS: ReadonlyArray<{
  value: string;
  label: string;
}> = [
  { value: 'sales', label: '销售部' },
  { value: 'engineering', label: '研发部' },
  { value: 'operations', label: '运营部' },
  { value: 'finance', label: '财务部' },
  { value: 'hr', label: '人力资源部' },
  { value: 'admin', label: '行政部' },
];

export interface ExpenseItem {
  /** 行内稳定 key（useFieldArray 也会补充 id）。 */
  id: string;
  date: string;
  category: ExpenseCategory | '';
  /** 金额保留为字符串，交给输入框与校验处理。 */
  amount: string;
  note: string;
}

export interface ReimbursementFormValues {
  applicant: string;
  department: string;
  reason: string;
  expenseDate: string;
  bankAccount: string;
  invoiceCount: string;
  items: ExpenseItem[];
}

export interface SubmittedReimbursement {
  applicationId: string;
  submittedAt: number;
  values: ReimbursementFormValues;
}

let rowSeq = 0;

export function createRowId(): string {
  rowSeq += 1;
  const random =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `row_${rowSeq}_${random}`;
}

export function createEmptyExpenseItem(): ExpenseItem {
  return { id: createRowId(), date: '', category: '', amount: '', note: '' };
}

export function createEmptyFormValues(): ReimbursementFormValues {
  return {
    applicant: '',
    department: '',
    reason: '',
    expenseDate: '',
    bankAccount: '',
    invoiceCount: '',
    items: [createEmptyExpenseItem()],
  };
}

/** 判断整张表是否完全空白；空白内容不写草稿，避免生成空条目。 */
export function isBlankReimbursement(values: ReimbursementFormValues): boolean {
  const scalars: Array<string | undefined> = [
    values?.applicant,
    values?.department,
    values?.reason,
    values?.expenseDate,
    values?.bankAccount,
    values?.invoiceCount,
  ];
  if (
    scalars.some((field) => typeof field === 'string' && field.trim() !== '')
  ) {
    return false;
  }
  const items = Array.isArray(values?.items) ? values.items : [];
  return items.every(
    (item) =>
      !item ||
      (!item.date?.trim() &&
        !item.category &&
        !item.amount?.trim() &&
        !item.note?.trim()),
  );
}

/** 把表单值归一化为可持久化的纯数据（去掉可能的 undefined / 多余字段）。 */
export function normalizeFormValues(
  values: Partial<ReimbursementFormValues> | null | undefined,
): ReimbursementFormValues {
  const fallback = createEmptyFormValues();
  if (!values || typeof values !== 'object') {
    return fallback;
  }
  const items =
    Array.isArray(values.items) && values.items.length > 0
      ? values.items.map((item) => ({
          id: typeof item?.id === 'string' && item.id ? item.id : createRowId(),
          date: typeof item?.date === 'string' ? item.date : '',
          category: (item?.category ?? '') as ExpenseCategory | '',
          amount:
            typeof item?.amount === 'string'
              ? item.amount
              : String(item?.amount ?? ''),
          note: typeof item?.note === 'string' ? item.note : '',
        }))
      : fallback.items;
  return {
    applicant: typeof values.applicant === 'string' ? values.applicant : '',
    department: typeof values.department === 'string' ? values.department : '',
    reason: typeof values.reason === 'string' ? values.reason : '',
    expenseDate:
      typeof values.expenseDate === 'string' ? values.expenseDate : '',
    bankAccount:
      typeof values.bankAccount === 'string' ? values.bankAccount : '',
    invoiceCount:
      typeof values.invoiceCount === 'string' ? values.invoiceCount : '',
    items,
  };
}
