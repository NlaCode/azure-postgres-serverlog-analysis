// Notificações (substituem alert()). useToast() → toast({ tone, title, message }).
import { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';
import { AlertCircleIcon, CheckmarkCircle02Icon, InformationCircleIcon, Cancel01Icon } from '@hugeicons/core-free-icons';
import Icon from './Icon.jsx';

const ToastContext = createContext(() => {});
export const useToast = () => useContext(ToastContext);

const ICONS = { error: AlertCircleIcon, success: CheckmarkCircle02Icon, info: InformationCircleIcon };

export function Toaster({ children }) {
  const [items, setItems] = useState([]);
  const nextId = useRef(1);

  const dismiss = useCallback((id) => setItems((list) => list.filter((t) => t.id !== id)), []);

  const toast = useCallback(({ tone = 'info', title, message, timeout = 7000 }) => {
    const id = nextId.current++;
    setItems((list) => list.concat({ id, tone, title, message }).slice(-4));
    if (timeout) setTimeout(() => dismiss(id), timeout);
  }, [dismiss]);

  const value = useMemo(() => toast, [toast]);

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="toaster" aria-live="assertive">
        {items.map((t) => (
          <div key={t.id} className="toast" data-tone={t.tone} role="status">
            <Icon icon={ICONS[t.tone] || InformationCircleIcon} size={18} className="toast__icon" />
            <div className="toast__body">
              {t.title && <strong>{t.title}</strong>}
              {t.message && <span>{t.message}</span>}
            </div>
            <button type="button" className="toast__close" aria-label="Fechar" onClick={() => dismiss(t.id)}>
              <Icon icon={Cancel01Icon} size={14} />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}
