import { useEffect, useState } from 'react';
import './LoginPage.css';
import {
  clearLineLoginParams,
  consumeLineLoginParams,
  createLineLoginUrl,
  getFrontendBaseUrl,
  isLineInAppBrowser,
  lineLogin,
  LINE_LOGIN_SUCCESS_MESSAGE,
  LineLoginStateError,
  returnLineLoginToOriginalTab,
  setStoredAuth,
} from './api';

const LINE_LOGIN_TIMEOUT_MS = 15_000;

// 統一整理後端登入回應內的 user 結構，避免主頁與 callback 頁格式不一致。
function normalizeUser(user) {
  if (!user) {
    return null;
  }

  return {
    id: user.id ?? null,
    displayName: user.displayName ?? '未命名使用者',
    profileImageUrl: user.profileImageUrl ?? '',
  };
}

// LINE callback 專用頁：負責解析 code、打後端交換 JWT，並回傳給 opener。
function LineCallbackPage() {
  const [message, setMessage] = useState('正在處理 LINE 登入...');
  const [error, setError] = useState('');
  const [canRetry, setCanRetry] = useState(false);
  const [returnTo, setReturnTo] = useState('/');
  const [returnedToOriginalTab, setReturnedToOriginalTab] = useState(false);
  const inLineBrowser = isLineInAppBrowser();

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    let timeout;

    // callback 載入後立即送 code 給後端，成功時優先通知 opener 視窗。
    const handleCallback = async () => {
      // 等待 effect 完成設定，讓 StrictMode 清理的第一次執行先退出，避免重複消耗 state。
      await Promise.resolve();
      if (cancelled) {
        return;
      }

      try {
        const params = await consumeLineLoginParams();
        if (cancelled) {
          return;
        }

        if (!params?.code) {
          throw new Error('LINE callback 缺少 code。');
        }

        setReturnTo(params.returnTo ?? '/');
        setMessage('正在完成 LINE 登入...');

        timeout = setTimeout(() => controller.abort(), LINE_LOGIN_TIMEOUT_MS);
        const data = await lineLogin(
          { code: params.code, redirectUri: params.redirectUri },
          { signal: controller.signal }
        );
        if (cancelled) {
          return;
        }

        const nextUser = normalizeUser(data.user);
        setStoredAuth({
          token: data.token,
          refreshToken: data.refreshToken,
          user: nextUser,
        });
        clearLineLoginParams();
        setMessage('登入成功，正在返回網站...');

        if (!inLineBrowser && params.originalTabState) {
          const returned = await returnLineLoginToOriginalTab(params.originalTabState, params.returnTo);
          if (cancelled) return;
          if (returned) {
            setMessage('已登入，請切回原本的分頁。');
            setReturnedToOriginalTab(true);
            window.close();
            return;
          }
        }

        if (!inLineBrowser && params.returnTo === null && window.opener && !window.opener.closed) {
          try {
            window.opener.postMessage(
              {
                type: LINE_LOGIN_SUCCESS_MESSAGE,
                token: data.token,
                refreshToken: data.refreshToken,
                user: nextUser,
              },
              getFrontendBaseUrl()
            );
            window.close();
          } catch {
            // 視窗通知或關閉失敗時，接著在目前視窗返回網站。
          }
        }

        // WebView 可能忽略 close()，完整載入目的頁以還原剛保存的登入資訊。
        if (!window.closed) window.location.replace(params.returnTo ?? '/');
      } catch (requestError) {
        if (cancelled) {
          return;
        }

        const timedOut = controller.signal.aborted;
        setError(timedOut ? 'LINE 登入等待逾時，請重新登入。' : requestError.message);
        setCanRetry(timedOut || requestError instanceof LineLoginStateError);
        setMessage('');
      } finally {
        clearTimeout(timeout);
      }
    };

    handleCallback();

    return () => {
      cancelled = true;
      clearTimeout(timeout);
      controller.abort();
    };
  }, [inLineBrowser]);

  const retryLineLogin = () => {
    try {
      window.location.replace(createLineLoginUrl({ returnTo }));
    } catch (requestError) {
      setError(requestError.message);
    }
  };

  return (
    <div className="login-page-container">
      <h1>LINE 登入回調</h1>
      {message && <p>{message}</p>}
      {error && <p className="error-message">{error}</p>}
      {returnedToOriginalTab && <a href={returnTo}>在此分頁繼續</a>}
      {canRetry && (
        <button type="button" className="line-login-button" onClick={retryLineLogin}>
          重新使用 LINE 登入
        </button>
      )}
    </div>
  );
}

export default LineCallbackPage;
