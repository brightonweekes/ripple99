import { useEffect, type ReactNode } from 'react';
import { useBodyScrollLock } from '../hooks/useBodyScrollLock.js';

export type SubmenuSize = 'sm' | 'md' | 'lg';
export type SubmenuHeightMode = 'workspace' | 'auto';

export interface SubmenuSizeToken {
  backdrop: string;
  panel: string;
}

/**
 * Single source of truth for Ripple99's 3-tier submenu sizing system.
 *
 * - `lg` (Default Large): Matches CardScannerModal's exact proportions (`max-w-[1840px]`,
 *   `min(92dvh, 1120px)`) with full-bleed mobile sheets and short-viewport adaptation.
 * - `md` (Medium): Balanced split-pane / multi-column tier (`max-w-[1240px]`), supporting
 *   either tall `workspace` editors (`min(86dvh, 900px)`) or content-fitted `auto` dialogs.
 * - `sm` (Small): Focused single-column tier (`max-w-[600px]`), always content-fitted.
 */
export const SUBMENU_SIZE_TOKENS = {
  lg: {
    workspace: {
      backdrop:
        'bg-slate-950/85 p-0 backdrop-blur-sm md:p-4 lg:p-5 xl:p-6 md:short:p-1.5 compact-h:p-0',
      panel:
        'h-[100dvh] max-h-[100dvh] w-full max-md:pt-[env(safe-area-inset-top)] md:h-[min(94dvh,1120px)] md:max-h-[96dvh] md:max-w-[1840px] md:rounded-2xl md:border lg:h-[min(92dvh,1120px)] md:short:h-[96dvh] compact-h:h-[100dvh] compact-h:max-h-[100dvh] compact-h:rounded-none compact-h:border-0',
    },
    auto: {
      backdrop:
        'bg-slate-950/85 p-3 backdrop-blur-sm sm:p-4 md:p-5 lg:p-6 md:short:p-2 compact-h:p-0',
      panel:
        'max-h-[92dvh] w-full rounded-2xl border md:max-h-[min(92dvh,1120px)] md:max-w-[1840px] md:short:max-h-[96dvh] compact-h:h-[100dvh] compact-h:max-h-[100dvh] compact-h:rounded-none compact-h:border-0',
    },
  },
  md: {
    workspace: {
      backdrop:
        'bg-slate-950/80 p-0 backdrop-blur-sm md:p-5 lg:p-6 md:short:p-2 compact-h:p-0',
      panel:
        'h-[100dvh] max-h-[100dvh] w-full max-md:pt-[env(safe-area-inset-top)] md:h-[min(88dvh,920px)] md:max-h-[92dvh] md:max-w-[1240px] md:rounded-2xl md:border lg:h-[min(86dvh,900px)] md:short:h-[94dvh] compact-h:h-[100dvh] compact-h:max-h-[100dvh] compact-h:rounded-none compact-h:border-0',
    },
    auto: {
      backdrop:
        'bg-slate-950/80 p-3 backdrop-blur-sm sm:p-4 md:p-5 lg:p-6 md:short:p-2 compact-h:p-0',
      panel:
        'max-h-[92dvh] w-full rounded-2xl border md:max-h-[min(90dvh,960px)] md:max-w-[1240px] md:short:max-h-[95dvh] compact-h:h-[100dvh] compact-h:max-h-[100dvh] compact-h:rounded-none compact-h:border-0',
    },
  },
  sm: {
    workspace: {
      backdrop:
        'bg-slate-950/80 p-3 backdrop-blur-sm sm:p-4 md:p-6 md:short:p-2 compact-h:p-0',
      panel:
        'max-h-[92dvh] w-full max-w-[600px] rounded-2xl border md:max-h-[min(88dvh,840px)] md:short:max-h-[94dvh] compact-h:h-[100dvh] compact-h:max-h-[100dvh] compact-h:rounded-none compact-h:border-0',
    },
    auto: {
      backdrop:
        'bg-slate-950/80 p-3 backdrop-blur-sm sm:p-4 md:p-6 md:short:p-2 compact-h:p-0',
      panel:
        'max-h-[92dvh] w-full max-w-[600px] rounded-2xl border md:max-h-[min(88dvh,840px)] md:short:max-h-[94dvh] compact-h:h-[100dvh] compact-h:max-h-[100dvh] compact-h:rounded-none compact-h:border-0',
    },
  },
} as const satisfies Record<SubmenuSize, Record<SubmenuHeightMode, SubmenuSizeToken>>;

export interface SubmenuDialogProps {
  open: boolean;
  onClose: () => void;
  /** Standardized submenu width tier. Defaults to `'lg'` (CardScannerModal proportions). */
  size?: SubmenuSize;
  /**
   * `'workspace'` fills a consistent tall height so editors/tabs/split panes stay steady.
   * `'auto'` sizes vertically to content up to the tier's max-height cap.
   */
  heightMode?: SubmenuHeightMode;
  /** Stacking layer class (defaults to `'z-50'`; use `'z-[55]'` or `'z-[60]'` for stacked modals). */
  zIndexClass?: string;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  testId?: string;
  panelTestId?: string;
  /** Prevents Escape key from closing when another modal (e.g. CardDetailModal) is stacked above. */
  suppressEscapeClose?: boolean;
  /** Disables both Escape key and backdrop clicks (e.g. while an async resolution is in flight). */
  disableDismiss?: boolean;
  /** Optional extra classes on the modal surface panel (e.g. custom border accent or background). */
  panelClassName?: string;
  children: ReactNode;
}

export function SubmenuDialog({
  open,
  onClose,
  size = 'lg',
  heightMode,
  zIndexClass = 'z-50',
  ariaLabel,
  ariaLabelledBy,
  testId,
  panelTestId,
  suppressEscapeClose = false,
  disableDismiss = false,
  panelClassName = '',
  children,
}: SubmenuDialogProps) {
  const resolvedHeightMode: SubmenuHeightMode =
    heightMode ?? (size === 'lg' ? 'workspace' : 'auto');

  useBodyScrollLock(open);

  useEffect(() => {
    if (!open || suppressEscapeClose || disableDismiss) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, suppressEscapeClose, disableDismiss, onClose]);

  if (!open) return null;

  const tokens = SUBMENU_SIZE_TOKENS[size][resolvedHeightMode];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      data-testid={testId}
      data-submenu-size={size}
      onClick={() => {
        if (!disableDismiss) onClose();
      }}
      className={`fixed inset-0 ${zIndexClass} flex items-center justify-center overscroll-contain ${tokens.backdrop}`}
    >
      <div
        data-testid={panelTestId}
        onClick={(e) => e.stopPropagation()}
        className={`relative flex flex-col overflow-hidden overscroll-contain border-slate-700/80 bg-slate-900 shadow-2xl ${tokens.panel} ${panelClassName}`}
      >
        {children}
      </div>
    </div>
  );
}
