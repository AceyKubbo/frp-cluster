export interface RememberedLogin {
  username: string;
  password: string;
}

const STORAGE_KEY = 'frpcluster.remembered-login.v1';

/** Read locally remembered credentials (user opt-in via the login page "记住密码" checkbox). */
export function readRememberedLogin(): RememberedLogin | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<RememberedLogin> | null;
    if (!parsed || typeof parsed.username !== 'string' || typeof parsed.password !== 'string') {
      return null;
    }
    if (!parsed.username || !parsed.password) return null;
    return { username: parsed.username, password: parsed.password };
  } catch {
    return null;
  }
}

export function writeRememberedLogin(entry: RememberedLogin): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(entry));
  } catch {
    // 本地存储不可用（如隐私模式）时静默忽略，不影响正常登录
  }
}

export function clearRememberedLogin(): void {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
}

/** Keep an existing remembered entry for `username` in sync after a password change. */
export function syncRememberedPassword(username: string, newPassword: string): void {
  const cur = readRememberedLogin();
  if (cur && cur.username === username) {
    writeRememberedLogin({ username, password: newPassword });
  }
}
