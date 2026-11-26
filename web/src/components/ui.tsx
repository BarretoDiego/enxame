import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { AlertTriangle, CheckCircle2, Info, X } from "lucide-react";

/* ------------------------------------------------------------------ toasts */

export type ToastTone = "info" | "success" | "error";

export interface ToastInput {
  message: string;
  tone?: ToastTone;
  action?: { label: string; run: () => void };
  /** Milliseconds before auto-dismiss; errors stay longer by default. */
  duration?: number;
}

interface ToastItem extends ToastInput {
  id: number;
}

export function useToasts() {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const nextId = useRef(1);
  const dismiss = useCallback((id: number) => {
    setToasts((items) => items.filter((item) => item.id !== id));
  }, []);
  const push = useCallback((toast: ToastInput) => {
    const id = nextId.current++;
    setToasts((items) => [...items.slice(-3), { ...toast, id }]);
    return id;
  }, []);
  const clear = useCallback(() => setToasts([]), []);
  return { toasts, push, dismiss, clear };
}

function ToastView({ toast, onDismiss }: { toast: ToastItem; onDismiss: (id: number) => void }) {
  const [paused, setPaused] = useState(false);
  const duration = toast.duration ?? (toast.tone === "error" ? 9000 : toast.action ? 7000 : 4500);
  useEffect(() => {
    if (paused) return;
    const timer = setTimeout(() => onDismiss(toast.id), duration);
    return () => clearTimeout(timer);
  }, [paused, duration, onDismiss, toast.id]);
  const Icon = toast.tone === "error" ? AlertTriangle : toast.tone === "success" ? CheckCircle2 : Info;
  return (
    <div
      className={`toast toast-${toast.tone || "info"}`}
      role={toast.tone === "error" ? "alert" : "status"}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
    >
      <Icon size={16} aria-hidden="true" className="toast-icon" />
      <span className="toast-message">{toast.message}</span>
      {toast.action && (
        <button
          className="btn btn-sm toast-action"
          onClick={() => {
            toast.action?.run();
            onDismiss(toast.id);
          }}
        >
          {toast.action.label}
        </button>
      )}
      <button className="icon-btn icon-btn-sm" aria-label="Fechar aviso" onClick={() => onDismiss(toast.id)}>
        <X size={14} />
      </button>
    </div>
  );
}

export function ToastStack({ toasts, onDismiss }: { toasts: ToastItem[]; onDismiss: (id: number) => void }) {
  return (
    <div className="toast-stack" aria-live="polite">
      {toasts.map((toast) => <ToastView key={toast.id} toast={toast} onDismiss={onDismiss} />)}
    </div>
  );
}

/* ---------------------------------------------------------------- confirm */

export interface ConfirmRequest {
  title: string;
  body?: ReactNode;
  confirmLabel: string;
  danger?: boolean;
}

export function useConfirm() {
  const [request, setRequest] = useState<(ConfirmRequest & { resolve: (ok: boolean) => void }) | null>(null);
  const ask = useCallback((options: ConfirmRequest) => new Promise<boolean>((resolve) => {
    setRequest({ ...options, resolve });
  }), []);
  const settle = useCallback((ok: boolean) => {
    setRequest((current) => {
      current?.resolve(ok);
      return null;
    });
  }, []);
  return { request, ask, settle };
}

export function ConfirmDialog({ request, onSettle }: {
  request: ConfirmRequest | null;
  onSettle: (ok: boolean) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const restoreFocus = useRef<Element | null>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (request && !dialog.open) {
      restoreFocus.current = document.activeElement;
      dialog.showModal();
    } else if (!request && dialog.open) {
      dialog.close();
      (restoreFocus.current as HTMLElement | null)?.focus?.();
    }
  }, [request]);
  return (
    <dialog
      ref={ref}
      className="confirm-dialog"
      aria-labelledby="confirm-title"
      onCancel={(event) => {
        event.preventDefault();
        onSettle(false);
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onSettle(false);
      }}
    >
      {request && (
        <form
          method="dialog"
          className="confirm-card"
          onSubmit={(event) => {
            event.preventDefault();
            onSettle(true);
          }}
        >
          <h2 id="confirm-title">{request.title}</h2>
          {request.body && <div className="confirm-body">{request.body}</div>}
          <div className="dialog-actions">
            <button type="button" className="btn" onClick={() => onSettle(false)}>Voltar</button>
            <button type="submit" autoFocus className={`btn ${request.danger ? "btn-danger-solid" : "btn-primary"}`}>
              {request.confirmLabel}
            </button>
          </div>
        </form>
      )}
    </dialog>
  );
}

/* ------------------------------------------------------------------- menu */

export type MenuEntry =
  | {
      label: string;
      icon?: ReactNode;
      onSelect: () => void;
      danger?: boolean;
      disabled?: boolean;
      checked?: boolean;
      hint?: string;
    }
  | { separator: true; label?: string };

export interface MenuAnchor {
  x: number;
  y: number;
  /** Align the menu's right edge with x (used for kebab buttons). */
  alignRight?: boolean;
}

export function PopoverMenu({ anchor, items, label, onClose }: {
  anchor: MenuAnchor;
  items: MenuEntry[];
  label: string;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ left: number; top: number }>({ left: anchor.x, top: anchor.y });
  const restoreFocus = useRef<Element | null>(null);

  useLayoutEffect(() => {
    restoreFocus.current = document.activeElement;
    const menu = ref.current;
    if (!menu) return;
    const rect = menu.getBoundingClientRect();
    const margin = 8;
    let left = anchor.alignRight ? anchor.x - rect.width : anchor.x;
    let top = anchor.y;
    if (left + rect.width > window.innerWidth - margin) left = window.innerWidth - rect.width - margin;
    if (top + rect.height > window.innerHeight - margin) top = Math.max(margin, anchor.y - rect.height - 4);
    setPosition({ left: Math.max(margin, left), top: Math.max(margin, top) });
    menu.querySelector<HTMLButtonElement>("[role=menuitem]:not([disabled]),[role=menuitemradio]:not([disabled])")?.focus();
    return () => {
      (restoreFocus.current as HTMLElement | null)?.focus?.({ preventScroll: true });
    };
  }, [anchor]);

  useEffect(() => {
    function onPointer(event: PointerEvent) {
      if (!ref.current?.contains(event.target as Node)) onClose();
    }
    function onScroll(event: Event) {
      if (!ref.current?.contains(event.target as Node)) onClose();
    }
    function onWindowBlur(event: FocusEvent) {
      // Element blurs reach window listeners too; only close when the window itself loses focus.
      if (event.target === window) onClose();
    }
    document.addEventListener("pointerdown", onPointer, true);
    window.addEventListener("resize", onClose);
    window.addEventListener("blur", onWindowBlur);
    // Opening moves focus, which can nudge scroll containers; only listen once that settles.
    const armScroll = setTimeout(() => window.addEventListener("scroll", onScroll, true), 150);
    return () => {
      clearTimeout(armScroll);
      document.removeEventListener("pointerdown", onPointer, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [onClose]);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const buttons = [...(ref.current?.querySelectorAll<HTMLButtonElement>("button:not([disabled])") || [])];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "Escape" || event.key === "Tab") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const delta = event.key === "ArrowDown" ? 1 : -1;
      buttons[(index + delta + buttons.length) % buttons.length]?.focus();
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      buttons[event.key === "Home" ? 0 : buttons.length - 1]?.focus();
    }
    event.stopPropagation();
  }

  return (
    <div
      ref={ref}
      role="menu"
      aria-label={label}
      className="popover-menu"
      style={{ left: position.left, top: position.top }}
      onKeyDown={onKeyDown}
      onContextMenu={(event) => event.preventDefault()}
    >
      {items.map((item, index) => {
        if ("separator" in item) {
          return item.label
            ? <div key={index} className="menu-group-label" role="presentation">{item.label}</div>
            : <div key={index} className="menu-separator" role="separator" />;
        }
        const radio = item.checked !== undefined;
        return (
          <button
            key={index}
            type="button"
            role={radio ? "menuitemradio" : "menuitem"}
            aria-checked={radio ? item.checked : undefined}
            className={`menu-item ${item.danger ? "danger" : ""} ${item.checked ? "checked" : ""}`}
            disabled={item.disabled}
            onClick={() => {
              onClose();
              item.onSelect();
            }}
          >
            <span className="menu-icon" aria-hidden="true">{item.icon}</span>
            <span className="menu-label">{item.label}</span>
            {item.hint && <kbd className="menu-hint">{item.hint}</kbd>}
          </button>
        );
      })}
    </div>
  );
}

/* --------------------------------------------------------------- helpers */

export async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  }
}

export function isEditableTarget(target: EventTarget | null) {
  const el = target as HTMLElement | null;
  if (!el || !el.tagName) return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName;
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag === "INPUT") {
    const type = (el as HTMLInputElement).type;
    return !["checkbox", "radio", "button", "submit", "reset", "range", "color", "file"].includes(type);
  }
  return false;
}

export function isOverlayOpen() {
  return Boolean(document.querySelector("dialog[open], .popover-menu"));
}

export const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
export const MOD_KEY = isMac ? "⌘" : "Ctrl";
