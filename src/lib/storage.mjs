// localStorage pode falhar (modo privado, file:// com storage bloqueado): nunca lança.

export function storeGet(key) {
  try { return localStorage.getItem(key); } catch (e) { return null; }
}

export function storeSet(key, val) {
  try { localStorage.setItem(key, val); } catch (e) { /* ignora */ }
}

export function loadThresholds() {
  try { return JSON.parse(storeGet('pgThresholds') || '{}') || {}; } catch (e) { return {}; }
}

export function saveThresholds(obj) {
  storeSet('pgThresholds', JSON.stringify(obj || {}));
}
