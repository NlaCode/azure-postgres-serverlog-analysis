import { createContext, useContext } from 'react';
import { makeClock } from './lib/time.mjs';

// { on, shown(text), pseudo(kind, value) } — ver src/lib/mask.mjs
export const MaskContext = createContext({ on: false, shown: (s) => (s == null ? '' : String(s)), pseudo: (k, v) => (v == null ? '' : String(v)) });
export const useMask = () => useContext(MaskContext);

// { dark }
export const ThemeContext = createContext({ dark: false });
export const useTheme = () => useContext(ThemeContext);

// Relógio de exibição (src/lib/time.mjs → makeClock): { utc, available, shift, zone, fmt(ts), short(ts, withDay) }
export const ClockContext = createContext(makeClock({ logTz: '', utc: false }));
export const useClock = () => useContext(ClockContext);
