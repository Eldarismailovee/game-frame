import { remember } from "./draft-operation.ts";
import { useEffect, useState, useRef, type ReactNode } from "react";
import {
  startAuthentication,
  startRegistration,
} from "@simplewebauthn/browser";
import {
  LoaderCircle,
  UserRound,
  Fingerprint,
  LogOut,
  ArrowRight,
  X,
  Eye,
  EyeOff,
} from "lucide-react";
import {
  credentials,
  registration,
  email,
  password,
  minPasswordLength,
  maxPasswordLength,
} from "./credentials.ts";
type User = { email: string; marketing: boolean; hasPassword: boolean };
const providers = {
  google: {
    name: "Google",
    endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
  },
  github: {
    name: "GitHub",
    endpoint: "https://github.com/login/oauth/authorize",
  },
  apple: {
    name: "Apple",
    endpoint: "https://appleid.apple.com/auth/authorize",
  },
};
type Provider = keyof typeof providers;
type State = {
  user: User | null;
  providers: Provider[];
  resetEnabled: boolean;
};
const errors: Record<string, string> = {
  INVALID_REDIRECT: "Не удалось открыть страницу входа. Попробуйте ещё раз.",
  INVALID_LOGIN: "Неверный email или пароль",
  RATE_LIMIT: "Слишком много попыток. Повторите через минуту.",
  RESET_FAILED: "Ссылка недействительна или истекла. Запросите новую.",
  DELETE_FAILED: "Проверьте пароль или войдите в аккаунт заново.",
  FRESH_LOGIN: "Войдите заново перед добавлением ключа.",
};
async function api(path: string, body?: unknown) {
  const response = await fetch(
    path,
    body === undefined
      ? {}
      : {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
  );
  const data = await response.json();
  if (!response.ok)
    throw new Error(
      errors[data.error] ??
        "Не удалось выполнить действие. Попробуйте ещё раз.",
    );
  return data;
}
function describe(error: unknown) {
  if (error instanceof Error && Object.values(errors).includes(error.message))
    return error.message;
  return "Действие отменено или недоступно. Попробуйте ещё раз.";
}
function useAsyncAction() {
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  async function run(work: () => Promise<void>) {
    setBusy(true);
    setStatus("");
    try {
      await work();
    } catch (e) {
      setStatus(describe(e));
    } finally {
      setBusy(false);
    }
  }
  return { busy, status, setStatus, run };
}

async function signInWith(provider: Provider) {
  const response = await api("/auth/social", { provider });
  const value = response?.url;
  if (typeof value !== "string" || !URL.canParse(value))
    throw new Error(errors.INVALID_REDIRECT);
  const url = new URL(value);
  if (
    url.username ||
    url.password ||
    url.origin + url.pathname !== providers[provider].endpoint
  )
    throw new Error(errors.INVALID_REDIRECT);
  location.assign(url.href);
}

async function key(register: boolean) {
  if (register) {
    const response = await startRegistration({
      optionsJSON: await api("/auth/key/register-options", {}),
    });
    await api("/auth/key/register", { response });
  } else {
    const response = await startAuthentication({
      optionsJSON: await api("/auth/key/options", {}),
    });
    await api("/auth/key/login", { response });
  }
}
function Policy({ privacy }: { privacy: boolean }) {
  const modal = useRef<HTMLDialogElement>(null);
  return (
    <>
      <button
        type="button"
        className="link"
        onClick={() => modal.current?.showModal()}
      >
        {privacy ? "Политика конфиденциальности" : "Условия использования"}
      </button>
      <dialog ref={modal} className="policy">
        <h2>
          {privacy ? "Политика конфиденциальности" : "Условия использования"}
        </h2>
        {privacy ? (
          <>
            <p>
              Для работы аккаунта храним email, хеш пароля или идентификатор
              провайдера, ключи доступа, настройки рассылки, проекты и сеансы.
              Для защиты от перебора временно учитываем попытки по IP и email в
              виде защищённых отпечатков.
            </p>
            <p>
              Технические cookie нужны для входа, подтверждения ключа устройства
              и защиты сессии. Рекламных cookie нет. Согласие на письма можно
              отозвать в профиле.
            </p>
            <p>
              При восстановлении доступа адрес используется для отправки ссылки.
              В режиме тестирования OpenAI текст сценария и контекст сцен
              передаются провайдеру. Для удаления аккаунта и проектов откройте
              профиль.
            </p>
          </>
        ) : (
          <p>
            «Кадр» — рабочий инструмент для пользователей от 18 лет. Загружайте
            только материалы, на использование которых у вас есть права.
            Проверяйте результаты генерации перед публикацией. В локальной
            версии используйте тестовые данные.
          </p>
        )}
        <button
          type="button"
          className="primary"
          onClick={() => modal.current?.close()}
        >
          Закрыть
        </button>
      </dialog>
    </>
  );
}
export function Account({
  user,
  exit,
  dirty,
}: {
  user: User;
  exit: () => void;
  dirty: boolean;
}) {
  const [confirmExit, setConfirmExit] = useState(false);
  const modal = useRef<HTMLDialogElement>(null);
  const [remove, setRemove] = useState(false);
  const [marketing, setMarketing] = useState(user.marketing);
  const [secret, setSecret] = useState("");
  const { busy, status, setStatus, run } = useAsyncAction();
  return (
    <>
      <button
        type="button"
        aria-label="Профиль"
        className="account"
        onClick={() => modal.current?.showModal()}
      >
        <UserRound />
      </button>
      <dialog
        className="profile"
        ref={modal}
        onClose={() => {
          setConfirmExit(false);
          setRemove(false);
          setSecret("");
          setStatus("");
        }}
      >
        <div className="row">
          <h2>{remove ? "Удалить аккаунт?" : "Профиль"}</h2>
          <button
            type="button"
            aria-label="Закрыть"
            onClick={() => modal.current?.close()}
          >
            <X />
          </button>
        </div>
        <p>{user.email}</p>
        {remove ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              run(async () => {
                await api(
                  "/auth/delete",
                  user.hasPassword ? { password: secret } : {},
                );
                exit();
              });
            }}
          >
            <p>
              Все ваши проекты и данные аккаунта будут удалены без возможности
              восстановления. Все сеансы завершатся.
            </p>
            {user.hasPassword ? (
              <input
                type="password"
                required
                placeholder="Текущий пароль"
                autoComplete="current-password"
                value={secret}
                onChange={(e) => setSecret(e.target.value)}
              />
            ) : (
              <p>Подтвердите удаление в течение пяти минут после входа.</p>
            )}
            <div className="row">
              <button
                type="button"
                onClick={() => {
                  setRemove(false);
                  setSecret("");
                }}
              >
                Отмена
              </button>
              <button type="submit" className="danger" disabled={busy}>
                Удалить навсегда
              </button>
            </div>
          </form>
        ) : (
          <>
            <label className="consent">
              <input
                type="checkbox"
                disabled={busy}
                checked={marketing}
                onChange={() =>
                  run(async () => {
                    await api("/auth/marketing", { marketing: !marketing });
                    setMarketing(!marketing);
                  })
                }
              />
              Получать новости и предложения
            </label>
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  await key(true);
                  setStatus("Ключ доступа добавлен");
                })
              }
            >
              <Fingerprint />
              Добавить ключ доступа
            </button>
            {dirty && confirmExit && (
              <p role="alert">Несохранённые изменения будут потеряны.</p>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                if (dirty && !confirmExit) {
                  setConfirmExit(true);
                  return;
                }
                run(async () => {
                  await api("/auth/logout", {});
                  exit();
                });
              }}
            >
              <LogOut />
              {dirty && confirmExit ? "Выйти без сохранения" : "Выйти"}
            </button>
            <button
              type="button"
              disabled={busy}
              className="danger"
              onClick={() => {
                setStatus("");
                setRemove(true);
              }}
            >
              Удалить аккаунт
            </button>
          </>
        )}
        <div role="status">{status}</div>
      </dialog>
    </>
  );
}

const passwordHint = `От ${minPasswordLength} до ${maxPasswordLength} символов`;
function passwordMessage(value: string) {
  return value.trim()
    ? passwordHint + "."
    : "Пароль не может состоять только из пробелов.";
}
const titles = {
  login: "Вход в Кадр",
  register: "Создать аккаунт",
  forgot: "Восстановить доступ",
  reset: "Новый пароль",
};
type Mode = keyof typeof titles;
export function Access({
  children,
}: {
  children: (account: (dirty: boolean) => ReactNode) => ReactNode;
}) {
  const [token, setToken] = useState(() =>
    new URLSearchParams(location.hash.slice(1)).get("reset"),
  );
  const [mode, setMode] = useState<Mode>(token ? "reset" : "login");
  const [state, setState] = useState<State>();
  const [address, setAddress] = useState("");
  const [secret, setSecret] = useState("");
  const [visible, setVisible] = useState(false);
  const [consent, setConsent] = useState(false);
  const { busy, status, setStatus, run } = useAsyncAction();
  const channel = useRef<BroadcastChannel | null>(null);
  function change(next: Mode) {
    setMode(next);
    setSecret("");
    setVisible(false);
    setStatus("");
    setConsent(false);
    if (next !== "reset") setToken(null);
  }
  function exit() {
    remember(null);
    channel.current?.postMessage("logout");
    setState((prev) => prev && { ...prev, user: null });
    change("login");
    setAddress("");
    history.replaceState(null, "", "/");
  }
  useEffect(() => {
    const ch = (channel.current = new BroadcastChannel("kadr-account"));
    ch.onmessage = () => {
      remember(null);
      setState((prev) => prev && { ...prev, user: null });
      if (!location.hash.startsWith("#reset=")) change("login");
      setAddress("");
    };
    const expired = () => {
      remember(null);
      setState((prev) => prev && { ...prev, user: null });
    };
    window.addEventListener("session-expired", expired);
    api("/auth/session")
      .then((next) => {
        if (!next.user) remember(null);
        setState(next);
      })
      .catch(() => setStatus("Не удалось проверить сеанс. Обновите страницу."));
    return () => {
      ch.close();
      window.removeEventListener("session-expired", expired);
    };
  }, []);
  if (!state)
    return (
      <div className="access">
        {status ? (
          <div className="gate">
            <p role="alert">{status}</p>
            <button
              type="button"
              className="primary"
              onClick={() => location.reload()}
            >
              Повторить
            </button>
          </div>
        ) : (
          <div className="session-loading" role="status">
            <LoaderCircle aria-hidden="true" /> Проверяем сеанс…
          </div>
        )}
      </div>
    );
  const user = state.user;
  if (user && !token)
    return children((dirty) => (
      <Account user={user} exit={exit} dirty={dirty} />
    ));
  async function submit() {
    if (mode === "forgot") {
      if (!email.safeParse(address).success)
        return setStatus("Проверьте email");
      await api("/reset-password", { email: address });
      return setStatus(
        "Если такой email зарегистрирован, мы отправили инструкцию.",
      );
    }
    if (mode === "reset") {
      if (!password.safeParse(secret).success)
        return setStatus(passwordMessage(secret));
      await api("/reset-password/confirm", { token, newPassword: secret });
      exit();
      return setStatus("Пароль изменён. Войдите заново.");
    }
    const fields = { email: address, password: secret };
    if (mode === "register") {
      const input = registration.safeParse({ ...fields, marketing: consent });
      if (!input.success)
        return setStatus(
          email.safeParse(address).success
            ? passwordMessage(secret)
            : "Проверьте email",
        );
      await api("/register", input.data);
      change("login");
      return setStatus(
        "Войдите с email и паролем. Если вы забыли пароль, восстановите доступ.",
      );
    }
    const input = credentials.safeParse(fields);
    if (!input.success) return setStatus(errors.INVALID_LOGIN);
    await api("/login", input.data);
    setSecret("");
    setState(await api("/auth/session"));
  }
  return (
    <div className="access">
      <div className="gate">
        <div className="brand">
          <span className="mark">
            <i />
            <i />
            <i />
          </span>
          Кадр
        </div>
        <h1>{titles[mode]}</h1>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            run(submit);
          }}
        >
          {mode !== "reset" && (
            <label>
              Email
              <input
                required
                type="email"
                autoComplete="email"
                value={address}
                placeholder="you@example.com"
                onChange={(e) => setAddress(e.target.value)}
              />
            </label>
          )}
          {mode !== "forgot" && (
            <label>
              Пароль
              <div className="password">
                <input
                  required
                  autoComplete={
                    mode === "login" ? "current-password" : "new-password"
                  }
                  type={visible ? "text" : "password"}
                  placeholder={
                    mode === "login" ? "Введите пароль" : passwordHint
                  }
                  maxLength={maxPasswordLength}
                  value={secret}
                  onChange={(e) => setSecret(e.target.value)}
                />
                <button
                  type="button"
                  aria-label={visible ? "Скрыть пароль" : "Показать пароль"}
                  onClick={() => setVisible(!visible)}
                >
                  {visible ? <EyeOff /> : <Eye />}
                </button>
              </div>
            </label>
          )}
          {mode === "register" && (
            <label className="consent">
              <input
                type="checkbox"
                checked={consent}
                onChange={(e) => setConsent(e.target.checked)}
              />
              Получать новости и предложения
            </label>
          )}
          {mode === "login" && (
            <button
              type="button"
              className="link forgot"
              onClick={() => change("forgot")}
            >
              Забыли пароль?
            </button>
          )}
          {mode === "forgot" && !state.resetEnabled && (
            <p>Отправка писем на этом стенде не настроена.</p>
          )}
          {status && <p role="status">{status}</p>}
          <button
            type="submit"
            className="primary"
            disabled={busy || (mode === "forgot" && !state.resetEnabled)}
          >
            {mode === "login"
              ? "Войти"
              : mode === "register"
                ? "Зарегистрироваться"
                : mode === "forgot"
                  ? "Отправить ссылку"
                  : "Сохранить пароль"}
            <ArrowRight />
          </button>
        </form>
        {mode === "login" && (
          <button
            type="button"
            className="alt"
            disabled={busy}
            onClick={() =>
              run(async () => {
                await key(false);
                setState(await api("/auth/session"));
              })
            }
          >
            <Fingerprint />
            Войти с ключом доступа
          </button>
        )}
        {(mode === "login" || mode === "register") && (
          <>
            {state.providers.map((provider) => (
              <button
                type="button"
                key={provider}
                className="alt"
                disabled={busy}
                onClick={() => run(() => signInWith(provider))}
              >
                Продолжить через {providers[provider].name}
              </button>
            ))}
            <div className="switch">
              {mode === "login" ? "Нет аккаунта?" : "Есть аккаунт?"}{" "}
              <button
                type="button"
                className="link"
                onClick={() => change(mode === "login" ? "register" : "login")}
              >
                {mode === "login" ? "Создать аккаунт" : "Войти"}
              </button>
            </div>
            <footer>
              Создавая аккаунт, вы принимаете <Policy privacy={false} /> (18+).
              Обработка данных описана в документе «<Policy privacy />
              ».
            </footer>
          </>
        )}
        {(mode === "forgot" || mode === "reset") && (
          <button
            type="button"
            className="link"
            disabled={busy}
            onClick={() => {
              if (token) history.replaceState(null, "", "/");
              change("login");
            }}
          >
            Вернуться ко входу
          </button>
        )}
      </div>
    </div>
  );
}
