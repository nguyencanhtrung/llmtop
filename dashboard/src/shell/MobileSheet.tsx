import { useId, useLayoutEffect, useRef, type ReactNode } from "react";

export function MobileSheet({ title, closeLabel, onClose, children }: {
  title: string; closeLabel: string; onClose: () => void; children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const label = useId();

  useLayoutEffect(() => {
    const dialog = ref.current!;
    const trigger = document.activeElement;
    dialog.showModal();
    return () => {
      dialog.close();
      if (trigger instanceof HTMLElement) trigger.focus();
    };
  }, []);

  return (
    <dialog ref={ref} className="mobile-sheet" aria-labelledby={label}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="mobile-sheet-content">
        <header><h2 id={label}>{title}</h2><button type="button" className="shell-button" onClick={onClose}>{closeLabel}</button></header>
        {children}
      </div>
    </dialog>
  );
}
