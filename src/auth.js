// Sorgente di public/auth.js: dopo ogni modifica rigenerare con `npm run bundle:auth`.
import {
  AuthError, getUser, handleAuthCallback, login, logout,
  onAuthChange, refreshSession, requestPasswordRecovery, signup, updateUser, acceptInvite,
} from "@netlify/identity";

const COOKIE = ["nf_jwt", "nf_refresh"];
const DURATA = 60 * 60 * 24 * 30;

// La libreria usa cookie di sessione: li prolunga, così l'accesso resta attivo dopo la chiusura del browser.
function prolungaCookie() {
  for (const nome of COOKIE) {
    const c = document.cookie.split("; ").find((x) => x.startsWith(nome + "="));
    if (c) document.cookie = `${c}; path=/; secure; samesite=lax; max-age=${DURATA}`;
  }
}
onAuthChange((evento) => { if (evento !== "logout") prolungaCookie(); });

async function esci() {
  try { await logout(); } catch { /* offline: si puliscono comunque i dati locali */ }
  localStorage.removeItem("gotrue.user");
  for (const nome of COOKIE) document.cookie = `${nome}=; path=/; secure; samesite=lax; max-age=0`;
}

window.BilancioAuth = {
  utente: getUser,
  callback: handleAuthCallback,
  accedi: login,
  registra: signup,
  recupera: requestPasswordRecovery,
  nuovaPassword: (password) => updateUser({ password }),
  accettaInvito: acceptInvite,
  rinnova: refreshSession,
  esci,
  stato: (e) => (e instanceof AuthError ? e.status || e.cause?.status : undefined),
};
