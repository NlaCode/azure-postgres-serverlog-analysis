// Fuso de exibição. Os horários do log ficam como gravados (UTC no Azure); a UI os mostra em UTC−03:00 (São Luís)
// por padrão, ou em UTC. Só converte o que a UI formata (gráficos, tabelas); as linhas cruas do log nunca são reescritas.

const TS_RE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(\.\d+)?/;
const pad = (n) => String(n).padStart(2, '0');

// Fuso gravado no log → minutos a leste de UTC; vazio = UTC presumido; abreviação desconhecida (BRT…) → null.
export function tzOffsetMin(tz) {
  const s = String(tz || '').trim().toUpperCase();
  if (!s || s === 'UTC' || s === 'GMT' || s === 'Z' || s === 'ETC/UTC') return 0;
  const m = /^([+-])(\d{2}):?(\d{2})?$/.exec(s);
  if (m) return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] || 0));
  return null;
}

// "YYYY-MM-DD HH:MM[:SS]" lido como UTC → ms; NaN se não casar.
export function tsMs(ts) {
  const m = TS_RE.exec(String(ts || ''));
  if (!m) return NaN;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
}

// Soma `shift` minutos mantendo a precisão de origem (minuto, segundo, fração); descarta o sufixo de fuso.
export function shiftTs(ts, shift) {
  const s = String(ts || '');
  const m = TS_RE.exec(s);
  if (!m) return s;
  if (!shift) return m[0].replace('T', ' ');
  const d = new Date(tsMs(s) + shift * 60000);
  let out = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  if (m[6] !== undefined) out += ':' + pad(d.getUTCSeconds());
  if (m[7]) out += m[7];
  return out;
}

export function offsetLabel(min) {
  if (!min) return 'UTC';
  const a = Math.abs(min);
  return `UTC${min < 0 ? '−' : '+'}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}

// Fuso padrão de exibição: São Luís (MA), America/Fortaleza — UTC−03:00 fixo, sem horário de verão.
export const DISPLAY_TZ = { name: 'São Luís (MA)', offset: -180 };

/**
 * Relógio de exibição.
 *   logTz: fuso gravado no log (analysis.span.tz)
 *   utc:   preferência do usuário (true = UTC; false = DISPLAY_TZ)
 * Fuso do log desconhecido → sem conversão (available=false).
 */
export function makeClock({ logTz, utc }) {
  const src = tzOffsetMin(logTz);
  const available = src !== null;
  const target = utc ? 0 : DISPLAY_TZ.offset;
  const shift = available ? target - src : 0;
  const zone = available ? offsetLabel(target) : String(logTz);
  return {
    utc: !!utc && available,
    available,
    shift,
    zone,
    fmt: (ts) => shiftTs(ts, shift),
    // Curto: só a hora quando a janela cabe num dia; senão "DD/MM HH:MM".
    short: (ts, withDay) => {
      const v = shiftTs(ts, shift);
      const m = TS_RE.exec(v);
      if (!m) return v;
      if (withDay) return `${m[3]}/${m[2]} ${m[4]}:${m[5]}`;
      return `${m[4]}:${m[5]}${m[6] !== undefined ? ':' + m[6] : ''}`;
    }
  };
}

// A janela cobre mais de uma data no fuso exibido?
export function spansDays(first, last, shift) {
  const a = shiftTs(first, shift).slice(0, 10);
  const b = shiftTs(last, shift).slice(0, 10);
  return !!a && !!b && a !== b;
}

// Padrão que surgiu depois do início do log: 1ª ocorrência após 25% da janela (só para janelas ≥ 1 h).
export const LATE_ONSET_FRACTION = 0.25;
export function isLateOnset(firstTs, span) {
  if (!span || !firstTs) return false;
  const a = tsMs(span.first);
  const b = tsMs(span.last);
  const f = tsMs(firstTs);
  if ([a, b, f].some(Number.isNaN) || b - a < 3600000) return false;
  return f - a > (b - a) * LATE_ONSET_FRACTION;
}
