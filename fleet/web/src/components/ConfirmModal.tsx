import React from 'react';
import { AlertTriangle } from 'lucide-react';
import { Modal } from './Modal';

interface ConfirmModalProps {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title: string;
  message: string;
  confirmLabel?: string;
  danger?: boolean;
  busy?: boolean;
}

export const ConfirmModal: React.FC<ConfirmModalProps> = ({
  open,
  onClose,
  onConfirm,
  title,
  message,
  confirmLabel = '确认执行',
  danger = true,
  busy = false,
}) => {
  return (
    <Modal open={open} onClose={onClose} title={title} maxWidth="max-w-md">
      <div className="space-y-4 text-sm">
        <div className="flex items-start gap-3">
          <div
            className={`p-2 rounded-lg shrink-0 ${
              danger
                ? 'bg-rose-500/15 text-rose-600 dark:text-rose-400'
                : 'bg-brand-soft text-brand-fg'
            }`}
          >
            <AlertTriangle className="w-5 h-5" />
          </div>
          <p className="text-ink-secondary leading-relaxed pt-0.5">{message}</p>
        </div>

        <div className="flex justify-end gap-2 pt-2 border-t border-line">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="px-4 py-2 bg-subtle hover:bg-muted-bg text-ink rounded-lg border border-line text-sm transition-colors"
          >
            取消
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={busy}
            className={`px-4 py-2 text-white font-medium rounded-lg text-sm transition-colors disabled:opacity-50 ${
              danger ? 'bg-rose-600 hover:bg-rose-500' : 'bg-brand hover:bg-brand-hover'
            }`}
          >
            {busy ? '执行中...' : confirmLabel}
          </button>
        </div>
      </div>
    </Modal>
  );
};
