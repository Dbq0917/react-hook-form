import React from 'react';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';

import { createFormControl } from '../logic/createFormControl';
import { useForm } from '../useForm';

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

type CheckResult = true | string;

interface PendingCheck {
  value: string;
  resolve: (value: CheckResult) => void;
}

const createUsernameValidator = () => {
  const pending: PendingCheck[] = [];
  const calls: string[] = [];
  const validateUsername = async (value: string): Promise<CheckResult> => {
    const check = deferred<CheckResult>();
    pending.push({ value, resolve: check.resolve });
    calls.push(value);
    return check.promise;
  };
  return { pending, calls, validateUsername };
};

const flushPromises = () => new Promise((resolve) => setTimeout(resolve, 0));

const changeUsername = (
  field: ReturnType<ReturnType<typeof createFormControl>['register']>,
  value: string,
  type: 'change' | 'blur' = 'change',
) =>
  field.onChange({
    target: { name: 'username', value },
    type,
  } as any);

describe('async username duplicate-check race ownership', () => {
  it('only the latest edit run applies its result and owns the validating state', async () => {
    const { pending, validateUsername } = createUsernameValidator();
    const form = createFormControl<{ username: string }>({
      mode: 'onChange',
      defaultValues: { username: '' },
    });
    const snapshots: Array<{
      isValidating: boolean;
      validating: boolean;
      error?: string;
    }> = [];
    form.subscribe({
      formState: {
        isValidating: true,
        validatingFields: true,
        errors: true,
      },
      callback: (state) => {
        snapshots.push({
          isValidating: state.isValidating,
          validating: !!state.validatingFields.username,
          error: state.errors.username?.message,
        });
      },
    });
    const field = form.register('username', { validate: validateUsername });

    const run1 = changeUsername(field, 'alice');
    const run2 = changeUsername(field, 'alice2');
    const run3 = changeUsername(field, 'alice-ok');

    expect(pending).toHaveLength(3);
    expect(form.control._formState.validatingFields.username).toBe(true);

    // The middle (older) run settles first with a duplicate conflict.
    pending[1].resolve('username already taken');
    await run2;
    await flushPromises();

    // A voided run must not switch the spinner off while the latest runs.
    expect(form.control._formState.validatingFields.username).toBe(true);
    expect(snapshots.some((s) => !s.validating && !s.isValidating)).toBe(false);
    // Its conclusion must not reach the form.
    expect(form.control._formState.errors.username).toBeUndefined();

    // The oldest run settles next, still before the latest.
    pending[0].resolve('username already taken');
    await run1;
    await flushPromises();
    expect(form.control._formState.errors.username).toBeUndefined();
    expect(form.control._formState.validatingFields.username).toBe(true);

    // The latest run accepts the username and settles the indicator.
    pending[2].resolve(true);
    await run3;
    await flushPromises();

    expect(form.control._formState.errors.username).toBeUndefined();
    expect(form.control._formState.validatingFields).toEqual({});
    expect(snapshots.at(-1)?.isValidating).toBe(false);
  });

  it('a late stale conclusion cannot wipe an already accepted same-value result', async () => {
    const { pending, validateUsername } = createUsernameValidator();
    const form = createFormControl<{ username: string }>({
      mode: 'onChange',
      defaultValues: { username: '' },
    });
    form.subscribe({
      formState: { errors: true, isValidating: true, validatingFields: true },
      callback: () => {},
    });
    const field = form.register('username', { validate: validateUsername });

    const oldRun = changeUsername(field, 'alice');
    const latestRun = changeUsername(field, 'alice');

    // The latest run resolves first and accepts the value.
    pending[1].resolve(true);
    await latestRun;
    await flushPromises();
    expect(form.control._formState.errors.username).toBeUndefined();
    expect(form.control._formState.validatingFields).toEqual({});

    // The earlier run resolves afterwards with a conflict for the same
    // current value; ownership (not value equality) must discard it.
    pending[0].resolve('username already taken');
    await oldRun;
    await flushPromises();

    expect(form.control._formState.errors.username).toBeUndefined();
    expect(form.control._formState.validatingFields).toEqual({});
  });

  it('arbitrates overlapping blur and submit checks by latest run ownership', async () => {
    const { pending, validateUsername } = createUsernameValidator();
    const form = createFormControl<{ username: string }>({
      mode: 'onBlur',
      defaultValues: { username: '' },
    });
    form.subscribe({
      formState: { errors: true, isValidating: true, validatingFields: true },
      callback: () => {},
    });
    const field = form.register('username', { validate: validateUsername });

    const blurRun = changeUsername(field, 'alice', 'blur');
    expect(pending).toHaveLength(1);

    let submitted = false;
    const submitPromise = form.handleSubmit(
      async () => {
        submitted = true;
      },
      async () => {},
    )();
    await flushPromises();
    expect(pending).toHaveLength(2);

    // Submit started after blur, so its run is the current owner and accepts.
    pending[1].resolve(true);
    await Promise.resolve();
    // The older blur run settles late with a conflict.
    pending[0].resolve('username already taken');
    await blurRun;
    await submitPromise;
    await flushPromises();

    expect(submitted).toBe(true);
    expect(form.control._formState.errors.username).toBeUndefined();
    expect(form.control._formState.validatingFields).toEqual({});
  });

  it('discards late conclusions after a full reset leaves an empty form', async () => {
    const { pending, validateUsername } = createUsernameValidator();
    const form = createFormControl<{ username: string }>({
      mode: 'onChange',
      defaultValues: { username: '' },
    });
    form.subscribe({
      formState: { errors: true, isValidating: true, validatingFields: true },
      callback: () => {},
    });
    const field = form.register('username', { validate: validateUsername });

    const oldRun = changeUsername(field, 'alice');
    form.reset();
    expect(form.control._formState.errors).toEqual({});
    expect(form.control._formState.validatingFields).toEqual({});

    pending[0].resolve('username already taken');
    await oldRun;
    await flushPromises();

    expect(form.control._formState.errors).toEqual({});
    expect(form.control._formState.validatingFields).toEqual({});
    expect(form.getValues('username')).toBe('');
  });

  it('keeps the page spinner and submit button consistent through out-of-order replies', async () => {
    const { pending, validateUsername } = createUsernameValidator();
    function RegistrationPage() {
      const {
        register,
        handleSubmit,
        formState: { errors, isValidating },
      } = useForm<{ username: string }>({
        mode: 'onChange',
        defaultValues: { username: '' },
      });
      const [submitted, setSubmitted] = React.useState(false);
      return (
        <form
          onSubmit={handleSubmit(async () => setSubmitted(true))}
          noValidate
        >
          <input
            aria-label="username"
            {...register('username', { validate: validateUsername })}
          />
          <span data-testid="status">
            {isValidating ? '校验中' : errors.username?.message || '就绪'}
          </span>
          <button type="submit" disabled={isValidating}>
            注册
          </button>
          <p data-testid="submitted">{submitted ? 'yes' : 'no'}</p>
        </form>
      );
    }

    render(<RegistrationPage />);
    const input = screen.getByRole('textbox', { name: 'username' });
    const button = screen.getByRole('button', { name: '注册' });
    const status = screen.getByTestId('status');

    fireEvent.change(input, { target: { value: 'alice' } });
    fireEvent.change(input, { target: { value: 'alice2' } });
    fireEvent.change(input, { target: { value: 'alice-ok' } });
    expect(pending).toHaveLength(3);
    expect(button).toBeDisabled();
    expect(status).toHaveTextContent('校验中');

    await act(async () => {
      pending[1].resolve('taken');
    });
    expect(status).toHaveTextContent('校验中');
    expect(button).toBeDisabled();

    await act(async () => {
      pending[0].resolve('taken');
    });
    expect(status).toHaveTextContent('校验中');
    expect(button).toBeDisabled();

    await act(async () => {
      pending[2].resolve(true);
    });
    expect(status).toHaveTextContent('就绪');
    expect(button).toBeEnabled();

    fireEvent.click(button);
    await waitFor(() => expect(pending).toHaveLength(4));
    await act(async () => {
      pending[3].resolve(true);
      await flushPromises();
    });
    expect(screen.getByTestId('submitted')).toHaveTextContent('yes');
  });

  it('does not let edit runs or the submit run deadlock the indicator when submit joins in-flight checks', async () => {
    const { pending, validateUsername } = createUsernameValidator();
    const form = createFormControl<{ username: string }>({
      mode: 'onChange',
      defaultValues: { username: '' },
    });
    form.subscribe({
      formState: { errors: true, isValidating: true, validatingFields: true },
      callback: () => {},
    });
    const field = form.register('username', { validate: validateUsername });

    const run1 = changeUsername(field, 'alice');
    const run2 = changeUsername(field, 'alice2');
    const run3 = changeUsername(field, 'alice-ok');

    let submitted = false;
    let invalidCalled = false;
    const submitPromise = form.handleSubmit(
      async () => {
        submitted = true;
      },
      async () => {
        invalidCalled = true;
      },
    )();
    await flushPromises();

    // The submit check is the newest run and owns the field indicator.
    expect(pending).toHaveLength(4);
    expect(form.control._formState.validatingFields.username).toBe(true);

    // Every earlier edit run settles (some with conflicts) while submit is
    // still waiting; none may clear the spinner or write its conclusion.
    pending[0].resolve('taken');
    await run1;
    pending[1].resolve('taken');
    await run2;
    pending[2].resolve('taken');
    await run3;
    await flushPromises();

    expect(form.control._formState.validatingFields.username).toBe(true);
    expect(form.control._formState.errors.username).toBeUndefined();
    expect(submitted).toBe(false);

    // The submit run (valid for the current value) settles last.
    pending[3].resolve(true);
    await submitPromise;
    await flushPromises();

    expect(submitted).toBe(true);
    expect(invalidCalled).toBe(false);
    expect(form.control._formState.errors).toEqual({});
    expect(form.control._formState.validatingFields).toEqual({});
  });

  describe('overlapping runs from rapid changes', () => {
    const setup = (kind: 'validate' | 'resolver') => {
      const pending: Array<() => void> = [];
      const check = () =>
        new Promise<void>((resolve) => {
          pending.push(resolve);
        });

      const App = () => {
        const {
          register,
          formState: { isValidating, validatingFields },
        } = useForm<{ username: string }>({
          mode: 'onChange',
          ...(kind === 'resolver'
            ? {
                resolver: async (values) => {
                  await check();
                  return { values, errors: {} };
                },
              }
            : {}),
        });

        return (
          <form>
            <input
              data-testid="username"
              {...register(
                'username',
                kind === 'validate'
                  ? {
                      validate: async () => {
                        await check();
                        return true;
                      },
                    }
                  : {},
              )}
            />
            <p>{isValidating ? 'validating' : 'idle'}</p>
            <p>{validatingFields.username ? 'field pending' : 'field idle'}</p>
          </form>
        );
      };

      render(<App />);

      return pending;
    };

    it.each(['validate', 'resolver'] as const)(
      'keeps the indicator until the latest run settles with %s',
      async (kind) => {
        const pending = setup(kind);
        const input = screen.getByTestId('username');

        fireEvent.change(input, { target: { value: 'a' } });
        fireEvent.change(input, { target: { value: 'ab' } });
        await waitFor(() => expect(pending).toHaveLength(2));

        await act(async () => pending[0]());

        expect(screen.getByText('validating')).toBeVisible();
        expect(screen.getByText('field pending')).toBeVisible();

        await act(async () => pending[1]());

        expect(screen.getByText('idle')).toBeVisible();
        expect(screen.getByText('field idle')).toBeVisible();
      },
    );

    it('still clears when a later blur event skips validation', async () => {
      const pending = setup('validate');
      const input = screen.getByTestId('username');

      fireEvent.change(input, { target: { value: 'a' } });
      await waitFor(() => expect(pending).toHaveLength(1));

      // onChange mode does not validate on blur, so the blur must not
      // supersede the pending change validation.
      fireEvent.blur(input);

      await act(async () => pending[0]());

      expect(pending).toHaveLength(1);
      expect(screen.getByText('idle')).toBeVisible();
      expect(screen.getByText('field idle')).toBeVisible();
    });
  });
});
