import { useEffect, useRef, useState, type ReactNode } from 'react';

export interface CopyButtonProps {
  /** Text to copy to the clipboard on click. */
  text: string;
  /** Optional content to render inside the button. Defaults to a
   *  short text label that toggles between `label` ("Copy") and "Copied". */
  children?: ReactNode;
  /** Idle label used when `children` is omitted. Defaults to "Copy". */
  label?: string;
  /** Milliseconds before the `data-copied` state attribute clears.
   *  Defaults to 2000. */
  resetMs?: number;
  /** Forwarded to the underlying `<button>`. Consumers compose
   *  Tailwind classes, CSS-module classes, or whatever they want. */
  className?: string;
  /** Forwarded as the button's accessible label when in the idle
   *  state. Defaults to "Copy to clipboard". The copied state uses
   *  a hard-coded "Copied" label so screen readers announce the
   *  state change consistently. */
  ariaLabel?: string;
  /** Optional callback invoked after text is copied. */
  onCopy?: () => void;
  /** Optional callback invoked when both Clipboard API and fallback fail. */
  onError?: (error: unknown) => void;
}

function copyWithExecCommand(text: string): boolean {
  if (typeof document === 'undefined' || typeof document.execCommand !== 'function') {
    return false;
  }
  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.top = '0';
  textarea.style.left = '0';
  textarea.style.opacity = '0';
  textarea.style.pointerEvents = 'none';
  document.body.appendChild(textarea);
  textarea.focus({ preventScroll: true });
  textarea.select();
  try {
    return document.execCommand('copy') === true;
  } catch {
    return false;
  } finally {
    textarea.remove();
    previousFocus?.focus({ preventScroll: true });
  }
}

/**
 * Headless copy-to-clipboard button. Exposes its `copied` state via
 * the `data-copied` attribute on the underlying `<button>` so
 * consumers can style the success state with `[data-copied]` (or
 * `data-[copied]:bg-green-500` in Tailwind's arbitrary-variant
 * syntax). Ships no visual styling of its own.
 */
export function CopyButton({
  text,
  children,
  label = 'Copy',
  resetMs = 2000,
  className,
  ariaLabel = 'Copy to clipboard',
  onCopy,
  onError,
}: CopyButtonProps) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    return () => {
      if (timerRef.current !== undefined) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  async function handleClick() {
    let copiedOk = false;
    let lastError: unknown;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        copiedOk = true;
      }
    } catch (error) {
      lastError = error;
    }
    if (!copiedOk) {
      copiedOk = copyWithExecCommand(text);
    }
    if (!copiedOk) {
      onError?.(lastError ?? new Error('Clipboard write unavailable'));
      return;
    }
    setCopied(true);
    onCopy?.();
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = undefined;
      setCopied(false);
    }, resetMs);
  }

  return (
    <button
      type="button"
      onClick={handleClick}
      className={className}
      data-copied={copied ? '' : undefined}
      aria-label={copied ? 'Copied' : ariaLabel}
    >
      {children ?? (copied ? 'Copied' : label)}
    </button>
  );
}
