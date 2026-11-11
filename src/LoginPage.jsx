import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import gbcLogo from './assets/gbcLogo.png';
import './LoginPage.css';
import {
  getFrontendBaseUrl,
  getLineLoginReturnTo,
  LINE_LOGIN_SUCCESS_MESSAGE,
  startLineLogin,
} from './api';

function LoginPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const requestedReturnTo = new URLSearchParams(location.search).get('returnTo');
  const returnTo = getLineLoginReturnTo(requestedReturnTo);

  useEffect(() => {
    // 接收 callback popup 回傳的登入成功訊息，成功後回首頁。
    const handleLineLoginMessage = (event) => {
      if (event.origin !== getFrontendBaseUrl()) {
        return;
      }

      if (event.data?.type !== LINE_LOGIN_SUCCESS_MESSAGE) {
        return;
      }

      setLoading(false);
      navigate(returnTo, { replace: true });
    };

    window.addEventListener('message', handleLineLoginMessage);
    return () => window.removeEventListener('message', handleLineLoginMessage);
  }, [navigate, returnTo]);

  const handleLineLogin = () => {
    setError('');
    setLoading(true);

    try {
      startLineLogin(returnTo);
    } catch (requestError) {
      setError(requestError.message);
      setLoading(false);
    }
  };

  return (
    <div className="login-page-container">
      <img src={gbcLogo} alt="Good Buy Costco Logo" className="login-logo" />
      <h1>Good Buy Costco 登入</h1>
      {loading && <p>正在前往 LINE 登入，請完成授權。</p>}
      {error && <p className="error-message">{error}</p>}
      <div className="login-buttons">
        <button className="line-login-button" onClick={handleLineLogin} disabled={loading}>
          使用 LINE 登入
        </button>
      </div>
    </div>
  );
}

export default LoginPage;
