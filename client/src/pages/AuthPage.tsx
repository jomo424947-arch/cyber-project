import { useState, useEffect, useCallback, useRef } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useAuth, getRoleHomePath } from '../context/AuthContext';
import { dataService } from '../services';
import { apiErrorMessage } from '../services/http';
import { useLanguage } from '../context/LanguageContext';
import { useSystemSettings } from '../context/SystemSettingsContext';
import { validateEgyptianMobile, getOrCreateClientDeviceId } from '../utils/licenseToken';
import ccmsLogo from '../assets/ccms-logo.png';
import type { User } from '../types';

const REMEMBER_ME_KEY = 'ccms_remember_me';
const REMEMBERED_EMAIL_KEY = 'ccms_remembered_email';

// ─── View Types ──────────────────────────────────────────────────────────────
type View = 'login' | 'signup' | 'verify-otp' | 'forgot' | 'reset' | 'verify' | 'activate' | 'suspended';

interface AuthPageProps {
  forceView?: 'activate' | 'suspended';
}

// ─── Main Component ──────────────────────────────────────────────────────────
export default function AuthPage({ forceView }: AuthPageProps = {}) {
  const { setUser, activate, publicConfig, refreshLicenseNow, openSubscribeModal } = useAuth();
  const { systemName, systemLogoUrl } = useSystemSettings();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { t, language } = useLanguage();
  const isAr = language === 'ar';
  const trialDays = publicConfig.commercial.trial_days || 2;
  const whatsappNumbers = publicConfig.commercial.whatsapp_numbers || [];

  // Determine initial view from URL search params (e.g. ?view=reset&token=…)
  const initialView = (searchParams.get('view') as View | null) ?? 'login';
  const urlToken = searchParams.get('token') ?? '';
  const oauthError = searchParams.get('error');

  const [view, setView] = useState<View>(forceView || initialView);

  useEffect(() => {
    if (forceView) {
      setView(forceView);
    }
  }, [forceView]);

  const passwordInputRef = useRef<HTMLInputElement>(null);
  const otpRefs = useRef<Array<HTMLInputElement | null>>([]);

  // Form state
  const [email, setEmail] = useState(() => {
    try {
      const isRemembered = localStorage.getItem(REMEMBER_ME_KEY) === 'true';
      return isRemembered ? (localStorage.getItem(REMEMBERED_EMAIL_KEY) || '') : '';
    } catch {
      return '';
    }
  });
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [fullName, setFullName] = useState('');
  const [cafeName, setCafeName] = useState('');
  const [phone, setPhone] = useState('');
  const [otpCode, setOtpCode] = useState('');
  const [resendCooldown, setResendCooldown] = useState(0);
  const [resetToken, setResetToken] = useState(urlToken);
  const [newPassword, setNewPassword] = useState('');
  const [rememberMe, setRememberMe] = useState(() => {
    try {
      return localStorage.getItem(REMEMBER_ME_KEY) === 'true';
    } catch {
      return false;
    }
  });
  const [showPassword, setShowPassword] = useState(false);
  const [waMenuOpen, setWaMenuOpen] = useState(false);

  // UI state
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(oauthError ? 'Google sign-in failed. Please try again.' : null);
  const [success, setSuccess] = useState<string | null>(null);

  const phoneValidation = phone.trim().length > 0 ? validateEgyptianMobile(phone) : null;

  const buildWhatsAppLink = useCallback(
    (wa: string) => {
      const contextText =
        view === 'verify-otp'
          ? isAr
            ? `مرحباً، أحتاج مساعدة في تفعيل كود البريد الإلكتروني لتسجيل حساب CCMS (${email || ''})`
            : `Hello, I need help with the email verification code for my CCMS signup (${email || ''})`
          : view === 'signup'
            ? isAr
              ? `مرحباً، أحتاج مساعدة في إنشاء حساب جديد على نظام CCMS${cafeName ? ` (${cafeName})` : ''}`
              : `Hello, I need help creating a new CCMS account${cafeName ? ` (${cafeName})` : ''}`
            : isAr
              ? `مرحباً، أحتاج مساعدة في الدخول أو التسجيل على نظام CCMS`
              : `Hello, I need help signing in or registering on CCMS`;
      return `https://wa.me/${wa}?text=${encodeURIComponent(contextText)}`;
    },
    [view, isAr, email, cafeName]
  );

  const resetForm = useCallback(() => {
    setError(null);
    setSuccess(null);
  }, []);

  const switchView = useCallback(
    (next: View) => {
      resetForm();
      setView(next);
    },
    [resetForm]
  );

  // Countdown timer for OTP resend cooldown
  useEffect(() => {
    if (resendCooldown <= 0) return;
    const timer = setInterval(() => {
      setResendCooldown((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(timer);
  }, [resendCooldown]);

  // If email was remembered, automatically shift focus to the password field
  useEffect(() => {
    if (view === 'login' && email.trim()) {
      const timer = setTimeout(() => {
        passwordInputRef.current?.focus();
      }, 60);
      return () => clearTimeout(timer);
    }
  }, [view]);

  // Focus first OTP box when entering verify-otp view
  useEffect(() => {
    if (view === 'verify-otp') {
      const timer = setTimeout(() => {
        otpRefs.current[0]?.focus();
      }, 80);
      return () => clearTimeout(timer);
    }
  }, [view]);

  // Auto-detect reset password token from URL hash (Supabase email links)
  useEffect(() => {
    const hash = window.location.hash;
    if (hash) {
      const params = new URLSearchParams(hash.slice(1));
      const type = params.get('type');
      const tokenHash = params.get('token_hash') ?? params.get('access_token') ?? '';

      if (type === 'recovery' && tokenHash) {
        setResetToken(tokenHash);
        setView('reset');
        window.history.replaceState(null, '', window.location.pathname);
      } else if (type === 'email' && tokenHash) {
        setView('verify');
        handleVerifyToken(tokenHash);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleSuccess = (u: User) => {
    setUser(u);
    navigate(getRoleHomePath(u.role), { replace: true });
  };

  const handleRememberMeChange = (checked: boolean) => {
    setRememberMe(checked);
    if (!checked) {
      try {
        localStorage.removeItem(REMEMBER_ME_KEY);
        localStorage.removeItem(REMEMBERED_EMAIL_KEY);
      } catch {
        // ignore
      }
    }
  };

  // ─── Login ────────────────────────────────────────────────────────────────
  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    resetForm();
    if (!email.trim() || !password) {
      setError(isAr ? 'البريد الإلكتروني وكلمة المرور مطلوبان.' : 'Email and password are required.');
      return;
    }

    setLoading(true);
    try {
      const trimmedEmail = email.trim();
      const { user } = await dataService.login(trimmedEmail, password, rememberMe);

      try {
        if (rememberMe) {
          localStorage.setItem(REMEMBER_ME_KEY, 'true');
          localStorage.setItem(REMEMBERED_EMAIL_KEY, trimmedEmail);
        } else {
          localStorage.removeItem(REMEMBER_ME_KEY);
          localStorage.removeItem(REMEMBERED_EMAIL_KEY);
        }
      } catch (storageErr) {
        console.warn('[auth] Could not persist credentials to localStorage:', storageErr);
      }

      handleSuccess(user);
    } catch (err: any) {
      const code = err?.response?.data?.error?.code;
      if (code === 'EMAIL_NOT_VERIFIED') {
        setError(
          isAr
            ? 'حسابك بانتظار التفعيل. أدخل كود التفعيل المرسل لبريدك الإلكتروني.'
            : 'Your account is pending verification. Enter the 6-digit code sent to your email.'
        );
        setView('verify-otp');
      } else {
        setError(apiErrorMessage(err, isAr ? 'البريد الإلكتروني أو كلمة المرور غير صحيحة.' : 'Invalid email or password.'));
      }
    } finally {
      setLoading(false);
    }
  };

  // ─── Self-Service Signup (Step 1: Validate & Send 6-Digit OTP) ───────────
  const handleSignup = async (e: React.FormEvent) => {
    e.preventDefault();
    resetForm();

    if (fullName.trim().length < 2) {
      setError(isAr ? 'يرجى إدخال الاسم الكامل (حرفين على الأقل).' : 'Full name is required (at least 2 characters).');
      return;
    }
    if (cafeName.trim().length < 2) {
      setError(isAr ? 'يرجى إدخال اسم الكافيه أو الصالة.' : 'Café / lounge name is required.');
      return;
    }
    const phoneCheck = validateEgyptianMobile(phone);
    if (!phoneCheck.valid) {
      setError(isAr ? (phoneCheck.errorAr || 'رقم الموبايل غير صحيح.') : (phoneCheck.errorEn || 'Invalid Egyptian mobile number.'));
      return;
    }
    if (!email.trim() || !email.includes('@')) {
      setError(isAr ? 'يرجى إدخال بريد إلكتروني صحيح.' : 'Please enter a valid email address.');
      return;
    }
    if (password.length < 8) {
      setError(isAr ? 'كلمة المرور يجب أن تكون 8 أحرف على الأقل.' : 'Password must be at least 8 characters.');
      return;
    }
    if (password !== confirmPassword) {
      setError(isAr ? 'كلمة المرور وتأكيدها غير متطابقين.' : 'Passwords do not match.');
      return;
    }

    setLoading(true);
    try {
      const deviceId = await getOrCreateClientDeviceId();
      const result = await dataService.signupSelfService({
        fullName: fullName.trim(),
        cafeName: cafeName.trim(),
        phone: phone.trim(),
        email: email.trim(),
        password,
        deviceId,
      });

      if (result.requiresVerification) {
        setOtpCode('');
        setResendCooldown(result.resendCooldownSeconds || 60);
        setSuccess(
          isAr
            ? `تم إرسال كود تفعيل من 6 أرقام إلى ${result.email}`
            : `A 6-digit verification code was sent to ${result.email}`
        );
        setView('verify-otp');
      }
    } catch (err: any) {
      const retry = err?.response?.data?.error?.retryAfterSeconds;
      if (retry && typeof retry === 'number') setResendCooldown(retry);
      setError(apiErrorMessage(err, isAr ? 'تعذر إنشاء الحساب. حاول مرة أخرى.' : 'Could not create account. Please try again.'));
    } finally {
      setLoading(false);
    }
  };

  // ─── Self-Service Signup (Step 2: Verify 6-Digit OTP) ────────────────────
  const handleVerifySignupOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    resetForm();
    const cleaned = otpCode.replace(/\D/g, '');
    if (cleaned.length !== 6) {
      setError(isAr ? 'يرجى إدخال كود التفعيل المكون من 6 أرقام.' : 'Please enter the 6-digit verification code.');
      return;
    }

    setLoading(true);
    try {
      const deviceId = await getOrCreateClientDeviceId();
      const result = await dataService.verifySignupOtp({
        email: email.trim(),
        code: cleaned,
        password: password || undefined,
        deviceId,
      });

      if (result.user) {
        setUser(result.user);
        await refreshLicenseNow().catch(() => {});
        if (result.trialBlocked) {
          openSubscribeModal();
        }
        navigate(getRoleHomePath(result.user.role), { replace: true });
      }
    } catch (err) {
      setError(apiErrorMessage(err, isAr ? 'كود التفعيل غير صحيح أو منتهي الصلاحية.' : 'Invalid or expired verification code.'));
    } finally {
      setLoading(false);
    }
  };

  const handleResendOtp = async () => {
    if (resendCooldown > 0 || !email.trim()) return;
    resetForm();
    setLoading(true);
    try {
      const res = await dataService.resendSignupOtp(email.trim());
      setResendCooldown(res.resendCooldownSeconds || 60);
      setSuccess(isAr ? 'تم إرسال كود تفعيل جديد إلى بريدك الإلكتروني.' : 'A new 6-digit code has been sent to your email.');
    } catch (err: any) {
      const retry = err?.response?.data?.error?.retryAfterSeconds;
      if (retry && typeof retry === 'number') setResendCooldown(retry);
      setError(apiErrorMessage(err, isAr ? 'تعذر إعادة إرسال الكود.' : 'Could not resend verification code.'));
    } finally {
      setLoading(false);
    }
  };

  // Segmented 6-box OTP input handlers
  const handleOtpDigitChange = (index: number, rawVal: string) => {
    const digits = rawVal.replace(/\D/g, '');
    if (!digits) {
      const arr = otpCode.padEnd(6, ' ').split('');
      arr[index] = ' ';
      setOtpCode(arr.join('').replace(/\s+$/, ''));
      return;
    }
    if (digits.length > 1) {
      const next = digits.slice(0, 6);
      setOtpCode(next);
      const focusIdx = Math.min(next.length, 5);
      otpRefs.current[focusIdx]?.focus();
      return;
    }
    const arr = otpCode.padEnd(6, ' ').split('');
    arr[index] = digits[0];
    const joined = arr.join('').replace(/\s/g, '').slice(0, 6);
    setOtpCode(joined);
    if (index < 5) {
      otpRefs.current[index + 1]?.focus();
    }
  };

  const handleOtpKeyDown = (index: number, e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Backspace') {
      if (!otpCode[index] && index > 0) {
        otpRefs.current[index - 1]?.focus();
      } else {
        const arr = otpCode.split('');
        arr.splice(index, 1);
        setOtpCode(arr.join(''));
      }
    } else if (e.key === 'ArrowLeft' && index > 0) {
      otpRefs.current[index - 1]?.focus();
    } else if (e.key === 'ArrowRight' && index < 5) {
      otpRefs.current[index + 1]?.focus();
    }
  };

  // ─── Forgot Password ──────────────────────────────────────────────────────
  const handleForgot = async (e: React.FormEvent) => {
    e.preventDefault();
    resetForm();
    if (!email.trim()) {
      setError(isAr ? 'يرجى إدخال البريد الإلكتروني.' : 'Please enter your email address.');
      return;
    }

    setLoading(true);
    try {
      const { message } = await dataService.forgotPassword(email.trim());
      setSuccess(message);
    } catch (err) {
      setError(apiErrorMessage(err, 'Failed to send reset email. Please try again.'));
    } finally {
      setLoading(false);
    }
  };

  // ─── Reset Password ───────────────────────────────────────────────────────
  const handleReset = async (e: React.FormEvent) => {
    e.preventDefault();
    resetForm();
    if (!resetToken) {
      setError('Reset token is missing. Please use the link from your email.');
      return;
    }
    if (newPassword.length < 8) {
      setError('Password must be at least 8 characters.');
      return;
    }

    setLoading(true);
    try {
      const { message } = await dataService.resetPassword(resetToken, newPassword);
      setSuccess(message);
      setTimeout(() => switchView('login'), 2000);
    } catch (err) {
      setError(apiErrorMessage(err, 'Reset failed. The link may have expired. Please request a new one.'));
    } finally {
      setLoading(false);
    }
  };

  // ─── Verify Email ─────────────────────────────────────────────────────────
  const handleVerifyToken = async (token: string) => {
    setLoading(true);
    try {
      const { user, message } = await dataService.verifyEmail(token);
      setSuccess(message);
      setTimeout(() => handleSuccess(user), 1500);
    } catch (err) {
      setError(apiErrorMessage(err, 'Verification failed. The link may have expired.'));
    } finally {
      setLoading(false);
    }
  };

  // ─── License Activation ───────────────────────────────────────────────────
  const handleActivate = async (e: React.FormEvent) => {
    e.preventDefault();
    resetForm();
    if (!email.trim() || !password) {
      setError(isAr ? 'البريد الإلكتروني للمالك وكلمة المرور مطلوبان.' : 'Owner email and cloud password are required.');
      return;
    }

    setLoading(true);
    try {
      await activate(email.trim(), password);
      setSuccess(isAr ? 'تم تفعيل البرنامج بنجاح! جاري التوجيه...' : 'Application activated successfully! Redirecting...');
      setTimeout(() => {
        navigate('/dashboard', { replace: true });
      }, 1500);
    } catch (err) {
      setError(apiErrorMessage(err, isAr ? 'فشل التفعيل. تحقق من بياناتك والاتصال بالإنترنت.' : 'Activation failed. Check your cloud credentials and internet connection.'));
    } finally {
      setLoading(false);
    }
  };

  const primaryWa = whatsappNumbers[0];
  const displayLogo = systemLogoUrl || ccmsLogo;
  const displayBrand = systemName && systemName !== 'CCMS' ? systemName : 'CCMS';

  // ─── Render ───────────────────────────────────────────────────────────────
  return (
    <div className="auth-split-shell" dir={isAr ? 'rtl' : 'ltr'}>
      {/* ─── FORM PANEL (Primary interactive side) ────────────────────────── */}
      <main className="auth-form-pane">
        <div className="auth-form-inner">
          {/* Top Brand + Quick Mode Switcher */}
          <header className="auth-top-bar">
            <div className="auth-brand-row">
              <img src={displayLogo} alt={displayBrand} className="auth-brand-logo" />
              <div className="auth-brand-meta">
                <span className="auth-brand-name">{displayBrand}</span>
                <span className="auth-brand-tag">
                  {isAr ? 'إدارة صالات الألعاب والكافيهات' : 'Cyber Café Management'}
                </span>
              </div>
            </div>

            {(view === 'login' || view === 'signup') && (
              <div className="auth-mode-tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={view === 'login'}
                  className={`auth-mode-tab ${view === 'login' ? 'is-active' : ''}`}
                  onClick={() => switchView('login')}
                >
                  {isAr ? 'دخول' : 'Sign in'}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={view === 'signup'}
                  className={`auth-mode-tab ${view === 'signup' ? 'is-active' : ''}`}
                  onClick={() => switchView('signup')}
                >
                  {isAr ? 'حساب جديد' : 'Sign up'}
                </button>
              </div>
            )}
          </header>

          {/* ── Login View ── */}
          {view === 'login' && (
            <div className="auth-view-fade">
              <div className="auth-head-block">
                <h1 className="auth-main-title">{t('sign_in_title')}</h1>
                <p className="auth-main-subtitle">{t('sign_in_subtitle')}</p>
              </div>

              <form onSubmit={handleLogin} className="auth-form-grid" noValidate>
                <Field label={t('employee_email')}>
                  <input
                    id="auth-email"
                    type="email"
                    dir="ltr"
                    className="auth-input"
                    placeholder="you@cafe.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    autoComplete="username email"
                    autoFocus={!email}
                  />
                </Field>

                <Field label={t('password')}>
                  <div className="auth-pw-wrap">
                    <input
                      ref={passwordInputRef}
                      id="auth-password"
                      type={showPassword ? 'text' : 'password'}
                      className="auth-input auth-input-pw"
                      placeholder="••••••••"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      autoComplete="current-password"
                      autoFocus={!!email}
                    />
                    <button
                      type="button"
                      className="auth-pw-btn"
                      onClick={() => setShowPassword((v) => !v)}
                      tabIndex={-1}
                      aria-label="Toggle password visibility"
                    >
                      {showPassword ? <EyeOffIcon /> : <EyeIcon />}
                    </button>
                  </div>
                </Field>

                <div className="auth-inline-row">
                  <label className="auth-check-label">
                    <input
                      type="checkbox"
                      checked={rememberMe}
                      onChange={(e) => handleRememberMeChange(e.target.checked)}
                      className="auth-checkbox"
                    />
                    <span>{t('remember_me')}</span>
                  </label>
                  <button type="button" className="auth-text-link" onClick={() => switchView('forgot')}>
                    {isAr ? 'نسيت كلمة المرور؟' : 'Forgot password?'}
                  </button>
                </div>

                {error && <AlertBox type="error" message={error} />}
                {success && <AlertBox type="success" message={success} />}

                <button type="submit" className="auth-cta-btn" disabled={loading}>
                  {loading && <Spinner />}
                  <span>{t('sign_in')}</span>
                </button>
              </form>

              <div className="auth-divider">
                <span />
                <em>{isAr ? 'أو' : 'OR'}</em>
                <span />
              </div>

              <button
                type="button"
                className="auth-secondary-cta"
                onClick={() => switchView('signup')}
              >
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>rocket_launch</span>
                <span>
                  {isAr
                    ? `إنشاء حساب كافيه جديد — تجربة مجانية ${trialDays} أيام`
                    : `Create a new café account — ${trialDays}-day free trial`}
                </span>
              </button>

              <div className="auth-utility-links">
                <button type="button" className="auth-util-btn" onClick={() => switchView('activate')}>
                  <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>vpn_key</span>
                  <span>{isAr ? 'تفعيل ترخيص على هذا الجهاز' : 'Activate license on this device'}</span>
                </button>
                <button type="button" className="auth-util-btn" onClick={() => navigate('/download')}>
                  <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>download</span>
                  <span>{isAr ? 'تنزيل تطبيق سطح المكتب (Windows)' : 'Download Desktop App (Windows)'}</span>
                </button>
              </div>
            </div>
          )}

          {/* ── Sign Up View (Brevo-inspired crisp layout) ── */}
          {view === 'signup' && (
            <div className="auth-view-fade">
              <div className="auth-head-block">
                <div className="auth-trial-pill">
                  <span className="auth-trial-dot" />
                  <span>
                    {isAr
                      ? `تجربة مجانية تلقائية لمدة ${trialDays} أيام — بدون بطاقة بنكية`
                      : `Free ${trialDays}-day trial — no credit card required`}
                  </span>
                </div>
                <h1 className="auth-main-title">
                  {isAr ? 'إدارة صالتك بأبسط طريقة' : 'Café management made simple'}
                </h1>
                <p className="auth-main-subtitle">
                  {isAr
                    ? 'أنشئ حساب الكافيه الخاص بك في أقل من دقيقة وابدأ التجربة فوراً.'
                    : 'Create your lounge account in under a minute and start right away.'}
                </p>
              </div>

              <form onSubmit={handleSignup} className="auth-form-grid" noValidate>
                <div className="auth-two-col">
                  <Field label={isAr ? 'الاسم الكامل' : 'Full Name'} required>
                    <input
                      id="auth-fullname"
                      type="text"
                      className="auth-input"
                      placeholder={isAr ? 'مثال: أحمد محمد' : 'Ahmed Mohamed'}
                      value={fullName}
                      onChange={(e) => setFullName(e.target.value)}
                      autoComplete="name"
                      autoFocus
                    />
                  </Field>

                  <Field label={isAr ? 'اسم الكافيه / الصالة' : 'Café / Lounge Name'} required>
                    <input
                      id="auth-cafename"
                      type="text"
                      className="auth-input"
                      placeholder={isAr ? 'مثال: سايبر الأبطال' : 'Champions Lounge'}
                      value={cafeName}
                      onChange={(e) => setCafeName(e.target.value)}
                    />
                  </Field>
                </div>

                <Field
                  label={isAr ? 'رقم الموبايل / واتساب (مصري)' : 'Mobile / WhatsApp (Egypt)'}
                  required
                  hint={
                    phoneValidation
                      ? phoneValidation.valid
                        ? (isAr ? `✓ رقم مصري صحيح (${phoneValidation.normalized})` : `✓ Valid Egyptian number (${phoneValidation.normalized})`)
                        : (isAr ? phoneValidation.errorAr : phoneValidation.errorEn)
                      : (isAr ? 'يبدأ بـ 010 أو 011 أو 012 أو 015 (11 رقم)' : 'Starts with 010, 011, 012, or 015 (11 digits)')
                  }
                  hintTone={phoneValidation ? (phoneValidation.valid ? 'ok' : 'err') : 'muted'}
                >
                  <input
                    id="auth-phone"
                    type="tel"
                    dir="ltr"
                    className="auth-input"
                    placeholder="01012345678"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    autoComplete="tel"
                  />
                </Field>

                <Field label={isAr ? 'البريد الإلكتروني' : 'Email address'} required>
                  <input
                    id="auth-signup-email"
                    type="email"
                    dir="ltr"
                    className="auth-input"
                    placeholder="you@cafe.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    autoComplete="email"
                  />
                </Field>

                <div className="auth-two-col">
                  <Field label={isAr ? 'كلمة المرور' : 'Create password'} required>
                    <div className="auth-pw-wrap">
                      <input
                        id="auth-signup-password"
                        type={showPassword ? 'text' : 'password'}
                        className="auth-input auth-input-pw"
                        placeholder="••••••••"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        autoComplete="new-password"
                      />
                      <button
                        type="button"
                        className="auth-pw-btn"
                        onClick={() => setShowPassword((v) => !v)}
                        tabIndex={-1}
                        aria-label="Toggle password visibility"
                      >
                        {showPassword ? <EyeOffIcon /> : <EyeIcon />}
                      </button>
                    </div>
                  </Field>

                  <Field label={isAr ? 'تأكيد كلمة المرور' : 'Confirm password'} required>
                    <input
                      id="auth-confirm-password"
                      type={showPassword ? 'text' : 'password'}
                      className="auth-input"
                      placeholder="••••••••"
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      autoComplete="new-password"
                    />
                  </Field>
                </div>

                {password.length > 0 && <PasswordStrength password={password} isAr={isAr} />}

                {error && <AlertBox type="error" message={error} />}
                {success && <AlertBox type="success" message={success} />}

                <button type="submit" className="auth-cta-btn" disabled={loading}>
                  {loading && <Spinner />}
                  <span>{isAr ? 'إنشاء حسابك وإرسال كود التفعيل' : 'Create your account & verify'}</span>
                </button>
              </form>

              {/* Inline WhatsApp Help Banner for users needing assistance */}
              {primaryWa && (
                <div className="auth-wa-inline">
                  <div className="auth-wa-inline-text">
                    <WhatsAppSvg size={18} />
                    <span>
                      {isAr ? 'واجهت مشكلة أو لم تعرف كيفية التسجيل؟' : 'Need help registering your account?'}
                    </span>
                  </div>
                  <a
                    href={buildWhatsAppLink(primaryWa.wa)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="auth-wa-inline-link"
                  >
                    {isAr ? 'تواصل واتساب' : 'WhatsApp Support'}
                  </a>
                </div>
              )}

              <p className="auth-bottom-switch">
                {isAr ? 'لديك حساب بالفعل؟ ' : 'Already have an account? '}
                <button type="button" className="auth-text-link" onClick={() => switchView('login')}>
                  {isAr ? 'تسجيل الدخول' : 'Sign in'}
                </button>
              </p>
            </div>
          )}

          {/* ── Verify Signup OTP (Step 2) ── */}
          {view === 'verify-otp' && (
            <div className="auth-view-fade">
              <button type="button" className="auth-back-link" onClick={() => switchView('signup')}>
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>
                  {isAr ? 'arrow_forward' : 'arrow_back'}
                </span>
                <span>{isAr ? 'العودة لبيانات التسجيل' : 'Back to registration'}</span>
              </button>

              <div className="auth-step-indicator">
                <span className="auth-step done">
                  <span className="material-symbols-outlined" style={{ fontSize: '14px' }}>check</span>
                  {isAr ? 'البيانات' : 'Details'}
                </span>
                <span className="auth-step-line" />
                <span className="auth-step active">
                  <span>2</span>
                  {isAr ? 'تفعيل البريد' : 'Verify Email'}
                </span>
              </div>

              <div className="auth-head-block">
                <h1 className="auth-main-title">
                  {isAr ? 'أدخل كود التفعيل' : 'Verify your email'}
                </h1>
                <p className="auth-main-subtitle">
                  {isAr
                    ? `أرسلنا كوداً مكوناً من 6 أرقام إلى `
                    : `We sent a 6-digit verification code to `}
                  <strong dir="ltr" style={{ color: 'var(--text-primary)' }}>
                    {email || (isAr ? 'بريدك الإلكتروني' : 'your email')}
                  </strong>
                </p>
              </div>

              <form onSubmit={handleVerifySignupOtp} className="auth-form-grid" noValidate>
                {!email && (
                  <Field label={isAr ? 'البريد الإلكتروني' : 'Email'} required>
                    <input
                      type="email"
                      dir="ltr"
                      className="auth-input"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                    />
                  </Field>
                )}

                <div className="auth-field">
                  <label className="auth-label">
                    {isAr ? 'كود التفعيل (6 أرقام — صالح 10 دقائق)' : '6-digit code (valid for 10 min)'}
                  </label>
                  <div className="auth-otp-boxes" dir="ltr">
                    {[0, 1, 2, 3, 4, 5].map((i) => (
                      <input
                        key={i}
                        ref={(el) => {
                          otpRefs.current[i] = el;
                        }}
                        type="text"
                        inputMode="numeric"
                        maxLength={6}
                        aria-label={`Digit ${i + 1}`}
                        className={`auth-otp-box ${otpCode[i] ? 'filled' : ''}`}
                        value={otpCode[i] || ''}
                        onChange={(e) => handleOtpDigitChange(i, e.target.value)}
                        onKeyDown={(e) => handleOtpKeyDown(i, e)}
                      />
                    ))}
                  </div>
                </div>

                {error && <AlertBox type="error" message={error} />}
                {success && <AlertBox type="success" message={success} />}

                <button
                  type="submit"
                  className="auth-cta-btn"
                  disabled={loading || otpCode.replace(/\D/g, '').length !== 6}
                >
                  {loading && <Spinner />}
                  <span>{isAr ? 'تأكيد الكود وبدء التجربة المجانية' : 'Verify & Start Free Trial'}</span>
                </button>
              </form>

              <div className="auth-otp-actions">
                <button
                  type="button"
                  className="auth-text-link"
                  disabled={loading || resendCooldown > 0}
                  onClick={handleResendOtp}
                  style={{ opacity: resendCooldown > 0 ? 0.55 : 1 }}
                >
                  {resendCooldown > 0
                    ? (isAr ? `إعادة إرسال الكود بعد ${resendCooldown} ثانية` : `Resend code in ${resendCooldown}s`)
                    : (isAr ? 'لم يصلك الكود؟ إعادة إرسال كود جديد' : "Didn't receive it? Resend code")}
                </button>

                {primaryWa && (
                  <a
                    href={buildWhatsAppLink(primaryWa.wa)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="auth-wa-otp-help"
                  >
                    <WhatsAppSvg size={15} />
                    <span>{isAr ? 'مشكلة في وصول الكود؟ تواصل واتساب' : 'Code not arriving? Chat on WhatsApp'}</span>
                  </a>
                )}
              </div>
            </div>
          )}

          {/* ── Forgot Password ── */}
          {view === 'forgot' && (
            <div className="auth-view-fade">
              <button type="button" className="auth-back-link" onClick={() => switchView('login')}>
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>
                  {isAr ? 'arrow_forward' : 'arrow_back'}
                </span>
                <span>{isAr ? 'العودة لتسجيل الدخول' : 'Back to sign in'}</span>
              </button>
              <div className="auth-head-block">
                <h1 className="auth-main-title">{isAr ? 'استعادة كلمة المرور' : 'Forgot your password?'}</h1>
                <p className="auth-main-subtitle">
                  {isAr
                    ? 'أدخل بريدك الإلكتروني وسنرسل لك رابطاً آمناً لإعادة تعيين كلمة المرور.'
                    : "Enter your email and we'll send you a secure link to reset your password."}
                </p>
              </div>

              <form onSubmit={handleForgot} className="auth-form-grid" noValidate>
                <Field label={isAr ? 'البريد الإلكتروني' : 'Email'} required>
                  <input
                    id="auth-forgot-email"
                    type="email"
                    dir="ltr"
                    className="auth-input"
                    placeholder="you@cafe.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    autoComplete="email"
                    autoFocus
                  />
                </Field>

                {error && <AlertBox type="error" message={error} />}
                {success && <AlertBox type="success" message={success} />}

                <button type="submit" className="auth-cta-btn" disabled={loading || !!success}>
                  {loading && <Spinner />}
                  <span>{isAr ? 'إرسال رابط الاستعادة' : 'Send Reset Link'}</span>
                </button>
              </form>
            </div>
          )}

          {/* ── Reset Password ── */}
          {view === 'reset' && (
            <div className="auth-view-fade">
              <div className="auth-head-block">
                <h1 className="auth-main-title">{isAr ? 'تعيين كلمة مرور جديدة' : 'Set a new password'}</h1>
                <p className="auth-main-subtitle">
                  {isAr ? 'أدخل كلمة المرور الجديدة لحسابك.' : 'Enter your new password below.'}
                </p>
              </div>

              <form onSubmit={handleReset} className="auth-form-grid" noValidate>
                <Field label={isAr ? 'كلمة المرور الجديدة' : 'New Password'} hint={isAr ? '8 أحرف على الأقل' : 'At least 8 characters.'} required>
                  <div className="auth-pw-wrap">
                    <input
                      id="auth-new-password"
                      type={showPassword ? 'text' : 'password'}
                      className="auth-input auth-input-pw"
                      placeholder="••••••••"
                      value={newPassword}
                      onChange={(e) => setNewPassword(e.target.value)}
                      autoComplete="new-password"
                      autoFocus
                    />
                    <button
                      type="button"
                      className="auth-pw-btn"
                      onClick={() => setShowPassword((v) => !v)}
                      tabIndex={-1}
                    >
                      {showPassword ? <EyeOffIcon /> : <EyeIcon />}
                    </button>
                  </div>
                  {newPassword.length > 0 && <PasswordStrength password={newPassword} isAr={isAr} />}
                </Field>

                {error && <AlertBox type="error" message={error} />}
                {success && <AlertBox type="success" message={success} />}

                <button type="submit" className="auth-cta-btn" disabled={loading || !!success}>
                  {loading && <Spinner />}
                  <span>{isAr ? 'تحديث كلمة المرور' : 'Update Password'}</span>
                </button>
              </form>
            </div>
          )}

          {/* ── Email Verification (Link callback) ── */}
          {view === 'verify' && (
            <div className="auth-state-box">
              {loading ? (
                <>
                  <div className="auth-state-circle info">
                    <span className="material-symbols-outlined" style={{ fontSize: '30px' }}>mail</span>
                  </div>
                  <h2 className="auth-main-title">{isAr ? 'جاري تفعيل البريد...' : 'Verifying your email…'}</h2>
                  <Spinner />
                </>
              ) : success ? (
                <>
                  <div className="auth-state-circle ok">
                    <span className="material-symbols-outlined" style={{ fontSize: '30px' }}>check</span>
                  </div>
                  <h2 className="auth-main-title">{isAr ? 'تم التفعيل بنجاح!' : 'Email Verified!'}</h2>
                  <p className="auth-main-subtitle">{success}</p>
                </>
              ) : (
                <>
                  <div className="auth-state-circle err">
                    <span className="material-symbols-outlined" style={{ fontSize: '30px' }}>close</span>
                  </div>
                  <h2 className="auth-main-title">{isAr ? 'فشل التفعيل' : 'Verification Failed'}</h2>
                  {error && <AlertBox type="error" message={error} />}
                  <button className="auth-cta-btn" onClick={() => switchView('login')}>
                    {isAr ? 'العودة لتسجيل الدخول' : 'Back to sign in'}
                  </button>
                </>
              )}
            </div>
          )}

          {/* ── License Activation (Desktop Device Link) ── */}
          {view === 'activate' && (
            <div className="auth-view-fade">
              <button type="button" className="auth-back-link" onClick={() => switchView('login')}>
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>
                  {isAr ? 'arrow_forward' : 'arrow_back'}
                </span>
                <span>{isAr ? 'العودة لتسجيل الدخول' : 'Back to sign in'}</span>
              </button>

              <div className="auth-head-block">
                <h1 className="auth-main-title">
                  {isAr ? 'تفعيل ترخيص السايبر (CCMS)' : 'Activate CCMS License'}
                </h1>
                <p className="auth-main-subtitle">
                  {isAr
                    ? 'أدخل البريد الإلكتروني للمالك وكلمة المرور السحابية لربط وتفعيل هذا الجهاز.'
                    : 'Enter your cloud owner credentials to link and activate this device.'}
                </p>
              </div>

              <form onSubmit={handleActivate} className="auth-form-grid" noValidate>
                <Field label={isAr ? 'البريد الإلكتروني للمالك' : 'Owner Email'} required>
                  <input
                    id="auth-activate-email"
                    type="email"
                    dir="ltr"
                    className="auth-input"
                    placeholder="owner@cafe.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    autoComplete="email"
                    autoFocus
                  />
                </Field>

                <Field label={isAr ? 'كلمة المرور السحابية' : 'Cloud Password'} required>
                  <div className="auth-pw-wrap">
                    <input
                      id="auth-activate-password"
                      type={showPassword ? 'text' : 'password'}
                      className="auth-input auth-input-pw"
                      placeholder="••••••••"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      autoComplete="current-password"
                    />
                    <button
                      type="button"
                      className="auth-pw-btn"
                      onClick={() => setShowPassword((v) => !v)}
                      tabIndex={-1}
                    >
                      {showPassword ? <EyeOffIcon /> : <EyeIcon />}
                    </button>
                  </div>
                </Field>

                {error && <AlertBox type="error" message={error} />}
                {success && <AlertBox type="success" message={success} />}

                <button type="submit" className="auth-cta-btn" disabled={loading}>
                  {loading && <Spinner />}
                  <span>{isAr ? 'تفعيل وتأكيد الجهاز' : 'Activate Software'}</span>
                </button>
              </form>
            </div>
          )}

          {/* ── License Suspended / Blocked ── */}
          {view === 'suspended' && (
            <div className="auth-state-box">
              <div className="auth-state-circle err">
                <span className="material-symbols-outlined" style={{ fontSize: '32px' }}>block</span>
              </div>
              <h2 className="auth-main-title" style={{ color: '#f87171' }}>
                {isAr ? 'تم إيقاف الحساب / الاشتراك' : 'Account / Subscription Suspended'}
              </h2>
              <p className="auth-main-subtitle" style={{ textAlign: 'center' }}>
                {isAr
                  ? 'اشتراك هذا المكان موقوف أو منتهي حالياً. تواصل مع فريق الدعم عبر واتساب لإعادة التفعيل فوراً.'
                  : 'Your subscription is currently suspended or blocked. Contact CCMS support on WhatsApp to renew.'}
              </p>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', width: '100%' }}>
                {whatsappNumbers.map((w, idx) => (
                  <a
                    key={idx}
                    href={buildWhatsAppLink(w.wa)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="auth-wa-block-btn"
                  >
                    <WhatsAppSvg size={18} />
                    <span>{isAr ? `${w.label} — ${w.phone}` : `${w.label_en || 'WhatsApp'} — ${w.phone}`}</span>
                  </a>
                ))}
              </div>
            </div>
          )}
        </div>
      </main>

      {/* ─── VISUAL SHOWCASE PANEL (Brevo-inspired geometric art + trust card) ── */}
      <aside className="auth-showcase-pane" aria-hidden="false">
        {/* Flowing geometric line + sparkle accents mirroring reference layout */}
        <svg className="auth-showcase-lines" viewBox="0 0 600 900" fill="none" preserveAspectRatio="none">
          <path
            d="M 600 130 L 470 130 Q 430 130 430 170 L 430 390 Q 430 430 390 430 L 310 430"
            stroke="rgba(0, 194, 255, 0.35)"
            strokeWidth="1.5"
          />
          <path
            d="M 190 540 L 130 540 Q 90 540 90 580 L 90 900"
            stroke="rgba(34, 197, 94, 0.35)"
            strokeWidth="1.5"
          />
          {/* Top Sparkle */}
          <path
            d="M 430 250 L 436 268 L 454 274 L 436 280 L 430 298 L 424 280 L 406 274 L 424 268 Z"
            fill="#07111a"
            stroke="#00C2FF"
            strokeWidth="1.5"
          />
          {/* Bottom Sparkle */}
          <path
            d="M 90 675 L 96 691 L 112 697 L 96 703 L 90 719 L 84 703 L 68 697 L 84 691 Z"
            fill="#07111a"
            stroke="#22C55E"
            strokeWidth="1.5"
          />
        </svg>

        <div className="auth-showcase-content">
          {/* Central Floating Trust & Social Proof Card */}
          <div className="auth-trust-card">
            <div className="auth-trust-head">
              <div className="auth-trust-badge">
                <img src={ccmsLogo} alt="CCMS" className="auth-trust-logo" />
                <span>CCMS CLOUD &amp; DESKTOP</span>
              </div>
              <h2 className="auth-trust-title">
                {isAr
                  ? 'موثوق من أصحاب صالات الألعاب والكافيهات في مصر'
                  : 'Trusted by gaming lounges & cyber cafés'}
              </h2>
            </div>

            <div className="auth-trust-pills">
              <div className="auth-trust-pill">
                <span className="auth-pill-icon cyan">
                  <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>bolt</span>
                </span>
                <div className="auth-pill-body">
                  <strong>{isAr ? `تجربة مجانية ${trialDays} أيام تلقائياً` : `${trialDays}-day automatic free trial`}</strong>
                  <span>{isAr ? 'تفعيل فوري بعد تأكيد البريد بدون بطاقة' : 'Instant activation, no credit card'}</span>
                </div>
              </div>

              <div className="auth-trust-pill">
                <span className="auth-pill-icon green">
                  <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>cloud_done</span>
                </span>
                <div className="auth-pill-body">
                  <strong>{isAr ? 'يعمل أوفلاين 100% + مزامنة سحابية' : '100% Offline-first + Cloud sync'}</strong>
                  <span>{isAr ? 'صالتك لا تتوقف أبداً عند انقطاع الإنترنت' : 'Zero downtime if internet drops'}</span>
                </div>
              </div>

              <div className="auth-trust-pill">
                <span className="auth-pill-icon purple">
                  <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>devices</span>
                </span>
                <div className="auth-pill-body">
                  <strong>{isAr ? 'إدارة الأجهزة، الفواتير، المطبخ والورديات' : 'PCs, Billing, Kitchen & Shifts'}</strong>
                  <span>{isAr ? 'متاح على الويب، Windows، وتطبيق Android' : 'Web, Windows Desktop & Android APK'}</span>
                </div>
              </div>
            </div>

            {/* Direct WhatsApp Support Strip inside Showcase Card */}
            {primaryWa && (
              <a
                href={buildWhatsAppLink(primaryWa.wa)}
                target="_blank"
                rel="noopener noreferrer"
                className="auth-trust-wa"
              >
                <span className="auth-trust-wa-icon">
                  <WhatsAppSvg size={18} />
                </span>
                <div className="auth-trust-wa-text">
                  <strong>{isAr ? 'دعم فني مباشر عبر واتساب' : 'Direct WhatsApp Support'}</strong>
                  <span dir="ltr">{primaryWa.phone}</span>
                </div>
                <span className="material-symbols-outlined" style={{ fontSize: '18px', opacity: 0.7 }}>
                  {isAr ? 'arrow_back' : 'arrow_forward'}
                </span>
              </a>
            )}
          </div>
        </div>
      </aside>

      {/* ─── FLOATING WHATSAPP SUPPORT WIDGET (Always accessible on desktop & mobile) ─── */}
      {whatsappNumbers.length > 0 && (
        <div className="auth-wa-fab-wrap">
          {waMenuOpen && (
            <div className="auth-wa-popover" role="dialog" aria-label="WhatsApp Support">
              <div className="auth-wa-pop-head">
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <WhatsAppSvg size={18} />
                  <strong>{isAr ? 'مساعدة التسجيل والدعم الفني' : 'Signup Help & Support'}</strong>
                </div>
                <button
                  type="button"
                  onClick={() => setWaMenuOpen(false)}
                  className="auth-wa-pop-close"
                  aria-label="Close"
                >
                  <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>close</span>
                </button>
              </div>
              <p className="auth-wa-pop-sub">
                {isAr
                  ? 'لم تعرف كيفية إنشاء الحساب أو واجهت مشكلة؟ راسلنا مباشرة على واتساب:'
                  : 'Need help creating your account? Message our team directly on WhatsApp:'}
              </p>
              <div className="auth-wa-pop-list">
                {whatsappNumbers.map((w, idx) => (
                  <a
                    key={idx}
                    href={buildWhatsAppLink(w.wa)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="auth-wa-pop-item"
                  >
                    <div>
                      <div className="auth-wa-pop-label">{isAr ? w.label : (w.label_en || w.label)}</div>
                      <div className="auth-wa-pop-phone" dir="ltr">{w.phone}</div>
                    </div>
                    <span className="auth-wa-pop-go">
                      <WhatsAppSvg size={16} />
                      <span>{isAr ? 'محادثة' : 'Chat'}</span>
                    </span>
                  </a>
                ))}
              </div>
            </div>
          )}

          {whatsappNumbers.length === 1 ? (
            <a
              href={buildWhatsAppLink(whatsappNumbers[0].wa)}
              target="_blank"
              rel="noopener noreferrer"
              className="auth-wa-fab"
              title={isAr ? 'تواصل مع الدعم على واتساب' : 'WhatsApp Support'}
            >
              <WhatsAppSvg size={22} />
              <span className="auth-wa-fab-label">{isAr ? 'دعم واتساب' : 'WhatsApp Help'}</span>
            </a>
          ) : (
            <button
              type="button"
              onClick={() => setWaMenuOpen((o) => !o)}
              className="auth-wa-fab"
              aria-expanded={waMenuOpen}
              title={isAr ? 'تواصل مع الدعم على واتساب' : 'WhatsApp Support'}
            >
              <WhatsAppSvg size={22} />
              <span className="auth-wa-fab-label">{isAr ? 'دعم واتساب' : 'WhatsApp Help'}</span>
            </button>
          )}
        </div>
      )}

      <style>{authStyles}</style>
    </div>
  );
}

// ─── Sub-Components ───────────────────────────────────────────────────────────

function Field({
  label,
  hint,
  hintTone = 'muted',
  required = false,
  children,
}: {
  label: string;
  hint?: string;
  hintTone?: 'muted' | 'ok' | 'err';
  required?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className="auth-field">
      <label className="auth-label">
        <span>{label}</span>
        {required && <span className="auth-req">*</span>}
      </label>
      {children}
      {hint && <span className={`auth-hint tone-${hintTone}`}>{hint}</span>}
    </div>
  );
}

function AlertBox({ type, message }: { type: 'error' | 'success'; message: string }) {
  return (
    <div className={`auth-alert auth-alert-${type}`} role="alert">
      <span className="material-symbols-outlined" style={{ fontSize: '18px', flexShrink: 0, marginTop: '1px' }}>
        {type === 'error' ? 'error' : 'check_circle'}
      </span>
      <span>{message}</span>
    </div>
  );
}

function Spinner() {
  return <span className="auth-spinner" aria-hidden="true" />;
}

function PasswordStrength({ password, isAr }: { password: string; isAr: boolean }) {
  const score = getPasswordScore(password);
  const labels = isAr ? ['ضعيفة', 'متوسطة', 'جيدة', 'قوية'] : ['Weak', 'Fair', 'Good', 'Strong'];
  const colors = ['#ef4444', '#f97316', '#eab308', '#22c55e'];
  return (
    <div className="pw-strength">
      <div className="pw-strength-bars">
        {[0, 1, 2, 3].map((i) => (
          <span
            key={i}
            className="pw-strength-bar"
            style={{ background: i <= score ? colors[score] : 'rgba(255,255,255,0.1)' }}
          />
        ))}
      </div>
      <span className="pw-strength-label" style={{ color: colors[score] }}>
        {labels[score]}
      </span>
    </div>
  );
}

function getPasswordScore(pwd: string): number {
  let s = 0;
  if (pwd.length >= 8) s++;
  if (/[A-Z]/.test(pwd) && /[a-z]/.test(pwd)) s++;
  if (/\d/.test(pwd)) s++;
  if (/[^A-Za-z0-9]/.test(pwd)) s++;
  return Math.min(s, 3);
}

function WhatsAppSvg({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12.031 2C6.504 2 2.008 6.494 2.008 12.018c0 1.766.461 3.49 1.337 5.011L2 22l5.106-1.339a9.978 9.978 0 004.925 1.298h.004c5.524 0 10.02-4.494 10.02-10.018C22.055 6.494 17.558 2 12.031 2zm5.847 14.165c-.246.692-1.434 1.325-1.978 1.404-.507.074-1.15.106-1.857-.117-.429-.136-.98-.317-1.685-.622-2.966-1.281-4.904-4.274-5.052-4.471-.148-.197-1.206-1.605-1.206-3.062 0-1.456.762-2.172 1.033-2.468.271-.296.591-.37.788-.37.197 0 .394.002.567.01.182.009.426-.069.666.508.246.592.838 2.049.912 2.197.074.148.123.32.025.518-.099.197-.148.32-.296.493-.148.172-.311.385-.444.517-.148.148-.302.309-.13.605.172.296.767 1.266 1.648 2.05 1.132 1.008 2.087 1.321 2.383 1.469.296.148.468.123.641-.074.172-.197.739-.863.936-1.159.197-.296.394-.246.665-.148.271.099 1.724.813 2.02.961.296.148.493.222.567.345.074.123.074.714-.172 1.406z" />
    </svg>
  );
}

function EyeIcon() {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

function EyeOffIcon() {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <path d="M17.94 17.94A10.07 10.07 0 0112 20c-7 0-11-8-11-8a18.45 18.45 0 015.06-5.94" />
      <path d="M9.9 4.24A9.12 9.12 0 0112 4c7 0 11 8 11 8a18.5 18.5 0 01-2.16 3.19" />
      <line x1="1" y1="1" x2="23" y2="23" />
    </svg>
  );
}

// ─── Styles ───────────────────────────────────────────────────────────────────

const authStyles = `
.auth-split-shell {
  min-height: 100vh;
  display: grid;
  grid-template-columns: minmax(0, 1.08fr) minmax(0, 0.92fr);
  background: var(--bg-base);
  color: var(--text-primary);
  position: relative;
}

/* ─── Form Side ───────────────────────────────────────────── */
.auth-form-pane {
  display: flex;
  flex-direction: column;
  justify-content: center;
  align-items: center;
  padding: 32px 24px 88px;
  background: var(--bg-surface);
  border-inline-end: 1px solid var(--border-default);
}

.auth-form-inner {
  width: 100%;
  max-width: 470px;
}

.auth-top-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 28px;
}

.auth-brand-row {
  display: flex;
  align-items: center;
  gap: 11px;
}

.auth-brand-logo {
  width: 40px;
  height: 40px;
  border-radius: 11px;
  object-fit: contain;
  background: #0A0A0A;
  border: 1px solid rgba(0, 194, 255, 0.28);
  padding: 4px;
  box-shadow: 0 0 18px rgba(0, 194, 255, 0.14);
}

.auth-brand-meta {
  display: flex;
  flex-direction: column;
  line-height: 1.25;
}

.auth-brand-name {
  font-size: 17px;
  font-weight: 800;
  color: var(--text-primary);
  letter-spacing: 0.04em;
}

.auth-brand-tag {
  font-size: 11px;
  color: var(--text-muted);
}

.auth-mode-tabs {
  display: inline-flex;
  padding: 3px;
  border-radius: 10px;
  background: var(--bg-base);
  border: 1px solid var(--border-default);
}

.auth-mode-tab {
  padding: 6px 13px;
  border-radius: 7px;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
  transition: all 0.2s ease;
}

.auth-mode-tab:hover {
  color: var(--text-primary);
}

.auth-mode-tab.is-active {
  background: #0066CC;
  color: #ffffff;
  box-shadow: 0 2px 10px rgba(0, 102, 204, 0.35);
}

.auth-view-fade {
  animation: authFadeIn 0.28s ease-out both;
}

@keyframes authFadeIn {
  from { opacity: 0; transform: translateY(8px); }
  to   { opacity: 1; transform: translateY(0); }
}

.auth-head-block {
  margin-bottom: 22px;
}

.auth-trial-pill {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 5px 12px;
  border-radius: 999px;
  background: rgba(0, 194, 255, 0.09);
  border: 1px solid rgba(0, 194, 255, 0.26);
  color: #7dd3fc;
  font-size: 12px;
  font-weight: 600;
  margin-bottom: 12px;
}

.auth-trial-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #22C55E;
  box-shadow: 0 0 8px rgba(34, 197, 94, 0.8);
}

.auth-main-title {
  font-size: 26px;
  font-weight: 800;
  line-height: 1.25;
  color: var(--text-primary);
  margin-bottom: 6px;
}

.auth-main-subtitle {
  font-size: 13.5px;
  color: var(--text-secondary);
  line-height: 1.65;
}

.auth-form-grid {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.auth-two-col {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}

.auth-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.auth-label {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-secondary);
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.auth-req {
  color: #f87171;
  font-weight: 700;
}

.auth-input {
  width: 100%;
  min-height: 44px;
  padding: 10px 14px;
  border-radius: 11px;
  background: var(--bg-input);
  border: 1px solid var(--border-default);
  color: var(--text-primary);
  font-size: 14px;
  transition: border-color 0.2s, box-shadow 0.2s, background 0.2s;
}

.auth-input:focus {
  outline: none;
  border-color: var(--accent-cyan);
  box-shadow: 0 0 0 3px rgba(0, 194, 255, 0.14);
}

.auth-pw-wrap {
  position: relative;
}

.auth-input-pw {
  padding-inline-end: 42px;
}

.auth-pw-btn {
  position: absolute;
  inset-inline-end: 10px;
  top: 50%;
  transform: translateY(-50%);
  color: var(--text-muted);
  padding: 6px;
  display: inline-flex;
  align-items: center;
  border-radius: 6px;
  transition: color 0.15s;
}

.auth-pw-btn:hover {
  color: var(--text-primary);
}

.auth-hint {
  font-size: 11.5px;
  line-height: 1.4;
}
.auth-hint.tone-muted { color: var(--text-muted); }
.auth-hint.tone-ok { color: #4ade80; font-weight: 600; }
.auth-hint.tone-err { color: #f87171; font-weight: 600; }

.auth-inline-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-top: 2px;
}

.auth-check-label {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--text-secondary);
  cursor: pointer;
  user-select: none;
}

.auth-checkbox {
  width: 16px;
  height: 16px;
  accent-color: var(--accent-cyan);
  cursor: pointer;
}

.auth-cta-btn {
  width: 100%;
  min-height: 46px;
  margin-top: 4px;
  padding: 12px 18px;
  border-radius: 12px;
  background: linear-gradient(135deg, #0077e6 0%, #005bb5 100%);
  color: #ffffff;
  font-size: 14.5px;
  font-weight: 700;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  box-shadow: 0 6px 22px rgba(0, 102, 204, 0.35);
  transition: transform 0.15s, box-shadow 0.2s, filter 0.2s;
}

.auth-cta-btn:hover:not(:disabled) {
  filter: brightness(1.08);
  box-shadow: 0 8px 28px rgba(0, 194, 255, 0.35);
  transform: translateY(-1px);
}

.auth-cta-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
  transform: none;
}

.auth-divider {
  display: flex;
  align-items: center;
  gap: 12px;
  margin: 18px 0 14px;
}

.auth-divider span {
  flex: 1;
  height: 1px;
  background: var(--border-default);
}

.auth-divider em {
  font-style: normal;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--text-muted);
}

.auth-secondary-cta {
  width: 100%;
  min-height: 44px;
  padding: 10px 14px;
  border-radius: 12px;
  background: rgba(0, 194, 255, 0.08);
  border: 1px solid rgba(0, 194, 255, 0.3);
  color: #7dd3fc;
  font-size: 13px;
  font-weight: 700;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  transition: background 0.2s, border-color 0.2s;
}

.auth-secondary-cta:hover {
  background: rgba(0, 194, 255, 0.15);
  border-color: rgba(0, 194, 255, 0.5);
}

.auth-utility-links {
  margin-top: 16px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.auth-util-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  padding: 8px;
  border-radius: 9px;
  font-size: 12.5px;
  color: var(--text-secondary);
  transition: background 0.15s, color 0.15s;
}

.auth-util-btn:hover {
  background: rgba(255, 255, 255, 0.04);
  color: var(--accent-cyan);
}

.auth-wa-inline {
  margin-top: 16px;
  padding: 11px 14px;
  border-radius: 12px;
  background: rgba(37, 211, 102, 0.08);
  border: 1px solid rgba(37, 211, 102, 0.25);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.auth-wa-inline-text {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  color: #bbf7d0;
}

.auth-wa-inline-text svg {
  color: #25D366;
  flex-shrink: 0;
}

.auth-wa-inline-link {
  padding: 6px 12px;
  border-radius: 8px;
  background: #25D366;
  color: #052e16;
  font-size: 12px;
  font-weight: 800;
  white-space: nowrap;
  transition: filter 0.15s;
}

.auth-wa-inline-link:hover {
  filter: brightness(1.08);
}

.auth-bottom-switch {
  text-align: center;
  margin-top: 18px;
  font-size: 13px;
  color: var(--text-secondary);
}

.auth-text-link {
  color: var(--accent-cyan);
  font-weight: 700;
  font-size: 13px;
  transition: opacity 0.15s;
}

.auth-text-link:hover {
  opacity: 0.8;
  text-decoration: underline;
}

.auth-back-link {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  color: var(--text-secondary);
  margin-bottom: 18px;
  transition: color 0.15s;
}

.auth-back-link:hover {
  color: var(--text-primary);
}

/* ─── OTP Steps & 6-Box Input ─────────────────────────────── */
.auth-step-indicator {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 18px;
}

.auth-step {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 700;
  padding: 4px 10px;
  border-radius: 999px;
}

.auth-step.done {
  background: rgba(34, 197, 94, 0.14);
  color: #4ade80;
  border: 1px solid rgba(34, 197, 94, 0.3);
}

.auth-step.active {
  background: rgba(0, 194, 255, 0.14);
  color: #38bdf8;
  border: 1px solid rgba(0, 194, 255, 0.35);
}

.auth-step-line {
  flex: 1;
  height: 1px;
  background: var(--border-default);
}

.auth-otp-boxes {
  display: grid;
  grid-template-columns: repeat(6, 1fr);
  gap: 8px;
}

.auth-otp-box {
  height: 54px;
  border-radius: 12px;
  text-align: center;
  font-size: 22px;
  font-weight: 800;
  font-family: 'JetBrains Mono', monospace;
  background: var(--bg-input);
  border: 1.5px solid var(--border-default);
  color: var(--text-primary);
  transition: border-color 0.2s, box-shadow 0.2s, background 0.2s;
}

.auth-otp-box.filled {
  border-color: rgba(0, 194, 255, 0.55);
  background: rgba(0, 194, 255, 0.05);
}

.auth-otp-box:focus {
  outline: none;
  border-color: var(--accent-cyan);
  box-shadow: 0 0 0 3px rgba(0, 194, 255, 0.18);
}

.auth-otp-actions {
  margin-top: 18px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
}

.auth-wa-otp-help {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 12.5px;
  color: #4ade80;
  padding: 7px 14px;
  border-radius: 999px;
  background: rgba(37, 211, 102, 0.1);
  border: 1px solid rgba(37, 211, 102, 0.28);
  transition: background 0.2s;
}

.auth-wa-otp-help:hover {
  background: rgba(37, 211, 102, 0.18);
}

/* ─── Alerts & Strength ───────────────────────────────────── */
.auth-alert {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 11px 14px;
  border-radius: 11px;
  font-size: 13px;
  line-height: 1.55;
}

.auth-alert-error {
  background: rgba(239, 68, 68, 0.12);
  border: 1px solid rgba(239, 68, 68, 0.32);
  color: #fca5a5;
}

.auth-alert-success {
  background: rgba(34, 197, 94, 0.12);
  border: 1px solid rgba(34, 197, 94, 0.32);
  color: #86efac;
}

.pw-strength {
  display: flex;
  align-items: center;
  gap: 8px;
}

.pw-strength-bars {
  display: flex;
  gap: 4px;
  flex: 1;
}

.pw-strength-bar {
  flex: 1;
  height: 4px;
  border-radius: 99px;
  transition: background 0.3s;
}

.pw-strength-label {
  font-size: 11.5px;
  font-weight: 700;
  min-width: 44px;
  text-align: end;
}

.auth-spinner {
  display: inline-block;
  width: 15px;
  height: 15px;
  border: 2px solid rgba(255, 255, 255, 0.35);
  border-top-color: #ffffff;
  border-radius: 50%;
  animation: spin 0.7s linear infinite;
}

.auth-state-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 14px;
  padding: 24px 0;
}

.auth-state-circle {
  width: 68px;
  height: 68px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
}
.auth-state-circle.info { background: rgba(0, 194, 255, 0.12); color: #38bdf8; border: 1px solid rgba(0, 194, 255, 0.3); }
.auth-state-circle.ok { background: rgba(34, 197, 94, 0.12); color: #4ade80; border: 1px solid rgba(34, 197, 94, 0.3); }
.auth-state-circle.err { background: rgba(239, 68, 68, 0.12); color: #f87171; border: 1px solid rgba(239, 68, 68, 0.3); }

.auth-wa-block-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 12px 16px;
  border-radius: 12px;
  background: rgba(37, 211, 102, 0.14);
  border: 1px solid rgba(37, 211, 102, 0.4);
  color: #4ade80;
  font-weight: 700;
  font-size: 13.5px;
  transition: background 0.2s;
}
.auth-wa-block-btn:hover { background: rgba(37, 211, 102, 0.22); }

/* ─── Visual Showcase Side (Brevo-inspired split art in CCMS palette) ── */
.auth-showcase-pane {
  position: relative;
  overflow: hidden;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 40px 32px;
  background:
    radial-gradient(circle at 20% 20%, rgba(0, 194, 255, 0.18) 0%, transparent 48%),
    radial-gradient(circle at 80% 82%, rgba(34, 197, 94, 0.16) 0%, transparent 50%),
    linear-gradient(155deg, #07111b 0%, #091825 48%, #071412 100%);
}

.auth-showcase-lines {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
}

.auth-showcase-content {
  position: relative;
  z-index: 2;
  width: 100%;
  max-width: 400px;
}

.auth-trust-card {
  background: rgba(14, 18, 24, 0.88);
  backdrop-filter: blur(16px);
  border: 1px solid rgba(0, 194, 255, 0.22);
  border-radius: 24px;
  padding: 28px 24px;
  box-shadow:
    0 24px 64px rgba(0, 0, 0, 0.55),
    0 0 0 1px rgba(255, 255, 255, 0.04) inset;
  display: flex;
  flex-direction: column;
  gap: 20px;
}

.auth-trust-head {
  text-align: center;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
}

.auth-trust-badge {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 6px 12px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.04);
  border: 1px solid rgba(255, 255, 255, 0.08);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.08em;
  color: #7dd3fc;
}

.auth-trust-logo {
  width: 20px;
  height: 20px;
  object-fit: contain;
}

.auth-trust-title {
  font-size: 18px;
  font-weight: 800;
  line-height: 1.45;
  color: #ffffff;
}

.auth-trust-pills {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.auth-trust-pill {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px 14px;
  border-radius: 16px;
  background: rgba(255, 255, 255, 0.035);
  border: 1px solid rgba(255, 255, 255, 0.08);
  transition: border-color 0.2s, transform 0.2s;
}

.auth-trust-pill:hover {
  border-color: rgba(0, 194, 255, 0.3);
  transform: translateY(-1px);
}

.auth-pill-icon {
  width: 36px;
  height: 36px;
  border-radius: 11px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.auth-pill-icon.cyan { background: rgba(0, 194, 255, 0.14); color: #38bdf8; }
.auth-pill-icon.green { background: rgba(34, 197, 94, 0.14); color: #4ade80; }
.auth-pill-icon.purple { background: rgba(139, 92, 246, 0.16); color: #c4b5fd; }

.auth-pill-body {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.auth-pill-body strong {
  font-size: 13px;
  font-weight: 700;
  color: #f8fafc;
}

.auth-pill-body span {
  font-size: 11.5px;
  color: #94a3b8;
}

.auth-trust-wa {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px 14px;
  border-radius: 14px;
  background: rgba(37, 211, 102, 0.1);
  border: 1px solid rgba(37, 211, 102, 0.3);
  color: #dcfce7;
  transition: background 0.2s, transform 0.15s;
}

.auth-trust-wa:hover {
  background: rgba(37, 211, 102, 0.18);
  transform: translateY(-1px);
}

.auth-trust-wa-icon {
  width: 36px;
  height: 36px;
  border-radius: 10px;
  background: #25D366;
  color: #052e16;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.auth-trust-wa-text {
  display: flex;
  flex-direction: column;
  flex: 1;
  line-height: 1.3;
}

.auth-trust-wa-text strong {
  font-size: 12.5px;
  font-weight: 700;
  color: #ffffff;
}

.auth-trust-wa-text span {
  font-size: 12px;
  color: #86efac;
  font-family: 'JetBrains Mono', monospace;
}

/* ─── Floating WhatsApp Support FAB & Popover ─────────────── */
.auth-wa-fab-wrap {
  position: fixed;
  bottom: calc(20px + var(--safe-bottom, 0px));
  inset-inline-start: 20px;
  z-index: 45;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 10px;
}

.auth-wa-fab {
  display: inline-flex;
  align-items: center;
  gap: 9px;
  padding: 11px 16px;
  border-radius: 999px;
  background: #25D366;
  color: #052e16;
  font-size: 13px;
  font-weight: 800;
  box-shadow: 0 8px 26px rgba(37, 211, 102, 0.38);
  transition: transform 0.18s ease, box-shadow 0.2s ease;
}

.auth-wa-fab:hover {
  transform: translateY(-2px);
  box-shadow: 0 12px 32px rgba(37, 211, 102, 0.5);
}

.auth-wa-popover {
  width: min(320px, calc(100vw - 32px));
  background: #111111;
  border: 1px solid rgba(37, 211, 102, 0.35);
  border-radius: 18px;
  padding: 16px;
  box-shadow: 0 20px 50px rgba(0, 0, 0, 0.65);
  animation: authFadeIn 0.2s ease-out both;
}

.auth-wa-pop-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  color: #4ade80;
  font-size: 13.5px;
  margin-bottom: 8px;
}

.auth-wa-pop-close {
  width: 28px;
  height: 28px;
  border-radius: 8px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-secondary);
  background: rgba(255, 255, 255, 0.05);
}

.auth-wa-pop-close:hover {
  color: #ffffff;
  background: rgba(255, 255, 255, 0.1);
}

.auth-wa-pop-sub {
  font-size: 12px;
  color: var(--text-secondary);
  line-height: 1.55;
  margin-bottom: 12px;
}

.auth-wa-pop-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.auth-wa-pop-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 12px;
  border-radius: 12px;
  background: #181818;
  border: 1px solid rgba(255, 255, 255, 0.08);
  transition: border-color 0.2s, background 0.2s;
}

.auth-wa-pop-item:hover {
  border-color: rgba(37, 211, 102, 0.45);
  background: rgba(37, 211, 102, 0.08);
}

.auth-wa-pop-label {
  font-size: 12.5px;
  font-weight: 700;
  color: var(--text-primary);
}

.auth-wa-pop-phone {
  font-size: 12px;
  color: var(--text-secondary);
  font-family: 'JetBrains Mono', monospace;
}

.auth-wa-pop-go {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 6px 10px;
  border-radius: 8px;
  background: rgba(37, 211, 102, 0.16);
  color: #4ade80;
  font-size: 11.5px;
  font-weight: 700;
}

/* ─── Responsive (Tablet & Mobile) ────────────────────────── */
@media (max-width: 960px) {
  .auth-split-shell {
    grid-template-columns: 1fr;
  }

  .auth-showcase-pane {
    display: none;
  }

  .auth-form-pane {
    border-inline-end: none;
    padding: 24px 18px 92px;
    justify-content: flex-start;
  }

  .auth-top-bar {
    margin-bottom: 22px;
  }

  .auth-main-title {
    font-size: 22px;
  }
}

@media (max-width: 520px) {
  .auth-two-col {
    grid-template-columns: 1fr;
  }

  .auth-otp-box {
    height: 48px;
    font-size: 20px;
  }

  .auth-wa-fab {
    padding: 12px 14px;
  }
}
`;
